import { type AiChoice, runExpertImage, runExpertReply } from "@openmanga/services";
import type { WorkerDeps } from "../context.ts";
import { type GenerationJob, InputError, JobCancelledError } from "../lib/runner.ts";

export async function expertReply(deps: WorkerDeps, job: GenerationJob) {
  if (!job.userId) throw new InputError("The expert's account no longer exists");
  const run = {
    chatId: String(job.input.chatId),
    messageId: String(job.input.messageId),
    userId: job.userId,
    jobId: job.id,
    ai: job.parameters.ai as AiChoice | { manual: true } | null,
    imageAi: (job.kind === "expert_image" ? job.parameters.ai : job.parameters.imageAi) as AiChoice | null,
    allowOverBudget: job.parameters.allowOverBudget === true,
  };
  const saved =
    job.kind === "expert_image"
      ? await runExpertImage(deps, run, String(job.input.prompt), Number(job.input.aspectRatio ?? 1))
      : await runExpertReply(deps, run);
  if (saved === false) throw new JobCancelledError();
  return { messageId: run.messageId };
}
