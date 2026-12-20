import { sql } from "drizzle-orm";
import { boolean, index, integer, jsonb, numeric, pgTable, real, text, uniqueIndex, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.ts";
import { createdAt, id, jobStatus, ts, updatedAt } from "./common.ts";
import { assets, narrationSegments } from "./media.ts";
import { chapters, projects } from "./projects.ts";

export type GenerationKind =
  | "story_analysis"
  | "story_rewrite"
  | "chapter_plan"
  | "page_prompts"
  | "narration_text"
  | "character_reference"
  | "location_reference"
  | "prop_reference"
  | "style_reference"
  | "panel_generation"
  | "panel_edit"
  | "panel_check"
  | "cover"
  /** One image of a panel's moment from nine camera setups, to pick framings from (not the panel's art). */
  | "coverage_sheet"
  /** Finds near-identical panels, repeated poses and backgrounds and duplicate thumbnails, without AI. */
  | "duplicate_scan"
  /** A 16:9 YouTube thumbnail background; its headline is composited by the app. */
  | "thumbnail"
  /** Publishing text (titles, description, tags…) for the project's video. */
  | "youtube_package"
  /** Describe an uploaded reference image as reusable style / character / location descriptions. */
  | "image_describe"
  /** Semantic narration QA for one chapter: meaning repeated, facts re-explained, lines that only describe the frame. */
  | "narration_lint"
  /** Rewrites of the narration lines a lint flagged, returned as a proposal to review before applying. */
  | "narration_fix"
  /** Measures the voiced narration: silent, clipped or stalled segments, uneven levels, chapter loudness. No model. */
  | "audio_check"
  /** Narration recorded elsewhere, transcribed (local Whisper) and cut into the segments it reads. No model spend. */
  | "narration_import"
  /** Maps the story source to the plan: what was left out, told twice, or given far more or less room than its weight. */
  | "story_coverage"
  /** Collects a bulk run's panels into one provider batch submission; owns no panel of its own. */
  | "image_batch_submit"
  /** The same for text jobs: harvests each job's request and submits them together. */
  | "text_batch_submit"
  /** Turns an expert's reply into something to apply (a project concept, premise, outline or YouTube text). */
  | "expert_extract"
  /** An expert's text reply, or its separately retriable image. Both use the ordinary transactional outbox. */
  | "expert_reply"
  | "expert_image"
  /** Proposes story bible facts and character states from the chapters, for the user to review and apply. */
  | "bible_extract"
  /** Proposes the story timeline (events in story-time order, dates, births) from the chapters, for review. */
  | "timeline_extract"
  /** Translates a chapter's bubbles and captions into another language, for a translated edition. */
  | "lettering_translate"
  /** "Edit the video in words": an instruction turned into timeline edits, kept on the job until the user applies them. */
  | "video_edit"
  /** Compares one chapter with the story bible and its neighbours; findings go to continuity_findings. */
  | "continuity_check"
  /** The timing pass: chosen narration lines rewritten to a word budget, kept on the job until the user applies them. */
  | "narration_retime"
  /** One step of the in-app project agent's thinking: its plan, or its next tool call. The API runs the tool. */
  | "agent_step"
  /** A social title and caption for each item of the repurposing plan, written into settings.repurpose. */
  | "social_copy"
  /** A video clip of a panel's shot, from its image (or its prompt alone), by a video model. */
  | "panel_clip"
  /** An ad's script written from a brief (product, audience, message, offer, call to action), saved as the story. */
  | "ad_script";

export const generationJobs = pgTable(
  "generation_jobs",
  {
    id: id(),
    /**
     * Every job belongs to a project, except an expert_extract from a chat about no project (a concept for a new
     * one): that job is its user's alone, and access to it is checked by owner instead.
     */
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    kind: text("kind").$type<GenerationKind>().notNull(),
    queue: text("queue").notNull(),
    priority: integer("priority").notNull().default(5),
    status: jobStatus("status").notNull().default("queued"),
    batchId: uuid("batch_id"),
    targetType: text("target_type"),
    targetId: uuid("target_id"),
    attempts: integer("attempts").notNull().default(0),
    maxAttempts: integer("max_attempts").notNull().default(3),
    failureCode: text("failure_code"),
    failureReason: text("failure_reason"),
    provider: text("provider"),
    model: text("model"),
    providerRequestId: text("provider_request_id"),
    /** Estimated spend held while this job is queued or running. */
    estimatedCostUsd: numeric("estimated_cost_usd", { precision: 16, scale: 8 }).notNull().default("0"),
    /** Set when POST /generations/:id/retry created a replacement, so pollers can tell a handled failure apart. */
    retriedByJobId: uuid("retried_by_job_id"),
    templateName: text("template_name"),
    templateVersion: integer("template_version"),
    compiledPrompt: text("compiled_prompt"),
    promptHash: text("prompt_hash"),
    referencesHash: text("references_hash"),
    optionsHash: text("options_hash"),
    parameters: jsonb("parameters").$type<Record<string, unknown>>().notNull().default({}),
    input: jsonb("input").$type<Record<string, unknown>>().notNull().default({}),
    result: jsonb("result").$type<Record<string, unknown>>(),
    latencyMs: integer("latency_ms"),
    cancelRequestedAt: ts("cancel_requested_at"),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("generation_jobs_status_idx").on(t.status, t.createdAt),
    index("generation_jobs_project_idx").on(t.projectId, t.createdAt),
    index("generation_jobs_target_idx").on(t.targetId),
    index("generation_jobs_batch_idx").on(t.batchId),
  ],
);

export const generationInputs = pgTable(
  "generation_inputs",
  {
    id: id(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => generationJobs.id, { onDelete: "cascade" }),
    role: text("role")
      .$type<
        | "target"
        | "mask"
        | "character_ref"
        | "location_ref"
        | "prop_ref"
        | "style_ref"
        | "layout_guide"
        | "previous_panel"
      >()
      .notNull(),
    order: integer("order").notNull(),
    assetId: uuid("asset_id").references(() => assets.id, { onDelete: "set null" }),
    variantId: uuid("variant_id"),
    subjectVersionId: uuid("subject_version_id"),
    label: text("label").notNull().default(""),
    width: integer("width"),
    height: integer("height"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("generation_inputs_job_idx").on(t.jobId), index("generation_inputs_asset_idx").on(t.assetId)],
);

export const generationOutputs = pgTable(
  "generation_outputs",
  {
    id: id(),
    jobId: uuid("job_id")
      .notNull()
      .references(() => generationJobs.id, { onDelete: "cascade" }),
    assetId: uuid("asset_id")
      .notNull()
      .references(() => assets.id, { onDelete: "cascade" }),
    outputIndex: integer("output_index").notNull().default(0),
    activated: boolean("activated").notNull().default(false),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("generation_outputs_job_idx").on(t.jobId), index("generation_outputs_asset_idx").on(t.assetId)],
);

export const promptTemplates = pgTable("prompt_templates", {
  id: id(),
  name: text("name").notNull().unique(),
  kind: text("kind").$type<"text" | "image">().notNull(),
  description: text("description").notNull().default(""),
  createdAt: createdAt(),
});

/**
 * A project's own rules for one built-in prompt (the prompt lab): a text template's rewritable rules, or extra rules
 * appended to the panel image prompt. Every save is a version; at most one is active per template, and none active
 * means the built-in prompt. Jobs record the version they ran with.
 */
export const promptOverrides = pgTable(
  "prompt_overrides",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    templateName: text("template_name").notNull(),
    version: integer("version").notNull(),
    rules: text("rules").notNull(),
    note: text("note").notNull().default(""),
    active: boolean("active").notNull().default(false),
    createdByUserId: uuid("created_by_user_id"),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("prompt_overrides_uq").on(t.projectId, t.templateName, t.version)],
);

export const promptVersions = pgTable(
  "prompt_versions",
  {
    id: id(),
    templateId: uuid("template_id")
      .notNull()
      .references(() => promptTemplates.id, { onDelete: "cascade" }),
    version: integer("version").notNull(),
    body: text("body").notNull(),
    sha256: text("sha256").notNull(),
    createdAt: createdAt(),
  },
  (t) => [uniqueIndex("prompt_versions_uq").on(t.templateId, t.version)],
);

export const audioJobs = pgTable(
  "audio_jobs",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    segmentId: uuid("segment_id")
      .notNull()
      .references(() => narrationSegments.id, { onDelete: "cascade" }),
    batchId: uuid("batch_id"),
    status: jobStatus("status").notNull().default("queued"),
    voice: text("voice").notNull(),
    speed: real("speed").notNull(),
    /** Estimated spend held while this job is queued or running. */
    estimatedCostUsd: numeric("estimated_cost_usd", { precision: 16, scale: 8 }).notNull().default("0"),
    /** { ai: { credentialId, model } } when a BYOK voice provider was chosen; empty = server default (Kokoro). */
    options: jsonb("options").$type<Record<string, unknown>>().notNull().default({}),
    attempts: integer("attempts").notNull().default(0),
    failureCode: text("failure_code"),
    failureReason: text("failure_reason"),
    audioAssetId: uuid("audio_asset_id"),
    reusedCache: boolean("reused_cache").notNull().default(false),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    index("audio_jobs_project_idx").on(t.projectId, t.createdAt),
    index("audio_jobs_status_idx").on(t.status),
    index("audio_jobs_segment_idx").on(t.segmentId),
  ],
);

