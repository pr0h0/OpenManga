import { readFileSync } from "node:fs";
import type { AppConfig } from "@openmanga/config";
import { parseWorkerQueues } from "@openmanga/queue/names";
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

export function buildVersion(): string | null {
  try {
    return (JSON.parse(readFileSync("build-info.json", "utf8")) as { version?: string }).version ?? null;
  } catch {
    return null;
  }
}
