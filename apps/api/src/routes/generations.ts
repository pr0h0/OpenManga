import { parsePrompt } from "@openmanga/ai-text";
import {
  aiUsage,
  and,
  assets,
  assetVariants,
  characters,
  desc,
  eq,
  generationInputs,
  generationJobs,
  generationOutputs,
  inArray,
  isNull,
  locations,
  panels,
  projects,
  props,
  type ReferenceKind,
  referenceAssets,
  sql,
} from "@openmanga/db";
import {
  BATCH_CAPABLE_PROVIDERS,
  batchModel,
  estimateImageBatchUsd,
  imageUnitUsage,
  PRIORITY,
  providerSupports,
} from "@openmanga/domain";
import { youtubePackageV2 } from "@openmanga/prompts";
import { ANSWER_FIELD_DOCS, ProjectSettings, renderInterface, schemaFromPrompt } from "@openmanga/schemas";
import { generationPreflight, projectBudget, recordAudit, renderThumbnail, snapshotPanels } from "@openmanga/services";
import { mockTextCompletion } from "@openmanga/testing";
import type { Context } from "hono";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context.ts";
import { entityAccess, jobAccess, OWNER_ONLY_KINDS, projectAccess } from "../lib/access.ts";
import {
  AiChoiceInput,
  assertBatchable,
  assertBudget,
  BatchInput,
  batchParameters,
  checkImageChoice,
  overBudgetAllowed,
  queueTextBatchSubmit,
  textRun,
} from "../lib/ai.ts";
import { ApiError, badRequest, body, conflict, cursorTime, notFound, query, user, uuidParam } from "../lib/http.ts";
import { doc } from "../lib/openapi.ts";

export const generationRoutes = new Hono<AppEnv>();

/** Matches the `panelIds` array cap, so every bulk scope is bounded the same way. */
export const MAX_BULK_PANELS = 500;

const ListQuery = z.object({
  status: z.string().optional(),
  kind: z.string().optional(),
  targetId: z.string().uuid().optional(),
  batchId: z.string().uuid().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
  /** Rows to skip, for numbered pages; `total` in the answer is the filtered count. */
  offset: z.coerce.number().int().min(0).default(0),
  before: z.string().datetime().optional(),
  /** `nextCursor` from a previous page: "<createdAt ISO>|<job id>". Keyed on the pair because a bulk enqueue
   *  gives hundreds of jobs the same createdAt, which a timestamp-only cursor would skip past. */
  cursor: z
    .string()
    .regex(/^[^|]+\|[0-9a-f-]{36}$/)
    .optional(),
});

doc({
  method: "GET",
  path: "/api/projects/:projectId/generations",
  summary: "Generation queue and history",
  tag: "generations",
  query: ListQuery,
});
generationRoutes.get("/projects/:projectId/generations", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "read");
  const q = query(c, ListQuery);
  const { db } = c.get("deps");
  const [at, id] = q.cursor?.split("|") ?? [];
  const cursor = at && id ? { at, id } : null;
  const where = and(
    eq(generationJobs.projectId, p.id),
    q.status ? inArray(generationJobs.status, q.status.split(",") as ("queued" | "failed")[]) : undefined,
    q.kind ? inArray(generationJobs.kind, q.kind.split(",") as "cover"[]) : undefined,
    q.targetId ? eq(generationJobs.targetId, q.targetId) : undefined,
    q.batchId ? eq(generationJobs.batchId, q.batchId) : undefined,
    q.before ? sql`${generationJobs.createdAt} < ${q.before}` : undefined,
    cursor ? sql`(${generationJobs.createdAt}, ${generationJobs.id}) < (${cursor.at}, ${cursor.id}::uuid)` : undefined,
  );
  const jobs = await db
    .select({
      job: generationJobs,
      at: cursorTime(generationJobs.createdAt),
      costUsd: sql<number>`(select coalesce(sum(estimated_cost_usd),0)::float from ai_usage where generation_job_id = "generation_jobs"."id")`,
      // The latest output, and whether it has since been trashed: the job stays in the history, its image does not.
      output: sql<{
        id: string;
        deleted: boolean;
      } | null>`(select json_build_object('id', o.asset_id, 'deleted', a.deleted_at is not null)
        from generation_outputs o join assets a on a.id = o.asset_id
        where o.job_id = "generation_jobs"."id" order by o.created_at desc limit 1)`,
    })
    .from(generationJobs)
    .where(where)
    .orderBy(desc(generationJobs.createdAt), desc(generationJobs.id))
    .limit(q.limit)
    .offset(q.offset);
  const last = jobs.at(-1);
  const [{ total } = { total: 0 }] = await db
    .select({ total: sql<number>`count(*)::int` })
    .from(generationJobs)
    .where(where);
  const [counts] = await db.execute<Record<string, number>>(sql`select
    count(*) filter (where status = 'queued')::int as queued,
    count(*) filter (where status = 'awaiting_input')::int as awaiting_input,
    count(*) filter (where status = 'processing')::int as processing,
    count(*) filter (where status = 'completed')::int as completed,
    count(*) filter (where status = 'failed')::int as failed,
    count(*) filter (where status in ('cancelled','cancel_requested'))::int as cancelled
    from generation_jobs where project_id = ${p.id}`);
  return c.json({
    jobs: jobs.map((j) => ({
      ...j.job,
      compiledPrompt: undefined,
      input: undefined,
      // Another member's agent run or expert extraction: listed (it is the project's spend), not what it holds.
      ...(OWNER_ONLY_KINDS.has(j.job.kind) && j.job.userId !== user(c).id ? { result: null, parameters: {} } : {}),
      costUsd: j.costUsd,
      outputAssetId: j.output && !j.output.deleted ? j.output.id : null,
      /** Trashed since; restorable from the job's page until the trash is emptied. */
      outputDeleted: j.output?.deleted ?? false,
    })),
    counts,
    total,
    /** Pass back as ?cursor= for the next page. Null on the last page. */
    nextCursor: jobs.length === q.limit && last ? `${last.at}|${last.job.id}` : null,
  });
});

async function jobWithAccess(c: Context<AppEnv>, id: string, action: "read" | "generate") {
  const [job] = await c.get("deps").db.select().from(generationJobs).where(eq(generationJobs.id, id));
  if (!job) throw notFound("Job");
  await jobAccess(c, job, action);
  return job;
}

