import { afterAll, afterEach, beforeAll, expect, test } from "bun:test";
import { eq, generationJobs, outbox, productionRuns, providerRateSnapshots } from "@openmanga/db";
import type { Job } from "@openmanga/queue";
import {
  BudgetReservationError,
  instanceBudget,
  JobService,
  projectBudget,
  renewGenerationBudget,
  withBudgetAuthorization,
} from "@openmanga/services";
import { advanceRun } from "../../apps/api/src/lib/production.ts";
import { pausedByBudget, runGenerationJob } from "../../apps/worker/src/lib/runner.ts";
import { startHarness, type TestClient } from "./harness.ts";

let h: Awaited<ReturnType<typeof startHarness>>;
let client: TestClient;
let userId: string;

beforeAll(async () => {
  h = await startHarness();
  client = h.client();
  await client.post(
    "/api/auth/register",
    { username: "reserve", email: "reserve@example.com", password: "reserve-pass-123" },
    201,
  );
  userId = (await client.get<{ user: { id: string } }>("/api/auth/me")).user.id;
  await h.deps.db.insert(providerRateSnapshots).values([
    {
      provider: "openai",
      model: "reservation-test",
      effectiveFrom: new Date("2020-01-01"),
      imageUnitRate: "1",
      cachedInputRate: "1",
    },
    {
      provider: "openai",
      model: "reservation-test:batch",
      effectiveFrom: new Date("2020-01-01"),
      imageUnitRate: "0.5",
    },
  ]);
});
afterEach(async () => {
  await h.deps.db
    .update(generationJobs)
    .set({ status: "cancelled" })
    .where(eq(generationJobs.targetType, "budget_fixture"));
});
afterAll(() => h?.stop());

async function project(budgetUsd: number | null = 1.5) {
  const { project: p } = await client.post<{ project: { id: string } }>(
    "/api/projects",
    { title: "Reserved spend" },
    201,
  );
  await client.patch(`/api/projects/${p.id}`, { settings: { budgetUsd } });
  return p.id;
}
function service(limit?: number) {
  return new JobService(h.deps.db, {
    config: { ...h.config, AI_MOCK_MODE: false, INSTANCE_BUDGET_USD_MONTHLY: limit },
  });
}
function create(
  s: JobService,
  projectId: string,
  parameters: Record<string, unknown> = {},
  model = "reservation-test",
) {
  return h.deps.db.transaction((tx) =>
    s.createGenerationJob(
      tx,
      {
        projectId,
        userId,
        kind: "panel_generation",
        priority: 1,
        targetType: "budget_fixture",
        provider: "openai",
        model,
        parameters,
      },
      { enqueue: false },
    ),
  );
}

test("concurrent requests reserve atomically; the losing request leaves no job or outbox", async () => {
  const id = await project();
  const results = await Promise.allSettled([create(service(), id), create(service(), id)]);
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const failure = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  expect(failure.reason).toBeInstanceOf(BudgetReservationError);
  expect(failure.reason.code).toBe("budget_exceeded");
  const rows = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.projectId, id));
  expect(rows).toHaveLength(1);
  expect(rows[0]!.estimatedCostUsd).toBe("1.00000000");
  expect(await projectBudget(h.deps.db, id)).toMatchObject({ spentUsd: 0, reservedUsd: 1, remainingUsd: 0.5 });
  expect(await h.deps.db.select().from(outbox).where(eq(outbox.jobId, rows[0]!.id))).toHaveLength(0);
});

test("the server reservation is shared across projects and cannot be bypassed by an owner", async () => {
  const ids = await Promise.all([project(null), project(null)]);
  const base = await instanceBudget(h.deps.db, undefined);
  const limit = base.spentUsd + 1.5;
  const s = service(limit);
  const results = await Promise.allSettled(ids.map((id) => create(s, id, { allowOverBudget: true })));
  expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const failure = results.find((r) => r.status === "rejected") as PromiseRejectedResult;
  expect(failure.reason.code).toBe("instance_budget_exceeded");
  expect((await instanceBudget(h.deps.db, limit)).reservedUsd).toBe(1);
});

test("settled usage replaces the reservation without being counted twice", async () => {
  const id = await project();
  const job = await create(service(), id);
  h.deps.usage.invalidate();
  await h.deps.usage.record({
    provider: "openai",
    model: "reservation-test",
    operation: "test",
    projectId: id,
    generationJobId: job.id,
    textInputTokens: 400_000,
    cachedInputTokens: 400_000,
  });
  expect(await projectBudget(h.deps.db, id)).toMatchObject({ spentUsd: 0.4, reservedUsd: 0.6, remainingUsd: 0.5 });
  await h.deps.db.update(generationJobs).set({ status: "completed" }).where(eq(generationJobs.id, job.id));
  expect(await projectBudget(h.deps.db, id)).toMatchObject({ spentUsd: 0.4, reservedUsd: 0, remainingUsd: 1.1 });
});

