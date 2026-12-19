import { afterAll, beforeAll, expect, test } from "bun:test";
import {
  and,
  assets,
  audioAssets,
  chapterSnapshots,
  characterOutfits,
  characters,
  dialogueLines,
  eq,
  generationJobs,
  narrationLines,
  narrationSegments,
  outfitAssignments,
  panelComments,
  panels,
  snapshotAssets,
  users,
} from "@openmanga/db";
import { AUTOMATIC_SNAPSHOTS_KEPT, createChapterSnapshot, storageCandidates } from "@openmanga/services";
import { mockImagePng, mockWav } from "@openmanga/testing";
import { runMaintenance } from "../../apps/worker/src/handlers/maintenance.ts";
import { startHarness, type TestClient, waitFor } from "./harness.ts";

let h: Awaited<ReturnType<typeof startHarness>>;
let owner: TestClient;
let stranger: TestClient;
let userId: string;
type Group = { id: string; reason: string; chapters: { chapterId: string; pageCount: number; panelCount: number }[] };
type Page = {
  page: { id: string; status: string };
  panels: { id: string; activeArtworkAssetId: string | null }[];
  dialogue: { text: string }[];
};

beforeAll(async () => {
  h = await startHarness();
  owner = h.client();
  stranger = h.client();
  await owner.post(
    "/api/auth/register",
    { username: "snapshotter", email: "snap@example.com", password: "snapshot-pass-12" },
    201,
  );
  await stranger.post(
    "/api/auth/register",
    { username: "outsider", email: "outside@example.com", password: "outside-pass-12" },
    201,
  );
  userId = (await owner.get<{ user: { id: string } }>("/api/auth/me")).user.id;
});
afterAll(() => h?.stop());

async function fixture(count = 1) {
  const { project } = await owner.post<{ project: { id: string } }>("/api/projects", { title: "Snapshots" }, 201);
  const chapters = [];
  for (let i = 0; i < count; i++) {
    const { chapter } = await owner.post<{ chapter: { id: string } }>(
      `/api/projects/${project.id}/chapters`,
      { title: `Chapter ${i + 1}`, summary: "A hero opens a letter" },
      201,
    );
    const { page } = await owner.post<{ page: { id: string } }>(
      `/api/chapters/${chapter.id}/pages`,
      { layoutTemplate: "full-page" },
      201,
    );
    const doc = await owner.get<Page>(`/api/pages/${page.id}`);
    const panelId = doc.panels[0]!.id;
    const form = new FormData();
    form.set(
      "file",
      new File([await mockImagePng({ width: 64, height: 64, prompt: `original ${i}` })], "original.png", {
        type: "image/png",
      }),
    );
    const upload = await owner.raw("POST", `/api/panels/${panelId}/artwork/upload`, form);
    expect(upload.status).toBe(201);
    const { activeAssetId } = (await upload.json()) as { activeAssetId: string };
    await owner.post(`/api/pages/${page.id}/dialogue`, { panelId, text: `Original line ${i}` }, 201);
    await owner.post(`/api/panels/${panelId}/comments`, { body: `Keep this comment ${i}` }, 201);
    const audio = await h.deps.assets.store({
      projectId: project.id,
      ownerUserId: userId,
      type: "audio",
      data: mockWav("Original narration").data,
      mimeType: "audio/wav",
    });
    const [line] = await h.deps.db
      .insert(narrationLines)
      .values({
        projectId: project.id,
        chapterId: chapter.id,
        pageId: page.id,
        panelId,
        order: 1,
        text: "Original narration",
      })
      .returning();
    const [segment] = await h.deps.db
      .insert(narrationSegments)
      .values({
        projectId: project.id,
        narrationLineId: line!.id,
        order: 1,
        text: "Original narration",
        textSha256: "original-audio",
        activeAudioAssetId: audio.id,
      })
      .returning();
    await h.deps.db.insert(audioAssets).values({
      projectId: project.id,
      assetId: audio.id,
      segmentId: segment!.id,
      textSha256: "original-audio",
      voice: "test",
      speed: 1,
      language: "en",
      provider: "fake",
      sampleRate: 24000,
      durationMs: 1000,
      format: "wav",
    });
    chapters.push({
      id: chapter.id,
      pageId: page.id,
      panelId,
      assetId: activeAssetId,
      audioId: audio.id,
      segmentId: segment!.id,
    });
  }
  return { projectId: project.id, chapters };
}
const groups = async (id: string) => (await owner.get<{ groups: Group[] }>(`/api/projects/${id}/snapshots`)).groups;
const restore = (projectId: string, groupId: string, status = 200) =>
  owner.post<{ undoGroupId: string }>(`/api/projects/${projectId}/snapshots/${groupId}/restore`, {}, status);