doc({
  method: "GET",
  path: "/api/generations/:id",
  summary: "Prompt & reference inspector for a generation",
  tag: "generations",
});
generationRoutes.get("/generations/:id", async (c) => {
  const job = await jobWithAccess(c, uuidParam(c, "id"), "read");
  const { db } = c.get("deps");
  const inputs = await db
    .select()
    .from(generationInputs)
    .where(eq(generationInputs.jobId, job.id))
    .orderBy(generationInputs.order);
  const variantIds = inputs.map((i) => i.variantId).filter((x): x is string => Boolean(x));
  const variants = variantIds.length
    ? await db.select().from(assetVariants).where(inArray(assetVariants.id, variantIds))
    : [];
  const outputs = await db
    .select({ o: generationOutputs, deletedAt: assets.deletedAt })
    .from(generationOutputs)
    .innerJoin(assets, eq(assets.id, generationOutputs.assetId))
    .where(eq(generationOutputs.jobId, job.id));
  const usage = await db.select().from(aiUsage).where(eq(aiUsage.generationJobId, job.id)).orderBy(aiUsage.createdAt);
  const retries = await db
    .select({ id: generationJobs.id, status: generationJobs.status, createdAt: generationJobs.createdAt })
    .from(generationJobs)
    .where(sql`${generationJobs.parameters}->>'retryOf' = ${job.id}`);
  return c.json({
    job,
    inputs: inputs.map((i) => ({
      ...i,
      variant: variants.find((v) => v.id === i.variantId) ?? null,
      sentAs: i.variantId ? "prompt_ref_derivative" : "full_resolution",
    })),
    outputs: outputs.map((r) => ({ ...r.o, deleted: r.deletedAt !== null })),
    usage,
    retries,
    totals: {
      costUsd: usage.reduce((s, u) => s + Number(u.estimatedCostUsd), 0),
      textInputTokens: usage.reduce((s, u) => s + u.textInputTokens, 0),
      textOutputTokens: usage.reduce((s, u) => s + u.textOutputTokens, 0),
      imageInputTokens: usage.reduce((s, u) => s + u.imageInputTokens, 0),
      imageOutputTokens: usage.reduce((s, u) => s + u.imageOutputTokens, 0),
    },
  });
});

doc({
  method: "POST",
  path: "/api/generations/:id/cancel",
  summary: "Cancel a queued job, or request cancellation of a running one",
  tag: "generations",
});
generationRoutes.post("/generations/:id/cancel", async (c) => {
  const job = await jobWithAccess(c, uuidParam(c, "id"), "generate");
  const deps = c.get("deps");
  const result = await deps.jobs.cancelGeneration(job.id);
  if (result === "not_cancellable") throw conflict(`Job is already ${job.status}`);
  await recordAudit(deps.db, {
    userId: user(c).id,
    projectId: job.projectId,
    action: `generation.${result}`,
    targetType: "generation_job",
    targetId: job.id,
    requestId: c.get("requestId"),
  });
  return c.json({ result });
});

doc({
  method: "POST",
  path: "/api/generations/:id/retry",
  summary: "Retry a failed, cancelled or budget-paused job as a new job",
  tag: "generations",
});
generationRoutes.post("/generations/:id/retry", async (c) => {
  const job = await jobWithAccess(c, uuidParam(c, "id"), "generate");
  const deps = c.get("deps");
  // An expert message points at its current job: a copy made here would be refused by it. The chat retries them.
  if (job.kind === "expert_reply" || job.kind === "expert_image")
    throw conflict("Retry an expert reply or its image from the chat");
  // The retry runs as the caller, and a key is usable only by its owner: another member's keyed job would be claimed
  // here and then fail in the worker. Refused up front instead; the caller can run it again with their own key.
  if (job.userId !== user(c).id && (job.parameters.ai as { credentialId?: string } | null | undefined)?.credentialId)
    throw new ApiError(
      403,
      "not_your_job",
      "Another member ran this with their own provider key. Run it again with yours instead of retrying it.",
    );
  // A retry is a fresh paid call, so it goes through the same budget gate as the route that queued the original.
  if (job.projectId) await assertBudget(c, job.projectId);
  // A panel locked since the job failed is final: a retried draw would replace its artwork.
  if (job.targetType === "panel" && job.targetId && (job.kind === "panel_generation" || job.kind === "panel_edit")) {
    const [pn] = await deps.db.select({ s: panels.approvalStatus }).from(panels).where(eq(panels.id, job.targetId));
    if (pn?.s === "locked") throw conflict("Panel is locked");
  }
  const created = await deps.jobs.retryGeneration(job.id, user(c).id);
  if (!created)
    throw conflict(
      job.retriedByJobId
        ? "This job was already retried; follow the replacement job instead."
        : "Only failed, cancelled or paused jobs can be retried",
    );
  // As when it was first queued: only a draw moves its panel, and a comparison run never does. The worker resets a
  // panel only after those, so a retried check or clip marked it queued for good.
  if (
    created.targetType === "panel" &&
    created.targetId &&
    (created.kind === "panel_generation" || created.kind === "panel_edit") &&
    typeof created.parameters.compare !== "string"
  )
    await deps.db.update(panels).set({ status: "queued" }).where(eq(panels.id, created.targetId));
  return c.json({ job: created }, 202);
});

const ManualAnswer = z.object({ text: z.string().trim().min(1).max(2_000_000) });

/** The answer as JSON `{text}`, or as an uploaded `file` — a chat's reply is often easier to save than to select. */
async function readManualAnswer(c: Context<AppEnv>) {
  if ((c.req.header("content-type") ?? "").startsWith("multipart/form-data")) {
    const form = await c.req.formData();
    const file = form.get("file");
    if (file instanceof File) {
      if (file.size > 2_000_000) throw badRequest("That answer is larger than 2 MB");
      const text = (await file.text()).trim();
      if (!text) throw badRequest("That file is empty");
      return text;
    }
    const field = form.get("text");
    if (typeof field === "string" && field.trim()) return field.trim();
    throw badRequest('Send the answer as a "file" or a "text" field');
  }
  return (await body(c, ManualAnswer)).text;
}

/** An answer of the right shape for a parked job's current question, or null when none can be derived. */
function exampleAnswer(job: { status: string; compiledPrompt: string | null }) {
  if (job.status !== "awaiting_input" || !job.compiledPrompt) return null;
  try {
    const answer = mockTextCompletion(parsePrompt(job.compiledPrompt));
    return answer === undefined || answer === null ? null : JSON.stringify(answer, null, 2);
  } catch {
    return null;
  }
}

