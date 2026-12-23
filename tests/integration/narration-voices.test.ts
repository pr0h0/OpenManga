import { afterAll, beforeAll, beforeEach, expect, spyOn, test } from "bun:test";
import { audioJobs, desc, eq } from "@openmanga/db";
import { FakeTTSProvider } from "../../packages/audio/src/index.ts";
import { startHarness, type TestClient } from "./harness.ts";

// In mock mode every provider speaks with the fake voices: af_heart (first), am_michael and bf_emma.
let h: Awaited<ReturnType<typeof startHarness>>;
let alice: TestClient;
let projectId: string;
let chapterId: string;
let ai: { credentialId: string };
let own: string;
let foreign: string;
let plain: string;

beforeAll(async () => {
  h = await startHarness();
  alice = h.client();
  await alice.post(
    "/api/auth/register",
    { username: "voices", email: "v@example.com", password: "voice-pass-12" },
    201,
  );
  projectId = (await alice.post<{ project: { id: string } }>("/api/projects", { title: "Voices" }, 201)).project.id;
  await alice.patch(`/api/projects/${projectId}`, { settings: { narrationVoice: "am_michael" } });
  chapterId = (
    await alice.post<{ chapter: { id: string } }>(`/api/projects/${projectId}/chapters`, { title: "One" }, 201)
  ).chapter.id;
  const key = await alice.post<{ credential: { id: string } }>(
    "/api/ai/credentials",
    { kind: "elevenlabs", apiKey: "xi-12345678" },
    201,
  );
  ai = { credentialId: key.credential.id };
  for (const text of ["The rain stops.", "A door opens.", "Nobody is there."])
    await alice.post(`/api/chapters/${chapterId}/narration/lines`, { text }, 201);
  const doc = await alice.get<{ lines: { segments: { id: string }[] }[] }>(`/api/chapters/${chapterId}/narration`);
  [own, foreign, plain] = doc.lines.map((l) => l.segments[0]!.id) as [string, string, string];
  await alice.patch(`/api/narration-segments/${own}`, { voice: "bf_emma" });
  // Saved while another provider was chosen: this one has no such voice.
  await alice.patch(`/api/narration-segments/${foreign}`, { voice: "someone-elses" });
});
afterAll(() => h?.stop());
beforeEach(async () => {
  await h.deps.db.delete(audioJobs).where(eq(audioJobs.projectId, projectId));
});

async function chapterVoices(body: Record<string, unknown>) {
  await alice.post(`/api/chapters/${chapterId}/narration/synthesize`, { ...body, onlyMissing: false }, 202);
  const rows = await h.deps.db.select().from(audioJobs).where(eq(audioJobs.projectId, projectId));
  const of = (id: string) => rows.find((r) => r.segmentId === id)?.voice;
  return { own: of(own), foreign: of(foreign), plain: of(plain) };
}
async function segmentVoice(id: string, body: Record<string, unknown>) {
  await alice.post(`/api/narration-segments/${id}/synthesize`, body, 202);
  const [row] = await h.deps.db
    .select()
    .from(audioJobs)
    .where(eq(audioJobs.segmentId, id))
    .orderBy(desc(audioJobs.createdAt));
  return row?.voice;
}

test("a chapter keeps each segment's own voice; the requested one speaks the rest", async () => {
  expect(await chapterVoices({ ai, voice: "af_heart" })).toEqual({
    own: "bf_emma",
    foreign: "af_heart",
    plain: "af_heart",
  });
});

test("without a requested voice the project's speaks the rest", async () => {
  expect(await chapterVoices({ ai })).toEqual({ own: "bf_emma", foreign: "am_michael", plain: "am_michael" });
});

test("local narration keeps saved voices as they are, so a wrong one is reported instead of replaced", async () => {
  expect(await chapterVoices({ voice: "af_heart" })).toEqual({
    own: "bf_emma",
    foreign: "someone-elses",
    plain: "af_heart",
  });
});

test("a request about one segment names its voice", async () => {
  const listed = spyOn(FakeTTSProvider.prototype, "voices");
  expect(await segmentVoice(own, { ai, voice: "af_heart" })).toBe("af_heart");
  // Nothing saved to check, so the provider is not asked for its voices.
  expect(listed).not.toHaveBeenCalled();
  listed.mockRestore();
  expect(await segmentVoice(foreign, { ai })).toBe("am_michael");
});

test("one segment without a requested voice uses its own", async () => {
  expect(await segmentVoice(own, { ai })).toBe("bf_emma");
});
