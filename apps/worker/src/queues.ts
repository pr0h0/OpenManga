import { readFileSync } from "node:fs";
import type { AppConfig } from "@openmanga/config";
import { parseWorkerQueues, type QueueName, RENDER_EXPORT_KINDS } from "@openmanga/queue/names";
import { type Capability, servableQueues, workerCapabilities } from "@openmanga/queue/workers";

/**
 * The queues this worker takes. What this machine can do decides it: a queue it cannot serve waits for a worker that
 * can. BullMQ-free, so the standby process can call it too.
 */
export function selectQueues(config: Pick<AppConfig, "TTS_ENABLED" | "WORKER_CAPABILITIES" | "WORKER_QUEUES">) {
  const detected: Capability[] = [
    ...(Bun.which("ffmpeg") && Bun.which("ffprobe") ? (["ffmpeg"] as const) : []),
    ...(config.TTS_ENABLED ? (["tts"] as const) : []),
  ];
  const capabilities = workerCapabilities(config.WORKER_CAPABILITIES, detected);
  return { capabilities, ...servableQueues(parseWorkerQueues(config.WORKER_QUEUES), capabilities) };
}

/**
 * The standby's Postgres check: is there unfinished work for one of these queues? Scoped to them, so one of a split
 * pair (WORKER_QUEUES) does not wake for the other's work. Every value is one of our own constants, so lists are
 * inlined rather than bound.
 */
export function wakeQuery(consumed: readonly QueueName[]): string {
  const list = (xs: readonly string[]) => `(${xs.map((x) => `'${x}'`).join(",")})`;
  const unfinished = "status in ('queued','submitted','processing','cancel_requested')";
  const takes = (q: QueueName) => consumed.includes(q);
  const checks = [
    ...(consumed.length
      ? [
          `exists(select 1 from outbox where status = 'pending' and queue in ${list(consumed)})`,
          `exists(select 1 from generation_jobs where ${unfinished} and queue in ${list(consumed)})`,
        ]
      : []),
    ...(takes("tts") ? [`exists(select 1 from audio_jobs where ${unfinished})`] : []),
    // Render kinds belong to `render`, the rest to `export`. (An old render still queued on `export` is in Redis, where
    // the standby's queue checks find it.)
    ...(takes("export") && takes("render")
      ? [`exists(select 1 from export_jobs where ${unfinished})`]
      : takes("export") || takes("render")
        ? [
            `exists(select 1 from export_jobs where ${unfinished} and kind ${takes("render") ? "" : "not "}in ${list(RENDER_EXPORT_KINDS)})`,
          ]
        : []),
    // The batch poll runs on `maintenance`.
    ...(takes("maintenance") ? ["exists(select 1 from provider_batches where ingested_at is null)"] : []),
  ];
  return `select ${checks.length ? checks.join(" or ") : "false"} as busy`;
}

export function buildVersion(): string | null {
  try {
    return (JSON.parse(readFileSync("build-info.json", "utf8")) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}