/** The commented interface for the schema a parked job's prompt asks for, or null for one it does not know. */
function answerFormat(job: { compiledPrompt: string | null }) {
  const found = job.compiledPrompt ? schemaFromPrompt(job.compiledPrompt) : null;
  const docs = found ? ANSWER_FIELD_DOCS[found.name as keyof typeof ANSWER_FIELD_DOCS] : undefined;
  return found && docs ? { name: found.name, interface: renderInterface(found.name, found.schema, docs) } : null;
}

const notManual = () => conflict("This job runs against a provider, so there is no prompt to answer by hand.");

doc({
  method: "GET",
  path: "/api/generations/:id/manual",
  summary: "The compiled prompt for a keyless run, to paste into a chat of your own",
  tag: "generations",
});
generationRoutes.get("/generations/:id/manual", async (c) => {
  const job = await jobWithAccess(c, uuidParam(c, "id"), "read");
  if (job.parameters.manual !== true) throw notManual();
  return c.json({
    jobId: job.id,
    kind: job.kind,
    status: job.status,
    // Built by the handler itself, so it is exactly what a provider would have been sent — including the schema
    // the answer has to satisfy, which is part of the prompt.
    prompt: job.compiledPrompt ?? "",
    awaitingAnswer: job.status === "awaiting_input",
    /** Set when a previous answer failed validation, so the next attempt can see what was wrong with it. */
    lastError: job.failureReason,
    /**
     * Images the question was asked about. A copied prompt is only text, so these have to be attached to the chat
     * by hand — an image question answered without its image is a guess.
     */
    attachments: Array.isArray(job.parameters.manualAttachments) ? (job.parameters.manualAttachments as string[]) : [],
    /**
     * A valid answer to this exact question, to show its shape. Built from the job's own prompt by the same
     * deterministic generator the tests paste back in, so it always fits the schema the answer is checked against —
     * and it is placeholder content, not a real reading of anything.
     */
    example: exampleAnswer(job),
    /**
     * The answer's shape as a TypeScript interface: every field explained, typed exactly and given an example
     * value. Rendered from the schema in the job's own prompt, so it is exact for this question.
     */
    format: answerFormat(job),
    /** How many answers this job has taken so far; a plan asks one question per scene. */
    answered: Array.isArray(job.parameters.manualAnswers) ? job.parameters.manualAnswers.length : 0,
  });
});

doc({
  method: "POST",
  path: "/api/generations/:id/manual",
  summary: "Answer a keyless run by hand (JSON {text}, or multipart file) — validated as a provider's answer is",
  tag: "generations",
  body: ManualAnswer,
});
generationRoutes.post("/generations/:id/manual", async (c) => {
  const job = await jobWithAccess(c, uuidParam(c, "id"), "generate");
  if (job.parameters.manual !== true) throw notManual();
  if (job.status !== "awaiting_input")
    throw conflict(`This job is ${job.status}; only a job waiting for an answer can be given one.`);
  const text = await readManualAnswer(c);
  const deps = c.get("deps");
  // Stored on the job, then requeued: the handler runs exactly as it would for a provider's reply, so the schema
  // check, the appliers and the events are the same code. Nothing here decides whether the answer is any good.
  const [taken] = await deps.db
    .update(generationJobs)
    .set({
      status: "queued",
      failureCode: null,
      failureReason: null,
      // Appended, not replaced: a handler that asks several questions (an outline, then each scene) takes one
      // answer per question, in order, and every earlier answer is replayed on the next run.
      parameters: sql`${generationJobs.parameters} || jsonb_build_object('manualAnswers', coalesce(${generationJobs.parameters}->'manualAnswers', '[]'::jsonb) || jsonb_build_array(${text}::text))`,
    })
    // Only while it is still waiting, and never the answer just given again: a double click or a client's retry sent
    // one answer twice, both were appended, and the copy was taken as the answer to the next question (a second scene
    // planned as the first). The second check covers a copy that arrives after the job has moved on to that question;
    // two questions in a row never share an answer.
    .where(
      and(
        eq(generationJobs.id, job.id),
        eq(generationJobs.status, "awaiting_input"),
        sql`coalesce(${generationJobs.parameters}->'manualAnswers'->>-1, '') <> ${text}`,
      ),
    )
    .returning({ id: generationJobs.id });
  if (!taken) throw conflict("This answer was already given, or the job is no longer waiting for one.");
  // Keyed by attempt, because this job has already been through the queue once: the queue dedupes by job id, so
  // handing it back under the same key would be dropped. Two clicks on the same answer still collapse into one.
  await deps.jobs.enqueueGeneration(job, `${job.id}:answer:${job.attempts}`);
  await deps.jobs.kick();
  await recordAudit(deps.db, {
    userId: user(c).id,
    projectId: job.projectId,
    action: "generation.manual_answer",
    targetType: "generation_job",
    targetId: job.id,
    metadata: { kind: job.kind, characters: text.length },
    requestId: c.get("requestId"),
  });
  return c.json({ accepted: true, jobId: job.id }, 202);
});

const Scope = z.object({
  pageId: z.string().uuid().optional(),
  sceneId: z.string().uuid().optional(),
  chapterId: z.string().uuid().optional(),
  panelIds: z.array(z.string().uuid()).max(500).optional(),
  /** Every location or every prop in the project: one reference each, for its current version. */
  references: z.enum(["character", "location", "prop"]).optional(),
  /** Which kind of reference to draw for each: a wide view, panorama or sheet of a location; a prop's single view or turnaround. */
  referenceKind: z
    .enum([
      "full_body",
      "portrait",
      "multi_angle",
      "expression_sheet",
      "location",
      "location_panorama",
      "location_sheet",
      "prop",
      "prop_multi_angle",
    ])
    .optional(),
});

const REFERENCE_KINDS_FOR = {
  character: ["full_body", "portrait", "multi_angle", "expression_sheet"],
  location: ["location", "location_panorama", "location_sheet"],
  prop: ["prop", "prop_multi_angle"],
} as const;
export const BulkInput = z.object({
  scope: Scope,
  onlyMissing: z.boolean().default(true),
  confirm: z.boolean().default(false),
  /**
   * Send the panels to the provider's batch API instead of generating them now: half price, and the results
   * arrive within 24h (often much sooner). Refused for a provider without a batch API.
   */
  batch: z.boolean().default(false),
  ai: AiChoiceInput,
});

