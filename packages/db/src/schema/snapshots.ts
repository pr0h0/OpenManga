import { index, integer, jsonb, pgTable, primaryKey, text, uuid } from "drizzle-orm/pg-core";
import { users } from "./auth.ts";
import { createdAt, id } from "./common.ts";
import { assets } from "./media.ts";
import { chapters, projects } from "./projects.ts";

export type SnapshotTable =
  | "scenes"
  | "story_beats"
  | "pages"
  | "panels"
  | "panel_specs"
  | "outfit_assignments"
  | "dialogue_lines"
  | "sound_effects"
  | "narration_lines"
  | "narration_segments"
  | "audio_assets"
  | "lettering_translations"
  | "panel_comments"
  | "notifications";
export type SnapshotData = {
  version: 1;
  chapter: Record<string, unknown>;
  tables: Record<SnapshotTable, Record<string, unknown>[]>;
};
export type SnapshotReason = "manual" | "before_replan" | "before_bulk_generation" | "before_restore";

export const chapterSnapshots = pgTable(
  "chapter_snapshots",
  {
    id: id(),
    projectId: uuid("project_id")
      .notNull()
      .references(() => projects.id, { onDelete: "cascade" }),
    chapterId: uuid("chapter_id")
      .notNull()
      .references(() => chapters.id, { onDelete: "cascade" }),
    groupId: uuid("group_id").notNull(),
    reason: text("reason").$type<SnapshotReason>().notNull(),
    label: text("label").notNull(),
    data: jsonb("data").$type<SnapshotData>().notNull(),
    pageCount: integer("page_count").notNull(),
    panelCount: integer("panel_count").notNull(),
    createdByUserId: uuid("created_by_user_id").references(() => users.id, { onDelete: "set null" }),
    createdAt: createdAt(),
  },
  (t) => [
    index("chapter_snapshots_chapter_idx").on(t.chapterId, t.createdAt),
    index("chapter_snapshots_group_idx").on(t.projectId, t.groupId),
  ],
);

/** A snapshot's active artwork and audio stay available until the snapshot itself is removed. */
export const snapshotAssets = pgTable(
  "snapshot_assets",
  {
    snapshotId: uuid("snapshot_id")
      .notNull()
      .references(() => chapterSnapshots.id, { onDelete: "cascade" }),
    assetId: uuid("asset_id")
      .notNull()
      .references(() => assets.id),
  },
  (t) => [primaryKey({ columns: [t.snapshotId, t.assetId] }), index("snapshot_assets_asset_idx").on(t.assetId)],
);
