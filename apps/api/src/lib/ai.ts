import { eq, projects } from "@openmanga/db";
import { BATCH_CAPABLE_PROVIDERS, PROVIDER_CATALOG, ProviderError, type ProviderKind } from "@openmanga/domain";
import { instanceBudget, instanceBudgetReason, projectBudget, projectStorageUse } from "@openmanga/services";
import type { Context } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context.ts";
import { projectAccess } from "./access.ts";
import { ApiError, badRequest, user } from "./http.ts";

/** Per-run provider/model choice sent with generation requests. No credentialId = the mock providers, or a 422. */
export const AiChoiceInput = z
  .object({
    credentialId: z.string().uuid().nullable().default(null),
    /** Recorded next to the run for reporting; a real run's provider comes from the credential it names. */
    provider: z
      .enum(PROVIDER_CATALOG.map((p) => p.kind) as [ProviderKind, ...ProviderKind[]])
      .nullable()
      .optional(),
    model: z.string().trim().max(200).nullable().optional(),
    /**
     * Run without any provider: the job compiles its prompt, parks, and waits for an answer to be pasted in.
     * Text only — an image cannot be produced by pasting, and is uploaded to the panel instead.
     */
    manual: z.boolean().optional(),
  })
  .nullable()
  .optional();
export type AiChoiceInput = z.infer<typeof AiChoiceInput>;

const isDefault = (ai: AiChoiceInput) => !ai || (!ai.credentialId && !ai.provider && !ai.model?.trim());

/** This build has no shared provider keys: a run needs one of the caller's own, except in the mock demo mode. */
export const credentialsRequired = () =>
  new ApiError(
    422,
    "credentials_required",
    "This server has no shared API keys. Add your own provider key in Account → AI providers and pick it for this run.",
  );

/** Resolves (and validates) a text choice into the provider/model columns and job parameters. */
export async function textRun(c: Context<AppEnv>, ai: AiChoiceInput) {
  const deps = c.get("deps");
  // A keyless run resolves no provider because it has none: the job compiles its prompt, parks, and waits for an
  // answer. Recorded on the job so the worker and every retry keep taking the same route.
  if (ai?.manual)
    return { provider: "manual", model: "manual", parameters: { manual: true as const, ai: { manual: true } } };
  if (isDefault(ai)) {
    if (!deps.providers.text) throw credentialsRequired();
    return { provider: deps.providers.text.provider, model: deps.providers.text.model, parameters: {} };
  }
  try {
    const p = await deps.resolver.text(ai!, user(c).id);
    return {
      provider: p.provider,
      model: p.model,
      parameters: {
        ai: {
          credentialId: ai!.credentialId ?? null,
          provider: ai!.credentialId ? null : (ai!.provider ?? null),
          model: ai!.model?.trim() || p.model,
        },
      },
    };
  } catch (e) {
    if (e instanceof ProviderError) throw badRequest(e.message);
    throw e;
  }
}

/** Validates an image choice up front so a bad key fails the request instead of the queued job. */
export async function checkImageChoice(c: Context<AppEnv>, ai: AiChoiceInput) {
  const mock = c.get("deps").providers.image;
  if (isDefault(ai)) {
    if (!mock) throw credentialsRequired();
    return { provider: mock.provider, model: mock.model };
  }
  try {
    const p = await c.get("deps").resolver.image(ai!, user(c).id);
    return { provider: p.provider, model: p.model };
  } catch (e) {
    if (e instanceof ProviderError) throw badRequest(e.message);
    throw e;
  }
}

/**
 * Resolves a narration voice provider. Default = server Kokoro (503 if disabled). A BYOK provider uses a segment's or
 * project's saved voice only when it has that voice.
 *
 * `voiceFor` picks a segment's voice. A request about one segment names its voice, so that goes first; with `many`, a
 * segment with its own voice keeps it and the requested voice speaks the rest. Then the project's, then the provider's
 * first.
 */
export async function ttsRun(c: Context<AppEnv>, ai: AiChoiceInput, voice?: string, { many = false } = {}) {
  const deps = c.get("deps");
  let tts: Awaited<ReturnType<typeof deps.resolver.tts>>;
  try {
    tts = await deps.resolver.tts(ai ?? null, user(c).id);
  } catch (e) {
    if (e instanceof ProviderError) throw badRequest(e.message);
    throw e;
  }
  if (!tts) throw new ApiError(503, "tts_disabled", "Narration synthesis is disabled");
  const requested = voice?.trim() || null;
  if (!ai?.credentialId)
    return {
      provider: tts.provider,
      voice: null as string | null,
      options: {},
      voiceFor: (own: string | null, project: string) => (many ? (own ?? requested) : (requested ?? own)) ?? project,
    };
  let ids: string[] = [];
  // The list is a request to the provider: skipped when the requested voice wins over any saved one.
  if (many || !requested)
    try {
      ids = (await tts.voices()).map((v) => v.id);
    } catch (e) {
      if (!(e instanceof ProviderError)) throw e;
      // Some keys may speak but not list voices: the requested voice is then the only one known to work.
      if (!requested) throw badRequest(`Could not load voices: ${e.message}`);
    }
  const fallback = requested ?? ids[0];
  if (!fallback) throw badRequest("Pick a voice for this provider");
  // Voices saved on segments and projects may be Kokoro's or another provider's.
  const usable = (id: string | null) => (id && ids.includes(id) ? id : null);
  return {
    provider: tts.provider,
    voice: fallback,
    options: { ai: { credentialId: ai.credentialId, model: ai.model?.trim() || null } },
    voiceFor: (own: string | null, project: string) =>
      (many ? (usable(own) ?? requested) : (requested ?? usable(own))) ?? usable(project) ?? fallback,
  };
}