doc({
  method: "POST",
  path: "/api/projects/:projectId/generations/bulk",
  summary: "Bulk generate selected/page/scene/chapter. Without confirm=true returns count + estimate only.",
  tag: "generations",
  body: BulkInput,
});
generationRoutes.post("/projects/:projectId/generations/bulk", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "generate");
  const input = await body(c, BulkInput);
  const deps = c.get("deps");
  const { scope } = input;
  const scopeKinds = [scope.pageId, scope.sceneId, scope.chapterId, scope.panelIds, scope.references].filter(
    Boolean,
  ).length;
  if (scopeKinds !== 1) throw badRequest("Provide exactly one of pageId, sceneId, chapterId, panelIds, references");
  if (scope.references) return bulkReferences(c, p.id, scope.references, input);
  if (scope.pageId) await entityAccess(c, "page", scope.pageId, "generate");
  if (scope.sceneId) await entityAccess(c, "scene", scope.sceneId, "generate");
  if (scope.chapterId) await entityAccess(c, "chapter", scope.chapterId, "generate");
  let ids = await deps.planner.panelIdsFor(scope);
  // `panelIds` is capped by the schema, but a chapter or scene scope is only as small as the project: each panel
  // costs several queries plus a Sharp resize in this request, so an unbounded chapter stalls the whole API.
  if (ids.length > MAX_BULK_PANELS)
    throw badRequest(`This scope has ${ids.length} panels; generate at most ${MAX_BULK_PANELS} at a time.`);
  const rows = ids.length
    ? await deps.db
        .select()
        .from(panels)
        .where(and(inArray(panels.id, ids), eq(panels.projectId, p.id)))
    : [];
  const eligible = rows.filter(
    (r) =>
      r.approvalStatus !== "locked" &&
      r.status !== "queued" &&
      r.status !== "generating" &&
      (!input.onlyMissing || !r.activeArtworkAssetId),
  );
  ids = ids.filter((id) => eligible.some((r) => r.id === id));
  const chosen = await checkImageChoice(c, input.ai);
  // Demo mode has no real provider, so a batch run there simply falls back to generating normally.
  if (input.batch && !BATCH_CAPABLE_PROVIDERS.has(chosen.provider) && !deps.config.AI_MOCK_MODE)
    throw badRequest(
      `${chosen.provider} has no batch API, so this run cannot be batched. Generate it normally, or pick an OpenAI or Google key.`,
    );
  // Batch spend is recorded against the ":batch" model, which is priced at half; estimate from the same row.
  const rate = await deps.usage.rateFor(chosen.provider, input.batch ? batchModel(chosen.model) : chosen.model);
  const estimate = {
    count: ids.length,
    skipped: rows.length - ids.length,
    total: rows.length,
    skippedReasons: {
      inProgress: rows.filter((r) => r.status === "queued" || r.status === "generating").length,
      hasArtwork: rows.filter(
        (r) => input.onlyMissing && r.activeArtworkAssetId && r.status !== "queued" && r.status !== "generating",
      ).length,
      locked: rows.filter((r) => r.approvalStatus === "locked").length,
    },
    // Priced at the project's image quality: medium costs about nine times low on OpenAI.
    estimatedUsd: estimateImageBatchUsd(
      ids.length,
      imageUnitUsage(chosen.provider, p.settings.imageQuality ?? deps.config.IMAGE_QUALITY),
      rate,
    ),
    provider: { provider: chosen.provider, model: chosen.model },
    batch: input.batch,
    rateSnapshot: rate ? { provider: rate.provider, model: rate.model, effectiveFrom: rate.effectiveFrom } : null,
  };
  const budget = await projectBudget(deps.db, p.id);
  if (!input.confirm)
    return c.json({
      confirmRequired: true,
      ...estimate,
      budget,
      preflight: await generationPreflight(deps.db, ids),
      credentials: await credentialReadiness(c),
    });
  await assertBudget(c, p.id, estimate.estimatedUsd ?? 0);
  // Recorded on the jobs, so the worker honours the same confirmation instead of pausing the batch it queued.
  const allowOverBudget = await overBudgetAllowed(c, p.id);
  if (!ids.length) return c.json({ batchId: null, jobs: [], ...estimate });
  const priority = scope.panelIds ? PRIORITY.single : scope.pageId ? PRIORITY.page : PRIORITY.chapter;
  const batchId = crypto.randomUUID();
  await deps.db.transaction((tx) => snapshotPanels(tx, p.id, ids, batchId, user(c).id));
  const jobs = [];
  const failures: { panelId: string; error: string }[] = [];
  for (const id of ids) {
    try {
      jobs.push(
        await deps.planner.enqueuePanel(id, user(c).id, {
          priority,
          batchId,
          ai: input.ai,
          allowOverBudget,
          batchMode: input.batch,
        }),
      );
    } catch (e) {
      failures.push({ panelId: id, error: e instanceof Error ? e.message : String(e) });
    }
  }
  // The panels above were written but not queued; this job collects them into provider batches and parks them.
  if (input.batch && jobs.length)
    await deps.db.transaction(async (tx) => {
      await deps.jobs.createGenerationJob(tx, {
        projectId: p.id,
        userId: user(c).id,
        kind: "image_batch_submit",
        priority,
        batchId,
        // Without the caller's confirmation the submitter is the one job that still trips the budget gate, and
        // pausing it converts the whole run back to interactive pricing on resume.
        parameters: { ai: input.ai ?? null, ...(allowOverBudget ? { allowOverBudget: true } : {}) },
        input: { batchId },
      });
    });
  await deps.jobs.kick();
  await recordAudit(deps.db, {
    userId: user(c).id,
    projectId: p.id,
    action: "generation.bulk",
    metadata: { batchId, count: jobs.length, scope },
    requestId: c.get("requestId"),
  });
  return c.json({ batchId, jobs: jobs.map((j) => ({ id: j.id, targetId: j.targetId })), failures, ...estimate }, 202);
});

/**
 * One reference for every location or every prop, through the same count → price → confirm → (optionally batch)
 * steps as a bulk panel run, so the two behave alike. "Only missing" means the current version has no reference
 * that is not superseded — the reference equivalent of a panel with no artwork.
 */
