import { afterAll, beforeAll, expect, test } from "bun:test";
import { and, eq, generationJobs, outbox } from "@openmanga/db";
import type { Job } from "@openmanga/queue";
import { createApp } from "../../apps/api/src/app.ts";
import { expertReply } from "../../apps/worker/src/handlers/expert-reply.ts";
import { runGenerationJob } from "../../apps/worker/src/lib/runner.ts";
import { startHarness, TestClient, waitFor } from "./harness.ts";

let h: Awaited<ReturnType<typeof startHarness>>;
let client: TestClient;
type Message = { id: string; status: string; content: string; images: string[]; options: { jobId: string } };

beforeAll(async () => {
  h = await startHarness();
  client = h.client();
  await client.post(
    "/api/auth/register",
    { username: "queuedexpert", email: "queued@example.com", password: "queued-expert-123" },
    201,
  );
});
afterAll(() => h?.stop());

const chat = async () =>
  (await client.post<{ chat: { id: string } }>("/api/expert-chats", { expert: "title-doctor" }, 201)).chat.id;
const send = (id: string, body: unknown) =>
  client.post<{ reply: Message }>(`/api/expert-chats/${id}/messages`, body, 202);
const settled = (c: TestClient, id: string) =>
  waitFor(
    async () => {
      const { messages } = await c.get<{ messages: Message[] }>(`/api/expert-chats/${id}`);
      const reply = messages.at(-1)!;
      return reply.status !== "pending" ? reply : null;
    },
    { timeoutMs: 30_000 },
  );

test("the reply and outbox are durable and a fresh API router can read the finished conversation", async () => {
  const id = await chat();
  const { reply } = await send(id, { text: "Name this story" });
  const [job] = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.id, reply.options.jobId));
  expect(job).toMatchObject({ kind: "expert_reply", queue: "text-ai", targetId: reply.id });
  expect(await h.deps.db.select().from(outbox).where(eq(outbox.jobId, job!.id))).toHaveLength(1);
  const restarted = new TestClient(createApp(h.deps));
  restarted.cookies = new Map(client.cookies);
  expect((await settled(restarted, id)).content).toContain("Name this story");
});

test("simultaneous messages cannot create two paid replies for one chat", async () => {
  const id = await chat();
  const responses = await Promise.all(
    ["One", "Two"].map((text) =>
      client.raw("POST", `/api/expert-chats/${id}/messages`, { text, ai: { manual: true } }),
    ),
  );
  expect(responses.map((r) => r.status).sort()).toEqual([202, 409]);
  const { messages } = await client.get<{ messages: Message[] }>(`/api/expert-chats/${id}`);
  expect(messages).toHaveLength(2);
  expect(
    await h.deps.db.select().from(generationJobs).where(eq(generationJobs.targetId, messages[1]!.id)),
  ).toHaveLength(1);
});

test("the image is a separate job and redelivery never regenerates the text", async () => {
  const id = await chat();
  const { reply } = await send(id, { text: "A hero holding a letter", generateImage: true });
  const final = await settled(client, id);
  expect(final.images).toHaveLength(1);
  const jobs = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.targetId, reply.id));
  expect(jobs.map((j) => j.kind).sort()).toEqual(["expert_image", "expert_reply"]);
  const image = jobs.find((j) => j.kind === "expert_image")!;
  expect(final.options.jobId).toBe(image.id);
  await waitFor(async () => {
    const [job] = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.id, image.id));
    return job?.status === "completed";
  });
  let called = false;
  await runGenerationJob(h.workerDeps, { data: { jobId: image.id } } as unknown as Job, async () => {
    called = true;
    return {};
  });
  expect(called).toBe(false);
  expect((await settled(client, id)).images).toEqual(final.images);
});

test("both the image job and its worker use the caller's selected image credential", async () => {
  const userId = (await client.get<{ user: { id: string } }>("/api/auth/me")).user.id;
  const credential = await h.deps.credentials.create(userId, {
    kind: "openai",
    label: "Image choice",
    apiKey: "test-expert-image-key",
  });
  const original = h.workerDeps.resolver.image.bind(h.workerDeps.resolver);
  const seen: (string | null | undefined)[] = [];
  h.workerDeps.resolver.image = async (choice, who) => {
    seen.push(choice?.credentialId);
    return original(choice, who);
  };
  try {
    const id = await chat();
    const { reply } = await send(id, {
      text: "Draw a letter",
      generateImage: true,
      imageAi: { credentialId: credential.id },
    });
    expect((await settled(client, id)).images).toHaveLength(1);
    const [job] = await h.deps.db
      .select()
      .from(generationJobs)
      .where(and(eq(generationJobs.targetId, reply.id), eq(generationJobs.kind, "expert_image")));
    expect(job!.parameters.ai).toMatchObject({ credentialId: credential.id });
    expect(seen.length).toBeGreaterThanOrEqual(2);
    expect(seen.every((choice) => choice === credential.id)).toBe(true);
  } finally {
    h.workerDeps.resolver.image = original;
  }
});

