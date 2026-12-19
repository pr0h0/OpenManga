import { readdir, rm, stat } from "node:fs/promises";
import { join } from "node:path";
import {
  and,
  assets,
  assetVariants,
  audioJobs,
  eq,
  exportJobs,
  exportsTable,
  generationJobs,
  inArray,
  isNull,
  lt,
  or,
  passwordResetTokens,
  projects,
  sessions,
  sql,
} from "@openmanga/db";
import { RETRYABLE } from "@openmanga/domain";
import type { QueueName } from "@openmanga/queue";
import {
  applyStoragePlan,
  exportQueuesFor,
  getStoragePolicy,
  KeyRing,
  pendingSummary,
  planStorage,
  projectRetention,
  recordAudit,
  rotateCredentials,
  setStoragePending,
  sweepRenderSections,
} from "@openmanga/services";
import type { WorkerDeps } from "../context.ts";

/**
 * The storage policy (Admin → Storage): an `auto` policy deletes what it selects; an `approve` one records it for the
 * administrator, and so does any policy whose size limit cannot be met by deleting expendable files. `approved`
 * deletes now, whatever the mode: an administrator approved it (the files are chosen again, not taken from the
 * summary, so nothing that came into use since is deleted).
 */
export async function enforceStoragePolicy(deps: WorkerDeps, approvedBy: string | null = null) {
  const policy = await getStoragePolicy(deps.db);
  let plan = await planStorage(deps.db, policy);
  let deleted = 0;
  if (plan?.files && (policy?.mode === "auto" || approvedBy)) {
    deleted = await applyStoragePlan(deps.db, deps.assets, plan);
    await recordAudit(deps.db, {
      userId: approvedBy,
      action: approvedBy ? "storage.policy_approved" : "storage.policy_auto",
      metadata: { files: deleted, bytes: plan.bytes, reasons: plan.reasons, byKind: plan.byKind },
    });
    deps.logger.info("storage policy applied", { files: deleted, bytes: plan.bytes, approvedBy });
    plan = await planStorage(deps.db, policy);
  }
  await setStoragePending(deps.db, plan && (plan.files || plan.overLimitBytes) ? pendingSummary(plan) : null);
  return deleted;
}

/** Each project's own storage policy (its owner's), applied by itself: ages per kind, then down to its cap. */
export async function enforceProjectPolicies(deps: WorkerDeps) {
  const rows = await deps.db
    .select({ id: projects.id, settings: projects.settings })
    .from(projects)
    .where(and(isNull(projects.deletedAt), sql`${projects.settings}->'storage'->>'enabled' = 'true'`));
  let deleted = 0;
  for (const p of rows) {
    const plan = await planStorage(deps.db, projectRetention(p.settings.storage), new Date(), p.id);
    if (!plan?.files) continue;
    const n = await applyStoragePlan(deps.db, deps.assets, plan);
    deleted += n;
    await recordAudit(deps.db, {
      userId: null,
      projectId: p.id,
      action: "project.storage_auto",
      metadata: { files: n, bytes: plan.bytes, reasons: plan.reasons, byKind: plan.byKind },
    });
  }
  return deleted;
}

