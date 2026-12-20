import { type ChatImage, type ChatMessage, formatPrompt } from "@openmanga/ai-text";
import type { AppConfig } from "@openmanga/config";
import type { Database, DbOrTx } from "@openmanga/db";
import {
  and,
  asc,
  assets,
  chapters,
  characters,
  characterVersions,
  desc,
  eq,
  expertChats,
  expertMessages,
  generationJobs,
  generationOutputs,
  inArray,
  isNull,
  locations,
  locationVersions,
  projects,
  props,
  sql,
} from "@openmanga/db";
import { ProviderError } from "@openmanga/domain";
import type { Logger } from "@openmanga/logger";
import { expertChatV2 as expertChat, splitImagePrompt, styleSection } from "@openmanga/prompts";
import type { EventBus } from "@openmanga/queue";
import type { AssetService } from "./assets.ts";
import { BudgetReservationError } from "./job-budget.ts";
import type { JobService } from "./jobs.ts";
import { GenerationPlanner } from "./planner.ts";
import type { AiChoice, ProviderResolver } from "./providers.ts";
import type { UsageService } from "./usage.ts";

export type ExpertDeps = {
  db: Database;
  config: AppConfig;
  logger: Logger;
  events: EventBus;
  assets: AssetService;
  jobs: JobService;
  resolver: ProviderResolver;
  usage: UsageService;
  planner?: GenerationPlanner;
};
const plannerOf = (deps: ExpertDeps) =>
  deps.planner ?? new GenerationPlanner(deps.db, deps.assets, deps.jobs, null, deps.resolver);

/** The channel an open chat listens on for its reply as it is written. */
export const chatChannel = (chatId: string) => `om:events:chat:${chatId}`;

/**
 * Passes a reply on as it is written: to the page watching the chat (at most every 100 ms), and to the database now
 * and then, so a page that opens mid-reply, or polls instead of listening, still sees it grow.
 */
function streamTo(deps: ExpertDeps, run: ReplyRun) {
  let sentAt = 0;
  let savedAt = Date.now();
  let timer: ReturnType<typeof setTimeout> | null = null;
  let latest = "";
  let stopped = false;
  let saving: Promise<unknown> = Promise.resolve();
  const send = () => {
    timer = null;
    if (stopped) return;
    sentAt = Date.now();
    deps.events.publishTo(chatChannel(run.chatId), { messageId: run.messageId, content: latest }).catch(() => {});
    if (Date.now() - savedAt > 2000) {
      savedAt = Date.now();
      saving = deps.db
        .update(expertMessages)
        .set({ content: latest })
        .where(and(eq(expertMessages.id, run.messageId), eq(expertMessages.status, "pending")))
        .catch(() => {});
    }
  };
  return {
    onText: (soFar: string) => {
      latest = soFar;
      if (timer || stopped) return;
      const wait = 100 - (Date.now() - sentAt);
      if (wait <= 0) send();
      else timer = setTimeout(send, wait);
    },
    /**
     * Once the reply is complete: send the text still waiting out its 100 ms (it is the end of the reply, and a
     * watcher would otherwise be left on a partial one), then stop, so nothing late overwrites the final text; wait
     * out a save under way.
     */
    stop: () => {
      if (timer) {
        clearTimeout(timer);
        send();
      }
      stopped = true;
      return saving;
    },
  };
}

/**
 * Room for a reply: the same cap the planning steps use. A reasoning model spends part of it thinking, and an expert
 * asked for eight fully worked ideas writes thousands of words, so a chat-sized cap cut long answers off as failures.
 */
const REPLY_MAX_TOKENS = 64_000;

/** Images sent with a chat's picture: what the user attached, then named characters and places, then the style. */
const MAX_IMAGE_REFERENCES = 6;
const escapeRegExp = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** How much of a conversation is sent back with each new message. */
const HISTORY_MESSAGES = 40;
/** Images sent with the conversation: the most recent ones, since each costs input tokens on every reply. */
const HISTORY_IMAGES = 4;
/** A reply from an older release (no queue job) still pending after this long was cut off, and is shown as failed. */
export const STALE_REPLY_MS = 20 * 60_000;

/**
 * What an expert is told about a project: enough to talk about it (who, where, what happens), not its whole data.
 * Descriptions are cut short so a large project cannot crowd out the conversation.
 */