test("cancelling a reply never queues or activates its requested image", async () => {
  const id = await chat();
  const { reply } = await send(id, { text: "[[mock:slow]] Draw a hero", generateImage: true });
  await client.post(`/api/generations/${reply.options.jobId}/cancel`, {}, 200);
  expect((await settled(client, id)).status).toBe("failed");
  const images = await h.deps.db
    .select()
    .from(generationJobs)
    .where(and(eq(generationJobs.targetId, reply.id), eq(generationJobs.kind, "expert_image")));
  expect(images).toHaveLength(0);
});

test("a failed reply is shown clearly and its retry owns a new queue job", async () => {
  const id = await chat();
  const first = await send(id, { text: "[[mock:auth]] Refuse this" });
  expect((await settled(client, id)).status).toBe("failed");
  const retry = await client.post<{ reply: Message }>(`/api/expert-chats/${id}/retry`, { ai: { manual: true } }, 202);
  expect(retry.reply.options.jobId).not.toBe(first.reply.options.jobId);
  expect((await settled(client, id)).status).toBe("awaiting_input");
});

test("a reply whose job failed can be retried without reading the chat first", async () => {
  // Agents call retry directly; the failed job must be settled onto its message there too.
  const id = await chat();
  const first = await send(id, { text: "[[mock:auth]] Refuse this" });
  await waitFor(
    async () => {
      const [job] = await h.deps.db
        .select()
        .from(generationJobs)
        .where(eq(generationJobs.id, first.reply.options.jobId));
      return job?.status === "failed" ? job : null;
    },
    { label: "reply job failed" },
  );
  await client.post(`/api/expert-chats/${id}/retry`, { ai: { manual: true } }, 202);
});

test("cancellation between the initial read and claim finishes without calling the provider", async () => {
  const userId = (await client.get<{ user: { id: string } }>("/api/auth/me")).user.id;
  const job = await h.deps.db.transaction((tx) =>
    h.deps.jobs.createGenerationJob(
      tx,
      {
        projectId: null,
        userId,
        kind: "expert_reply",
        priority: 1,
        provider: "mock",
        model: "mock",
      },
      { enqueue: false },
    ),
  );
  // The cancel lands just before the worker's first write, its claim: after the read, before the claim.
  let cancelled = false;
  const db = new Proxy(h.workerDeps.db, {
    get(target, key) {
      if (key === "update" && !cancelled) {
        cancelled = true;
        return (table: typeof generationJobs) => ({
          set: (values: Record<string, unknown>) => ({
            where: (cond: Parameters<ReturnType<ReturnType<typeof target.update>["set"]>["where"]>[0]) => ({
              returning: async () => {
                await target
                  .update(generationJobs)
                  .set({ status: "cancel_requested" })
                  .where(eq(generationJobs.id, job.id));
                return target.update(table).set(values).where(cond).returning();
              },
            }),
          }),
        });
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  let called = false;
  await runGenerationJob(
    { ...h.workerDeps, db },
    { data: { jobId: job.id }, opts: { attempts: 1 }, attemptsMade: 0, queueName: "text-ai" } as unknown as Job,
    async () => {
      called = true;
      return {};
    },
  );
  expect(called).toBe(false);
  const [finished] = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.id, job.id));
  expect(finished!.status).toBe("cancelled");
  expect(finished!.attempts).toBe(0);
});

test("a restarted text job recovers a saved reply after its image job took over", async () => {
  const id = await chat();
  const { reply } = await send(id, { text: "A saved answer with an image", generateImage: true });
  expect((await settled(client, id)).images).toHaveLength(1);
  await h.deps.db
    .update(generationJobs)
    .set({ status: "processing", updatedAt: new Date(Date.now() - 11 * 60_000) })
    .where(eq(generationJobs.id, reply.options.jobId));
  const original = h.workerDeps.resolver.text;
  let called = false;
  h.workerDeps.resolver.text = async () => {
    called = true;
    throw new Error("The saved text must be reused");
  };
  try {
    await runGenerationJob(
      h.workerDeps,
      {
        data: { jobId: reply.options.jobId },
        opts: { attempts: 1 },
        attemptsMade: 0,
        queueName: "text-ai",
      } as unknown as Job,
      (job) => expertReply(h.workerDeps, job),
    );
    const [job] = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.id, reply.options.jobId));
    expect(job!.status).toBe("completed");
    expect(called).toBe(false);
  } finally {
    h.workerDeps.resolver.text = original;
  }
});