async function bulkReferences(
  c: Context<AppEnv>,
  projectId: string,
  subject: "character" | "location" | "prop",
  input: z.infer<typeof BulkInput>,
) {
  const deps = c.get("deps");
  const kinds: readonly string[] = REFERENCE_KINDS_FOR[subject];
  const kind = input.scope.referenceKind ?? (subject === "character" ? "full_body" : subject);
  if (!kinds.includes(kind)) throw badRequest(`A ${subject} has no ${kind} reference`);
  const [project] = await deps.db
    .select({ settings: projects.settings })
    .from(projects)
    .where(eq(projects.id, projectId));
  const all =
    subject === "character"
      ? await deps.db
          .select({
            id: characters.id,
            name: characters.name,
            versionId: characters.currentVersionId,
            role: characters.role,
          })
          .from(characters)
          .where(and(eq(characters.projectId, projectId), isNull(characters.deletedAt)))
      : await (() => {
          const table = subject === "location" ? locations : props;
          return deps.db
            .select({ id: table.id, name: table.name, versionId: table.currentVersionId, role: sql<string>`''` })
            .from(table)
            .where(and(eq(table.projectId, projectId), isNull(table.deletedAt)));
        })();
  // The "main only" reference policy: no references for minor characters, or for places and props that appear in
  // fewer than two panels (their prompt text is enough there).
  const mainOnly = project?.settings.referencePolicy === "main";
  // Before anything is planned no place or prop has been used yet, so usage cannot tell a recurring one from a
  // one-off: draw them all then (a production run draws references before it plans).
  const [planned] =
    mainOnly && subject !== "character"
      ? await deps.db.select({ n: sql<number>`count(*)::int` }).from(panels).where(eq(panels.projectId, projectId))
      : [];
  const usage =
    mainOnly && subject !== "character" && all.length && (planned?.n ?? 0) > 0
      ? new Map(
          (
            await deps.db.execute<{ v: string; n: number }>(
              subject === "location"
                ? sql`select location_version_id as v, count(*)::int as n from panels where project_id = ${projectId} and location_version_id is not null group by 1`
                : sql`select v, count(*)::int as n from panels, jsonb_array_elements_text(prop_version_ids) as v where project_id = ${projectId} group by 1`,
            )
          ).map((r) => [r.v, r.n]),
        )
      : null;
  const minor = (r: (typeof all)[number]) =>
    mainOnly &&
    (subject === "character" ? r.role === "minor" : usage !== null && (usage.get(String(r.versionId)) ?? 0) < 2);
  const rows = all.filter((r) => !minor(r));
  const versionIds = rows.map((r) => r.versionId).filter((v): v is string => Boolean(v));
  const versionCol =
    subject === "character"
      ? referenceAssets.characterVersionId
      : subject === "location"
        ? referenceAssets.locationVersionId
        : referenceAssets.propVersionId;
  const refs = versionIds.length
    ? await deps.db
        .selectDistinct({ v: versionCol, kind: referenceAssets.kind })
        .from(referenceAssets)
        .where(and(inArray(versionCol, versionIds), sql`${referenceAssets.status} <> 'superseded'`))
    : [];
  // "Only missing" means missing the kind being drawn: a location with a wide view can still get its first sheet.
  const withReference = new Set(refs.filter((r) => r.kind === kind).map((r) => r.v));
  /** What the project already has, per kind: how many of its locations/props have at least one of each. */
  const existing = Object.fromEntries(kinds.map((k) => [k, refs.filter((r) => r.kind === k).length]));
  const inProgress = new Set(
    versionIds.length
      ? (
          await deps.db
            .select({ v: generationJobs.targetId })
            .from(generationJobs)
            .where(
              and(
                eq(generationJobs.kind, `${subject}_reference`),
                inArray(generationJobs.targetId, versionIds),
                inArray(generationJobs.status, ["queued", "processing", "submitted"]),
              ),
            )
        ).map((r) => r.v)
      : [],
  );
  const eligible = rows.filter(
    (r) => r.versionId && !inProgress.has(r.versionId) && (!input.onlyMissing || !withReference.has(r.versionId)),
  );
  if (eligible.length > MAX_BULK_PANELS)
    throw badRequest(
      `This project has ${eligible.length} ${subject}s to draw; generate at most ${MAX_BULK_PANELS} at a time.`,
    );

  const chosen = await checkImageChoice(c, input.ai);
  if (input.batch && !BATCH_CAPABLE_PROVIDERS.has(chosen.provider) && !deps.config.AI_MOCK_MODE)
    throw badRequest(
      `${chosen.provider} has no batch API, so this run cannot be batched. Generate it normally, or pick an OpenAI or Google key.`,
    );
  const rate = await deps.usage.rateFor(chosen.provider, input.batch ? batchModel(chosen.model) : chosen.model);
  const estimate = {
    count: eligible.length,
    skipped: all.length - eligible.length,
    total: all.length,
    skippedReasons: {
      inProgress: rows.filter((r) => r.versionId && inProgress.has(r.versionId)).length,
      minor: all.length - rows.length,
      hasReference: rows.filter(
        (r) => input.onlyMissing && r.versionId && withReference.has(r.versionId) && !inProgress.has(r.versionId),
      ).length,
    },
    estimatedUsd: estimateImageBatchUsd(
      eligible.length,
      imageUnitUsage(chosen.provider, project?.settings.imageQuality ?? deps.config.IMAGE_QUALITY),
      rate,
    ),
    provider: { provider: chosen.provider, model: chosen.model },
    batch: input.batch,
    rateSnapshot: rate ? { provider: rate.provider, model: rate.model, effectiveFrom: rate.effectiveFrom } : null,
    referenceKind: kind,
    existing,
  };
  if (!input.confirm)
    return c.json({
      confirmRequired: true,
      ...estimate,
      budget: await projectBudget(deps.db, projectId),
      credentials: await credentialReadiness(c),
    });
  await assertBudget(c, projectId, estimate.estimatedUsd ?? 0);
  const allowOverBudget = await overBudgetAllowed(c, projectId);
  if (!eligible.length) return c.json({ batchId: null, jobs: [], ...estimate });
  const batchId = crypto.randomUUID();
  const jobs: Awaited<ReturnType<typeof deps.planner.enqueueReference>>[] = [];
  const failures: { id: string; name: string; error: string }[] = [];
  for (const r of eligible) {
    try {
      jobs.push(
        await deps.planner.enqueueReference(subject, r.versionId!, kind as ReferenceKind, user(c).id, {
          ai: input.ai,
          batchId,
          allowOverBudget,
          batchMode: input.batch,
        }),
      );
    } catch (e) {
      failures.push({ id: r.id, name: r.name, error: e instanceof Error ? e.message : String(e) });
    }
  }
  if (input.batch && jobs.length)
    await deps.db.transaction(async (tx) => {
      await deps.jobs.createGenerationJob(tx, {
        projectId,
        userId: user(c).id,
        kind: "image_batch_submit",
        priority: jobs[0]!.priority,
        batchId,
        parameters: { ai: input.ai ?? null, ...(allowOverBudget ? { allowOverBudget: true } : {}) },
        input: { batchId },
      });
    });
  await deps.jobs.kick();
  await recordAudit(deps.db, {
    userId: user(c).id,
    projectId,
    action: "generation.bulk_references",
    metadata: { batchId, subject, count: jobs.length, batch: input.batch },
    requestId: c.get("requestId"),
  });
  return c.json({ batchId, jobs: jobs.map((j) => ({ id: j.id, targetId: j.targetId })), failures, ...estimate }, 202);
}