export async function projectSummary(deps: ExpertDeps, projectId: string) {
  const { db } = deps;
  const [p] = await db.select().from(projects).where(eq(projects.id, projectId));
  if (!p) return null;
  const { style } = await plannerOf(deps).styleContext(projectId);
  const cut = (s: string | null | undefined, n = 300) => (s ?? "").trim().slice(0, n);
  const cast = await db
    .select({ c: characters, v: characterVersions })
    .from(characters)
    .leftJoin(characterVersions, eq(characterVersions.id, characters.currentVersionId))
    .where(and(eq(characters.projectId, projectId), isNull(characters.deletedAt)))
    .limit(30);
  const places = await db
    .select({ l: locations, v: locationVersions })
    .from(locations)
    .leftJoin(locationVersions, eq(locationVersions.id, locations.currentVersionId))
    .where(and(eq(locations.projectId, projectId), isNull(locations.deletedAt)))
    .limit(30);
  const things = await db
    .select({ name: props.name })
    .from(props)
    .where(and(eq(props.projectId, projectId), isNull(props.deletedAt)))
    .limit(40);
  const chs = await db
    .select({ order: chapters.order, title: chapters.title, summary: chapters.summary })
    .from(chapters)
    .where(eq(chapters.projectId, projectId))
    .orderBy(asc(chapters.order))
    .limit(60);
  return {
    title: p.title,
    description: cut(p.description, 1000),
    type: p.projectType,
    format: p.settings.format,
    language: p.language,
    worldNotes: cut(p.settings.worldNotes, 1500),
    // What anything visual has to match: the preset, its main rules, and the project's own direction.
    artStyle: {
      preset: style.presetName,
      summary: cut(style.definition?.summary, 600),
      lines: cut(style.definition?.lineTreatment, 200),
      color: cut(style.definition?.colorPolicy, 200),
      shading: cut(style.definition?.shading, 200),
      lighting: cut(style.definition?.lighting, 200),
      custom: cut(style.customDescription, 800),
      colorMode: style.colorDirective,
    },
    characters: cast.map(({ c, v }) => ({
      name: c.name,
      role: c.role,
      summary: cut(v?.description.summary),
      look: [v?.description.hair, v?.description.eyes, v?.description.wardrobe].filter(Boolean).join("; "),
      personality: cut(v?.description.personality, 200),
    })),
    locations: places.map(({ l, v }) => ({ name: l.name, summary: cut(v?.description.summary) })),
    props: things.map((t) => t.name),
    chapters: chs.map((c) => ({ order: c.order, title: c.title, summary: cut(c.summary, 400) })),
  };
}

export type ReplyRun = {
  chatId: string;
  /** The assistant message being written, created as pending. */
  messageId: string;
  userId: string;
  ai: AiChoice | { manual: true } | null;
  imageAi: AiChoice | null;
  jobId?: string;
  /** The owner confirmed going over the project budget when asking: the image job keeps that confirmation. */
  allowOverBudget?: boolean;
};

/**
 * Queues a reply's image as its own job. Used when a reply is written and when only its image is retried, so a new
 * picture never buys the text again.
 */
export async function queueReplyImage(
  deps: Pick<ExpertDeps, "jobs" | "resolver">,
  tx: DbOrTx,
  r: {
    chat: { id: string; projectId: string | null };
    messageId: string;
    userId: string;
    imageAi: AiChoice | null;
    prompt: string;
    aspectRatio: number;
    allowOverBudget?: boolean;
  },
) {
  const provider = await deps.resolver.image(r.imageAi ?? { credentialId: null }, r.userId);
  return deps.jobs.createGenerationJob(tx, {
    projectId: r.chat.projectId,
    userId: r.userId,
    kind: "expert_image",
    priority: 1,
    targetType: "expert_message",
    targetId: r.messageId,
    provider: provider.provider,
    model: provider.model,
    compiledPrompt: r.prompt,
    parameters: { ai: r.imageAi, ...(r.allowOverBudget ? { allowOverBudget: true } : {}) },
    input: { chatId: r.chat.id, messageId: r.messageId, prompt: r.prompt, aspectRatio: r.aspectRatio },
  });
}

/** What the chat may show about an image that could not be queued: never a database or driver error's text. */
export function imageQueueError(e: unknown) {
  if (e instanceof BudgetReservationError) return e.message;
  if (e instanceof ProviderError) return e.userMessage;
  return "The image could not be queued. Retry it.";
}

