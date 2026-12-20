import { StructuredOutputError, type TextCallRecord } from "@openmanga/ai-text";
import {
  and,
  asc,
  eq,
  generationJobs,
  generationOutputs,
  panels,
  projectMembers,
  projects,
  sql,
  users,
} from "@openmanga/db";
import { ProviderError, policyCategories } from "@openmanga/domain";
import { DelayedError, type Job, UnrecoverableError } from "@openmanga/queue";
import {
  BudgetReservationError,
  instanceBudget,
  instanceBudgetReason,
  isFreeJob,
  projectBudget,
  recordError,
  renewGenerationBudget,
  SnapshotError,
} from "@openmanga/services";
import type { WorkerDeps } from "../context.ts";
import {
  answersBeforeFailure,
  formatPrompt,
  isManual,
  lastAskedPrompt,
  MANUAL_PROVIDER,
  manualAnswers,
  ParkedForManualInput,
  promptAttachments,
} from "./manual-provider.ts";

/**
 * Jobs that draw a panel's art move its status (queued, generating, ready, failed). A check, a description or anything
 * else aimed at the panel leaves it alone: it would otherwise show "generating" for good once the check finished.
 */
const drawsPanel = <J extends { targetType: string | null; targetId: string | null; kind: string }>(
  job: J,
): job is J & { targetId: string } =>
  job.targetType === "panel" && Boolean(job.targetId) && (job.kind === "panel_generation" || job.kind === "panel_edit");

export type GenerationJob = typeof generationJobs.$inferSelect;
/** A job of a project: every kind except an expert extraction from a chat about no project. */
export type ProjectJob = GenerationJob & { projectId: string };

export class JobCancelledError extends Error {}

/**
 * How quiet a `processing` row has to be before another runner may take it over. Tied to the queue's lock
 * duration (`apps/worker/src/main.ts`), which is the soonest BullMQ will redeliver a job whose runner died.
 */
const RECLAIM_AFTER_MS = 10 * 60_000;

/** Final/visible failure message: never a stack trace. */
export function userFacingError(e: unknown): { code: string; message: string } {
  if (e instanceof ProviderError)
    return { code: e.code, message: `${e.userMessage}${e.requestId ? ` (request ${e.requestId})` : ""}` };
  if (e instanceof JobCancelledError) return { code: "cancelled", message: "Cancelled" };
  if (e instanceof SnapshotError) return { code: "invalid_input", message: e.message };
  if (e instanceof Error && e.name === "InputError") return { code: "invalid_input", message: e.message };
  return { code: "internal", message: "Unexpected processing error. The details were logged for administrators." };
}

export class InputError extends Error {
  override name = "InputError";
}

/**
 * The job as one of a project, for the handlers that only ever run inside one. The same object, not a copy: the
 * runner reads back what a handler records on it (the prompt a manual run last asked).
 */
export function inProject(job: GenerationJob): ProjectJob {
  if (!job.projectId) throw new InputError(`A ${job.kind} job needs a project`);
  return job as ProjectJob;
}

export async function recordTextCalls(deps: WorkerDeps, job: GenerationJob, calls: TextCallRecord[]) {
  for (const call of calls) {
    await deps.usage.record({
      provider: call.provider,
      model: call.model,
      operation: job.kind,
      requestId: call.requestId,
      projectId: job.projectId,
      generationJobId: job.id,
      userId: job.userId,
      textInputTokens: call.inputTokens,
      textOutputTokens: call.outputTokens,
      cachedInputTokens: call.cachedTokens,
      rawUsage: call.rawUsage,
      latencyMs: call.latencyMs,
      success: call.success,
      metadata: { purpose: call.purpose, templateName: job.templateName, templateVersion: job.templateVersion },
    });
  }
}

export async function isCancelRequested(deps: WorkerDeps, jobId: string) {
  const [row] = await deps.db
    .select({ status: generationJobs.status })
    .from(generationJobs)
    .where(eq(generationJobs.id, jobId));
  return row?.status === "cancel_requested" || row?.status === "cancelled";
}

/**
 * Shared lifecycle for generation jobs: idempotent start, attempts, cancellation, retry classification,
 * failure recording and SSE broadcasts. Handlers only implement the work.
 */