export type ExportKind =
  | "png_pages"
  | "jpg_pages"
  | "pdf"
  | "cbz"
  | "epub"
  | "webtoon"
  | "zip_package"
  | "project_json"
  | "narration_audio"
  | "timeline"
  | "agent_package"
  | "video_pages"
  | "video_panels"
  /** A trailer of picked panels (3 minutes by default, longer on request), vertical by default. */
  | "video_shorts"
  /** The newest video of the scope, its thumbnail, subtitles, chapter timestamps and publishing text, zipped. */
  | "youtube_package"
  /** Repurposing: picked panels as 1:1 or 4:5 images for an Instagram carousel, zipped with the caption. */
  | "carousel"
  /** Repurposing: one panel crop with a line of narration or dialogue set in the lettering font. */
  | "quote_image"
  /** Print: a wraparound cover (back, spine sized to the page count and paper, front) with bleed, as a PDF. */
  | "print_cover"
  /** Print: the interior's preflight report (resolution, ink, fonts, safe area, page count), as JSON. */
  | "print_preflight"
  /** Finishing: one layered Photoshop file per page (panels' art, frames and guides, effects, captions, dialogue). */
  | "psd_pages"
  /** Finishing: text-free pages, SVG lettering and every layer as its own PNG, with a placement manifest. */
  | "layered_package"
  | "project_import"
  /** Not a file: publishes a finished video export to social accounts through Zernio (result.zernio). */
  | "social_publish";