/** The prompt for the reply in `messageId`: the chat's frame, then every earlier message, with recent images. */
async function buildConversation(deps: ExpertDeps, run: ReplyRun) {
  const [chat] = await deps.db.select().from(expertChats).where(eq(expertChats.id, run.chatId));
  if (!chat || chat.userId !== run.userId) throw new Error("Chat no longer exists");
  const [reply] = await deps.db.select().from(expertMessages).where(eq(expertMessages.id, run.messageId));
  if (!reply || reply.chatId !== chat.id) throw new Error("Reply no longer exists");
  if (run.jobId && reply.options.jobId !== run.jobId) throw new Error("This reply was replaced by a newer job");
  const earlier = (
    await deps.db
      .select()
      .from(expertMessages)
      .where(eq(expertMessages.chatId, chat.id))
      .orderBy(desc(expertMessages.createdAt))
      .limit(HISTORY_MESSAGES + 1)
  )
    .reverse()
    // Only what was actually said: failed and unanswered replies are not part of the conversation.
    .filter((m) => m.id !== reply.id && m.createdAt <= reply.createdAt && (m.role === "user" || m.status === "done"));
  const project = chat.projectId ? await projectSummary(deps, chat.projectId) : null;
  const messages: ChatMessage[] = expertChat.build({
    expertPrompt: chat.systemPrompt,
    project,
    wantImage: Boolean(reply.options.generateImage),
    history: earlier.map((m) => ({ role: m.role, content: m.content || "(image)" })),
  });
  // Attach the most recent images the user sent, as small prompt-sized copies. message k+1 is earlier[k].
  let left = HISTORY_IMAGES;
  const params = deps.assets.referenceParams({});
  for (let k = earlier.length - 1; k >= 0 && left > 0; k--) {
    const m = earlier[k]!;
    if (m.role !== "user" || !m.attachments.length) continue;
    const images: ChatImage[] = [];
    for (const id of m.attachments.slice(-left)) {
      const asset = await deps.assets.get(id);
      if (!asset || asset.deletedAt) continue;
      const v = await deps.assets.ensurePromptReference(asset, params);
      images.push({ mime: v.mimeType, data: await deps.assets.readVariant(v), assetId: asset.id });
    }
    left -= images.length;
    messages[k + 1]!.images = images;
  }
  return { chat, reply, messages };
}

/**
 * Writes one reply, as an `expert_reply` queue job in the worker, so the browser never waits on a model (a reasoning
 * model can think for minutes, longer than a proxy holds a request open) and a deploy does not cut it off; the page
 * polls the chat. A failed or cancelled job is moved onto its message when the chat is next read or acted on.
 */
export async function runExpertReply(deps: ExpertDeps, run: ReplyRun) {
  const [existing] = await deps.db.select().from(expertMessages).where(eq(expertMessages.id, run.messageId));
  if (existing?.chatId === run.chatId && (existing.status === "done" || existing.status === "awaiting_input"))
    return true;
  if (
    existing?.chatId === run.chatId &&
    existing.content &&
    existing.options.jobId &&
    existing.options.jobId !== run.jobId
  ) {
    const [image] = await deps.db.select().from(generationJobs).where(eq(generationJobs.id, existing.options.jobId));
    if (image?.kind === "expert_image" && image.targetId === existing.id && image.userId === run.userId) return true;
  }
  const { chat, messages } = await buildConversation(deps, run);
  if (run.ai && "manual" in run.ai) {
    // No provider: show the whole conversation to copy into any chat, and wait for its answer to be pasted.
    await deps.db
      .update(expertMessages)
      .set({ status: "awaiting_input", prompt: formatPrompt(messages), provider: "manual", model: "manual" })
      .where(eq(expertMessages.id, run.messageId));
    return;
  }
  const provider = await deps.resolver.text(run.ai ?? { credentialId: null }, run.userId);
  const stream = streamTo(deps, run);
  const r = await provider
    .generateText({ messages, maxTokens: REPLY_MAX_TOKENS, onText: stream.onText })
    // finally waits for the promise stop returns: a save still under way lands before the final text.
    .finally(() => stream.stop());
  await deps.usage.record({
    provider: r.call.provider,
    model: r.call.model,
    operation: "expert_chat",
    requestId: r.call.requestId,
    projectId: chat.projectId,
    generationJobId: run.jobId,
    userId: run.userId,
    textInputTokens: r.call.inputTokens,
    textOutputTokens: r.call.outputTokens,
    cachedInputTokens: r.call.cachedTokens,
    rawUsage: r.call.rawUsage,
    latencyMs: r.call.latencyMs,
    success: r.call.success,
    metadata: { templateName: expertChat.name, templateVersion: expertChat.version, chatId: chat.id },
  });
  return finishReply(deps, run, r.text, { provider: r.call.provider, model: r.call.model });
}

/**
 * Stores a reply's text (from a provider or pasted), then queues its `expert_image` job when one was asked for. The
 * text is saved first, so an image that cannot be queued never loses the answer; `imageError` is kept beside it.
 */
