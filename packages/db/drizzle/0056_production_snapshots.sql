CREATE TABLE "chapter_snapshots" (
	"id" uuid PRIMARY KEY DEFAULT gen_random_uuid() NOT NULL,
	"project_id" uuid NOT NULL,
	"chapter_id" uuid NOT NULL,
	"group_id" uuid NOT NULL,
	"reason" text NOT NULL,
	"label" text NOT NULL,
	"data" jsonb NOT NULL,
	"page_count" integer NOT NULL,
	"panel_count" integer NOT NULL,
	"created_by_user_id" uuid,
	"created_at" timestamp with time zone DEFAULT now() NOT NULL
);
--> statement-breakpoint
CREATE TABLE "snapshot_assets" (
	"snapshot_id" uuid NOT NULL,
	"asset_id" uuid NOT NULL,
	CONSTRAINT "snapshot_assets_snapshot_id_asset_id_pk" PRIMARY KEY("snapshot_id","asset_id")
);
--> statement-breakpoint
ALTER TABLE "chapter_snapshots" ADD CONSTRAINT "chapter_snapshots_project_id_projects_id_fk" FOREIGN KEY ("project_id") REFERENCES "public"."projects"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chapter_snapshots" ADD CONSTRAINT "chapter_snapshots_chapter_id_chapters_id_fk" FOREIGN KEY ("chapter_id") REFERENCES "public"."chapters"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "chapter_snapshots" ADD CONSTRAINT "chapter_snapshots_created_by_user_id_users_id_fk" FOREIGN KEY ("created_by_user_id") REFERENCES "public"."users"("id") ON DELETE set null ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshot_assets" ADD CONSTRAINT "snapshot_assets_snapshot_id_chapter_snapshots_id_fk" FOREIGN KEY ("snapshot_id") REFERENCES "public"."chapter_snapshots"("id") ON DELETE cascade ON UPDATE no action;--> statement-breakpoint
ALTER TABLE "snapshot_assets" ADD CONSTRAINT "snapshot_assets_asset_id_assets_id_fk" FOREIGN KEY ("asset_id") REFERENCES "public"."assets"("id") ON DELETE no action ON UPDATE no action;--> statement-breakpoint
CREATE INDEX "chapter_snapshots_chapter_idx" ON "chapter_snapshots" USING btree ("chapter_id","created_at");--> statement-breakpoint
CREATE INDEX "chapter_snapshots_group_idx" ON "chapter_snapshots" USING btree ("project_id","group_id");--> statement-breakpoint
CREATE INDEX "snapshot_assets_asset_idx" ON "snapshot_assets" USING btree ("asset_id");