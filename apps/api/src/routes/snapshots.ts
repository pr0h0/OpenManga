import { and, asc, chapterSnapshots, chapters, desc, eq, getTableColumns } from "@openmanga/db";
import {
  assertRestoreIdle,
  createChapterSnapshot,
  createProjectSnapshot,
  pruneAutomaticSnapshots,
  restoreChapterSnapshot,
} from "@openmanga/services";
import { Hono } from "hono";
import { z } from "zod";
import type { AppEnv } from "../context.ts";
import { entityAccess, projectAccess } from "../lib/access.ts";
import { body, notFound, user, uuidParam } from "../lib/http.ts";
import { doc } from "../lib/openapi.ts";

export const snapshotRoutes = new Hono<AppEnv>();
const Create = z.object({ label: z.string().trim().min(1).max(160).default("Saved production") });
const view = (s: typeof chapterSnapshots.$inferSelect) => {
  const { data: _data, ...metadata } = s;
  return metadata;
};
/** Every column but the production document itself, which can be megabytes per chapter. */
const { data: _data, ...metadataColumns } = getTableColumns(chapterSnapshots);

doc({
  method: "GET",
  path: "/api/projects/:projectId/snapshots",
  summary: "Production snapshots grouped by operation",
  tag: "snapshots",
});
snapshotRoutes.get("/projects/:projectId/snapshots", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "read");
  const rows = await c
    .get("deps")
    .db.select({ snapshot: metadataColumns, title: chapters.title })
    .from(chapterSnapshots)
    .innerJoin(chapters, eq(chapters.id, chapterSnapshots.chapterId))
    .where(eq(chapterSnapshots.projectId, p.id))
    .orderBy(desc(chapterSnapshots.createdAt));
  const groups = new Map<
    string,
    {
      id: string;
      label: string;
      reason: string;
      createdAt: Date;
      chapters: ((typeof rows)[number]["snapshot"] & { title: string })[];
    }
  >();
  for (const { snapshot, title } of rows) {
    const group = groups.get(snapshot.groupId) ?? {
      id: snapshot.groupId,
      label: snapshot.label,
      reason: snapshot.reason,
      createdAt: snapshot.createdAt,
      chapters: [],
    };
    group.chapters.push({ ...snapshot, title });
    groups.set(group.id, group);
  }
  return c.json({ groups: [...groups.values()] });
});

doc({
  method: "POST",
  path: "/api/projects/:projectId/snapshots",
  summary: "Save all chapters as one restorable production snapshot",
  tag: "snapshots",
  body: Create,
});
snapshotRoutes.post("/projects/:projectId/snapshots", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "write");
  const input = await body(c, Create);
  const result = await c.get("deps").db.transaction((tx) => createProjectSnapshot(tx, p.id, user(c).id, input.label));
  return c.json({ groupId: result.groupId, snapshots: result.snapshots.map(view) }, 201);
});

doc({
  method: "POST",
  path: "/api/chapters/:id/snapshots",
  summary: "Save a chapter's current production",
  tag: "snapshots",
  body: Create,
});
snapshotRoutes.post("/chapters/:id/snapshots", async (c) => {
  const id = uuidParam(c, "id");
  await entityAccess(c, "chapter", id, "write");
  const input = await body(c, Create);
  const snapshot = await c
    .get("deps")
    .db.transaction((tx) =>
      createChapterSnapshot(tx, id, { label: input.label, reason: "manual", userId: user(c).id }),
    );
  return c.json({ snapshot: view(snapshot) }, 201);
});

doc({
  method: "POST",
  path: "/api/projects/:projectId/snapshots/:groupId/restore",
  summary: "Restore a whole operation atomically, saving the current state first",
  tag: "snapshots",
});
snapshotRoutes.post("/projects/:projectId/snapshots/:groupId/restore", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "write");
  const groupId = uuidParam(c, "groupId");
  const deps = c.get("deps");
  const result = await deps.db.transaction(async (tx) => {
    await assertRestoreIdle(tx, p.id);
    const snapshots = await tx
      .select()
      .from(chapterSnapshots)
      .where(and(eq(chapterSnapshots.projectId, p.id), eq(chapterSnapshots.groupId, groupId)))
      .orderBy(asc(chapterSnapshots.chapterId))
      .for("update");
    if (!snapshots.length) throw notFound("Snapshot");
    const undoGroupId = crypto.randomUUID();
    const restored = [];
    for (const snapshot of snapshots)
      restored.push(await restoreChapterSnapshot(tx, snapshot.id, p.id, user(c).id, undoGroupId));
    // The undo group is the newest automatic one now; the restored group is kept whatever its age.
    await pruneAutomaticSnapshots(tx, p.id, groupId);
    return { restored, undoGroupId };
  });
  for (const restored of result.restored)
    await deps.events.publish(p.id, { type: "chapter.updated", chapterId: restored.chapterId });
  return c.json(result);
});

doc({
  method: "DELETE",
  path: "/api/projects/:projectId/snapshots/:groupId",
  summary: "Delete a saved snapshot and release its protected assets",
  tag: "snapshots",
});
snapshotRoutes.delete("/projects/:projectId/snapshots/:groupId", async (c) => {
  const p = await projectAccess(c, uuidParam(c, "projectId"), "manage");
  const removed = await c
    .get("deps")
    .db.delete(chapterSnapshots)
    .where(and(eq(chapterSnapshots.projectId, p.id), eq(chapterSnapshots.groupId, uuidParam(c, "groupId"))))
    .returning({ id: chapterSnapshots.id });
  if (!removed.length) throw notFound("Snapshot");
  return c.json({ deleted: removed.length });
});