export async function finishReply(
  deps: ExpertDeps,
  run: Pick<ReplyRun, "chatId" | "messageId" | "userId" | "imageAi" | "jobId" | "allowOverBudget">,
  text: string,
  by: { provider: string; model: string; images?: string[] },
) {
  const [reply] = await deps.db.select().from(expertMessages).where(eq(expertMessages.id, run.messageId));
  if (!reply) return false;
  const { text: body, imagePrompt } = reply.options.generateImage
    ? splitImagePrompt(text)
    : { text: text.trim(), imagePrompt: null };
  const options = { ...reply.options, ...(imagePrompt ? { imagePrompt } : {}) };
  const brought = by.images ?? [];
  const wantsImage = Boolean(reply.options.generateImage) && !brought.length;
  const save = async (draw: boolean, imageError?: string) =>
    deps.db.transaction(async (tx) => {
      const [current] = await tx.select().from(expertMessages).where(eq(expertMessages.id, reply.id)).for("update");
      if (!current || (run.jobId && current.options.jobId !== run.jobId)) return false;
      if (run.jobId) {
        const [job] = await tx
          .select({ status: generationJobs.status })
          .from(generationJobs)
          .where(eq(generationJobs.id, run.jobId))
          .for("update");
        if (!job || job.status === "cancel_requested" || job.status === "cancelled") return false;
      }
      let jobId = current.options.jobId;
      if (draw) {
        const [chat] = await tx.select().from(expertChats).where(eq(expertChats.id, run.chatId));
        if (!chat || chat.userId !== run.userId) throw new Error("Chat no longer exists");
        const job = await queueReplyImage(deps, tx, {
          chat,
          messageId: reply.id,
          userId: run.userId,
          imageAi: run.imageAi,
          // A reply that forgot its image line still gets a picture: of what it said.
          prompt: imagePrompt ?? body.slice(0, 1500),
          aspectRatio: reply.options.aspectRatio ?? 1,
          allowOverBudget: run.allowOverBudget,
        });
        jobId = job.id;
      }
      await tx
        .update(expertMessages)
        .set({
          content: body,
          options: { ...options, jobId, ...(imageError ? { imageError } : {}) },
          images: brought,
          provider: by.provider,
          model: by.model,
          status: draw ? "pending" : "done",
          prompt: null,
        })
        .where(eq(expertMessages.id, reply.id));
      await tx.update(expertChats).set({ lastMessageAt: new Date() }).where(eq(expertChats.id, run.chatId));
      return true;
    });
  try {
    const saved = await save(wantsImage);
    if (wantsImage && saved) deps.jobs.kick();
    return saved;
  } catch (e) {
    // The text is already paid for; a refused image must preserve it and explain the missing picture.
    if (!wantsImage) throw e;
    deps.logger.warn("expert reply image not queued", {
      messageId: reply.id,
      error: e instanceof Error ? e.message : String(e),
    });
    return save(false, imageQueueError(e));
  }
}

/** An image is its own job, so its retries never buy the expert's text again. */
export async function runExpertImage(
  deps: ExpertDeps,
  run: ReplyRun & { jobId: string },
  prompt: string,
  aspectRatio: number,
) {
  const [chat] = await deps.db.select().from(expertChats).where(eq(expertChats.id, run.chatId));
  const [reply] = await deps.db.select().from(expertMessages).where(eq(expertMessages.id, run.messageId));
  if (!chat || chat.userId !== run.userId || !reply || reply.chatId !== chat.id || reply.options.jobId !== run.jobId)
    return false;
  if (reply.status === "done" && reply.images.length) return true;
  const images = await drawReplyImage(deps, run, prompt, aspectRatio, chat.projectId);
  return deps.db.transaction(async (tx) => {
    const [job] = await tx
      .select({ status: generationJobs.status })
      .from(generationJobs)
      .where(eq(generationJobs.id, run.jobId))
      .for("update");
    if (!job || job.status === "cancel_requested" || job.status === "cancelled") return false;
    const [saved] = await tx
      .update(expertMessages)
      .set({ images, status: "done" })
      .where(and(eq(expertMessages.id, run.messageId), sql`${expertMessages.options}->>'jobId' = ${run.jobId}`))
      .returning();
    if (!saved) return false;
    await tx
      .insert(generationOutputs)
      .values(
        images.map((assetId, outputIndex) => ({
          jobId: run.jobId,
          assetId,
          outputIndex,
          activated: true,
        })),
      )
      .onConflictDoNothing();
    return true;
  });
}

