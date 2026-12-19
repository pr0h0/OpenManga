import {
  and,
  asc,
  chapterSnapshots,
  chapters,
  type DbOrTx,
  eq,
  inArray,
  isNotNull,
  notifications,
  pages,
  panels,
  projectMembers,
  projects,
  type SnapshotData,
  type SnapshotReason,
  type SnapshotTable,
  shareLinks,
  snapshotAssets,
  sql,
  userServices,
  users,
} from "@openmanga/db";
import type { ChapterPlan } from "@openmanga/schemas";

export class SnapshotError extends Error {
  constructor(
    readonly status: 404 | 409,
    message: string,
  ) {
    super(message);
  }
}

const TABLES: SnapshotTable[] = [
  "scenes",
  "story_beats",
  "pages",
  "panels",
  "panel_specs",
  "outfit_assignments",
  "dialogue_lines",
  "sound_effects",
  "narration_lines",
  "narration_segments",
  "audio_assets",
  "lettering_translations",
  "panel_comments",
  "notifications",
];

const idList = (ids: string[]) =>
  sql.join(
    ids.map((id) => sql`${id}`),
    sql`, `,
  );

/** Every child table is read in one SQL snapshot, including lettering, takes and comment threads. */
export async function createChapterSnapshot(
  tx: DbOrTx,
  chapterId: string,
  opts: { reason: SnapshotReason; label: string; groupId?: string; userId?: string | null },
) {
  const [chapter] = await tx.select().from(chapters).where(eq(chapters.id, chapterId)).for("update");
  if (!chapter) throw new SnapshotError(404, "Chapter not found");
  const pageIds = sql`select id from pages where chapter_id = ${chapterId}`;
  const panelIds = sql`select id from panels where page_id in (${pageIds})`;
  const lineIds = sql`select id from narration_lines where chapter_id = ${chapterId}`;
  const segmentIds = sql`select id from narration_segments where narration_line_id in (${lineIds})`;
  const comments = sql`select id from panel_comments where panel_id in (${panelIds})`;
  const conditions: Record<SnapshotTable, ReturnType<typeof sql>> = {
    scenes: sql`chapter_id = ${chapterId}`,
    story_beats: sql`scene_id in (select id from scenes where chapter_id = ${chapterId})`,
    pages: sql`chapter_id = ${chapterId}`,
    panels: sql`page_id in (${pageIds})`,
    panel_specs: sql`panel_id in (${panelIds})`,
    outfit_assignments: sql`panel_id in (${panelIds})`,
    dialogue_lines: sql`page_id in (${pageIds})`,
    sound_effects: sql`page_id in (${pageIds})`,
    narration_lines: sql`chapter_id = ${chapterId}`,
    narration_segments: sql`narration_line_id in (${lineIds})`,
    audio_assets: sql`segment_id in (${segmentIds})`,
    lettering_translations: sql`source_id in (select id from dialogue_lines where page_id in (${pageIds})
      union select id from sound_effects where page_id in (${pageIds}) union ${lineIds})`,
    panel_comments: sql`panel_id in (${panelIds})`,
    notifications: sql`comment_id in (${comments})`,
  };
  const fields = TABLES.map(
    (table) => sql`${table}::text, (select coalesce(jsonb_agg(to_jsonb(t)), '[]'::jsonb)
    from ${sql.raw(table)} t where ${conditions[table]})`,
  );
  const [saved] = await tx.execute<{ data: SnapshotData }>(sql`select jsonb_build_object('version', 1,
    'chapter', (select to_jsonb(c) from chapters c where id = ${chapterId}),
    'tables', jsonb_build_object(${sql.join(fields, sql`, `)})) as data`);
  const data = saved!.data;
  const [snapshot] = await tx
    .insert(chapterSnapshots)
    .values({
      projectId: chapter.projectId,
      chapterId,
      groupId: opts.groupId ?? crypto.randomUUID(),
      reason: opts.reason,
      label: opts.label,
      data,
      pageCount: data.tables.pages.length,
      panelCount: data.tables.panels.length,
      createdByUserId: opts.userId ?? null,
    })
    .returning();
  const ids = new Set<string>();
  const collect = (value: unknown, key = "") => {
    if (typeof value === "string" && /asset_?ids?$/i.test(key) && /^[0-9a-f-]{36}$/i.test(value)) ids.add(value);
    else if (Array.isArray(value)) for (const child of value) collect(child, key);
    else if (value && typeof value === "object") for (const [k, child] of Object.entries(value)) collect(child, k);
  };
  collect(data.tables);
  if (ids.size) {
    const found = await tx.execute<{ id: string }>(
      sql`select id from assets where project_id = ${chapter.projectId} and id in (${idList([...ids])})`,
    );
    if (found.length)
      await tx.insert(snapshotAssets).values(found.map((a) => ({ snapshotId: snapshot!.id, assetId: a.id })));
  }
  // A restore prunes once it is done (it must not delete the group it is restoring); see the restore route.
  if (opts.reason !== "manual" && opts.reason !== "before_restore")
    await pruneAutomaticSnapshots(tx, chapter.projectId);
  return snapshot!;
}

