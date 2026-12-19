import type { GenerationKind } from "@openmanga/db";
import type { Job } from "@openmanga/queue";
import type { WorkerDeps } from "./context.ts";
import { agentStep } from "./handlers/agent.ts";
import { panelClip } from "./handlers/clip.ts";
import { continuityCheck } from "./handlers/continuity.ts";
import { duplicateScan } from "./handlers/duplicates.ts";
import { expertExtract } from "./handlers/expert-extract.ts";
import { expertReply } from "./handlers/expert-reply.ts";
import { processExport } from "./handlers/export.ts";
import { coverageSheet, coverGeneration, panelEdit, panelGeneration, referenceGeneration } from "./handlers/image.ts";
import { imageBatchSubmit, pollProviderBatches } from "./handlers/image-batch.ts";
import { enforceStoragePolicy, runMaintenance } from "./handlers/maintenance.ts";
import { narrationImport } from "./handlers/narration-import.ts";
import { audioCheck, narrationFix, narrationLint } from "./handlers/narration-qa.ts";
import { panelCheck } from "./handlers/qa.ts";
import { storyCoverage } from "./handlers/story-coverage.ts";
import {
  adScript,
  bibleExtract,
  chapterPlan,
  imageDescribe,
  letteringTranslate,
  narrationRetime,
  narrationText,
  pagePrompts,
  socialCopy,
  storyAnalysis,
  storyRewrite,
  timelineExtract,
  videoEdit,
  youtubePackage,
} from "./handlers/text.ts";
import { textBatchSubmit } from "./handlers/text-batch.ts";
import { TEXT_HANDLERS } from "./handlers/text-handlers.ts";
import { processTts } from "./handlers/tts.ts";
import { youtubeBackfill, youtubeHourly } from "./handlers/youtube.ts";
import { inProject, type ProjectJob, runGenerationJob } from "./lib/runner.ts";

type ProjectHandler = (deps: WorkerDeps, job: ProjectJob) => Promise<Record<string, unknown>>;

/** Every kind that runs inside a project. An expert extraction may have none, so it is dispatched on its own. */
const GENERATION_HANDLERS: Record<
  Exclude<GenerationKind, "expert_extract" | "expert_reply" | "expert_image">,
  ProjectHandler
> = {
  ...(TEXT_HANDLERS as Record<string, ProjectHandler>),
  story_analysis: storyAnalysis,
  story_rewrite: storyRewrite,
  ad_script: adScript,
  chapter_plan: chapterPlan,
  page_prompts: pagePrompts,
  narration_text: narrationText,
  narration_retime: narrationRetime,
  social_copy: socialCopy,
  agent_step: agentStep,
  character_reference: referenceGeneration,
  location_reference: referenceGeneration,
  prop_reference: referenceGeneration,
  style_reference: referenceGeneration,
  panel_generation: panelGeneration,
  panel_edit: panelEdit,
  panel_check: panelCheck,
  image_describe: imageDescribe,
  youtube_package: youtubePackage,
  bible_extract: bibleExtract,
  timeline_extract: timelineExtract,
  lettering_translate: letteringTranslate,
  video_edit: videoEdit,
  continuity_check: continuityCheck,
  narration_lint: narrationLint,
  narration_fix: narrationFix,
  audio_check: audioCheck,
  narration_import: narrationImport,
  duplicate_scan: duplicateScan,
  story_coverage: storyCoverage,
  cover: coverGeneration,
  coverage_sheet: coverageSheet,
  panel_clip: panelClip,
  thumbnail: coverGeneration,
  image_batch_submit: imageBatchSubmit,
  text_batch_submit: textBatchSubmit,
};

export function generationProcessor(deps: WorkerDeps) {
  return (job: Job, token?: string) =>
    runGenerationJob(
      deps,
      job,
      (g) => {
        if (g.kind === "expert_extract") return expertExtract(deps, g);
        if (g.kind === "expert_reply" || g.kind === "expert_image") return expertReply(deps, g);
        const handler = GENERATION_HANDLERS[g.kind];
        if (!handler) throw new Error(`No handler for ${g.kind}`);
        return handler(deps, inProject(g));
      },
      token,
    );
}

export const ttsProcessor = (deps: WorkerDeps) => (job: Job) => processTts(deps, job);
export const exportProcessor = (deps: WorkerDeps) => (job: Job) => processExport(deps, job);

/** asset-processing: thumbnails/derivatives on demand; maintenance: cleanup. */
export function assetProcessor(deps: WorkerDeps) {
  return async (job: Job) => {
    const asset = await deps.assets.get(String(job.data.assetId));
    if (!asset) return;
    if (job.name === "thumbnail") await deps.assets.ensureThumbnail(asset);
    if (job.name === "prompt_ref") await deps.assets.ensurePromptReference(asset, deps.assets.referenceParams());
  };
}
/**
 * The maintenance queue hosts three schedulers: the hourly cleanup, the provider-batch poll and the hourly YouTube
 * stats pass; plus one-off storage approvals and reach-report backfills.
 */
export const maintenanceProcessor = (deps: WorkerDeps) => (job: Job) =>
  job.name === "batch-poll"
    ? pollProviderBatches(deps)
    : job.name === "storage-apply"
      ? enforceStoragePolicy(deps, String(job.data.approvedBy))
      : job.name === "youtube"
        ? youtubeHourly(deps)
        : job.name === "youtube-reports"
          ? youtubeBackfill(deps, String(job.data.connectionId))
          : runMaintenance(deps);