test("cancellation keeps in-flight spend held until the job stops, and final states release it", async () => {
  const id = await project();
  for (const status of ["failed", "cancelled", "paused"] as const) {
    const job = await create(service(), id);
    await h.deps.db.update(generationJobs).set({ status: "cancel_requested" }).where(eq(generationJobs.id, job.id));
    expect((await projectBudget(h.deps.db, id)).reservedUsd).toBe(1);
    await h.deps.db.update(generationJobs).set({ status }).where(eq(generationJobs.id, job.id));
    expect((await projectBudget(h.deps.db, id)).reservedUsd).toBe(0);
  }
});

test("a retry reserves the next attempt in addition to the money already spent", async () => {
  const id = await project(1.3);
  const job = await create(service(), id);
  h.deps.usage.invalidate();
  await h.deps.usage.record({
    provider: "openai",
    model: "reservation-test",
    operation: "test",
    projectId: id,
    generationJobId: job.id,
    textInputTokens: 400_000,
    cachedInputTokens: 400_000,
  });
  await expect(
    h.deps.db.transaction((tx) => renewGenerationBudget(tx, { ...h.config, AI_MOCK_MODE: false }, job)),
  ).rejects.toBeInstanceOf(BudgetReservationError);
  expect((await projectBudget(h.deps.db, id)).reservedUsd).toBeCloseTo(0.6);
});

test("a single queued job pauses before its provider call when the cap is reduced", async () => {
  const id = await project();
  const job = await create(service(), id);
  await client.patch(`/api/projects/${id}`, { settings: { budgetUsd: 0.5 } });
  let called = false;
  const bull = {
    data: { jobId: job.id },
    opts: { attempts: 1 },
    attemptsMade: 0,
    queueName: "image-generation",
  } as unknown as Job;
  await runGenerationJob({ ...h.workerDeps, config: { ...h.config, AI_MOCK_MODE: false } }, bull, async () => {
    called = true;
    return {};
  });
  expect(called).toBe(false);
  const [paused] = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.id, job.id));
  expect(paused!.status).toBe("paused");
  expect((await projectBudget(h.deps.db, id)).reservedUsd).toBe(0);
  // Retrying it closes the original, so resuming its batch cannot run it beside the retry.
  await client.patch(`/api/projects/${id}`, { settings: { budgetUsd: 5 } });
  const retry = await service().retryGeneration(job.id, userId);
  expect(retry).not.toBeNull();
  const [original] = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.id, job.id));
  expect(original!.status).toBe("cancelled");
});

test("a cancellation during the budget check is not overwritten by the pause", async () => {
  // A queued job is cancelled outright; one the worker already holds is asked to cancel and must still finish.
  for (const requested of ["cancelled", "cancel_requested"] as const) {
    const id = await project();
    const job = await create(service(), id);
    await client.patch(`/api/projects/${id}`, { settings: { budgetUsd: 0.5 } });
    // The user cancels while the worker renews the reservation, after it read the job as queued.
    const db = new Proxy(h.workerDeps.db, {
      get(target, key) {
        if (key === "transaction")
          return async (work: Parameters<typeof target.transaction>[0]) => {
            try {
              return await target.transaction(work);
            } finally {
              await target.update(generationJobs).set({ status: requested }).where(eq(generationJobs.id, job.id));
            }
          };
        const value = Reflect.get(target, key);
        return typeof value === "function" ? value.bind(target) : value;
      },
    });
    let called = false;
    const bull = {
      data: { jobId: job.id },
      opts: { attempts: 1 },
      attemptsMade: 0,
      queueName: "image-generation",
    } as unknown as Job;
    await runGenerationJob({ ...h.workerDeps, db, config: { ...h.config, AI_MOCK_MODE: false } }, bull, async () => {
      called = true;
      return {};
    });
    expect(called).toBe(false);
    const [row] = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.id, job.id));
    expect(row!.status).toBe("cancelled");
  }
});

test("a job that changes during the budget check is not reported as within budget", async () => {
  // The batch sweep submits a paid provider batch on false, so a race must not look like a pass.
  const id = await project();
  const job = await create(service(), id);
  await client.patch(`/api/projects/${id}`, { settings: { budgetUsd: 0.5 } });
  const db = new Proxy(h.workerDeps.db, {
    get(target, key) {
      if (key === "transaction")
        return async (work: Parameters<typeof target.transaction>[0]) => {
          try {
            return await target.transaction(work);
          } finally {
            await target
              .update(generationJobs)
              .set({ status: "cancel_requested" })
              .where(eq(generationJobs.id, job.id));
          }
        };
      const value = Reflect.get(target, key);
      return typeof value === "function" ? value.bind(target) : value;
    },
  });
  const deps = { ...h.workerDeps, db, config: { ...h.config, AI_MOCK_MODE: false } };
  expect(await pausedByBudget(deps, job)).toBeNull();
});