export async function runGenerationJob(
  deps: WorkerDeps,
  bullJob: Job,
  handler: (job: GenerationJob) => Promise<Record<string, unknown>>,
  token?: string,
) {
  const jobId = String(bullJob.data.jobId);
  const log = deps.logger.child({ jobId, queue: bullJob.queueName });
  const [job] = await deps.db.select().from(generationJobs).where(eq(generationJobs.id, jobId));
  if (!job) {
    log.warn("generation job row missing; dropping");
    return;
  }
  if (job.status === "completed") return job.result;
  if (job.status === "cancelled" || job.status === "paused") return;
  // Parked in a provider batch that is already paid for. Only the batch poller may resurrect it: running the
  // handler here would buy the same panel a second time and the poller would then discard the batched one.
  if (job.status === "submitted") {
    log.info("job is waiting in a provider batch; not running it");
    return;
  }
  if (job.status === "cancel_requested") {
    await finishCancelled(deps, job);
    return;
  }
  // Redelivery of a job that was already running: the process died between the provider call and the completion
  // write (an OOM kill, a deploy, a stalled-job reclaim). If an output row exists the image was produced and paid
  // for, so re-running the handler would buy it a second time — finish from what is already stored instead.
  if (job.status === "processing") {
    const [produced] = await deps.db
      .select()
      .from(generationOutputs)
      .where(eq(generationOutputs.jobId, jobId))
      .orderBy(asc(generationOutputs.outputIndex))
      .limit(1);
    if (produced) {
      const [done] = await deps.db
        .update(generationJobs)
        .set({
          status: "completed",
          finishedAt: new Date(),
          result: { assetId: produced.assetId, recoveredAfterRestart: true, activated: produced.activated },
          failureCode: null,
          failureReason: null,
        })
        .where(eq(generationJobs.id, jobId))
        .returning();
      await publishJob(deps, done!);
      log.warn("recovered a job that had already produced its output", {
        kind: job.kind,
        assetId: produced.assetId,
        // Not activated means the crash landed between storing the asset and attaching it: the version is in the
        // panel's history for the user to activate, and nothing was charged twice.
        activated: produced.activated,
      });
      return done!.result;
    }
    // Nothing to recover from, so this would re-run the work. Only take the job over once its previous runner
    // cannot still be alive: BullMQ renews a running job's lock and redelivers only after it expires (ten minutes
    // on the shortest queue here), so a row written moments ago belongs to a runner that is still working. A
    // second arrival that fast is a duplicate delivery, not a recovery, and running it buys the same work twice.
    const quietMs = Date.now() - (job.updatedAt ?? job.startedAt ?? new Date(0)).getTime();
    if (quietMs < RECLAIM_AFTER_MS) {
      log.info("job is already running elsewhere; not running it twice", { kind: job.kind, quietMs });
      return;
    }
  }

  if (await noLongerAllowed(deps, job)) {
    log.info("job's requester was disabled or lost access, or its project was trashed; cancelling it", {
      kind: job.kind,
    });
    await finishCancelled(deps, job);
    return;
  }
  if (await pausedByBudget(deps, job)) return;
  if (token && (await overFairShare(deps, job, bullJob.queueName))) {
    // Back in line for a moment: it runs once a slot is free that nobody else is waiting for.
    await bullJob.moveToDelayed(Date.now() + FAIR_SHARE_RETRY_MS, token);
    throw new DelayedError();
  }

  // Claim the job, rather than simply announcing that we are running it. Everything above this line was read
  // from a row that any other runner could also have read: a batch poller republishing a parked job, a stalled-job
  // reclaim, a manual replay. Two readers both seeing "queued" used to mean two handlers, two provider calls and
  // two usage rows for one job. The compare-and-swap is on the exact (status, attempts) that were read, so only
  // the first writer proceeds and the loser leaves the work to whoever won.
  const [started] = await deps.db
    .update(generationJobs)
    .set({
      status: "processing",
      startedAt: job.startedAt ?? new Date(),
      attempts: sql`${generationJobs.attempts} + 1`,
    })
    .where(
      and(
        eq(generationJobs.id, jobId),
        eq(generationJobs.status, job.status),
        eq(generationJobs.attempts, job.attempts),
      ),
    )
    .returning();
  if (!started) {
    // Cancellation can land between the read above and this claim. No runner took it if the attempt count is
    // unchanged: finish that cancellation instead of leaving a cancel_requested row on a completed queue job.
    // A higher count belongs to another runner, which must finish its own in-flight cancellation.
    const [current] = await deps.db.select().from(generationJobs).where(eq(generationJobs.id, jobId));
    if (current?.status === "cancel_requested" && current.attempts === job.attempts) {
      await finishCancelled(deps, current);
      return;
    }
    log.info("another runner claimed this job first; not running it twice", { kind: job.kind });
    return;
  }
  await publishJob(deps, started);
  if (drawsPanel(job)) {
    await deps.db.update(panels).set({ status: "generating" }).where(eq(panels.id, job.targetId));
    await deps.events.publish(job.projectId, {
      type: "panel.updated",
      panelId: job.targetId,
      pageId: String(job.input.pageId ?? ""),
      status: "generating",
    });
  }

  const t0 = performance.now();
  try {
    const result = await handler(started!);
    const [done] = await deps.db
      .update(generationJobs)
      .set({
        status: "completed",
        finishedAt: new Date(),
        result,
        latencyMs: Math.round(performance.now() - t0),
        failureCode: null,
        failureReason: null,
      })
      .where(eq(generationJobs.id, jobId))
      .returning();
    await publishJob(deps, done!);
    log.info("generation completed", {
      kind: job.kind,
      latencyMs: Math.round(performance.now() - t0),
      providerRequestId: done?.providerRequestId,
    });
    return result;
  } catch (e) {
    if (e instanceof JobCancelledError) {
      await finishCancelled(deps, started!);
      return;
    }
    // Not a failure: the handler built its prompt and there is no provider to send it to, so the job waits for a
    // person. Nothing was spent and nothing is retried — posting the answer requeues it to finish normally.
    if (e instanceof ParkedForManualInput) {
      const [parked] = await deps.db
        .update(generationJobs)
        .set({
          status: "awaiting_input",
          compiledPrompt: formatPrompt(e.messages),
          // Images the question comes with: a vision prompt pasted without its image would be answered blind.
          parameters: { ...started!.parameters, manualAttachments: promptAttachments(e.messages) },
          provider: MANUAL_PROVIDER,
          model: MANUAL_PROVIDER,
          failureCode: null,
          failureReason: null,
        })
        .where(eq(generationJobs.id, jobId))
        .returning();
      await publishJob(deps, parked!);
      log.info("job parked for a pasted answer", { kind: job.kind });
      return;
    }
    // A pasted answer that does not satisfy the schema is a typo, not a dead job: park it again with the
    // validation error attached and drop the bad answer, so the next paste is a fresh attempt rather than a
    // retry of the same text. Answers before the failing call passed in this very run and are kept; the failing
    // one and anything after it go. Nothing was spent, so there is no reason to fail the job.
    if (isManual(job) && e instanceof StructuredOutputError) {
      const [reparked] = await deps.db
        .update(generationJobs)
        .set({
          status: "awaiting_input",
          failureCode: "invalid_json",
          failureReason: e.message,
          // The question the rejected answer was for, so the prompt on screen is the one to answer again.
          ...(lastAskedPrompt(started!) ? { compiledPrompt: formatPrompt(lastAskedPrompt(started!)!) } : {}),
          parameters: {
            ...started!.parameters,
            manualAnswers: manualAnswers(started!).slice(0, answersBeforeFailure(started!)),
          },
        })
        .where(eq(generationJobs.id, jobId))
        .returning();
      await publishJob(deps, reparked!);
      log.info("pasted answer rejected; waiting for another", { kind: job.kind, error: e.message });
      return;
    }
    if (e instanceof StructuredOutputError) await recordTextCalls(deps, started!, e.calls).catch(() => {});
    // A provider that answered and charged for an unusable response (an HTTP 200 with no image) reports what it
    // billed on the error; without this the money is spent and invisible, and the retry spends it again.
    if (e instanceof ProviderError && e.usage)
      await deps.usage
        .record({
          provider: job.provider ?? e.provider,
          model: job.model ?? "unknown",
          operation: job.kind,
          projectId: job.projectId,
          generationJobId: job.id,
          userId: job.userId,
          requestId: e.requestId,
          ...e.usage,
          success: false,
          metadata: { failureCode: e.code, templateName: job.templateName, templateVersion: job.templateVersion },
        })
        .catch(() => {});
    const { code, message } = userFacingError(e);
    // Measured across 50 projects: every content_policy and invalid_json failure succeeded on a plain manual
    // retry (the filter is nondeterministic, and the repair path just needs another sample), so they use their
    // attempt budget instead of failing the job on the first try.
    const RETRY_ANYWAY: string[] = ["content_policy", "invalid_json", "invalid_response"];
    // ...except when the provider named what it objected to. `safety_violations=[self-harm]` is a verdict on the
    // prompt, not a sampling accident: it repeats identically on every attempt, so retrying only spends the
    // budget and the money three times over to arrive at the same refusal.
    const categories = code === "content_policy" ? policyCategories(e instanceof Error ? e.message : String(e)) : [];
    // A timeout was already retried by the provider client: running the job again would hold a slot for that many
    // more full timeouts.
    const retryable =
      code !== "timeout" &&
      ((e instanceof ProviderError && e.retryable) || (RETRY_ANYWAY.includes(code) && categories.length === 0));
    const attemptsLeft = bullJob.attemptsMade + 1 < (bullJob.opts.attempts ?? 1);
    const requestId = e instanceof ProviderError ? e.requestId : undefined;
    log.error("generation failed", {
      kind: job.kind,
      code,
      retryable,
      attemptsLeft,
      ...(categories.length ? { policyCategories: categories } : {}),
      error: e instanceof Error ? e.message : String(e),
      // What the socket said, kept out of the user-facing message (see classifyFetchError).
      ...(e instanceof ProviderError && e.code === "network" ? { network: e.opts.raw } : {}),
      providerRequestId: requestId,
    });
    if (retryable && attemptsLeft) {
      const [row] = await deps.db
        .update(generationJobs)
        .set({
          status: "queued",
          failureCode: code,
          failureReason: `${message} Retrying…`,
          // What the handler last stored (a clip's provider request it resumes), not what the job started with.
          providerRequestId: requestId ?? sql`${generationJobs.providerRequestId}`,
        })
        .where(eq(generationJobs.id, jobId))
        .returning();
      if (drawsPanel(job)) await deps.db.update(panels).set({ status: "queued" }).where(eq(panels.id, job.targetId));
      await publishJob(deps, row!);
      throw e;
    }
    const [row] = await deps.db
      .update(generationJobs)
      .set({
        status: "failed",
        finishedAt: new Date(),
        failureCode: code,
        failureReason: message,
        providerRequestId: requestId ?? sql`${generationJobs.providerRequestId}`,
        latencyMs: Math.round(performance.now() - t0),
      })
      .where(eq(generationJobs.id, jobId))
      .returning();
    if (drawsPanel(job)) {
      const [pn] = await deps.db.select().from(panels).where(eq(panels.id, job.targetId));
      if (pn) {
        await deps.db
          .update(panels)
          .set({ status: pn.activeArtworkAssetId ? "ready" : "failed" })
          .where(eq(panels.id, pn.id));
        await deps.events.publish(job.projectId, {
          type: "panel.updated",
          panelId: pn.id,
          pageId: pn.pageId,
          status: pn.activeArtworkAssetId ? "ready" : "failed",
        });
      }
    }
    await publishJob(deps, row!);
    // A rejected key or exhausted quota will fail every remaining job the same way: pause the batch and ask.
    if (job.batchId && (code === "auth" || code === "quota")) {
      const paused = await deps.jobs.pauseBatch(
        job.batchId,
        `provider ${code === "auth" ? "rejected the API key" : "quota or billing limit reached"}`,
      );
      if (paused) log.warn("batch paused after provider failure", { batchId: job.batchId, code, paused });
    }
    if (code === "internal")
      await recordError(deps.db, {
        source: "worker",
        code,
        message: e instanceof Error ? `${e.message}\n${e.stack ?? ""}` : String(e),
        jobId,
      });
    throw new UnrecoverableError(message);
  }
}

