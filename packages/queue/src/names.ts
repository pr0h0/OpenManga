/**
 * Queue names and prefix, free of BullMQ so the worker's standby process (apps/worker/src/standby.ts) can read them
 * without loading it.
 */

/** BullMQ key namespace. Everything that touches these queues must use it, including schedulers. */
export const QUEUE_PREFIX = "om";

export const QUEUES = [
  "text-ai",
  "image-generation",
  "image-edit",
  "asset-processing",
  "tts",
  "export",
  /** Video renders and project imports: minutes to hours each, so they never wait behind (or hold up) other exports. */
  "render",
  "maintenance",
  /** Submits provider batches: one job collects many panels into one submission, then parks them. */
  "image-batch",
  /** Video clips: each waits minutes on its provider (or encodes on this machine), so it never holds up images. */
  "video-generation",
] as const;
export type QueueName = (typeof QUEUES)[number];

/** Export kinds that take the `render` queue (video renders, imports, publishing); every other kind takes `export`. */
export const RENDER_EXPORT_KINDS = [
  "video_pages",
  "video_panels",
  "video_shorts",
  "project_import",
  "social_publish",
] as const;

/**
 * The queues a worker consumes, from `WORKER_QUEUES` (comma-separated; empty means all). An unknown name throws, so a
 * typo stops the container at start instead of leaving a queue that nothing consumes.
 */
export function parseWorkerQueues(value: string): QueueName[] {
  const names = value
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  if (!names.length) return [...QUEUES];
  const unknown = names.filter((n) => !(QUEUES as readonly string[]).includes(n));
  if (unknown.length)
    throw new Error(`WORKER_QUEUES: unknown queue ${unknown.join(", ")} (known: ${QUEUES.join(", ")})`);
  return QUEUES.filter((q) => names.includes(q));
}