test("a free job with no provider still runs once the cap is reached", async () => {
  const id = await project(0.5);
  h.deps.usage.invalidate();
  await h.deps.usage.record({
    provider: "openai",
    model: "reservation-test",
    operation: "test",
    projectId: id,
    textInputTokens: 1_000_000,
    cachedInputTokens: 1_000_000,
  });
  expect((await projectBudget(h.deps.db, id)).exceeded).toBe(true);
  const job = await h.deps.db.transaction((tx) =>
    service().createGenerationJob(
      tx,
      { projectId: id, userId, kind: "duplicate_scan", priority: 1, targetType: "budget_fixture" },
      { enqueue: false },
    ),
  );
  let called = false;
  const bull = {
    data: { jobId: job.id },
    opts: { attempts: 1 },
    attemptsMade: 0,
    queueName: "image-generation",
  } as unknown as Job;
  await runGenerationJob({ ...h.workerDeps, config: { ...h.config, AI_MOCK_MODE: false } }, bull, async () => {
    called = true;
    return {};
  });
  expect(called).toBe(true);
});

test("a retry by someone else does not inherit the requester's over-budget confirmation", async () => {
  const id = await project(0.5);
  const job = await withBudgetAuthorization(userId, true, () => create(service(), id));
  expect(job.parameters.allowOverBudget).toBe(true);
  await h.deps.db.update(generationJobs).set({ status: "failed" }).where(eq(generationJobs.id, job.id));
  const other = crypto.randomUUID();
  await expect(service().retryGeneration(job.id, other)).rejects.toMatchObject({ code: "budget_exceeded" });
});

test("a production run waiting on a budget-paused job pauses, and continuing re-queues the same job", async () => {
  const id = await project();
  const job = await create(service(), id);
  await h.deps.db
    .update(generationJobs)
    .set({ status: "paused", failureReason: "Paused: project budget reached" })
    .where(eq(generationJobs.id, job.id));
  const [run] = await h.deps.db
    .insert(productionRuns)
    .values({
      projectId: id,
      userId,
      steps: [{ key: "art", status: "running", jobIds: [job.id] }],
      options: { reviewGates: false, preparePrompts: false, render: false, youtube: false },
    })
    .returning();
  await advanceRun(h.deps, run!.id);
  const [stopped] = await h.deps.db.select().from(productionRuns).where(eq(productionRuns.id, run!.id));
  expect(stopped).toMatchObject({ status: "paused", reason: "Paused: project budget reached" });
  await client.post(`/api/production-runs/${run!.id}/continue`, {});
  // Re-queued, and possibly picked up already: the harness's worker is running.
  const jobs = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.projectId, id));
  expect(jobs.map((j) => j.id)).toEqual([job.id]);
  expect(jobs[0]!.status).not.toBe("paused");
  await h.deps.db.update(productionRuns).set({ status: "cancelled" }).where(eq(productionRuns.id, run!.id));
});

test("unpriced paid models are refused under a cap and the transaction rolls back", async () => {
  const id = await project();
  await expect(create(service(), id, {}, "unpriced-model")).rejects.toMatchObject({
    status: 422,
    code: "budget_price_required",
  });
  expect(await h.deps.db.select().from(generationJobs).where(eq(generationJobs.projectId, id))).toHaveLength(0);
});

test("a provider batch uses its own half-price rate exactly once", async () => {
  const id = await project(0.5);
  await create(service(), id, { batchMode: true });
  expect(await projectBudget(h.deps.db, id)).toMatchObject({ reservedUsd: 0.5, remainingUsd: 0 });
});

test("an owner's explicit confirmation is carried to the job without leaking to another request", async () => {
  const id = await project(0.5);
  const job = await withBudgetAuthorization(userId, true, () => create(service(), id));
  expect(job.parameters.allowOverBudget).toBe(true);
  await expect(create(service(), id)).rejects.toMatchObject({ code: "budget_exceeded" });
  const other = await project(0.5);
  await expect(
    withBudgetAuthorization(crypto.randomUUID(), true, () => create(service(), other)),
  ).rejects.toMatchObject({ code: "budget_exceeded" });
});

test("video allowances include both seconds and a fixed charge for every part", async () => {
  await h.deps.db.insert(providerRateSnapshots).values({
    provider: "fal",
    model: "reservation-video@720p",
    effectiveFrom: new Date("2020-01-01"),
    videoSecondRate: "2",
    imageUnitRate: "1",
  });
  const id = await project(21);
  const s = service();
  const video = () =>
    h.deps.db.transaction((tx) =>
      s.createGenerationJob(
        tx,
        {
          projectId: id,
          userId,
          kind: "panel_clip",
          priority: 1,
          targetType: "budget_fixture",
          provider: "fal",
          model: "reservation-video",
          input: { seconds: 5, partCount: 2, resolution: "720p", audio: false },
        },
        { enqueue: false },
      ),
    );
  await expect(video()).rejects.toMatchObject({ code: "budget_exceeded" });
  await client.patch(`/api/projects/${id}`, { settings: { budgetUsd: 22 } });
  expect((await video()).estimatedCostUsd).toBe("22.00000000");
});