/** Automatic operations kept per project; older ones go, releasing their files to the normal retention rules. */
export const AUTOMATIC_SNAPSHOTS_KEPT = 20;

/**
 * Every re-plan and bulk run saves a snapshot, and each pins its artwork and audio: without a limit, a project's
 * storage could never shrink. Saved-by-hand snapshots stay until deleted.
 */
export async function pruneAutomaticSnapshots(tx: DbOrTx, projectId: string, keepGroupId?: string) {
  await tx.execute(sql`delete from chapter_snapshots where project_id = ${projectId} and reason <> 'manual'
    and ${keepGroupId ? sql`group_id <> ${keepGroupId}` : sql`true`}
    and group_id not in (select group_id from chapter_snapshots where project_id = ${projectId} and reason <> 'manual'
      group by group_id order by max(created_at) desc limit ${AUTOMATIC_SNAPSHOTS_KEPT})`);
}

export async function snapshotPanels(
  tx: DbOrTx,
  projectId: string,
  panelIds: string[],
  groupId: string,
  userId: string,
) {
  if (!panelIds.length) return;
  // Only chapters with artwork to lose: a first drawing pass has nothing to restore and would only use up the
  // automatic snapshots kept.
  const rows = await tx
    .select({ chapterId: pages.chapterId })
    .from(panels)
    .innerJoin(pages, eq(panels.pageId, pages.id))
    .where(and(eq(panels.projectId, projectId), inArray(panels.id, panelIds), isNotNull(panels.activeArtworkAssetId)));
  // A stable lock order lets independent bulk operations share chapters without deadlocking.
  for (const chapterId of [...new Set(rows.map((r) => r.chapterId))].sort())
    await createChapterSnapshot(tx, chapterId, {
      groupId,
      userId,
      reason: "before_bulk_generation",
      label: "Before bulk generation",
    });
}

// Paused and paste-mode (awaiting_input) jobs resume later and would overwrite the restored content.
const FINAL = sql`('completed','failed','cancelled')`;

export async function assertRestoreIdle(tx: DbOrTx, projectId: string) {
  // New generation/audio/export jobs take a KEY SHARE lock on this row until their outbox commits.
  await tx.select({ id: projects.id }).from(projects).where(eq(projects.id, projectId)).for("update");
  const [busy] = await tx.execute<{ busy: boolean }>(sql`select
    exists(select 1 from generation_jobs where project_id = ${projectId} and status not in ${FINAL})
    or exists(select 1 from audio_jobs where project_id = ${projectId} and status not in ${FINAL})
    or exists(select 1 from export_jobs where project_id = ${projectId} and status not in ${FINAL})
    or exists(select 1 from production_runs where project_id = ${projectId} and status in ('running','waiting','paused')) as busy`);
  if (busy?.busy)
    throw new SnapshotError(
      409,
      "Finish or cancel this project's active jobs and production run before restoring a snapshot",
    );
}