/**
 * The budget gate before a provider call: a paid job pauses (with its whole batch, if it has one) instead of running
 * once the server's monthly ceiling is reached, or its project's budget is, unless the person who started it
 * confirmed going over the project's; otherwise it renews its reservation for this attempt. Nobody confirms past the
 * server's ceiling. Returns true when it paused, false when the job is within budget and may go ahead, and null
 * when the job changed meanwhile, so it must not be submitted now.
 */
export async function pausedByBudget(deps: WorkerDeps, job: GenerationJob): Promise<boolean | null> {
  if (isFreeJob(deps.config, job)) return false;
  const server = await instanceBudget(deps.db, deps.config.INSTANCE_BUDGET_USD_MONTHLY);
  let reason = server.exceeded ? instanceBudgetReason(server) : null;
  let budget: Record<string, unknown> = server;
  // A job of no project (an expert extraction) has only the server's ceiling to answer to.
  if (!reason && job.projectId && !(job.parameters as { allowOverBudget?: boolean } | null)?.allowOverBudget) {
    const project = await projectBudget(deps.db, job.projectId);
    if (project.exceeded)
      reason = `project budget of $${project.limitUsd!.toFixed(2)} reached ($${project.spentUsd.toFixed(2)} spent)`;
    budget = project;
  }
  if (!reason) {
    // Each attempt holds its own allowance: a retry reserves the next call on top of what earlier attempts spent.
    try {
      await deps.db.transaction((tx) => renewGenerationBudget(tx, deps.config, job));
      return false;
    } catch (e) {
      if (!(e instanceof BudgetReservationError)) throw e;
      reason = e.message;
      budget = { details: e.details };
    }
  }
  const [paused] = await deps.db
    .update(generationJobs)
    .set({ status: "paused", failureReason: `Paused: ${reason}` })
    // Only from the status that was read: a cancellation that landed meanwhile wins.
    .where(and(eq(generationJobs.id, job.id), eq(generationJobs.status, job.status)))
    .returning();
  // The row changed under us: null, not false, so no caller reads it as "the budget is fine". The runner falls
  // through to its claim, which fails on the same status check and finishes a cancel_requested job; the batch sweep
  // skips the batch this round.
  if (!paused) return null;
  await publishJob(deps, paused);
  if (job.batchId) await deps.jobs.pauseBatch(job.batchId, reason);
  deps.logger.warn("job paused by budget", { batchId: job.batchId, jobId: job.id, ...budget });
  return true;
}