doc({
  method: "GET",
  path: "/api/projects/:projectId/preflight",
  summary:
    "Dry run before generating: harm vocabulary in bibles/panel text, lone-figure distress lighting, stale or missing references (?chapterId=&pageId=)",
  tag: "generations",
});
/** BYOK: a run needs one of the caller's own keys, so "no usable key" is the cheapest thing to catch up front. */
async function credentialReadiness(c: Context<AppEnv>) {
  const deps = c.get("deps");
  const creds = await deps.credentials.list(user(c).id);
  const has = (cap: "text" | "image") => creds.some((x) => providerSupports(x.kind, cap));
  return {
    text: Boolean(deps.providers.text) || has("text"),
    image: Boolean(deps.providers.image) || has("image"),
    mockMode: deps.config.AI_MOCK_MODE,
  };
}

generationRoutes.get("/projects/:projectId/preflight", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "read");
  const q = query(c, z.object({ chapterId: z.string().uuid().optional(), pageId: z.string().uuid().optional() }));
  if (q.chapterId) await entityAccess(c, "chapter", q.chapterId, "read");
  if (q.pageId) await entityAccess(c, "page", q.pageId, "read");
  const deps = c.get("deps");
  const ids =
    q.chapterId || q.pageId
      ? await deps.planner.panelIdsFor({ chapterId: q.chapterId, pageId: q.pageId })
      : (await deps.db.select({ id: panels.id }).from(panels).where(eq(panels.projectId, p.id))).map((r) => r.id);
  return c.json({ preflight: await generationPreflight(deps.db, ids), credentials: await credentialReadiness(c) });
});

doc({
  method: "GET",
  path: "/api/projects/:projectId/generations/batches",
  summary: "Active and recently finished bulk batches with chapter/page, progress and queue position",
  tag: "generations",
});
generationRoutes.get("/projects/:projectId/generations/batches", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "read");
  const { db } = c.get("deps");
  const batches = await db.execute<{
    batch_id: string;
    created_at: string;
    finished_at: string | null;
    first_queued_at: string | null;
    priority: number;
    total: number;
    completed: number;
    generating: number;
    queued: number;
    submitted: number;
    failed: number;
    cancelled: number;
    paused: number;
    pause_reason: string | null;
    queue_wait_until: string | null;
    kind: string | null;
  }>(sql`
    select batch_id, min(created_at) as created_at, max(finished_at) as finished_at,
      min(created_at) filter (where status = 'queued') as first_queued_at, min(priority)::int as priority,
      -- The submit job is bookkeeping, not an image: counted, a batch read "1 / 21 completed" before anything was drawn.
      count(*) filter (where kind not like '%batch_submit')::int as total,
      count(*) filter (where status = 'completed' and kind not like '%batch_submit')::int as completed,
      count(*) filter (where status = 'processing')::int as generating,
      count(*) filter (where status = 'queued')::int as queued,
      -- Parked in a provider batch: still in flight, and the reason a fully-submitted batch used to read "finished".
      count(*) filter (where status = 'submitted')::int as submitted,
      count(*) filter (where status = 'failed')::int as failed,
      count(*) filter (where status in ('cancelled', 'cancel_requested'))::int as cancelled,
      count(*) filter (where status = 'paused')::int as paused,
      max(failure_reason) filter (where status = 'paused') as pause_reason,
      -- Refused by the provider for lack of room in its batch queue: waiting, with the time of the next try.
      min(parameters->'queueWait'->>'nextAt') filter (where status = 'queued' and parameters->'queueWait' is not null)
        as queue_wait_until,
      mode() within group (order by kind) filter (where kind not like '%batch_submit') as kind
    from generation_jobs
    where project_id = ${p.id} and batch_id is not null
    group by batch_id
    having count(*) filter (where status in ('queued', 'submitted', 'processing', 'cancel_requested', 'paused')) > 0
      or max(finished_at) > now() - interval '15 minutes'
    order by min(created_at)`);
  const list = [...batches];
  if (!list.length) return c.json({ batches: [], imageQueue: { queued: 0, generating: 0 } });
  const ids = list.map((b) => b.batch_id);
  const places = await db.execute<{
    batch_id: string;
    chapter_id: string;
    chapter_title: string;
    chapter_order: number;
    page_ids: string[];
    page_orders: number[];
  }>(sql`
    select g.batch_id, pg.chapter_id, ch.title as chapter_title, ch."order" as chapter_order,
      array_agg(distinct pg.id) as page_ids, array_agg(distinct pg."order") as page_orders
    from generation_jobs g
    join panels pn on pn.id = g.target_id
    join pages pg on pg.id = pn.page_id
    join chapters ch on ch.id = pg.chapter_id
    where g.batch_id in (${sql.join(
      ids.map((i) => sql`${i}`),
      sql`, `,
    )})
    group by g.batch_id, pg.chapter_id, ch.title, ch."order"`);
  // Whether the provider has already answered and the worker is downloading. Ingesting 100 images measured 72s,
  // and with only "waiting" on screen a poll that was working looked like it had done nothing at all.
  const ingesting = await db.execute<{ batch_id: string; answered: number; polled: number }>(sql`
    select batch_id,
      count(*) filter (where state in ('succeeded', 'partial'))::int as answered,
      count(*) filter (where polled_at is not null)::int as polled
    from provider_batches
    where ingested_at is null and batch_id in (${sql.join(
      ids.map((i) => sql`${i}`),
      sql`, `,
    )})
    group by batch_id`);
  const ingestingBy = new Map([...ingesting].map((r) => [r.batch_id, r]));
  // The image queue is shared by every project on this server, so position counts all queued image jobs ahead.
  const [global] = await db.execute<{ queued: number; generating: number }>(sql`
    select count(*) filter (where status = 'queued')::int as queued, count(*) filter (where status = 'processing')::int as generating
    from generation_jobs where queue in ('image-generation', 'image-edit')`);
  const out = [];
  for (const b of list) {
    let ahead = 0;
    if (b.queued > 0 && b.first_queued_at) {
      const [r] = await db.execute<{ n: number }>(sql`
        select count(*)::int as n from generation_jobs
        where queue in ('image-generation', 'image-edit') and status = 'queued' and batch_id is distinct from ${b.batch_id}
          and (priority < ${b.priority} or (priority = ${b.priority} and created_at < ${b.first_queued_at}))`);
      ahead = r?.n ?? 0;
    }
    const where = [...places].filter((x) => x.batch_id === b.batch_id);
    const active = b.queued + b.generating + b.submitted + b.paused > 0;
    out.push({
      batchId: b.batch_id,
      createdAt: b.created_at,
      finishedAt: active ? null : b.finished_at,
      // Submitted work outranks queued in the label: the provider holds it, so "queued — starting shortly" would
      // promise something this server does not control.
      state: active
        ? b.generating > 0
          ? "running"
          : b.submitted > 0
            ? "submitted"
            : b.queue_wait_until
              ? "waiting"
              : b.queued > 0
                ? "queued"
                : "paused"
        : "finished",
      pauseReason: b.pause_reason,
      /**
       * When the provider's batch queue was full: the next time the waiting jobs are submitted. They stay queued
       * meanwhile (the state reads "waiting" unless other work of the batch is running or at the provider).
       */
      queueWaitUntil: b.queue_wait_until,
      /** What the batch draws or writes (its most common job kind): panels, a kind of reference, chapter plans… */
      kind: b.kind,
      progress: {
        total: b.total,
        completed: b.completed,
        generating: b.generating,
        queued: b.queued,
        submitted: b.submitted,
        failed: b.failed,
        cancelled: b.cancelled,
        paused: b.paused,
      },
      queuedAhead: ahead,
      chapters: where.map((w) => ({ id: w.chapter_id, title: w.chapter_title, order: w.chapter_order })),
      pageIds: where.flatMap((w) => w.page_ids),
      pageOrders: where.flatMap((w) => w.page_orders).sort((a, b2) => a - b2),
      /** The provider answered and the worker is storing the results; the panels land together when it finishes. */
      ingesting: (ingestingBy.get(b.batch_id)?.answered ?? 0) > 0,
      /** At least one of this batch's provider submissions has been checked at least once. */
      polledAtLeastOnce: (ingestingBy.get(b.batch_id)?.polled ?? 0) > 0,
    });
  }
  return c.json({ batches: out, imageQueue: global ?? { queued: 0, generating: 0 } });
});