/** Restoring content preserves current membership and personal notification state. */
async function restoreCommentMetadata(tx: DbOrTx, projectId: string, saved: SnapshotData["tables"]) {
  const tables = structuredClone(saved);
  const comments = tables.panel_comments;
  const inbox = tables.notifications;
  const fields = ["author_user_id", "resolved_by_user_id", "assignee_user_id", "user_id", "actor_user_id"];
  const ids = [
    ...new Set(
      [...comments, ...inbox].flatMap((row) =>
        fields.map((key) => row[key]).filter((id): id is string => typeof id === "string"),
      ),
    ),
  ];
  const accounts = ids.length
    ? await tx.select({ id: users.id, status: users.status }).from(users).where(inArray(users.id, ids)).for("key share")
    : [];
  const validUsers = new Set(accounts.map((a) => a.id));
  const memberships = await tx
    .select({ userId: projectMembers.userId })
    .from(projectMembers)
    .where(eq(projectMembers.projectId, projectId))
    .for("key share");
  const members = new Set(memberships.map((m) => m.userId));
  for (const row of [...comments, ...inbox])
    for (const key of fields) if (typeof row[key] === "string" && !validUsers.has(row[key] as string)) row[key] = null;
  for (const row of comments) {
    if (row.assignee_user_id && !members.has(String(row.assignee_user_id))) row.assignee_user_id = null;
    if (Array.isArray(row.mentions)) row.mentions = row.mentions.filter((id) => members.has(String(id)));
  }
  const liveInbox = new Set(accounts.filter((a) => a.status === "active" && members.has(a.id)).map((a) => a.id));
  const inboxIds = inbox.map((n) => String(n.id));
  const current = inboxIds.length
    ? await tx
        .select({ id: notifications.id, readAt: notifications.readAt })
        .from(notifications)
        .where(inArray(notifications.id, inboxIds))
        .for("update")
    : [];
  const reads = new Map(current.map((n) => [n.id, n.readAt?.toISOString() ?? null]));
  tables.notifications = inbox
    .filter((n) => liveInbox.has(String(n.user_id)))
    .map((n) => (reads.has(String(n.id)) ? { ...n, read_at: reads.get(String(n.id)) } : n));
  for (const [keys, table] of [
    [["via_service_id", "resolved_via_service_id"], userServices],
    [["share_id"], shareLinks],
  ] as const) {
    const wanted = [
      ...new Set(
        comments.flatMap((row) => keys.map((key) => row[key]).filter((id): id is string => typeof id === "string")),
      ),
    ];
    const found = wanted.length
      ? await tx.select({ id: table.id }).from(table).where(inArray(table.id, wanted)).for("key share")
      : [];
    const valid = new Set(found.map((r) => r.id));
    for (const row of comments)
      for (const key of keys) if (typeof row[key] === "string" && !valid.has(row[key] as string)) row[key] = null;
  }
  return tables;
}

/**
 * Saved rows can point at things deleted since (a character, an outfit, a location): a nullable reference is
 * cleared and a row that cannot exist without it (an outfit assignment) is left out, instead of the whole restore
 * failing on a foreign key. Read from the catalog, so a reference added by a later migration is covered too.
 */
async function dropMissingReferences(tx: DbOrTx, saved: SnapshotData["tables"]) {
  const tables = structuredClone(saved);
  const fks = await tx.execute<{
    tbl: SnapshotTable;
    col: string;
    ref: string;
    refcol: string;
    reftype: string;
    notnull: boolean;
  }>(sql`
    select c.conrelid::regclass::text as tbl, a.attname as col, c.confrelid::regclass::text as ref,
      fa.attname as refcol, format_type(fa.atttypid, fa.atttypmod) as reftype, a.attnotnull as notnull
    from pg_constraint c
    join pg_attribute a on a.attrelid = c.conrelid and a.attnum = c.conkey[1]
    join pg_attribute fa on fa.attrelid = c.confrelid and fa.attnum = c.confkey[1]
    where c.contype = 'f' and cardinality(c.conkey) = 1
      and c.conrelid::regclass::text in (${idList(TABLES)})
      and c.confrelid::regclass::text not in (${idList(TABLES)})`);
  for (const fk of fks) {
    const rows = tables[fk.tbl];
    const wanted = [...new Set(rows.map((r) => r[fk.col]).filter((v): v is string => typeof v === "string"))];
    if (!wanted.length) continue;
    // The values are cast, not the column, so its key index is used; KEY SHARE keeps them until the insert.
    const values = sql.join(
      wanted.map((v) => sql`${v}::${sql.raw(fk.reftype)}`),
      sql`, `,
    );
    const found = await tx.execute<{ id: string }>(
      sql`select ${sql.identifier(fk.refcol)}::text as id from ${sql.identifier(fk.ref)}
        where ${sql.identifier(fk.refcol)} in (${values}) for key share`,
    );
    const present = new Set(found.map((r) => r.id));
    if (present.size === wanted.length) continue;
    const missing = (r: Record<string, unknown>) => typeof r[fk.col] === "string" && !present.has(r[fk.col] as string);
    if (fk.notnull) tables[fk.tbl] = rows.filter((r) => !missing(r));
    else for (const r of rows) if (missing(r)) r[fk.col] = null;
  }
  return tables;
}

