import { afterAll, beforeAll, expect, test } from "bun:test";
import { eq, generationJobs, users } from "@openmanga/db";
import type { Job } from "@openmanga/queue";
import { runGenerationJob } from "../../apps/worker/src/lib/runner.ts";
import { startHarness, type TestClient } from "./harness.ts";

/** What the runner does with a job whose state changed after it was queued, before any provider is called. */

let h: Awaited<ReturnType<typeof startHarness>>;
let client: TestClient;
let userId = "";
let projectId = "";

beforeAll(async () => {
  h = await startHarness();
  client = h.client();
  await client.post(
    "/api/auth/register",
    { username: "claim", email: "claim@example.com", password: "claim-pass-12" },
    201,
  );
  userId = (await client.get<{ user: { id: string } }>("/api/auth/me")).user.id;
  projectId = (await client.post<{ project: { id: string } }>("/api/projects", { title: "Claims" }, 201)).project.id;
});
afterAll(() => h?.stop());

const queued = () =>
  h.deps.db.transaction((tx) =>
    h.deps.jobs.createGenerationJob(
      tx,
      { projectId, userId, kind: "story_analysis", priority: 1, provider: "mock", model: "mock" },
      { enqueue: false },
    ),
  );
const bull = (jobId: string) =>
  ({ data: { jobId }, opts: { attempts: 1 }, attemptsMade: 0, queueName: "text-ai" }) as unknown as Job;
const status = async (id: string) =>
  (await h.deps.db.select().from(generationJobs).where(eq(generationJobs.id, id)))[0]!.status;

test("a cancellation landing between the read and the claim finishes it without calling the provider", async () => {
  const job = await queued();
  let injected = false;
  // Cancel the job the moment the runner tries to claim it, as a request arriving in between would.
  const db = new Proxy(h.workerDeps.db, {
    get(target, key) {
      if (key === "update" && !injected) {
        injected = true;
        return (table: typeof generationJobs) => {
          const run = target
            .update(generationJobs)
            .set({ status: "cancel_requested" })
            .where(eq(generationJobs.id, job.id));
          return {
            set: (values: Record<string, unknown>) => ({
              where: (cond: Parameters<ReturnType<ReturnType<typeof target.update>["set"]>["where"]>[0]) => ({
                returning: async () => {
                  await run;
                  return target.update(table).set(values).where(cond).returning();
                },
              }),
            }),
          };
        };
      }
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  let called = false;
  await runGenerationJob({ ...h.workerDeps, db }, bull(job.id), async () => {
    called = true;
    return {};
  });
  expect(injected).toBe(true);
  expect(called).toBe(false);
  expect(await status(job.id)).toBe("cancelled");
});

test("a job whose requester's account was disabled is cancelled before it runs", async () => {
  const job = await queued();
  await h.deps.db.update(users).set({ status: "disabled" }).where(eq(users.id, userId));
  let called = false;
  try {
    await runGenerationJob(h.workerDeps, bull(job.id), async () => {
      called = true;
      return {};
    });
  } finally {
    await h.deps.db.update(users).set({ status: "active" }).where(eq(users.id, userId));
  }
  expect(called).toBe(false);
  expect(await status(job.id)).toBe("cancelled");
});