/** The server's monthly ceiling alone: for AI work outside any project (an expert extraction from a chat about none). */
export async function assertServerBudget(c: Context<AppEnv>, extraUsd = 0) {
  const deps = c.get("deps");
  const server = await instanceBudget(deps.db, deps.config.INSTANCE_BUDGET_USD_MONTHLY);
  if (server.limitUsd !== null && server.spentUsd + server.reservedUsd + extraUsd >= server.limitUsd)
    throw new ApiError(
      402,
      "instance_budget_exceeded",
      server.exceeded
        ? `No new AI work: ${instanceBudgetReason(server)}. An administrator can raise it in Admin → Usage; it resets on the 1st (UTC).`
        : `This would pass this server's monthly AI budget of $${server.limitUsd.toFixed(2)} ($${server.spentUsd.toFixed(2)} spent this month${server.reservedUsd ? `, $${server.reservedUsd.toFixed(2)} held by queued jobs` : ""}, ~$${extraUsd.toFixed(2)} more requested). An administrator can raise it in Admin → Usage.`,
      server,
    );
  return server;
}

/**
 * Whether the caller confirmed going over the project's budget (`x-allow-over-budget: 1`) and may: the cap is the
 * owner's, so only someone who can manage the project can confirm past it. An editor's request asks the owner.
 */
export async function overBudgetAllowed(c: Context<AppEnv>, projectId: string) {
  if (c.req.header("x-allow-over-budget") !== "1") return false;
  return projectAccess(c, projectId, "manage").then(
    () => true,
    () => false,
  );
}

/**
 * Refuses new AI work once a project's budget cap is reached, unless the caller explicitly confirmed going over
 * (header `x-allow-over-budget: 1`, sent by the web client after asking the user). Above that sits the server's
 * monthly ceiling, which an administrator sets and nobody else can confirm past.
 */
/**
 * A project over its own storage cap (project settings → Storage) makes nothing new until files are freed: its
 * policy deletes expendable files at the next maintenance pass, or the owner raises the cap.
 */
export async function assertStorageRoom(c: Context<AppEnv>, projectId: string) {
  const { db } = c.get("deps");
  const [p] = await db.select({ settings: projects.settings }).from(projects).where(eq(projects.id, projectId));
  const s = p?.settings.storage;
  if (!s?.enabled || !s.capGb) return;
  const use = await projectStorageUse(db, projectId, s);
  if (use.overCap)
    throw new ApiError(
      409,
      "storage_cap_exceeded",
      `This project stores ${(use.bytes / 1024 ** 3).toFixed(2)} GB, over its ${s.capGb} GB cap. Free space (Project settings → Storage → Apply now, or the trash) or raise the cap.`,
      use,
    );
}

export async function assertBudget(c: Context<AppEnv>, projectId: string, extraUsd = 0) {
  await assertStorageRoom(c, projectId);
  await assertServerBudget(c, extraUsd);
  const b = await projectBudget(c.get("deps").db, projectId);
  if (b.limitUsd === null || (await overBudgetAllowed(c, projectId))) return b;
  if (b.spentUsd + b.reservedUsd + extraUsd >= b.limitUsd)
    throw new ApiError(
      402,
      "budget_exceeded",
      `This project's AI budget of $${b.limitUsd.toFixed(2)} ${b.exceeded ? "is used up" : "would be exceeded"} ($${b.spentUsd.toFixed(2)} spent${b.reservedUsd ? `, $${b.reservedUsd.toFixed(2)} held by queued jobs` : ""}${extraUsd ? `, ~$${extraUsd.toFixed(2)} more requested` : ""}${b.unpricedCalls ? `, ${b.unpricedCalls} call${b.unpricedCalls === 1 ? "" : "s"} could not be priced` : ""}). ${c.req.header("x-allow-over-budget") === "1" ? "Only the project's owner can raise it or go over it." : "Raise it in Project settings or confirm to go over."}`,
      b,
    );
  return b;
}

/**
 * Per-run opt-in to a provider batch for a text job: half price, results within 24h. Batching is refused for a
 * provider without a batch API rather than silently ignored, since the caller is choosing to wait for a discount.
 */
export const BatchInput = z.boolean().default(false);

export function assertBatchable(c: Context<AppEnv>, batch: boolean, provider: string) {
  if (!batch) return;
  const deps = c.get("deps");
  // Demo mode has no real provider; the submitter falls back to running the job normally.
  if (!BATCH_CAPABLE_PROVIDERS.has(provider) && !deps.config.AI_MOCK_MODE)
    throw badRequest(
      `${provider} has no batch API, so this run cannot be batched. Run it normally, or pick an OpenAI or Google key.`,
    );
}

/** Parameters fragment marking a job as part of a batch run (it is written but not queued). */
export const batchParameters = (batch: boolean) => (batch ? { batchMode: true as const } : {});

/**
 * Queues the collector that turns this run's parked text jobs into one provider submission. Call once per run,
 * after the jobs themselves are created, inside or after their transaction.
 */
export async function queueTextBatchSubmit(
  c: Context<AppEnv>,
  opts: { projectId: string; batchId: string; ai: AiChoiceInput; priority?: number },
) {
  const deps = c.get("deps");
  await deps.db.transaction(async (tx) => {
    await deps.jobs.createGenerationJob(tx, {
      projectId: opts.projectId,
      userId: user(c).id,
      kind: "text_batch_submit",
      priority: opts.priority ?? 5,
      batchId: opts.batchId,
      parameters: { ai: opts.ai ?? null },
      input: { batchId: opts.batchId },
    });
  });
  await deps.jobs.kick();
}