test("another project member sees spending but cannot read private expert job input or results", async () => {
  const peer = h.client();
  await peer.post(
    "/api/auth/register",
    { username: "queuepeer", email: "queuepeer@example.com", password: "queue-peer-pass-123" },
    201,
  );
  const { project } = await client.post<{ project: { id: string } }>("/api/projects", { title: "Shared project" }, 201);
  await client.post(`/api/projects/${project.id}/invites`, { identifier: "queuepeer", role: "editor" }, 201);
  const invitation = (await peer.get<{ invites: { id: string }[] }>("/api/invites")).invites[0]!;
  await peer.post(`/api/invites/${invitation.id}/accept`, {}, 200);
  const { chat: conversation } = await client.post<{ chat: { id: string } }>(
    "/api/expert-chats",
    { expert: "title-doctor", projectId: project.id },
    201,
  );
  const { reply } = await send(conversation.id, { text: "A private creative note", generateImage: true });
  await settled(client, conversation.id);
  const jobs = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.targetId, reply.id));
  for (const job of jobs) await peer.get(`/api/generations/${job.id}`, 404);
  const list = await peer.get<{ jobs: { kind: string; parameters: unknown; result: unknown; input?: unknown }[] }>(
    `/api/projects/${project.id}/generations`,
  );
  expect(list.jobs).toHaveLength(2);
  for (const job of list.jobs) {
    expect(job.parameters).toEqual({});
    expect(job.result).toBeNull();
    expect(job.input).toBeUndefined();
  }
});

test("an image that could not be queued keeps the text, hides internal errors, and is retried alone", async () => {
  const original = h.workerDeps.resolver.image.bind(h.workerDeps.resolver);
  h.workerDeps.resolver.image = async () => {
    throw new Error('relation "secret_internal_table" does not exist');
  };
  let id = "";
  let first: Message;
  try {
    id = await chat();
    await send(id, { text: "Draw the castle", generateImage: true });
    first = await settled(client, id);
  } finally {
    h.workerDeps.resolver.image = original;
  }
  const failed = first as Message & { options: { imageError?: string } };
  expect(failed.status).toBe("done");
  expect(failed.content).toContain("Draw the castle");
  expect(failed.options.imageError).toBe("The image could not be queued. Retry it.");
  // The job panel's generic retry would make a job the message refuses; the chat retries it instead.
  await client.post(`/api/generations/${failed.options.jobId}/retry`, {}, 409);
  await client.post(`/api/expert-chats/${id}/retry`, { imageOnly: true }, 202);
  const drawn = await settled(client, id);
  expect(drawn.images).toHaveLength(1);
  expect(drawn.content).toBe(failed.content);
  const jobs = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.targetId, failed.id));
  expect(jobs.filter((j) => j.kind === "expert_reply")).toHaveLength(1);
  expect(jobs.filter((j) => j.kind === "expert_image")).toHaveLength(1);
  // A reply that has its image cannot draw it "again" this way.
  await client.post(`/api/expert-chats/${id}/retry`, { imageOnly: true }, 400);
});

test("the owner's over-budget confirmation is carried from the reply job to its image job", async () => {
  const { project } = await client.post<{ project: { id: string } }>("/api/projects", { title: "Over budget" }, 201);
  const id = (
    await client.post<{ chat: { id: string } }>(
      "/api/expert-chats",
      { expert: "title-doctor", projectId: project.id },
      201,
    )
  ).chat.id;
  const res = await client.raw(
    "POST",
    `/api/expert-chats/${id}/messages`,
    { text: "Draw the cover", generateImage: true },
    { "x-allow-over-budget": "1" },
  );
  expect(res.status).toBe(202);
  const { reply } = (await res.json()) as { reply: Message };
  await settled(client, id);
  const jobs = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.targetId, reply.id));
  expect(jobs.find((j) => j.kind === "expert_reply")!.parameters.allowOverBudget).toBe(true);
  expect(jobs.find((j) => j.kind === "expert_image")!.parameters.allowOverBudget).toBe(true);
});
