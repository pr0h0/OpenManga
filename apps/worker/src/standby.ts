/**
 * The worker container's entry point. Idle, it is this small process; the full worker (main.ts, with every provider
 * client, sharp and BullMQ loaded) runs as its child only while there is something to do, and gets a normal SIGTERM
 * shutdown after WORKER_IDLE_STOP_SECONDS with nothing. WORKER_IDLE_STOP_SECONDS=0 runs the full worker all the time.
 *
 * "Something to do", checked every POLL_MS: a job waiting, prioritized or active in a queue this worker takes, a
 * delayed one now due (a retry, a scheduler tick), an unpublished outbox row, an unfinished job row (which also covers
 * Redis having lost a job the worker's reconcile loop would republish), or a provider batch not yet ingested. The
 * 5-minute batch-poll tick alone does not count: with no batch out it has nothing to poll, and it would otherwise
 * keep the worker up for good.
 */
import { hostname, tmpdir } from "node:os";
import { join } from "node:path";
import { getConfig } from "@openmanga/config";
import { createLogger } from "@openmanga/logger";
import { QUEUE_PREFIX } from "@openmanga/queue/names";
import type { WorkerInfo } from "@openmanga/queue/workers";
import { RedisClient, SQL, type Subprocess } from "bun";
import { buildVersion, selectQueues } from "./queues.ts";

const config = getConfig();
const idleMs = config.WORKER_IDLE_STOP_SECONDS * 1000;
if (!idleMs) {
  await import("./main.ts");
} else {
  const POLL_MS = 2000;
  const log = createLogger({ service: "worker-standby" }, config.LOG_LEVEL);
  const redis = new RedisClient(config.REDIS_URL);
  const sql = new SQL(config.DATABASE_URL, { max: 1 });
  const { capabilities, consumed, refused } = selectQueues(config);
  const standbyKey = `${QUEUE_PREFIX}:workers:${hostname()}-standby`;
  const self: WorkerInfo = {
    id: `${hostname()}-standby`,
    host: hostname(),
    queues: consumed,
    capabilities,
    refused,
    version: buildVersion(),
    startedAt: new Date().toISOString(),
    lastSeen: "",
  };

  const hasWork = async () => {
    // BullMQ scores delayed jobs as timestamp * 0x1000 + a counter.
    const due = String(Date.now() * 0x1000 + 0xfff);
    for (const q of consumed) {
      const k = `${QUEUE_PREFIX}:${q}:`;
      const [waiting, active, prioritized, delayed] = await Promise.all([
        redis.send("LLEN", [`${k}wait`]),
        redis.send("LLEN", [`${k}active`]),
        redis.send("ZCARD", [`${k}prioritized`]),
        redis.send("ZRANGEBYSCORE", [`${k}delayed`, "0", due]),
      ]);
      if (waiting || active || prioritized) return true;
      if ((delayed as string[]).some((id) => !id.startsWith("repeat:batch-poll:"))) return true;
    }
    const unfinished = "('queued','submitted','processing','cancel_requested')";
    const [row] = await sql.unsafe(`select
      exists(select 1 from outbox where status = 'pending')
      or exists(select 1 from generation_jobs where status in ${unfinished})
      or exists(select 1 from audio_jobs where status in ${unfinished})
      or exists(select 1 from export_jobs where status in ${unfinished})
      or exists(select 1 from provider_batches where ingested_at is null) as busy`);
    return Boolean(row.busy);
  };

  let child: Subprocess | null = null;
  let stopping = false;
  // Start the full worker once at boot, so its schedulers exist and the first poll has no wake-up delay.
  let lastWork = Date.now();
  let notBefore = 0;

  const startChild = () => {
    const started = Date.now();
    const proc = Bun.spawn(["bun", join(import.meta.dir, "main.ts")], { stdio: ["ignore", "inherit", "inherit"] });
    child = proc;
    void redis.del(standbyKey).catch(() => {});
    log.info("starting the full worker");
    void proc.exited.then((code) => {
      child = null;
      if (stopping) return;
      if (code !== 0) {
        // A worker that keeps crashing is retried, but not in a tight loop.
        notBefore = Date.now() + 10_000;
        log.error("full worker exited unexpectedly", { code, ranMs: Date.now() - started });
      } else log.info("full worker stopped");
    });
  };

  // While the child runs, it is the one writing the heartbeat and announcing itself.
  const standbyHeartbeat = async () => {
    await Bun.write(join(tmpdir(), "worker-heartbeat"), String(Date.now())).catch(() => {});
    await redis
      .send("SET", [standbyKey, JSON.stringify({ ...self, lastSeen: new Date().toISOString() }), "EX", "90"])
      .catch(() => {});
  };

  const tick = async () => {
    try {
      if (await hasWork()) lastWork = Date.now();
    } catch (e) {
      // Redis or Postgres unreachable: change nothing this round.
      log.warn("standby check failed", { error: e instanceof Error ? e.message : String(e) });
      return;
    }
    const idle = Date.now() - lastWork >= idleMs;
    if (!child && !idle && Date.now() >= notBefore) startChild();
    else if (child && idle && !child.killed) {
      log.info("stopping the idle full worker", { idleSeconds: config.WORKER_IDLE_STOP_SECONDS });
      child.kill("SIGTERM");
    }
    if (!child) await standbyHeartbeat();
  };

  const loop = async () => {
    while (!stopping) {
      await tick();
      await Bun.sleep(POLL_MS);
    }
  };
  log.info("worker standby started", { queues: consumed, idleStopSeconds: config.WORKER_IDLE_STOP_SECONDS });
  void loop();

  const shutdown = async (signal: string) => {
    stopping = true;
    log.info("worker standby shutting down", { signal });
    const running = child as Subprocess | null;
    if (running) {
      running.kill("SIGTERM");
      await running.exited;
    }
    await redis.del(standbyKey).catch(() => {});
    process.exit(0);
  };
  process.on("SIGTERM", () => void shutdown("SIGTERM"));
  process.on("SIGINT", () => void shutdown("SIGINT"));
}