const FAIR_SHARE_RETRY_MS = 10_000;

/**
 * The text and image queues are shared by everyone on the instance with a few slots each, and a provider (a custom
 * endpoint above all) may take its full timeout to answer. One user may fill every slot but the last while someone
 * else's job waits, so no single account can hold the whole pool.
 */
async function overFairShare(deps: WorkerDeps, job: GenerationJob, queue: string) {
  const slots =
    queue === "text-ai"
      ? deps.config.TEXT_WORKER_CONCURRENCY
      : queue === "image-generation"
        ? deps.config.IMAGE_WORKER_CONCURRENCY
        : 0;
  if (slots < 2 || !job.userId) return false;
  const [r] = await deps.db.execute<{ mine: number; others: number }>(sql`
    select
      (select count(*)::int from generation_jobs where queue = ${queue} and status = 'processing'
        and user_id = ${job.userId}) as mine,
      (select count(*)::int from generation_jobs where queue = ${queue} and status = 'queued'
        and user_id is distinct from ${job.userId}) as others`);
  return (r?.mine ?? 0) >= slots - 1 && (r?.others ?? 0) > 0;
}

/**
 * Jobs are authorized when queued and still have to be when they run: a disabled account acts nowhere, a trashed
 * project is frozen, and someone removed from it (or made a viewer) no longer acts in it, however long their job
 * waited.
 */