/** Periodic cleanup. Only disposable data is removed; canonical assets and version history are kept. */
export async function runMaintenance(deps: WorkerDeps) {
  const now = new Date();
  const log = deps.logger.child({ task: "maintenance" });
  const result: Record<string, number> = {};

  result.expiredSessions = (
    await deps.db
      .delete(sessions)
      .where(or(lt(sessions.expiresAt, now), lt(sessions.revokedAt, new Date(now.getTime() - 7 * 86400_000))))
      .returning({ id: sessions.id })
  ).length;
  result.expiredResetTokens = (
    await deps.db
      .delete(passwordResetTokens)
      .where(
        or(
          lt(passwordResetTokens.expiresAt, new Date(now.getTime() - 86400_000)),
          sql`${passwordResetTokens.usedAt} is not null`,
        ),
      )
      .returning({ id: passwordResetTokens.id })
  ).length;

  // A panel left "generating" or "queued" with nothing drawing it (a panel check used to leave it so) goes back to
  // what its art says. Only after a quiet hour, so a job between its queue and its start is never caught.
  result.unstuckPanels = (
    await deps.db.execute(sql`
      update panels p set status = (case when p.active_artwork_asset_id is null then 'planned' else 'ready' end)::panel_status
      where p.status in ('generating', 'queued') and p.updated_at < now() - interval '1 hour'
        and not exists (select 1 from generation_jobs j where j.target_id = p.id
          and j.kind in ('panel_generation', 'panel_edit')
          and j.status in ('queued', 'submitted', 'processing', 'awaiting_input', 'cancel_requested', 'paused'))
      returning p.id`)
  ).length;

  // Prompt-reference derivatives are reproducible: drop ones unused for 30 days.
  const staleVariants = await deps.db
    .select()
    .from(assetVariants)
    .where(
      and(
        eq(assetVariants.variant, "prompt_ref"),
        lt(assetVariants.lastUsedAt, new Date(now.getTime() - 30 * 86400_000)),
      ),
    )
    .limit(1000);
  for (const v of staleVariants) await deps.assets.storage.delete(v.storageKey).catch(() => {});
  if (staleVariants.length)
    await deps.db.delete(assetVariants).where(
      inArray(
        assetVariants.id,
        staleVariants.map((v) => v.id),
      ),
    );
  result.promptDerivativesRemoved = staleVariants.length;

  // Reader-link page renders replace their own superseded copies when drawn again; a deleted page's are swept here.
  const orphanRenders = await deps.db
    .select()
    .from(assets)
    .where(
      and(
        eq(assets.type, "thumbnail"),
        sql`${assets.metadata} ? 'pageRender'`,
        sql`not exists (select 1 from pages pg where pg.id::text = ${assets.metadata}->'pageRender'->>'pageId')`,
      ),
    )
    .limit(500);
  for (const a of orphanRenders) await deps.assets.hardDelete(a);
  result.orphanPageRendersRemoved = orphanRenders.length;

  // Expired export files (the export job record stays for history).
  const expired = await deps.db
    .select({ e: exportsTable, a: assets })
    .from(exportsTable)
    .innerJoin(assets, eq(assets.id, exportsTable.assetId))
    .where(lt(exportsTable.expiresAt, now))
    .limit(500);
  for (const { a } of expired) await deps.assets.hardDelete(a);
  result.expiredExports = expired.length;
  // Cached video sections whose exports are gone: deleted, expired or superseded.
  result.renderSectionsRemoved = await sweepRenderSections(deps.db, deps.assets);

  // Trashed assets older than 30 days (never locked / never active artwork).
  const trashed = await deps.db
    .select()
    .from(assets)
    .where(
      and(
        lt(assets.deletedAt, new Date(now.getTime() - 30 * 86400_000)),
        sql`${assets.status} <> 'locked'`,
        sql`not exists (select 1 from panels p where p.active_artwork_asset_id = ${assets.id})`,
        // Kept for a snapshot until it is removed; listing them here would fill every batch with files it skips.
        sql`not exists (select 1 from snapshot_assets s where s.asset_id = ${assets.id})`,
      ),
    )
    .limit(500);
  for (const a of trashed) await deps.assets.hardDelete(a);
  result.trashedAssetsPurged = trashed.length;

  // Temp files older than 6h (failed/abandoned processing).
  result.tempEntriesRemoved = 0;
  try {
    for (const name of await readdir(deps.config.TEMP_ROOT)) {
      const p = join(deps.config.TEMP_ROOT, name);
      const s = await stat(p).catch(() => null);
      if (s && now.getTime() - s.mtimeMs > 6 * 3600_000) {
        await rm(p, { recursive: true, force: true });
        result.tempEntriesRemoved++;
      }
    }
  } catch {}

  /**
   * Upload folders keep a fresh mtime while anything is written into them, so the pass above never reaches their
   * files. An upload is orphaned when it is a day old and no live job points at it (a crash between write and job, or
   * a job cancelled before it ran). A queued import can wait behind long renders, hence the reference check.
   */
  const live = new Set<string>();
  for (const r of await deps.db
    .select({ id: exportJobs.id, p: sql<string | null>`${exportJobs.options}->>'uploadPath'` })
    .from(exportJobs)
    .where(inArray(exportJobs.status, ["queued", "processing"]))) {
    live.add(`x-${r.id}`);
    if (r.p) live.add(r.p);
  }
  for (const r of await deps.db
    .select({ p: sql<string | null>`${generationJobs.input}->>'uploadPath'` })
    .from(generationJobs)
    .where(
      and(
        inArray(generationJobs.status, ["queued", "processing"]),
        sql`${generationJobs.input}->>'uploadPath' is not null`,
      ),
    ))
    if (r.p) live.add(r.p);
  for (const sub of ["imports", "narration-imports"]) {
    const dir = join(deps.config.TEMP_ROOT, sub);
    for (const name of await readdir(dir).catch(() => [] as string[])) {
      const p = join(dir, name);
      if (live.has(p) || live.has(name)) continue;
      const s = await stat(p).catch(() => null);
      if (s && now.getTime() - s.mtimeMs > 24 * 3600_000) {
        await rm(p, { recursive: true, force: true });
        result.tempEntriesRemoved++;
      }
    }
  }

  /**
   * Jobs abandoned by a crashed worker become failed so the UI and retries work. Liveness decides that, not
   * elapsed time: a row is only stalled if nothing has written to it for STALLED_JOB_TIMEOUT_MINUTES *and* Redis
   * no longer reports the job as active. A 2h+ video export writes progress throughout, so it stays alive — the
   * old duration-only rule failed such an export at the two-hour mark while it was still rendering, and then the
   * phantom "failed" row left the single export slot occupied until someone restarted the worker by hand.
   */
  const quietSince = new Date(now.getTime() - deps.config.STALLED_JOB_TIMEOUT_MINUTES * 60_000);
  /**
   * Ids of quiet `processing` rows that no worker is still running. Generation jobs name their own queue; an export
   * can sit on more than one (see `exportQueuesFor`).
   */
  const abandoned = async (
    table: typeof generationJobs | typeof audioJobs | typeof exportJobs,
    queuesOf: (row: { id: string; queue: string | null; kind: string | null }) => QueueName[],
  ) => {
    const quiet = await deps.db
      .select({
        id: table.id,
        queue: "queue" in table ? table.queue : sql<string | null>`null`,
        kind: "kind" in table ? table.kind : sql<string | null>`null`,
      })
      .from(table)
      .where(and(eq(table.status, "processing"), lt(table.updatedAt, quietSince)))
      .limit(500);
    const ids: string[] = [];
    for (const row of quiet) {
      const queues = queuesOf(row);
      // A worker still holding the job is doing real work, however long it has been quiet.
      let active = false;
      for (const q of queues) active ||= (await deps.queue.state(q, row.id).catch(() => null)) === "active";
      if (active) continue;
      ids.push(row.id);
      // Drop a leftover queue entry so it cannot start later against a row we just failed.
      for (const q of queues) await deps.queue.removeWaiting(q, row.id).catch(() => false);
    }
    return ids;
  };

  const stuck = await abandoned(generationJobs, (r) => [(r.queue ?? "image-generation") as QueueName]);
  if (stuck.length)
    await deps.db
      .update(generationJobs)
      .set({
        status: "failed",
        failureCode: "stalled",
        failureReason: "The worker stopped while processing this job. Retry it.",
        finishedAt: now,
      })
      .where(inArray(generationJobs.id, stuck));
  result.stalledJobs = stuck.length;

  // A submitter that failed on a temporary provider error (an outage outlasting its own retries) is run once more
  // before its panels are failed: the provider is usually back by the next sweep, and failing 150 panels for a
  // 503 leaves the user to notice and retry each. Only a first submitter, so a lasting outage still ends. Unlimited:
  // a batch left out here would have its panels failed by the sweep below before it was ever retried.
  const resubmit = await deps.db.execute<{ id: string; user_id: string | null }>(sql`
    select s.id, s.user_id from generation_jobs s
    where s.kind in ('image_batch_submit', 'text_batch_submit') and s.status = 'failed'
      and s.retried_by_job_id is null and s.parameters->>'retryOf' is null
      and s.failure_code in (${sql.join(
        RETRYABLE.map((c) => sql`${c}`),
        sql`, `,
      )})
      and exists (
        select 1 from generation_jobs j
        where j.batch_id = s.batch_id and j.status = 'queued' and (j.parameters->>'batchMode')::boolean is true
          and j.kind not in ('image_batch_submit', 'text_batch_submit')
      )`);
  let resubmitted = 0;
  for (const s of resubmit) if (await deps.jobs.retryGeneration(s.id, s.user_id)) resubmitted++;
  if (resubmitted) await deps.jobs.kick();
  result.resubmittedBatches = resubmitted;

  // Panels whose batch submitter died. A batched panel is left `queued` on purpose — only the submitter hands it
  // to the provider — so if that job failed for good, nothing will ever move it and the batch reads as idle
  // rather than broken. The stalled sweep above cannot see them: they are `queued`, not `processing`.
  const stranded = await deps.db.execute<{ id: string }>(sql`
    select j.id from generation_jobs j
    join generation_jobs s
      on s.batch_id = j.batch_id and s.kind in ('image_batch_submit', 'text_batch_submit') and s.status = 'failed'
    where j.status = 'queued' and (j.parameters->>'batchMode')::boolean is true
      and j.kind not in ('image_batch_submit', 'text_batch_submit')
      and not exists (
        select 1 from generation_jobs r
        where r.batch_id = j.batch_id and r.kind in ('image_batch_submit', 'text_batch_submit')
          and r.status in ('queued', 'processing')
      )
    limit 2000`);
  const strandedIds = [...stranded].map((r) => r.id);
  if (strandedIds.length) {
    for (const id of strandedIds) await deps.queue.removeWaiting("image-generation", id).catch(() => false);
    await deps.db
      .update(generationJobs)
      .set({
        status: "failed",
        failureCode: "batch_submit_failed",
        failureReason: "The batch this panel was waiting in could not be submitted. Retry it.",
        finishedAt: now,
      })
      .where(inArray(generationJobs.id, strandedIds));
  }
  result.strandedBatchJobs = strandedIds.length;

  const stuckAudio = await abandoned(audioJobs, () => ["tts"]);
  if (stuckAudio.length)
    await deps.db
      .update(audioJobs)
      .set({
        status: "failed",
        failureCode: "stalled",
        failureReason: "Worker stopped during synthesis",
        finishedAt: now,
      })
      .where(inArray(audioJobs.id, stuckAudio));
  const stuckExports = await abandoned(exportJobs, (r) =>
    exportQueuesFor(r.kind as (typeof exportJobs.$inferSelect)["kind"]),
  );
  if (stuckExports.length)
    await deps.db
      .update(exportJobs)
      .set({ status: "failed", failureReason: "Worker stopped during export", finishedAt: now })
      .where(inArray(exportJobs.id, stuckExports));

  await deps.db.execute(
    sql`delete from outbox where status = 'published' and published_at < now() - interval '7 days'`,
  );
  result.storagePolicyDeleted = await enforceStoragePolicy(deps);
  result.projectPolicyDeleted = await enforceProjectPolicies(deps);
  const rot = await rotateCredentials(deps.db, new KeyRing(deps.config), { logger: log });
  result.credentialsRotated = rot.rotated;
  result.credentialRotationFailures = rot.failed;
  log.info("maintenance complete", result);
  return result;
}