export async function restoreChapterSnapshot(
  tx: DbOrTx,
  snapshotId: string,
  projectId: string,
  userId: string,
  undoGroupId?: string,
) {
  await assertRestoreIdle(tx, projectId);
  const [snapshot] = await tx
    .select()
    .from(chapterSnapshots)
    .where(and(eq(chapterSnapshots.id, snapshotId), eq(chapterSnapshots.projectId, projectId)))
    .for("update");
  if (!snapshot) throw new SnapshotError(404, "Snapshot not found");
  const [chapter] = await tx.select().from(chapters).where(eq(chapters.id, snapshot.chapterId)).for("update");
  if (!chapter) throw new SnapshotError(404, "Chapter not found");
  await tx.select({ id: pages.id }).from(pages).where(eq(pages.chapterId, chapter.id)).orderBy(pages.id).for("update");
  await tx
    .select({ id: panels.id })
    .from(panels)
    .innerJoin(pages, eq(pages.id, panels.pageId))
    .where(eq(pages.chapterId, chapter.id))
    .orderBy(panels.id)
    .for("update");
  if (chapter.planStatus === "locked" || (await hasApprovedContent(tx, chapter.id)))
    throw new SnapshotError(409, "Approved or locked content cannot be replaced by a snapshot");
  if (snapshot.data.version !== 1) throw new SnapshotError(409, "This snapshot format is not supported");
  const tables = await dropMissingReferences(tx, await restoreCommentMetadata(tx, projectId, snapshot.data.tables));
  const undo = await createChapterSnapshot(tx, chapter.id, {
    reason: "before_restore",
    label: "Before restoring snapshot",
    userId,
    groupId: undoGroupId,
  });
  await tx.execute(sql`delete from audio_assets where segment_id in (select s.id from narration_segments s
    join narration_lines l on l.id = s.narration_line_id where l.chapter_id = ${chapter.id})`);
  await tx.execute(sql`delete from lettering_translations where source_id in (select id from dialogue_lines where page_id in
    (select id from pages where chapter_id = ${chapter.id}) union select id from sound_effects where page_id in
    (select id from pages where chapter_id = ${chapter.id}) union select id from narration_lines where chapter_id = ${chapter.id})`);
  await tx.execute(sql`delete from narration_lines where chapter_id = ${chapter.id}`);
  await tx.execute(sql`delete from pages where chapter_id = ${chapter.id}`);
  await tx.execute(sql`delete from scenes where chapter_id = ${chapter.id}`);
  for (const table of TABLES) {
    const rows = tables[table];
    if (!rows.length) continue;
    // Audio takes and translations can still exist after their original panel was removed.
    if (table === "audio_assets" || table === "lettering_translations")
      await tx.execute(sql`delete from ${sql.raw(table)} where id in (${idList(rows.map((r) => String(r.id)))})`);
    // Only the saved columns: one added by a later migration takes its default instead of a NULL it may forbid.
    const cols = sql.join(
      Object.keys(rows[0]!).map((k) => sql.identifier(k)),
      sql`, `,
    );
    await tx.execute(
      sql`insert into ${sql.raw(table)} (${cols}) select ${cols} from jsonb_populate_recordset(null::${sql.raw(table)}, ${JSON.stringify(rows)}::jsonb)`,
    );
  }
  // Versions trashed since the snapshot was saved come back with it (snapshot_assets kept them from the purge).
  await tx.execute(sql`update assets set deleted_at = null
    where id in (select asset_id from snapshot_assets where snapshot_id = ${snapshot.id}) and deleted_at is not null`);
  const c = snapshot.data.chapter;
  await tx
    .update(chapters)
    .set({
      lastPlan: c.last_plan as ChapterPlan | null,
      planStatus: c.plan_status as typeof chapter.planStatus,
      planFingerprint: c.plan_fingerprint as string | null,
      narrationFingerprint: c.narration_fingerprint as string | null,
      updatedAt: new Date(),
    })
    .where(eq(chapters.id, chapter.id));
  // A video made from the replaced production is now stale, even when the restored source timestamps are older.
  await tx.update(pages).set({ updatedAt: new Date() }).where(eq(pages.chapterId, chapter.id));
  return { chapterId: chapter.id, snapshotId: snapshot.id, undoSnapshotId: undo.id, undoGroupId: undo.groupId };
}

export async function createProjectSnapshot(tx: DbOrTx, projectId: string, userId: string, label: string) {
  const groupId = crypto.randomUUID();
  const rows = await tx
    .select({ id: chapters.id })
    .from(chapters)
    .where(eq(chapters.projectId, projectId))
    .orderBy(asc(chapters.id));
  if (!rows.length) throw new SnapshotError(409, "Add a chapter before saving a production snapshot");
  const snapshots = [];
  for (const chapter of rows)
    snapshots.push(await createChapterSnapshot(tx, chapter.id, { reason: "manual", label, groupId, userId }));
  return { groupId, snapshots };
}

/** Whether a re-plan or a restore would replace an approved or locked page or panel of this chapter. */
export async function hasApprovedContent(db: DbOrTx, chapterId: string): Promise<boolean> {
  const [row] = await db.execute<{ locked: boolean }>(sql`select
    exists(select 1 from pages where chapter_id = ${chapterId} and status in ('approved','locked'))
    or exists(select 1 from panels p join pages pg on pg.id = p.page_id where pg.chapter_id = ${chapterId}
      and p.approval_status in ('approved','locked')) as locked`);
  return row?.locked ?? false;
}