async function noLongerAllowed(deps: WorkerDeps, job: GenerationJob) {
  if (job.userId) {
    const [account] = await deps.db.select({ status: users.status }).from(users).where(eq(users.id, job.userId));
    if (account?.status !== "active") return true;
  }
  if (!job.projectId) return false;
  const [p] = await deps.db
    .select({ deletedAt: projects.deletedAt, ownerUserId: projects.ownerUserId })
    .from(projects)
    .where(eq(projects.id, job.projectId));
  if (!p || p.deletedAt) return true;
  if (!job.userId || job.userId === p.ownerUserId) return false;
  const [m] = await deps.db
    .select({ role: projectMembers.role })
    .from(projectMembers)
    .where(and(eq(projectMembers.projectId, job.projectId), eq(projectMembers.userId, job.userId)));
  return !m || m.role === "viewer";
}

async function finishCancelled(deps: WorkerDeps, job: GenerationJob) {
  const [row] = await deps.db
    .update(generationJobs)
    .set({ status: "cancelled", finishedAt: new Date() })
    .where(eq(generationJobs.id, job.id))
    .returning();
  if (drawsPanel(job)) {
    const [pn] = await deps.db.select().from(panels).where(eq(panels.id, job.targetId));
    if (pn && (pn.status === "generating" || pn.status === "queued")) {
      await deps.db
        .update(panels)
        .set({ status: pn.activeArtworkAssetId ? "ready" : "planned" })
        .where(eq(panels.id, pn.id));
      await deps.events.publish(job.projectId, {
        type: "panel.updated",
        panelId: pn.id,
        pageId: pn.pageId,
        status: pn.activeArtworkAssetId ? "ready" : "planned",
      });
    }
  }
  await publishJob(deps, row!);
}

export async function publishJob(deps: WorkerDeps, j: GenerationJob | undefined) {
  // The row can be gone by the time we publish: a deleted description, a project removed mid-run. Every caller
  // reaches here through an `update(...).returning()` that then yields nothing, so guard once, here.
  if (!j) return;
  await deps.events.publish(j.projectId, {
    type: "job.updated",
    jobId: j.id,
    kind: j.kind,
    status: j.status,
    targetType: j.targetType,
    targetId: j.targetId,
    batchId: j.batchId,
    failureReason: j.failureReason,
    // A plan that declined to replace existing pages completes without applying anything; without this the
    // client sees a plain "completed" and cannot tell the difference from a plan that took effect.
    applied: (j.result as { applied?: boolean } | null)?.applied ?? null,
  });
}