const finish = (id: string) =>
  waitFor(
    async () => {
      const [job] = await h.deps.db.select().from(generationJobs).where(eq(generationJobs.id, id));
      if (job?.status === "failed") throw new Error(job.failureReason ?? "Generation failed");
      return job?.status === "completed" ? job : null;
    },
    { timeoutMs: 60_000 },
  );

test("a chapter snapshot restores artwork, lettering and comments; the restoration can itself be undone", async () => {
  const f = await fixture();
  const c = f.chapters[0]!;
  const { snapshot } = await owner.post<{ snapshot: { groupId: string } }>(
    `/api/chapters/${c.id}/snapshots`,
    { label: "Before editing" },
    201,
  );
  const current = await owner.post<{ page: { id: string } }>(
    `/api/chapters/${c.id}/pages`,
    { layoutTemplate: "full-page" },
    201,
  );
  const result = await restore(f.projectId, snapshot.groupId);
  const doc = await owner.get<Page>(`/api/pages/${c.pageId}`);
  expect(doc.panels[0]!.activeArtworkAssetId).toBe(c.assetId);
  expect(doc.dialogue[0]!.text).toBe("Original line 0");
  const [segment] = await h.deps.db.select().from(narrationSegments).where(eq(narrationSegments.id, c.segmentId));
  expect(segment!.activeAudioAssetId).toBe(c.audioId);
  const [take] = await h.deps.db.select().from(audioAssets).where(eq(audioAssets.segmentId, c.segmentId));
  expect(take!.assetId).toBe(c.audioId);
  expect((await owner.raw("GET", `/cdn/a/${c.audioId}`)).status).toBe(200);
  const comments = await owner.get<{ threads: { body: string }[] }>(`/api/panels/${c.panelId}/comments`);
  expect(comments.threads[0]!.body).toBe("Keep this comment 0");
  await owner.get(`/api/pages/${current.page.id}`, 404);
  await restore(f.projectId, result.undoGroupId);
  await owner.get(`/api/pages/${current.page.id}`, 200);
});

test("a bulk regeneration snapshots every affected chapter and restores the whole operation", async () => {
  const f = await fixture(2);
  const bulk = await owner.post<{ batchId: string; jobs: { id: string }[] }>(
    `/api/projects/${f.projectId}/generations/bulk`,
    {
      scope: { panelIds: f.chapters.map((c) => c.panelId) },
      onlyMissing: false,
      confirm: true,
    },
    202,
  );
  await Promise.all(bulk.jobs.map((j) => finish(j.id)));
  const group = (await groups(f.projectId)).find((g) => g.id === bulk.batchId)!;
  expect(group.reason).toBe("before_bulk_generation");
  expect(group.chapters).toHaveLength(2);
  for (const c of f.chapters) {
    const [panel] = await h.deps.db.select().from(panels).where(eq(panels.id, c.panelId));
    expect(panel!.activeArtworkAssetId).not.toBe(c.assetId);
  }
  await restore(f.projectId, group.id);
  for (const c of f.chapters) {
    const doc = await owner.get<Page>(`/api/pages/${c.pageId}`);
    expect(doc.panels[0]!.activeArtworkAssetId).toBe(c.assetId);
  }
});

test("re-planning automatically saves the chapter that it replaces", async () => {
  const f = await fixture();
  const c = f.chapters[0]!;
  const { job } = await owner.post<{ job: { id: string } }>(`/api/chapters/${c.id}/plan`, { replace: true }, 202);
  await finish(job.id);
  await owner.get(`/api/pages/${c.pageId}`, 404);
  const saved = (await groups(f.projectId)).find((g) => g.reason === "before_replan")!;
  expect(saved.chapters[0]).toMatchObject({ pageCount: 1, panelCount: 1 });
  await restore(f.projectId, saved.id);
  expect((await owner.get<Page>(`/api/pages/${c.pageId}`)).panels[0]!.id).toBe(c.panelId);
});