doc({
  method: "GET",
  path: "/api/generations/batches/:batchId",
  summary: "Batch progress (completed / generating / queued / failed)",
  tag: "generations",
});
generationRoutes.get("/generations/batches/:batchId", async (c) => {
  const batchId = uuidParam(c, "batchId");
  const { db } = c.get("deps");
  const [first] = await db
    .select({ projectId: generationJobs.projectId })
    .from(generationJobs)
    .where(eq(generationJobs.batchId, batchId))
    .limit(1);
  if (!first?.projectId) throw notFound("Batch");
  await projectAccess(c, first.projectId, "read");
  const [row] = await db.execute<Record<string, number>>(sql`select count(*)::int as total,
    count(*) filter (where status='completed')::int as completed, count(*) filter (where status='processing')::int as generating,
    count(*) filter (where status='queued')::int as queued, count(*) filter (where status='submitted')::int as submitted,
    count(*) filter (where status='failed')::int as failed,
    count(*) filter (where status in ('cancelled','cancel_requested'))::int as cancelled from generation_jobs where batch_id = ${batchId}`);
  return c.json({ batchId, progress: row });
});

async function batchProject(c: Parameters<typeof projectAccess>[0], batchId: string) {
  const [first] = await c
    .get("deps")
    .db.select({ projectId: generationJobs.projectId })
    .from(generationJobs)
    .where(eq(generationJobs.batchId, batchId))
    .limit(1);
  if (!first?.projectId) throw notFound("Batch");
  return projectAccess(c, first.projectId, "generate");
}

doc({
  method: "POST",
  path: "/api/generations/batches/:batchId/pause",
  summary: "Pause a batch: not-yet-started jobs stop; running jobs finish",
  tag: "generations",
});
generationRoutes.post("/generations/batches/:batchId/pause", async (c) => {
  const batchId = uuidParam(c, "batchId");
  await batchProject(c, batchId);
  const paused = await c.get("deps").jobs.pauseBatch(batchId, "paused by user");
  return c.json({ paused });
});

doc({
  method: "POST",
  path: "/api/generations/batches/:batchId/resume",
  summary: "Resume a paused batch (checks the project budget first)",
  tag: "generations",
});
generationRoutes.post("/generations/batches/:batchId/resume", async (c) => {
  const batchId = uuidParam(c, "batchId");
  const p = await batchProject(c, batchId);
  // Paused jobs resume as whoever started them, on that member's key: only they may restart that spending.
  const [other] = await c
    .get("deps")
    .db.select({ id: generationJobs.id })
    .from(generationJobs)
    .where(
      and(
        eq(generationJobs.batchId, batchId),
        eq(generationJobs.status, "paused"),
        sql`${generationJobs.userId} is distinct from ${user(c).id}`,
      ),
    )
    .limit(1);
  if (other)
    throw new ApiError(
      403,
      "not_your_batch",
      "Another member started this batch, and it runs on their provider key. Ask them to resume it, or start a new run.",
    );
  await assertBudget(c, p.id);
  const resumed = await c.get("deps").jobs.resumeBatch(batchId, {
    allowOverBudget: await overBudgetAllowed(c, p.id),
  });
  return c.json({ resumed });
});

