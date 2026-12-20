import type { AppConfig } from "@openmanga/config";
import {
  and,
  audioJobs,
  type DbOrTx,
  desc,
  eq,
  generationJobs,
  narrationSegments,
  projects,
  providerCredentials,
  providerRateSnapshots,
  sql,
} from "@openmanga/db";
import {
  DEFAULT_UNIT_USAGE,
  estimateCostUsd,
  imageUnitUsage,
  type PlanKind,
  providerCatalog,
  type RateSnapshot,
  type UsageTokens,
  type VideoResolution,
  videoRateModel,
} from "@openmanga/domain";
import { instanceBudget, projectBudget, storedInstanceBudget } from "./budget.ts";
import type { NewGenerationJob } from "./jobs.ts";

export class BudgetReservationError extends Error {
  constructor(
    readonly status: 402 | 422,
    readonly code: "budget_exceeded" | "instance_budget_exceeded" | "budget_price_required",
    message: string,
    readonly details?: unknown,
  ) {
    super(message);
  }
}

export type BudgetConfig = Pick<AppConfig, "INSTANCE_BUDGET_USD_MONTHLY" | "AI_MOCK_MODE" | "IMAGE_QUALITY">;

async function rateFor(tx: DbOrTx, provider: string, model: string): Promise<RateSnapshot | null> {
  const [r] = await tx
    .select()
    .from(providerRateSnapshots)
    .where(
      and(
        eq(providerRateSnapshots.provider, provider),
        eq(providerRateSnapshots.model, model),
        sql`${providerRateSnapshots.effectiveFrom} <= now()`,
      ),
    )
    .orderBy(desc(providerRateSnapshots.effectiveFrom))
    .limit(1);
  if (!r) return null;
  return {
    ...r,
    textInputRate: Number(r.textInputRate),
    cachedInputRate: Number(r.cachedInputRate),
    textOutputRate: Number(r.textOutputRate),
    imageInputRate: Number(r.imageInputRate),
    imageOutputRate: Number(r.imageOutputRate),
    imageUnitRate: Number(r.imageUnitRate),
    characterRate: Number(r.characterRate),
    videoSecondRate: Number(r.videoSecondRate),
  };
}

/** The transaction lock serializes reservations made by browsers, agents and production runs. */
async function reserve(
  tx: DbOrTx,
  config: BudgetConfig | undefined,
  projectId: string | null,
  provider: string,
  model: string,
  quantities: UsageTokens,
  allowOverBudget = false,
  excludeJobId?: string,
) {
  const rate = await rateFor(tx, provider, model);
  // No cap applies: record the estimate (a cap set later counts it) without taking the instance-wide lock.
  const stored = await storedInstanceBudget(tx);
  const serverLimit = stored !== undefined ? stored : (config?.INSTANCE_BUDGET_USD_MONTHLY ?? null);
  const [owner] = projectId
    ? await tx.select({ settings: projects.settings }).from(projects).where(eq(projects.id, projectId))
    : [];
  const projectLimit = allowOverBudget ? undefined : owner?.settings.budgetUsd;
  if (serverLimit === null && typeof projectLimit !== "number") return estimateCostUsd(quantities, rate).toFixed(8);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtext('openmanga:budget'))`);
  const server = await instanceBudget(tx, config?.INSTANCE_BUDGET_USD_MONTHLY, excludeJobId);
  const project = projectId ? await projectBudget(tx, projectId, excludeJobId) : null;
  if (!rate && (server.limitUsd !== null || (project?.limitUsd != null && !allowOverBudget)))
    throw new BudgetReservationError(
      422,
      "budget_price_required",
      `No price is configured for ${provider}/${model}. Add a rate before running it under a budget cap.`,
    );
  const cost = estimateCostUsd(quantities, rate);
  const fits = (spent: number, held: number, limit: number) =>
    Math.round((spent + held + cost) * 1e8) <= Math.round(limit * 1e8);
  if (server.limitUsd !== null && !fits(server.spentUsd, server.reservedUsd, server.limitUsd))
    throw new BudgetReservationError(
      402,
      "instance_budget_exceeded",
      `This work exceeds the server's monthly AI budget ($${server.spentUsd.toFixed(2)} spent, $${server.reservedUsd.toFixed(2)} reserved).`,
      server,
    );
  if (project?.limitUsd != null && !allowOverBudget && !fits(project.spentUsd, project.reservedUsd, project.limitUsd))
    throw new BudgetReservationError(
      402,
      "budget_exceeded",
      `This work exceeds the project's AI budget ($${project.spentUsd.toFixed(2)} spent, $${project.reservedUsd.toFixed(2)} reserved).`,
      project,
    );
  return cost.toFixed(8);
}

const FREE_KINDS = new Set(["audio_check", "duplicate_scan", "narration_import"]);
/** These reserve nothing themselves (their member jobs hold the allowance) but submit paid work, so a cap stops them. */
const BATCH_SUBMIT_KINDS = new Set(["image_batch_submit", "text_batch_submit"]);

