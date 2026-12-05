import { describe, expect, test } from "bun:test";
import { QUEUES } from "@openmanga/queue/names";
import { wakeQuery } from "./queues.ts";

describe("wakeQuery", () => {
  test("a worker taking every queue checks every table", () => {
    const q = wakeQuery(QUEUES);
    for (const t of ["outbox", "generation_jobs", "audio_jobs", "export_jobs", "provider_batches"])
      expect(q).toContain(t);
    expect(q).not.toContain("kind");
  });

  test("a render-only worker wakes for render exports and nothing else", () => {
    const q = wakeQuery(["render"]);
    expect(q).toContain("queue in ('render')");
    expect(q).toContain("kind in ('video_pages'");
    expect(q).not.toContain("audio_jobs");
    expect(q).not.toContain("provider_batches");
  });

  test("a worker without render leaves render exports to the render worker", () => {
    const q = wakeQuery(QUEUES.filter((x) => x !== "render"));
    expect(q).toContain("kind not in ('video_pages'");
    expect(q).toContain("provider_batches");
  });

  test("no queues is still valid SQL", () => {
    expect(wakeQuery([])).toBe("select false as busy");
  });
});