doc({
  method: "POST",
  path: "/api/generations/batches/:batchId/poll",
  summary: "Ask the worker to poll provider batches now instead of waiting for the next scheduled sweep",
  tag: "generations",
});
generationRoutes.post("/generations/batches/:batchId/poll", async (c) => {
  const batchId = uuidParam(c, "batchId");
  await batchProject(c, batchId);
  const { db, queue } = c.get("deps");
  const [waiting] = await db.execute<{ n: number }>(sql`
    select count(*)::int as n from provider_batches pb
    where pb.batch_id = ${batchId} and pb.ingested_at is null`);
  // The sweep is global, not per batch: one poll covers every outstanding batch, so repeated clicks (and several
  // people watching the same run) collapse into one pass rather than stacking provider calls. The id is bucketed
  // by time rather than fixed — completed jobs are retained for days, and a fixed id would be refused as a
  // duplicate long after it ran, quietly disabling the button.
  const bucket = Math.floor(Date.now() / 10_000);
  await queue.enqueue("maintenance", "batch-poll", {}, { jobId: `batch-poll-now-${bucket}`, priority: 1, attempts: 1 });
  return c.json({ queued: true, outstanding: waiting?.n ?? 0 });
});

doc({
  method: "POST",
  path: "/api/generations/batches/:batchId/cancel",
  summary: "Cancel all not-yet-started jobs of a batch",
  tag: "generations",
});
generationRoutes.post("/generations/batches/:batchId/cancel", async (c) => {
  const batchId = uuidParam(c, "batchId");
  const deps = c.get("deps");
  const jobs = await deps.db
    .select()
    .from(generationJobs)
    .where(
      and(
        eq(generationJobs.batchId, batchId),
        inArray(generationJobs.status, ["queued", "submitted", "processing", "paused"]),
      ),
    );
  if (!jobs.length) return c.json({ cancelled: 0 });
  await jobAccess(c, jobs[0]!, "generate");
  let cancelled = 0;
  for (const j of jobs) if ((await deps.jobs.cancelGeneration(j.id)) !== "not_cancellable") cancelled++;
  return c.json({ cancelled });
});

export const CoverInput = z.object({
  title: z.string().max(200),
  subtitle: z.string().max(300).default(""),
  composition: z.string().max(2000).default(""),
  characterIds: z.array(z.string().uuid()).max(6).default([]),
  ai: AiChoiceInput,
});
doc({
  method: "POST",
  path: "/api/projects/:projectId/cover",
  summary: "Generate cover artwork (title composited by app, not the model)",
  tag: "generations",
  body: CoverInput,
});
generationRoutes.post("/projects/:projectId/cover", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "generate");
  const input = await body(c, CoverInput);
  await assertBudget(c, p.id);
  await checkImageChoice(c, input.ai);
  const deps = c.get("deps");
  const job = await deps.planner.enqueueCover(p.id, user(c).id, input);
  await deps.jobs.kick();
  return c.json({ job }, 202);
});

/** Without a side, the project's thumbnail style decides (left when it has none). */
const ThumbnailInput = CoverInput.extend({ side: z.enum(["left", "right"]).optional() });
doc({
  method: "POST",
  path: "/api/projects/:projectId/thumbnail",
  summary:
    "Generate a 16:9 video thumbnail background (text-free). The headline is composited by GET /api/projects/:projectId/thumbnail.png.",
  tag: "generations",
  body: ThumbnailInput,
});
generationRoutes.post("/projects/:projectId/thumbnail", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "generate");
  const { side, ...input } = await body(c, ThumbnailInput);
  await assertBudget(c, p.id);
  await checkImageChoice(c, input.ai);
  const deps = c.get("deps");
  const job = await deps.planner.enqueueCover(p.id, user(c).id, input, {
    side: side ?? p.settings.thumbnailStyle?.side ?? "left",
  });
  await deps.jobs.kick();
  return c.json({ job }, 202);
});

const YoutubePackageInput = z.object({ ai: AiChoiceInput, batch: BatchInput });
doc({
  method: "POST",
  path: "/api/projects/:projectId/youtube-package",
  summary:
    "Write the YouTube package (title options, description, tags, pinned comment, thumbnail headlines) with the text model. Saved to settings.youtubePackage, where it can be edited.",
  tag: "generations",
  body: YoutubePackageInput,
});
generationRoutes.post("/projects/:projectId/youtube-package", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "generate");
  const { ai, batch } = await body(c, YoutubePackageInput);
  const deps = c.get("deps");
  await assertBudget(c, p.id);
  const run = await textRun(c, ai);
  assertBatchable(c, batch, run.provider);
  const batchId = batch ? crypto.randomUUID() : null;
  const job = await deps.db.transaction((tx) =>
    deps.jobs.createGenerationJob(
      tx,
      {
        projectId: p.id,
        userId: user(c).id,
        kind: "youtube_package",
        priority: PRIORITY.single,
        targetType: "project",
        targetId: p.id,
        batchId,
        templateName: youtubePackageV2.name,
        templateVersion: youtubePackageV2.version,
        provider: run.provider,
        model: run.model,
        parameters: { ...run.parameters, ...batchParameters(batch) },
        input: {},
      },
      { enqueue: !batch },
    ),
  );
  if (batchId) await queueTextBatchSubmit(c, { projectId: p.id, batchId, ai });
  await deps.jobs.kick();
  return c.json({ job }, 202);
});

const ThumbnailRender = z.object({
  title: z.string().max(120).optional(),
  subtitle: z.string().max(120).optional(),
  side: z.enum(["left", "right"]).optional(),
  width: z.coerce.number().int().min(320).max(1920).default(1280),
  download: z.enum(["0", "1"]).default("0"),
});
doc({
  method: "GET",
  path: "/api/projects/:projectId/thumbnail.png",
  summary:
    "The video thumbnail as a PNG: the generated art with the headline composited. title/subtitle/side override the saved ones, so a reworded headline costs nothing.",
  tag: "generations",
  query: ThumbnailRender,
});
generationRoutes.get("/projects/:projectId/thumbnail.png", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "read");
  const q = query(c, ThumbnailRender);
  const deps = c.get("deps");
  const t = ProjectSettings.parse(p.settings).thumbnail;
  const art = t ? await deps.assets.get(t.assetId) : null;
  if (!t || !art || art.deletedAt || art.projectId !== p.id) throw notFound("Thumbnail");
  const png = await renderThumbnail(
    await deps.assets.read(art),
    q.title ?? t.title,
    q.subtitle ?? t.subtitle,
    q.side ?? t.side,
    q.width,
  );
  return c.body(png.slice().buffer as ArrayBuffer, 200, {
    "content-type": "image/png",
    "cache-control": "private, no-store",
    ...(q.download === "1"
      ? {
          "content-disposition": `attachment; filename="${p.title.replace(/[^\w.\- ]/g, "_").slice(0, 80)}_thumbnail.png"`,
        }
      : {}),
  });
});