/** A job that costs nothing: a no-AI kind, no provider, a mock or local one, or a subscription adapter. */
export function isFreeJob(config: BudgetConfig | undefined, j: Pick<NewGenerationJob, "provider" | "kind">) {
  if (BATCH_SUBMIT_KINDS.has(j.kind)) return false;
  // Subscription adapters have no per-call rate in this application's accounting.
  return Boolean(
    config?.AI_MOCK_MODE ||
      !j.provider ||
      ["mock", "manual", "local", "codex", "claude_code", "chatgpt"].includes(j.provider) ||
      FREE_KINDS.has(j.kind),
  );
}

export async function reserveGenerationBudget(
  tx: DbOrTx,
  config: BudgetConfig | undefined,
  j: NewGenerationJob,
  excludeJobId?: string,
) {
  const provider = j.provider ?? "";
  if (isFreeJob(config, j) || BATCH_SUBMIT_KINDS.has(j.kind)) return "0";
  const image =
    j.kind.endsWith("_reference") ||
    ["panel_generation", "panel_edit", "cover", "coverage_sheet", "thumbnail", "expert_image"].includes(j.kind);
  const kind = j.kind in DEFAULT_UNIT_USAGE ? (j.kind as PlanKind) : "page_prompts";
  const usage: UsageTokens = image
    ? imageUnitUsage(provider, String(j.parameters?.quality ?? config?.IMAGE_QUALITY ?? "low"))
    : { ...DEFAULT_UNIT_USAGE[kind] };
  if (j.kind === "panel_clip") {
    usage.videoSeconds = Number(j.input?.seconds ?? 5) * Number(j.input?.partCount ?? 1);
    usage.images = Number(j.input?.partCount ?? 1);
    usage.textInputTokens = usage.textOutputTokens = 0;
  }
  let model = j.model ?? "";
  if (j.kind === "panel_clip")
    model = videoRateModel(model, (j.input?.resolution ?? "720p") as VideoResolution, j.input?.audio === true);
  if (j.parameters?.batchMode === true) {
    // Batch prices have their own seeded snapshots; don't halve the quantities and the rate twice.
    if (!model.endsWith(":batch")) model += ":batch";
  }
  return reserve(tx, config, j.projectId, provider, model, usage, j.parameters?.allowOverBudget === true, excludeJobId);
}

export async function reserveAudioBudget(
  tx: DbOrTx,
  config: BudgetConfig | undefined,
  a: { projectId: string; userId: string | null; segmentId: string; options?: Record<string, unknown> },
  excludeJobId?: string,
) {
  const ai = a.options?.ai as { credentialId?: string; model?: string } | undefined;
  if (config?.AI_MOCK_MODE || !ai?.credentialId) return "0";
  const [credential] = await tx
    .select()
    .from(providerCredentials)
    .where(and(eq(providerCredentials.id, ai.credentialId), sql`${providerCredentials.userId} = ${a.userId}`));
  if (!credential) throw new Error("Voice credential no longer exists");
  const [segment] = await tx
    .select({ text: narrationSegments.text })
    .from(narrationSegments)
    .where(eq(narrationSegments.id, a.segmentId));
  const usage: UsageTokens = {
    textInputTokens: Math.ceil((segment?.text.length ?? 0) / 3),
    textOutputTokens: 0,
    cachedInputTokens: 0,
    imageInputTokens: 0,
    imageOutputTokens: 0,
    characters: segment?.text.length ?? 0,
  };
  return reserve(
    tx,
    config,
    a.projectId,
    credential.kind,
    ai.model?.trim() || providerCatalog(credential.kind)?.ttsModels[0] || "",
    usage,
    a.options?.allowOverBudget === true,
    excludeJobId,
  );
}

/** A retry needs a fresh allowance; recorded spend remains spent while the next attempt is reserved. */
export async function renewGenerationBudget(tx: DbOrTx, config: BudgetConfig, j: NewGenerationJob & { id: string }) {
  const cost = await reserveGenerationBudget(tx, config, j, j.id);
  const [used] = await tx.execute<{ spent: string }>(
    sql`select coalesce(sum(estimated_cost_usd), 0) as spent from ai_usage where generation_job_id = ${j.id}`,
  );
  await tx
    .update(generationJobs)
    .set({ estimatedCostUsd: (Number(cost) + Number(used?.spent ?? 0)).toFixed(8) })
    .where(eq(generationJobs.id, j.id));
}

export async function renewAudioBudget(
  tx: DbOrTx,
  config: BudgetConfig,
  a: Parameters<typeof reserveAudioBudget>[2] & { id: string },
) {
  const cost = await reserveAudioBudget(tx, config, a, a.id);
  const [used] = await tx.execute<{ spent: string }>(
    sql`select coalesce(sum(estimated_cost_usd), 0) as spent from ai_usage where metadata->>'audioJobId' = ${a.id}`,
  );
  await tx
    .update(audioJobs)
    .set({ estimatedCostUsd: (Number(cost) + Number(used?.spent ?? 0)).toFixed(8) })
    .where(eq(audioJobs.id, a.id));
}