export const exportJobs = pgTable(
  "export_jobs",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    chapterId: uuid("chapter_id").references(() => chapters.id, { onDelete: "set null" }),
    kind: text("kind").$type<ExportKind>().notNull(),
    options: jsonb("options").$type<Record<string, unknown>>().notNull().default({}),
    status: jobStatus("status").notNull().default("queued"),
    progress: real("progress").notNull().default(0),
    attempts: integer("attempts").notNull().default(0),
    failureReason: text("failure_reason"),
    /** Structured outcome, e.g. { projectId, warnings } for project_import. */
    result: jsonb("result").$type<Record<string, unknown>>(),
    startedAt: ts("started_at"),
    finishedAt: ts("finished_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [index("export_jobs_project_idx").on(t.projectId, t.createdAt)],
);

export const exportsTable = pgTable(
  "exports",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    exportJobId: uuid("export_job_id")
      .notNull()
      .references(() => exportJobs.id, { onDelete: "cascade" }),
    assetId: uuid("asset_id")
      .notNull()
      .references(() => assets.id, { onDelete: "cascade" }),
    kind: text("kind").$type<ExportKind>().notNull(),
    fileName: text("file_name").notNull(),
    expiresAt: ts("expires_at"),
    createdAt: createdAt(),
  },
  (t) => [index("exports_project_idx").on(t.projectId, t.createdAt)],
);