test("re-planning over an approved panel is refused before any plan job is queued", async () => {
  const f = await fixture();
  const c = f.chapters[0]!;
  await h.deps.db.update(panels).set({ approvalStatus: "approved" }).where(eq(panels.id, c.panelId));
  await owner.post(`/api/chapters/${c.id}/plan`, { replace: true }, 409);
  const jobs = await h.deps.db
    .select()
    .from(generationJobs)
    .where(and(eq(generationJobs.kind, "chapter_plan"), eq(generationJobs.targetId, c.id)));
  expect(jobs).toHaveLength(0);
});

test("snapshot assets can be trashed but not purged, and a restore brings them back", async () => {
  const f = await fixture();
  const c = f.chapters[0]!;
  const first = await owner.post<{ job: { id: string } }>(`/api/panels/${c.panelId}/generate`, {}, 202);
  await finish(first.job.id);
  const [generated] = await h.deps.db.select().from(panels).where(eq(panels.id, c.panelId));
  c.assetId = generated!.activeArtworkAssetId!;
  const saved = await owner.post<{ groupId: string }>(`/api/projects/${f.projectId}/snapshots`, {}, 201);
  await owner
    .post(`/api/panels/${c.panelId}/generate`, {}, 202)
    .then(async (r) => finish((r.job as { id: string }).id));
  // Trashing an old version stays allowed; only the purge and hard deletion wait for the snapshot.
  await owner.post(`/api/assets/${c.assetId}/trash`, {}, 200);
  const [asset] = await h.deps.db.select().from(assets).where(eq(assets.id, c.assetId));
  expect(await h.deps.assets.hardDelete(asset!)).toBe(false);
  await owner.del(`/api/assets/${c.assetId}`, 409);
  expect((await storageCandidates(h.deps.db, f.projectId)).candidates.some((a) => a.id === c.assetId)).toBe(false);
  await h.deps.db
    .update(assets)
    .set({ deletedAt: new Date(Date.now() - 40 * 86400_000) })
    .where(eq(assets.id, c.assetId));
  await runMaintenance(h.workerDeps);
  expect(await h.deps.db.select().from(assets).where(eq(assets.id, c.assetId))).toHaveLength(1);
  // Restoring makes the trashed version the panel's artwork again, out of the trash.
  await restore(f.projectId, saved.groupId);
  const [back] = await h.deps.db.select().from(panels).where(eq(panels.id, c.panelId));
  expect(back!.activeArtworkAssetId).toBe(c.assetId);
  const [untrashed] = await h.deps.db.select().from(assets).where(eq(assets.id, c.assetId));
  expect(untrashed!.deletedAt).toBeNull();
  await owner.del(`/api/projects/${f.projectId}/snapshots/${saved.groupId}`, 200);
  expect(await h.deps.db.select().from(snapshotAssets).where(eq(snapshotAssets.assetId, c.assetId))).toHaveLength(0);
});

test("automatic snapshots are pruned to the newest operations; saved ones stay", async () => {
  const f = await fixture();
  const c = f.chapters[0]!;
  const manual = await owner.post<{ groupId: string }>(`/api/projects/${f.projectId}/snapshots`, {}, 201);
  for (let i = 0; i < AUTOMATIC_SNAPSHOTS_KEPT + 3; i++)
    await h.deps.db.transaction((tx) =>
      createChapterSnapshot(tx, c.id, { reason: "before_bulk_generation", label: `auto ${i}`, userId }),
    );
  const rows = await h.deps.db.select().from(chapterSnapshots).where(eq(chapterSnapshots.projectId, f.projectId));
  const auto = rows.filter((r) => r.reason !== "manual");
  expect(auto).toHaveLength(AUTOMATIC_SNAPSHOTS_KEPT);
  expect(auto.some((r) => r.label === "auto 0")).toBe(false);
  expect(auto.some((r) => r.label === `auto ${AUTOMATIC_SNAPSHOTS_KEPT + 2}`)).toBe(true);
  expect(rows.some((r) => r.groupId === manual.groupId)).toBe(true);
});

test("a bulk run over panels with no artwork yet saves no snapshot", async () => {
  const f = await fixture();
  await h.deps.db.update(panels).set({ activeArtworkAssetId: null }).where(eq(panels.id, f.chapters[0]!.panelId));
  const bulk = await owner.post<{ jobs: { id: string }[] }>(
    `/api/projects/${f.projectId}/generations/bulk`,
    { scope: { panelIds: [f.chapters[0]!.panelId] }, onlyMissing: false, confirm: true },
    202,
  );
  await Promise.all(bulk.jobs.map((j) => finish(j.id)));
  const rows = await h.deps.db.select().from(chapterSnapshots).where(eq(chapterSnapshots.projectId, f.projectId));
  expect(rows).toHaveLength(0);
});