/** Draws a reply's image, with the images the user attached in this chat's latest message as references. */
async function drawReplyImage(
  deps: ExpertDeps,
  run: Pick<ReplyRun, "chatId" | "messageId" | "userId" | "imageAi" | "jobId">,
  prompt: string,
  aspectRatio: number,
  projectId: string | null,
) {
  if (run.jobId) {
    const existing = await deps.db.select().from(assets).where(eq(assets.generationJobId, run.jobId));
    if (existing.length) return existing.map((a) => a.id);
  }
  const provider = await deps.resolver.image(run.imageAi ?? { credentialId: null }, run.userId);
  const [asked] = await deps.db
    .select({ attachments: expertMessages.attachments })
    .from(expertMessages)
    .where(and(eq(expertMessages.chatId, run.chatId), eq(expertMessages.role, "user")))
    .orderBy(desc(expertMessages.createdAt))
    .limit(1);
  const params = deps.assets.referenceParams({});
  const references: { data: Uint8Array; mime: string; label: string }[] = [];
  const notes: string[] = [];
  const add = async (asset: typeof assets.$inferSelect, note: string) => {
    if (references.length >= MAX_IMAGE_REFERENCES) return;
    const v = await deps.assets.ensurePromptReference(asset, params);
    references.push({ data: await deps.assets.readVariant(v), mime: v.mimeType, label: note });
    notes.push(`Reference image ${references.length}: ${note}.`);
  };
  // What the user attached to the question comes first: it is what they asked about.
  if (asked?.attachments.length)
    for (const a of await deps.db.select().from(assets).where(inArray(assets.id, asked.attachments)))
      await add(a, "attached by the user; follow it as the user asked");
  let styled = prompt;
  if (projectId) {
    // Project characters and places the prompt names are drawn from their approved references, and the whole image
    // follows the project's art style, the same direction its panels are drawn in.
    const said = prompt.toLowerCase();
    const named = (name: string) =>
      new RegExp(`(^|[^\\p{L}])${escapeRegExp(name.toLowerCase())}($|[^\\p{L}])`, "u").test(said);
    const cast = await deps.db
      .select({ name: characters.name, versionId: characters.currentVersionId })
      .from(characters)
      .where(and(eq(characters.projectId, projectId), isNull(characters.deletedAt)));
    for (const c of cast.filter((c) => c.versionId && named(c.name))) {
      const ref = await plannerOf(deps).approvedReference("character", c.versionId!);
      if (ref) await add(ref, `${c.name}; keep their face, hair, build and default outfit exactly`);
    }
    const places = await deps.db
      .select({ name: locations.name, versionId: locations.currentVersionId })
      .from(locations)
      .where(and(eq(locations.projectId, projectId), isNull(locations.deletedAt)));
    for (const l of places.filter((l) => l.versionId && named(l.name))) {
      const ref = await plannerOf(deps).approvedReference("location", l.versionId!);
      if (ref) await add(ref, `${l.name}; keep its layout and landmarks`);
    }
    const { style, styleRef } = await plannerOf(deps).styleContext(projectId);
    if (styleRef) await add(styleRef, "the project's art style; match its line work, colour and shading only");
    styled = [prompt, styleSection(style), notes.length ? `REFERENCE IMAGES:\n${notes.join("\n")}` : ""]
      .filter(Boolean)
      .join("\n\n");
  } else if (notes.length) styled = `${prompt}\n\nREFERENCE IMAGES:\n${notes.join("\n")}`;
  const r = await provider.generate({
    prompt: styled,
    aspectRatio,
    quality: deps.config.IMAGE_QUALITY,
    references,
    label: "expert chat image",
  });
  await deps.usage.record({
    provider: r.provider,
    model: r.model,
    operation: "expert_image",
    generationJobId: run.jobId,
    requestId: r.requestId,
    projectId,
    userId: run.userId,
    textInputTokens: r.usage.textInputTokens,
    imageInputTokens: r.usage.imageInputTokens,
    imageOutputTokens: r.usage.imageOutputTokens,
    textOutputTokens: r.usage.textOutputTokens ?? 0,
    images: 1,
    cachedInputTokens: r.usage.cachedInputTokens,
    rawUsage: r.usage.raw,
    latencyMs: r.latencyMs,
    metadata: { chatId: run.chatId, referenceCount: references.length },
  });
  // Kept with the chat's project when it has one, so the picture shows up in that project's image library too.
  const asset = await deps.assets.store({
    projectId,
    ownerUserId: run.userId,
    type: "source_image",
    generationJobId: run.jobId,
    data: r.data,
    mimeType: r.mime,
    width: r.width,
    height: r.height,
    metadata: { expertChatId: run.chatId, generated: true, prompt },
  });
  await deps.assets.ensureThumbnail(asset).catch(() => {});
  return [asset.id];
}