export const providerRateSnapshots = pgTable(
  "provider_rate_snapshots",
  {
    id: id(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    effectiveFrom: ts("effective_from").notNull(),
    /** USD per 1M tokens */
    textInputRate: numeric("text_input_rate", { precision: 12, scale: 6 }).notNull().default("0"),
    cachedInputRate: numeric("cached_input_rate", { precision: 12, scale: 6 }).notNull().default("0"),
    textOutputRate: numeric("text_output_rate", { precision: 12, scale: 6 }).notNull().default("0"),
    imageInputRate: numeric("image_input_rate", { precision: 12, scale: 6 }).notNull().default("0"),
    imageOutputRate: numeric("image_output_rate", { precision: 12, scale: 6 }).notNull().default("0"),
    /** USD per generated image, for providers that bill a flat price per image. */
    imageUnitRate: numeric("image_unit_rate", { precision: 12, scale: 6 }).notNull().default("0"),
    /** USD per 1M characters, for speech providers that bill by input text length. */
    characterRate: numeric("character_rate", { precision: 12, scale: 6 }).notNull().default("0"),
    /** USD per generated second of video (by model, resolution and sound: see videoRateModel). */
    videoSecondRate: numeric("video_second_rate", { precision: 12, scale: 6 }).notNull().default("0"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("provider_rate_snapshots_lookup_idx").on(t.provider, t.model, t.effectiveFrom)],
);

export const aiUsage = pgTable(
  "ai_usage",
  {
    id: id(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    operation: text("operation").notNull(),
    requestId: text("request_id"),
    projectId: uuid("project_id").references(() => projects.id, { onDelete: "set null" }),
    generationJobId: uuid("generation_job_id"),
    userId: uuid("user_id"),
    textInputTokens: integer("text_input_tokens").notNull().default(0),
    textOutputTokens: integer("text_output_tokens").notNull().default(0),
    imageInputTokens: integer("image_input_tokens").notNull().default(0),
    imageOutputTokens: integer("image_output_tokens").notNull().default(0),
    cachedInputTokens: integer("cached_input_tokens").notNull().default(0),
    /** Billable quantities the cost was computed from, so spend can be re-checked against a corrected rate. */
    images: integer("images").notNull().default(0),
    characters: integer("characters").notNull().default(0),
    videoSeconds: numeric("video_seconds", { precision: 10, scale: 3 }).notNull().default("0"),
    rawUsage: jsonb("raw_usage").$type<Record<string, unknown>>().notNull().default({}),
    rateSnapshotId: uuid("rate_snapshot_id"),
    rateSnapshot: jsonb("rate_snapshot").$type<Record<string, unknown>>(),
    estimatedCostUsd: numeric("estimated_cost_usd", { precision: 14, scale: 8 }).notNull().default("0"),
    latencyMs: integer("latency_ms").notNull().default(0),
    success: boolean("success").notNull().default(true),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [
    index("ai_usage_created_idx").on(t.createdAt),
    index("ai_usage_project_idx").on(t.projectId, t.createdAt),
    // Per-job cost: list endpoints sum it for every job they show.
    index("ai_usage_job_idx").on(t.generationJobId),
    // Budget reservations sum each unfinished audio job's settled usage, which is keyed in metadata.
    index("ai_usage_audio_job_idx").on(sql`(${t.metadata}->>'audioJobId')`),
  ],
);

export const outbox = pgTable(
  "outbox",
  {
    id: id(),
    queue: text("queue").notNull(),
    jobName: text("job_name").notNull(),
    jobId: text("job_id").notNull(),
    payload: jsonb("payload").$type<Record<string, unknown>>().notNull(),
    priority: integer("priority").notNull().default(5),
    status: text("status").$type<"pending" | "published">().notNull().default("pending"),
    attempts: integer("attempts").notNull().default(0),
    lastError: text("last_error"),
    publishedAt: ts("published_at"),
    createdAt: createdAt(),
  },
  (t) => [index("outbox_pending_idx").on(t.status, t.createdAt), uniqueIndex("outbox_job_uq").on(t.queue, t.jobId)],
);

export const errorEvents = pgTable(
  "error_events",
  {
    id: id(),
    source: text("source").notNull(),
    code: text("code"),
    message: text("message").notNull(),
    requestId: text("request_id"),
    jobId: text("job_id"),
    metadata: jsonb("metadata").$type<Record<string, unknown>>().notNull().default({}),
    createdAt: createdAt(),
  },
  (t) => [index("error_events_created_idx").on(t.createdAt)],
);

/**
 * Server-wide settings an administrator changes at runtime, one row per key (`budget`: the monthly AI spend
 * ceiling). No row means the env default applies.
 */
export const instanceSettings = pgTable("instance_settings", {
  key: text("key").primaryKey(),
  value: jsonb("value").$type<Record<string, unknown>>().notNull(),
  updatedBy: uuid("updated_by").references(() => users.id, { onDelete: "set null" }),
  updatedAt: updatedAt(),
});

/**
 * One submission to a provider's async batch API, covering many generation jobs. A row is written before the
 * jobs are parked so a worker that dies mid-submit can find the batch it already paid for (by `idempotencyKey`,
 * which is echoed in the provider's own metadata) instead of submitting it again.
 */
export const providerBatches = pgTable(
  "provider_batches",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    userId: uuid("user_id").references(() => users.id, { onDelete: "set null" }),
    /** The user-initiated bulk run this submission belongs to (generation_jobs.batch_id). */
    batchId: uuid("batch_id"),
    capability: text("capability").$type<"image" | "text">().notNull(),
    provider: text("provider").notNull(),
    model: text("model").notNull(),
    /** The provider's handle: an OpenAI batch id, or a Gemini `batches/...` name. */
    handle: text("handle").notNull(),
    idempotencyKey: text("idempotency_key").notNull(),
    state: text("state")
      .$type<"pending" | "running" | "succeeded" | "partial" | "failed" | "expired" | "cancelled">()
      .notNull()
      .default("pending"),
    requestCount: integer("request_count").notNull().default(0),
    completedCount: integer("completed_count").notNull().default(0),
    failedCount: integer("failed_count").notNull().default(0),
    /** Files uploaded for this batch that we own and delete once it is ingested (OpenAI references). */
    ownedFileIds: jsonb("owned_file_ids").$type<string[]>().notNull().default([]),
    failureReason: text("failure_reason"),
    submittedAt: ts("submitted_at"),
    polledAt: ts("polled_at"),
    ingestedAt: ts("ingested_at"),
    createdAt: createdAt(),
    updatedAt: updatedAt(),
  },
  (t) => [
    uniqueIndex("provider_batches_idempotency_idx").on(t.idempotencyKey),
    index("provider_batches_state_idx").on(t.state, t.polledAt),
    index("provider_batches_project_idx").on(t.projectId, t.createdAt),
  ],
);