test("a snapshot saved before a later migration still restores: a missing column takes its default", async () => {
  const f = await fixture();
  const saved = await owner.post<{ groupId: string }>(`/api/projects/${f.projectId}/snapshots`, {}, 201);
  const [row] = await h.deps.db
    .select()
    .from(chapterSnapshots)
    .where(and(eq(chapterSnapshots.projectId, f.projectId), eq(chapterSnapshots.groupId, saved.groupId)));
  // As if `panels.status` (NOT NULL, with a default) had been added after this snapshot was taken.
  const data = structuredClone(row!.data);
  for (const panel of data.tables.panels) delete panel.status;
  await h.deps.db.update(chapterSnapshots).set({ data }).where(eq(chapterSnapshots.id, row!.id));
  await restore(f.projectId, saved.groupId);
  const [panel] = await h.deps.db.select().from(panels).where(eq(panels.id, f.chapters[0]!.panelId));
  expect(panel!.status).toBeTruthy();
});

test("restoring the oldest kept automatic operation does not prune it mid-restore", async () => {
  const f = await fixture(2);
  const [first, second] = f.chapters;
  const oldest = crypto.randomUUID();
  // A two-chapter operation, then enough newer ones that it is the last group kept.
  await h.deps.db.transaction(async (tx) => {
    for (const c of [first!, second!])
      await createChapterSnapshot(tx, c.id, {
        reason: "before_bulk_generation",
        label: "oldest",
        groupId: oldest,
        userId,
      });
  });
  for (let i = 1; i < AUTOMATIC_SNAPSHOTS_KEPT; i++)
    await h.deps.db.transaction((tx) =>
      createChapterSnapshot(tx, first!.id, { reason: "before_bulk_generation", label: `auto ${i}`, userId }),
    );
  const { undoGroupId } = await restore(f.projectId, oldest);
  const ids = new Set((await groups(f.projectId)).map((g) => g.id));
  expect(ids.has(oldest)).toBe(true);
  expect(ids.has(undoGroupId)).toBe(true);
});

test("a character and outfit deleted after the snapshot do not block its restore", async () => {
  const f = await fixture();
  const c = f.chapters[0]!;
  const [character] = await h.deps.db.insert(characters).values({ projectId: f.projectId, name: "Gone" }).returning();
  const [outfit] = await h.deps.db
    .insert(characterOutfits)
    .values({ characterId: character!.id, name: "Coat" })
    .returning();
  await h.deps.db.insert(outfitAssignments).values({
    projectId: f.projectId,
    characterId: character!.id,
    outfitId: outfit!.id,
    panelId: c.panelId,
    scope: "panel",
  });
  await h.deps.db.update(dialogueLines).set({ characterId: character!.id }).where(eq(dialogueLines.pageId, c.pageId));
  const saved = await owner.post<{ groupId: string }>(`/api/projects/${f.projectId}/snapshots`, {}, 201);
  await h.deps.db.delete(characters).where(eq(characters.id, character!.id));
  await restore(f.projectId, saved.groupId);
  const lines = await h.deps.db.select().from(dialogueLines).where(eq(dialogueLines.pageId, c.pageId));
  expect(lines.length).toBeGreaterThan(0);
  expect(lines.every((l) => l.characterId === null)).toBe(true);
  expect(await h.deps.db.select().from(outfitAssignments).where(eq(outfitAssignments.panelId, c.panelId))).toHaveLength(
    0,
  );
});

test("a failed multi-chapter restore rolls back earlier chapters and the undo snapshots", async () => {
  const f = await fixture(2);
  const saved = await owner.post<{ groupId: string }>(`/api/projects/${f.projectId}/snapshots`, {}, 201);
  const ordered = [...f.chapters].sort((a, b) => a.id.localeCompare(b.id));
  const added = await owner.post<{ page: { id: string } }>(
    `/api/chapters/${ordered[0]!.id}/pages`,
    { layoutTemplate: "full-page" },
    201,
  );
  await owner.patch(`/api/pages/${ordered[1]!.pageId}`, { status: "locked" });
  await restore(f.projectId, saved.groupId, 409);
  await owner.get(`/api/pages/${added.page.id}`, 200);
  const rows = await h.deps.db
    .select()
    .from(chapterSnapshots)
    .where(and(eq(chapterSnapshots.projectId, f.projectId), eq(chapterSnapshots.reason, "before_restore")));
  expect(rows).toHaveLength(0);
});

test("restoration refuses active jobs and snapshots cannot cross project or user boundaries", async () => {
  const f = await fixture();
  const other = await fixture();
  const saved = await owner.post<{ groupId: string }>(`/api/projects/${f.projectId}/snapshots`, {}, 201);
  await restore(other.projectId, saved.groupId, 404);
  await stranger.post(`/api/projects/${f.projectId}/snapshots/${saved.groupId}/restore`, {}, 404);
  const job = await h.deps.db.transaction((tx) =>
    h.deps.jobs.createGenerationJob(
      tx,
      {
        projectId: f.projectId,
        userId,
        kind: "panel_generation",
        priority: 1,
        provider: "mock",
        model: "mock",
      },
      { enqueue: false },
    ),
  );
  await restore(f.projectId, saved.groupId, 409);
  // A budget-paused or paste-mode job resumes later and would overwrite the restore.
  for (const status of ["paused", "awaiting_input"] as const) {
    await h.deps.db.update(generationJobs).set({ status }).where(eq(generationJobs.id, job.id));
    await restore(f.projectId, saved.groupId, 409);
  }
  await h.deps.db.update(generationJobs).set({ status: "cancelled" }).where(eq(generationJobs.id, job.id));
  await restore(f.projectId, saved.groupId);
});

test("restoring comments keeps notification read state and does not reinstate removed members' notifications", async () => {
  const f = await fixture();
  const c = f.chapters[0]!;
  const outsiderId = (await stranger.get<{ user: { id: string } }>("/api/auth/me")).user.id;
  await owner.post(`/api/projects/${f.projectId}/invites`, { identifier: "outsider", role: "editor" }, 201);
  const invitation = (await stranger.get<{ invites: { id: string }[] }>("/api/invites")).invites[0]!;
  await stranger.post(`/api/invites/${invitation.id}/accept`, {}, 200);
  await owner.post(`/api/panels/${c.panelId}/comments`, { body: "Please check @outsider" }, 201);
  const saved = await owner.post<{ groupId: string }>(`/api/projects/${f.projectId}/snapshots`, {}, 201);
  await stranger.post("/api/notifications/read", {}, 200);
  await restore(f.projectId, saved.groupId);
  expect((await stranger.get<{ unread: number }>("/api/notifications")).unread).toBe(0);
  await owner.del(`/api/projects/${f.projectId}/members/${outsiderId}`, 200);
  await restore(f.projectId, saved.groupId);
  expect((await stranger.get<{ notifications: unknown[] }>("/api/notifications")).notifications).toHaveLength(0);
});

test("comments survive restoration after their author deletes their account", async () => {
  const f = await fixture();
  const c = f.chapters[0]!;
  const author = h.client();
  await author.post(
    "/api/auth/register",
    { username: "formerwriter", email: "former@example.com", password: "former-writer-12" },
    201,
  );
  const authorId = (await author.get<{ user: { id: string } }>("/api/auth/me")).user.id;
  await owner.post(`/api/projects/${f.projectId}/invites`, { identifier: "formerwriter", role: "editor" }, 201);
  const invitation = (await author.get<{ invites: { id: string }[] }>("/api/invites")).invites[0]!;
  await author.post(`/api/invites/${invitation.id}/accept`, {}, 200);
  await author.post(`/api/panels/${c.panelId}/comments`, { body: "Historical comment" }, 201);
  const saved = await owner.post<{ groupId: string }>(`/api/projects/${f.projectId}/snapshots`, {}, 201);
  await h.deps.db.delete(users).where(eq(users.id, authorId));
  await restore(f.projectId, saved.groupId);
  const rows = await h.deps.db.select().from(panelComments).where(eq(panelComments.panelId, c.panelId));
  expect(rows.find((r) => r.body === "Historical comment")?.authorUserId).toBeNull();
});

test("a trashed project with snapshots can be deleted permanently", async () => {
  const f = await fixture();
  await owner.post(`/api/chapters/${f.chapters[0]!.id}/snapshots`, { label: "Kept" }, 201);
  await owner.post(`/api/projects/${f.projectId}/status`, { action: "trash" });
  await owner.del(`/api/projects/${f.projectId}`);
  await owner.get(`/api/projects/${f.projectId}`, 404);
});
