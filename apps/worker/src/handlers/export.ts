import { mkdir } from "node:fs/promises";
import { join } from "node:path";
import { AUDIO_MIME, concatWav, ffmpegConvert, parseWav } from "@openmanga/audio";
import {
  and,
  asc,
  assets,
  audioAssets,
  bibleFacts,
  chapters,
  characterAliases,
  characterOutfits,
  characterStates,
  characters,
  characterVersions,
  desc,
  dialogueLines,
  eq,
  exportJobs,
  exportsTable,
  inArray,
  isNull,
  locations,
  locationVersions,
  narrationLines,
  narrationSegments,
  outfitAssignments,
  pages,
  panelSpecs,
  panels,
  projectStyles,
  projects,
  props,
  propVersions,
  referenceAssets,
  scenes,
  soundEffects,
  sql,
  storyBeats,
  storyRevisions,
  stylePresets,
} from "@openmanga/db";
import {
  buildTimeline,
  checkExportTarget,
  chunkStrip,
  exportTarget,
  type InteriorEntry,
  interiorSequence,
  KDP_TRIM_IN,
  measureText,
  outsideSafeZone,
  PAGE_SIZES_PT,
  type PaperType,
  PRINT_SPEC,
  type PrintIssue,
  type SeamedBlock,
  SHORTS_DEFAULT_MS,
  stillSize,
  stripImageName,
  trimSizeIn,
  youtubeChapters,
} from "@openmanga/domain";
import { extForMime, inkCoverage, sharp } from "@openmanga/image-utils";
import { type Job, UnrecoverableError } from "@openmanga/queue";
import { ProjectInterchange as InterchangeSchema, type ProjectInterchange } from "@openmanga/schemas";
import {
  altTextFor,
  appBuild,
  buildProvenance,
  loadRenderPage,
  planVideoShots,
  printChapters,
  printCoverCheck,
  provenanceMarkdown,
  type RenderPage,
  renderCover,
  renderPageImage,
  renderPanelWithEffects,
  renderQuoteImage,
  renderStrip,
  renderThumbnail,
  renderWebtoonBlocks,
  sweepRenderSections,
} from "@openmanga/services";
import { sha256Hex, withTempDir } from "@openmanga/storage";
import type { WorkerDeps } from "../context.ts";
import { type BookImage, type BookMeta, writeBook } from "../lib/ebook.ts";
import { pageLayers, psdTree, type Raster, rasterPng, rgbPixels } from "../lib/layers.ts";
import { type ImagePage, PdfWriter } from "../lib/pdf.ts";
import { coverGuides, fontReport, installedFonts, panelArtDpi, renderPrintCover, renderTocPage } from "../lib/print.ts";
import { writePsd } from "../lib/psd.ts";
import { renderPageCutVideo, renderPanelCutVideo, type VideoOptions } from "../lib/video.ts";
import { ZipWriter } from "../lib/zip.ts";
import { buildAgentPackage } from "./agent-package.ts";
import { importProject } from "./import.ts";
import { publishToZernio } from "./zernio.ts";

type ExportJob = typeof exportJobs.$inferSelect;
type Opts = {
  kind: ExportJob["kind"];
  chapterId: string | null;
  pageIds?: string[];
  /** video_shorts, carousel, quote_image: the picked panels. */
  panelIds?: string[];
  label?: string;
  /** A platform target (export-targets) whose limits are checked against the files made. */
  target?: string;
  /** Ship a provenance record (json and md) with the files. */
  provenance?: boolean;
  social?: { title: string; caption: string };
  still?: { aspect: "1:1" | "4:5"; text: string };
  scale: number;
  jpgQuality: number;
  pdf: {
    pageSize: string;
    marginMm: number;
    bleedMm: number;
    dpi: number;
    readingDirection?: "ltr" | "rtl" | "vertical";
    rectoChapters?: boolean;
    toc?: boolean;
    metadata?: { title?: string; author?: string; subject?: string; keywords?: string[]; language?: string };
  };
  print?: { paper?: PaperType; pageCount?: number; paperThicknessMm?: number };
  webtoon: {
    width?: number;
    gap?: number;
    split: boolean;
    maxChunkHeight?: number;
    exactHeight?: boolean;
    format: "png" | "jpg";
  };
  audio: { format: "wav" | "mp3" | "ogg"; normalize: boolean };
  includeAssets: boolean;
  language?: string;
  video?: Partial<VideoOptions>;
};

class ExportCancelled extends Error {}
const safeName = (s: string) =>
  s
    .replace(/[^\w\- ]+/g, "")
    .trim()
    .replace(/\s+/g, "_")
    .slice(0, 60) || "export";
const mm = (v: number) => (v / 25.4) * 72;

export async function processExport(deps: WorkerDeps, bullJob: Job) {
  const id = String(bullJob.data.exportJobId);
  const [job] = await deps.db.select().from(exportJobs).where(eq(exportJobs.id, id));
  if (!job || job.status === "completed" || job.status === "cancelled") return;
  const opts = job.options as unknown as Opts;
  const publish = (status: string, progress: number, failureReason?: string | null) =>
    deps.events.publish(job.projectId, { type: "export.updated", exportJobId: id, status, progress, failureReason });
  // Only from a state that may run: a cancel written after the read above (the worker had already taken the job off
  // its queue, so the cancel could not remove it) must not be overwritten by "processing" and rendered anyway.
  const [started] = await deps.db
    .update(exportJobs)
    .set({ status: "processing", startedAt: new Date(), attempts: sql`${exportJobs.attempts} + 1` })
    .where(and(eq(exportJobs.id, id), inArray(exportJobs.status, ["queued", "processing"])))
    .returning({ id: exportJobs.id });
  if (!started) {
    const [cancelled] = await deps.db
      .update(exportJobs)
      .set({ status: "cancelled", finishedAt: new Date() })
      .where(and(eq(exportJobs.id, id), eq(exportJobs.status, "cancel_requested")))
      .returning({ id: exportJobs.id });
    if (cancelled) await publish("cancelled", job.progress);
    return;
  }
  await publish("processing", 0);
  const progress = async (p: number) => {
    const [row] = await deps.db
      .update(exportJobs)
      .set({ progress: p })
      .where(eq(exportJobs.id, id))
      .returning({ status: exportJobs.status });
    // "cancelled" too: a redelivery that found the cancel request (this runner looked dead) has already closed it.
    if (row?.status === "cancel_requested" || row?.status === "cancelled") throw new ExportCancelled();
    await publish("processing", p);
  };
  try {
    // Project import rides the render queue: it restores into job.projectId instead of producing files.
    if (job.kind === "project_import" || job.kind === "social_publish") {
      const result =
        job.kind === "project_import"
          ? await importProject(deps, job, progress)
          : await publishToZernio(deps, job, progress);
      await deps.db
        .update(exportJobs)
        .set({ status: "completed", progress: 1, finishedAt: new Date(), failureReason: null, result })
        .where(eq(exportJobs.id, id));
      await publish("completed", 1);
      return result;
    }
    await mkdir(deps.config.TEMP_ROOT, { recursive: true });
    const [project] = await deps.db.select().from(projects).where(eq(projects.id, job.projectId));
    if (!project) throw new UnrecoverableError("Project no longer exists");
    // Files built on disk (video, PDF, archives) are stored from the temp dir, so everything happens before it is removed.
    const files = await withTempDir(deps.config.TEMP_ROOT, async (dir) => {
      const files = await buildExport(deps, job, opts, project, progress, dir);
      // A provenance record of this output, next to it.
      if (opts.provenance && files.length) {
        const record = await buildProvenance(
          deps.db,
          project.id,
          { chapterId: opts.chapterId, pageIds: opts.pageIds },
          appBuild(),
        );
        const stem = `${files[0]!.name.replace(/\.[^.]+$/, "")}_provenance`;
        files.push(
          {
            name: `${stem}.json`,
            data: new TextEncoder().encode(JSON.stringify(record, null, 2)),
            mime: "application/json",
          },
          { name: `${stem}.md`, data: new TextEncoder().encode(provenanceMarkdown(record)), mime: "text/markdown" },
        );
      }
      // A platform target's limits against what was actually made (sizes, image heights, length).
      const target = opts.target ? exportTarget(opts.target) : undefined;
      if (target) {
        const sized = await Promise.all(
          files.map(async (f) => ({ ...f, bytes: "data" in f ? f.data.byteLength : Bun.file(f.path).size })),
        );
        const media = sized.filter((f) => !/\.(txt|srt)$|_provenance\.(json|md)$/.test(f.name));
        const issues = checkExportTarget(target, {
          durationMs: media.find((f) => f.durationMs)?.durationMs,
          files: media.map((f) => ({ name: f.name, bytes: f.bytes })),
          images: media.flatMap(
            (f) =>
              f.parts ??
              (f.mime.startsWith("image/") ? [{ name: f.name, width: f.width, height: f.height, bytes: f.bytes }] : []),
          ),
        });
        await deps.db
          .update(exportJobs)
          .set({
            result: sql`coalesce(${exportJobs.result}, '{}'::jsonb) || ${JSON.stringify({
              targetCheck: { target: target.key, label: target.label, issues },
            })}::jsonb`,
          })
          .where(eq(exportJobs.id, id));
      }
      await deps.db.transaction(async (tx) => {
        for (const f of files) {
          const asset = await deps.assets.store(
            {
              projectId: job.projectId,
              ownerUserId: job.userId,
              type: "export",
              ...("path" in f ? { filePath: f.path } : { data: f.data }),
              mimeType: f.mime,
              width: f.width ?? null,
              height: f.height ?? null,
              durationMs: f.durationMs ?? null,
              metadata: { exportJobId: id, kind: job.kind, fileName: f.name },
            },
            tx,
          );
          await tx.insert(exportsTable).values({
            projectId: job.projectId,
            exportJobId: id,
            assetId: asset.id,
            kind: job.kind,
            fileName: f.name,
            expiresAt: new Date(Date.now() + 30 * 86400_000),
          });
        }
        // Only a job still running is completed; one cancelled meanwhile rolls back its files with this transaction.
        const [done] = await tx
          .update(exportJobs)
          .set({ status: "completed", progress: 1, finishedAt: new Date(), failureReason: null })
          .where(and(eq(exportJobs.id, id), eq(exportJobs.status, "processing")))
          .returning({ id: exportJobs.id });
        if (!done) throw new ExportCancelled();
      });
      return files;
    });
    await publish("completed", 1);
    return { files: files.map((f) => f.name) };
  } catch (e) {
    if (e instanceof ExportCancelled) {
      await deps.db
        .update(exportJobs)
        .set({ status: "cancelled", finishedAt: new Date() })
        .where(eq(exportJobs.id, id));
      await publish("cancelled", 0);
      return;
    }
    const message = e instanceof Error ? e.message : String(e);
    deps.logger.error("export failed", {
      exportJobId: id,
      error: message,
      stack: e instanceof Error ? e.stack : undefined,
    });
    // Imports delete their upload and a publish may already be live, so neither retries.
    const isImport = job.kind === "project_import" || job.kind === "social_publish";
    const final =
      isImport || e instanceof UnrecoverableError || bullJob.attemptsMade + 1 >= (bullJob.opts.attempts ?? 1);
    const safe =
      e instanceof UnrecoverableError
        ? message
        : job.kind === "social_publish"
          ? "Publishing failed, and the post may already be live. Check zernio.com before publishing again."
          : isImport
            ? "Import failed while restoring the project. Check the logs and upload the file again."
            : "Export failed while composing files. Check the logs or retry.";
    await deps.db
      .update(exportJobs)
      .set({ status: final ? "failed" : "queued", failureReason: safe, finishedAt: final ? new Date() : null })
      .where(eq(exportJobs.id, id));
    await publish(final ? "failed" : "queued", 0, safe);
    throw e;
  }
}

type OutFile = {
  name: string;
  mime: string;
  width?: number;
  height?: number;
  durationMs?: number;
  /** An archive's images, for a platform target's per-image limits. */
  parts?: { name: string; width: number; height: number; bytes: number }[];
} & ({ data: Uint8Array } | { path: string });

/**
 * The export's pages in reading order, each with its chapter's number: a chosen chapter, a page selection, or the
 * whole project. Always scoped to the job's own project: page ids reach this through job options, i.e. from a request
 * body.
 */
async function pagesFor(deps: WorkerDeps, opts: Opts, projectId: string) {
  return deps.db
    .select({ id: pages.id, chapter: chapters.order })
    .from(pages)
    .innerJoin(chapters, eq(chapters.id, pages.chapterId))
    .where(
      and(
        eq(pages.projectId, projectId),
        opts.pageIds?.length
          ? inArray(pages.id, opts.pageIds)
          : opts.chapterId
            ? eq(pages.chapterId, opts.chapterId)
            : undefined,
      ),
    )
    .orderBy(asc(chapters.order), asc(pages.order));
}

async function buildExport(
  deps: WorkerDeps,
  job: ExportJob,
  opts: Opts,
  project: typeof projects.$inferSelect,
  progress: (p: number) => Promise<void>,
  dir: string,
): Promise<OutFile[]> {
  const base = safeName(project.title);
  const [chapter] = opts.chapterId
    ? await deps.db
        .select({ title: chapters.title, order: chapters.order })
        .from(chapters)
        .where(eq(chapters.id, opts.chapterId))
    : [];
  // Printed on the PDF cover, so it stays the plain title.
  const chapterTitle = opts.chapterId ? (chapter?.title ?? "chapter") : "project";
  // Filenames lead with the number instead: chapter titles repeat across a series, and a downloaded file has to
  // identify itself on disk long after the page that produced it is closed.
  const scope = opts.chapterId
    ? `ch${String(chapter?.order ?? 0).padStart(2, "0")}_${safeName(chapterTitle)}`
    : "project";
  const prefix = `${base}_${scope}`;

  switch (job.kind) {
    case "png_pages":
    case "jpg_pages": {
      const fmt = job.kind === "png_pages" ? "png" : "jpg";
      const ids = await pagesFor(deps, opts, project.id);
      if (!ids.length) throw new UnrecoverableError("No pages to export");
      const zip = ids.length > 1 ? new ZipWriter(join(dir, "pages.zip")) : null;
      for (const [i, { id: pid, chapter: chapterNo }] of ids.entries()) {
        const page = await loadRenderPage(deps.db, deps.assets.storage, pid, project.readingDirection, opts.language);
        const img = await renderPageImage(page, fmt, { scale: opts.scale, quality: opts.jpgQuality });
        // Page numbers restart in every chapter, so an export spanning chapters names each page by both.
        const pageNo = `p${String(page.order).padStart(3, "0")}`;
        const name = opts.chapterId
          ? `${prefix}_${pageNo}.${fmt}`
          : `${prefix}_ch${String(chapterNo).padStart(2, "0")}_${pageNo}.${fmt}`;
        if (!zip) return [{ name, data: img.data, mime: img.mime, width: img.width, height: img.height }];
        await zip.add(name, img.data);
        await progress((i + 1) / ids.length);
      }
      return [{ name: `${prefix}_${fmt}_pages.zip`, path: await zip!.close(), mime: "application/zip" }];
    }
    case "pdf": {
      // Streamed page by page into the file, so a whole-project PDF costs the memory of one page.
      const path = join(dir, "book.pdf");
      const md = opts.pdf.metadata ?? {};
      const pdf = await PdfWriter.create(path, {
        title: md.title || (opts.chapterId ? `${project.title} — ${chapterTitle}` : project.title),
        rtl: (opts.pdf.readingDirection ?? project.readingDirection) === "rtl",
        author: md.author ?? project.settings.author ?? "",
        subject: md.subject ?? project.description,
        keywords: md.keywords?.join(", "),
        language: md.language ?? project.language,
      });
      for await (const p of interiorPages(deps, opts, project, chapterTitle)) {
        await pdf.addPage(p.page);
        await progress((p.index + 1) / p.total);
      }
      await pdf.close();
      return [{ name: `${prefix}.pdf`, path, mime: "application/pdf" }];
    }
    case "print_preflight": {
      const report = await preflight(deps, opts, project, chapterTitle, progress);
      await deps.db
        .update(exportJobs)
        .set({ result: { preflight: report } })
        .where(eq(exportJobs.id, job.id));
      return [
        {
          name: `${prefix}_preflight.json`,
          data: new TextEncoder().encode(JSON.stringify(report, null, 2)),
          mime: "application/json",
        },
      ];
    }
    case "print_cover": {
      const check = await printCoverCheck(deps.db, project, opts, { ...opts.pdf, print: opts.print });
      if (!check) throw new UnrecoverableError("Choose a print size for the cover (not the page's own size)");
      const { layout } = check;
      const block = layout.issues.find((i) => i.severity === "block");
      if (block) throw new UnrecoverableError(block.message);
      const art = check.artAssetId ? await deps.assets.get(check.artAssetId) : null;
      if (!art || art.deletedAt) throw new UnrecoverableError("The cover art is missing from storage");
      const cover = await renderPrintCover(layout, await deps.assets.read(art), opts.pdf.dpi);
      await progress(0.6);
      const path = join(dir, "cover.pdf");
      const pdf = await PdfWriter.create(path, {
        title: `${project.title} — cover`,
        rtl: false,
        author: project.settings.author ?? "",
        language: project.language,
      });
      const [w, h, b] = [layout.widthIn * 72, layout.heightIn * 72, layout.bleedIn * 72];
      const full = { x: 0, y: 0, width: w, height: h };
      await pdf.addPage({
        png: cover.png,
        width: w,
        height: h,
        image: full,
        trimBox: { x: b, y: b, width: w - 2 * b, height: h - 2 * b },
        bleedBox: full,
      });
      await pdf.close();
      const guides = await coverGuides(cover.png, layout);
      const issues = [...layout.issues, ...cover.issues];
      await deps.db
        .update(exportJobs)
        .set({
          result: {
            cover: {
              pageCount: check.pageCount,
              paper: opts.print?.paper ?? "white",
              trimIn: trimSizeIn(opts.pdf.pageSize),
              widthIn: layout.widthIn,
              heightIn: layout.heightIn,
              spineIn: layout.spineIn,
              artDpi: layout.artDpi,
              dpi: opts.pdf.dpi,
              issues,
            },
          },
        })
        .where(eq(exportJobs.id, job.id));
      await progress(1);
      return [
        { name: `${prefix}_cover.pdf`, path, mime: "application/pdf" },
        { name: `${prefix}_cover_guides.png`, data: guides, mime: "image/png" },
      ];
    }
    case "webtoon": {
      const ids = await pagesFor(deps, opts, project.id);
      if (!ids.length) throw new UnrecoverableError("No pages to export");
      const width = opts.webtoon.width ?? project.settings.webtoonWidth;
      const gap = opts.webtoon.gap ?? project.settings.webtoonGap;
      const maxH = opts.webtoon.maxChunkHeight ?? project.settings.webtoonChunkHeight;
      // Panel blocks wait on disk, not in memory: a whole project is thousands of them. Only the chunk being
      // stitched is read back, so memory is bounded by the chunk height rather than by the length of the strip.
      const blocks: (SeamedBlock & { path: string })[] = [];
      for (const [i, { id: pid }] of ids.entries()) {
        const page = await loadRenderPage(deps.db, deps.assets.storage, pid, project.readingDirection, opts.language);
        for (const b of await renderWebtoonBlocks(page, width)) {
          const path = join(dir, `block-${blocks.length}.png`);
          await Bun.write(path, b.data);
          blocks.push({ path, height: b.height, seam: b.seam });
        }
        await progress(((i + 1) / ids.length) * 0.8);
      }
      // Seam-aware: a vertical project authors what happens between panels, so chunking has to respect blends
      // and stacking has to honour them. With no seams this produces the same strip as the old uniform stack.
      const chunks = opts.webtoon.split ? chunkStrip(blocks, maxH, { gap }) : [blocks];
      const zip = chunks.length > 1 ? new ZipWriter(join(dir, "webtoon.zip")) : null;
      const parts: NonNullable<OutFile["parts"]> = [];
      for (const [i, chunk] of chunks.entries()) {
        const loaded = await Promise.all(chunk.map(async (b) => ({ ...b, data: await Bun.file(b.path).bytes() })));
        const strip = await renderStrip(loaded, width, gap);
        const image = { index: i, count: chunks.length };
        // A platform that refuses taller images gets this one cut into pieces that stack back seamlessly.
        if (opts.webtoon.exactHeight && strip.height > maxH) {
          const out = zip ?? new ZipWriter(join(dir, "webtoon.zip"));
          const count = Math.ceil(strip.height / maxH);
          for (let k = 0; k < count; k++) {
            const top = k * maxH;
            const h = Math.min(maxH, strip.height - top);
            const img = sharp(strip.data, { limitInputPixels: false }).extract({ left: 0, top, width, height: h });
            const piece = new Uint8Array(
              await (opts.webtoon.format === "jpg"
                ? img.jpeg({ quality: opts.jpgQuality, mozjpeg: true })
                : img.png()
              ).toBuffer(),
            );
            const pieceName = `${stripImageName(prefix, image, { index: k, count })}.${opts.webtoon.format}`;
            parts.push({ name: pieceName, width, height: h, bytes: piece.byteLength });
            await out.add(pieceName, piece);
          }
          if (!zip) return [{ name: `${prefix}_webtoon.zip`, path: await out.close(), mime: "application/zip", parts }];
          continue;
        }
        const data =
          opts.webtoon.format === "jpg"
            ? new Uint8Array(
                await sharp(strip.data, { limitInputPixels: false })
                  .jpeg({ quality: opts.jpgQuality, mozjpeg: true })
                  .toBuffer(),
              )
            : strip.data;
        const name = `${stripImageName(prefix, image)}.${opts.webtoon.format}`;
        if (!zip)
          return [
            {
              name,
              data,
              mime: opts.webtoon.format === "jpg" ? "image/jpeg" : "image/png",
              width,
              height: strip.height,
            },
          ];
        parts.push({ name, width, height: strip.height, bytes: data.byteLength });
        await zip.add(name, data);
        await progress(0.8 + ((i + 1) / chunks.length) * 0.2);
      }
      await progress(1);
      return [{ name: `${prefix}_webtoon.zip`, path: await zip!.close(), mime: "application/zip", parts }];
    }
    case "narration_audio":
    case "timeline": {
      if (!opts.chapterId) throw new UnrecoverableError("Choose a chapter");
      const rows = await deps.db
        .select({ s: narrationSegments, l: narrationLines, a: audioAssets })
        .from(narrationSegments)
        .innerJoin(narrationLines, eq(narrationLines.id, narrationSegments.narrationLineId))
        .leftJoin(audioAssets, eq(audioAssets.assetId, narrationSegments.activeAudioAssetId))
        .where(
          and(
            eq(narrationLines.chapterId, opts.chapterId),
            eq(narrationLines.language, opts.language || project.language),
          ),
        )
        .orderBy(asc(narrationLines.order), asc(narrationSegments.order));
      const timeline = buildTimeline(
        opts.chapterId,
        rows.map((r) => ({
          panelId: r.l.panelId,
          segmentId: r.s.id,
          audioAssetId: r.a?.assetId ?? null,
          durationMs: r.a?.durationMs ?? null,
          pauseAfterMs: r.s.pauseAfterMs,
          text: r.s.text,
        })),
      );
      const timelineJson = new TextEncoder().encode(JSON.stringify(timeline, null, 2));
      if (job.kind === "timeline")
        return [{ name: `${prefix}_timeline.json`, data: timelineJson, mime: "application/json" }];
      const withAudio = rows.filter((r) => r.a);
      if (!withAudio.length)
        throw new UnrecoverableError("No synthesized narration in this chapter yet. Synthesize segments first.");
      const zip = new ZipWriter(join(dir, "narration.zip"));
      await zip.add("timeline.json", timelineJson);
      const parts: { wav: Uint8Array; pauseAfterMs: number }[] = [];
      for (const [i, r] of withAudio.entries()) {
        const asset = await deps.assets.get(r.a!.assetId);
        if (!asset) continue;
        let wav = await deps.assets.read(asset);
        const info = parseWav(wav);
        if (info.sampleRate !== 24000 || info.channels !== 1 || info.bitsPerSample !== 16)
          wav = await ffmpegConvert(wav, "wav", { tempDir: deps.config.TEMP_ROOT });
        parts.push({ wav, pauseAfterMs: r.s.pauseAfterMs });
        await zip.add(`segments/${String(i + 1).padStart(4, "0")}.wav`, wav);
        await progress(((i + 1) / withAudio.length) * 0.7);
      }
      const joined = concatWav(parts);
      const final =
        opts.audio.format === "wav" && !opts.audio.normalize
          ? joined
          : await ffmpegConvert(joined, opts.audio.format, {
              normalize: opts.audio.normalize,
              tempDir: deps.config.TEMP_ROOT,
            });
      await zip.add(`chapter.${opts.audio.format}`, final);
      const missing = rows.length - withAudio.length;
      if (missing)
        await zip.add(
          "MISSING_SEGMENTS.txt",
          new TextEncoder().encode(`${missing} segment(s) had no synthesized audio and were skipped.\n`),
        );
      await progress(1);
      return [
        {
          name: `${prefix}_narration.${opts.audio.format}`,
          data: final,
          mime: AUDIO_MIME[opts.audio.format],
          durationMs: parseWav(joined).durationMs,
        },
        { name: `${prefix}_narration_package.zip`, path: await zip.close(), mime: "application/zip" },
      ];
    }
    case "project_json": {
      const { doc } = await buildInterchange(deps, project, false);
      return [
        {
          name: `${base}_project.json`,
          data: new TextEncoder().encode(JSON.stringify(doc, null, 2)),
          mime: "application/json",
        },
      ];
    }
    case "video_pages":
    case "video_panels":
    case "video_shorts": {
      const shorts = job.kind === "video_shorts";
      // A hook variant opens a panel cut: its panels and narration, then the intro and the film.
      const hook =
        job.kind === "video_panels" && opts.video?.hookId
          ? project.settings.video?.hooks?.find((h) => h.id === opts.video?.hookId)
          : undefined;
      if (opts.video?.hookId && !hook) throw new Error("That hook variant was removed from the project");
      const aspect = opts.video?.aspect ?? (shorts ? "9:16" : "16:9");
      const v: VideoOptions = {
        height: 1080,
        fps: 30,
        minHoldMs: 2500,
        framing: "width",
        pageHeightRatio: 0.96,
        maxScrollPxPerSec: 60,
        zoom: 0.06,
        breathMs: 150,
        concurrency: deps.config.VIDEO_ENCODE_CONCURRENCY,
        ...opts.video,
        aspect,
        // A vertical or square frame is narrow: a page fills its width rather than 3/5 of it.
        pageWidthRatio: opts.video?.pageWidthRatio ?? (aspect === "16:9" ? 0.6 : 1),
        // A Shorts cut is its picked shots only, up to its chosen length, without the intro and outro cards.
        ...(shorts ? { capMs: (opts.video?.shortsSeconds ?? SHORTS_DEFAULT_MS / 1000) * 1000, cards: false } : {}),
        // Captions in the picture are for Shorts; a long video keeps the .srt sidecar only.
        captions: shorts ? opts.video?.captions : undefined,
        hook: shorts ? opts.video?.hook : undefined,
        hookUserId: job.userId,
        opening: hook ? { text: hook.text, panelIds: hook.panelIds } : undefined,
      };
      const render = job.kind === "video_pages" ? renderPageCutVideo : renderPanelCutVideo;
      // A panel or page selection narrows the film to those; otherwise the chapter, or the whole project.
      const scope = shorts
        ? { panelIds: opts.panelIds ?? [] }
        : opts.pageIds?.length
          ? { pageIds: opts.pageIds }
          : undefined;
      // Renders of the same series (same kind, scope, language and options) supersede each other's cached sections.
      const series = sha256Hex(
        JSON.stringify({
          kind: job.kind,
          chapterId: opts.chapterId,
          pageIds: opts.pageIds ?? null,
          panelIds: opts.panelIds ?? null,
          language: opts.language ?? null,
          video: { ...v, concurrency: undefined },
        }),
      );
      const claim = async (result: Record<string, unknown>) => {
        await deps.db.update(exportJobs).set({ result }).where(eq(exportJobs.id, job.id));
      };
      const out = await render(
        deps,
        project,
        opts.chapterId,
        { ...v, language: opts.language, scope, onSections: (sectionKeys) => claim({ series, sectionKeys }) },
        dir,
        progress,
      );
      await deps.db
        .update(exportJobs)
        .set({
          result: sql`coalesce(${exportJobs.result}, '{}'::jsonb) || ${JSON.stringify({
            sections: out.report.sections,
            // What the film is made of beyond stills: shots playing generated clips, texts on screen, a music bed.
            clipShots: ("panels" in out.report ? out.report.panels : []).filter((p) => p.source === "clip").length,
            onScreenTexts: out.report.onScreenTexts ?? 0,
            music: out.report.music ?? null,
            timingsMs: out.report.timingsMs,
          })}::jsonb`,
        })
        .where(eq(exportJobs.id, job.id));
      await deps.db
        .update(exportJobs)
        .set({ result: sql`${exportJobs.result} - 'sectionKeys'` })
        .where(
          and(
            eq(exportJobs.projectId, job.projectId),
            sql`${exportJobs.id} <> ${job.id}`,
            sql`${exportJobs.result} ->> 'series' = ${series}`,
          ),
        );
      await sweepRenderSections(deps.db, deps.assets, job.projectId);
      deps.logger.info("video export rendered", {
        exportJobId: job.id,
        kind: job.kind,
        ...out.report,
        pages: undefined,
        panels: undefined,
        loudness: undefined,
      });
      await progress(1);
      const cut = shorts
        ? opts.label
          ? safeName(opts.label).toLowerCase()
          : "shorts"
        : job.kind === "video_panels"
          ? "panel-cut"
          : "page-cut";
      const shape = aspect === "16:9" ? "" : `_${aspect.replace(":", "x")}`;
      const variant = hook ? `_hook-${safeName(hook.label).toLowerCase()}` : "";
      const name = `${prefix}_${out.report.language}_${cut}${variant}${shape}_${v.height}p`;
      // The version's own title and thumbnail headline, for its upload.
      if (hook)
        await deps.db
          .update(exportJobs)
          .set({
            result: sql`coalesce(${exportJobs.result}, '{}'::jsonb) || ${JSON.stringify({
              hook: { id: hook.id, label: hook.label, title: hook.title, thumbnailHeadline: hook.thumbnailHeadline },
            })}::jsonb`,
          })
          .where(eq(exportJobs.id, job.id));
      return [
        {
          name: `${name}.mp4`,
          path: out.path,
          mime: "video/mp4",
          width: out.width,
          height: out.height,
          durationMs: out.durationMs,
        },
        { name: `${name}.srt`, data: new TextEncoder().encode(out.srt), mime: "application/x-subrip" },
        ...(await chapterFile(deps, out.chapterStarts, name)),
        ...captionFile(opts, name),
      ];
    }
    case "carousel":
    case "quote_image": {
      // The picked panels' own artwork, cropped to the image's shape around each panel's focal point.
      const { width, height } = stillSize(opts.still?.aspect ?? "4:5");
      const planned = await planVideoShots(
        deps.db,
        project,
        { panelIds: opts.panelIds ?? [] },
        "panel",
        opts.language || project.language,
      );
      const shots = planned.shots.filter((s) => s.art && s.panel);
      if (!shots.length) throw new UnrecoverableError("None of the picked panels has artwork");
      const name = `${prefix}_${safeName(opts.label || (job.kind === "carousel" ? "carousel" : "quote")).toLowerCase()}_${width}x${height}`;
      if (job.kind === "quote_image") {
        const s = shots[0]!;
        const art = await renderPanelWithEffects(
          await deps.assets.read(s.art!),
          width,
          height,
          s.panel!.imageTransform,
          s.panel!.effects,
          s.panel!.id,
        );
        const lettering = project.settings.lettering?.types;
        const font = lettering?.narration?.font ?? lettering?.normal?.font ?? "DejaVu Sans";
        const png = await renderQuoteImage(art, width, height, opts.still?.text ?? "", project.title, font);
        await progress(1);
        return [{ name: `${name}.png`, data: png, mime: "image/png", width, height }, ...captionFile(opts, name)];
      }
      const zip = new ZipWriter(join(dir, "carousel.zip"));
      const parts: NonNullable<OutFile["parts"]> = [];
      for (const [i, s] of shots.entries()) {
        const png = await renderPanelWithEffects(
          await deps.assets.read(s.art!),
          width,
          height,
          s.panel!.imageTransform,
          s.panel!.effects,
          s.panel!.id,
        );
        const slide = `${name}_${String(i + 1).padStart(2, "0")}.png`;
        parts.push({ name: slide, width, height, bytes: png.byteLength });
        await zip.add(slide, png);
        await progress((i + 1) / shots.length);
      }
      const caption = captionFile(opts, name)[0];
      if (caption) await zip.add(caption.name, caption.data);
      return [{ name: `${name}.zip`, path: await zip.close(), mime: "application/zip", parts }];
    }
    case "youtube_package": {
      // Packs what already exists (exports make no AI calls): the newest finished video of the same scope, with
      // its subtitles and chapter timestamps, the thumbnail and the saved publishing text.
      const yt = project.settings.youtubePackage;
      if (!yt?.titles.length)
        throw new UnrecoverableError("Write the YouTube package first (Exports → YouTube package)");
      const [video] = await deps.db
        .select({ id: exportJobs.id })
        .from(exportJobs)
        .where(
          and(
            eq(exportJobs.projectId, project.id),
            inArray(exportJobs.kind, ["video_pages", "video_panels"]),
            eq(exportJobs.status, "completed"),
            opts.chapterId ? eq(exportJobs.chapterId, opts.chapterId) : isNull(exportJobs.chapterId),
            // The full film only: not a page selection or a first-minutes check render of the same scope.
            sql`coalesce(jsonb_array_length(${exportJobs.options}->'pageIds'), 0) = 0`,
            sql`${exportJobs.options}->'video'->'maxDurationMs' is null`,
          ),
        )
        .orderBy(desc(exportJobs.createdAt))
        .limit(1);
      if (!video)
        throw new UnrecoverableError(
          `Render the ${opts.chapterId ? "chapter's" : "whole project's"} video first; the package reuses the newest one`,
        );
      const files = await deps.db
        .select({ name: exportsTable.fileName, a: assets })
        .from(exportsTable)
        .innerJoin(assets, eq(assets.id, exportsTable.assetId))
        .where(eq(exportsTable.exportJobId, video.id));
      const enc = new TextEncoder();
      const zip = new ZipWriter(join(dir, "youtube.zip"));
      let chaptersText = "";
      for (const [i, f] of files.entries()) {
        if (f.name.endsWith(".mp4"))
          await zip.addStream(`video/${f.name}`, deps.assets.storage.stream(f.a.storageKey), f.a.byteSize);
        else {
          const data = await deps.assets.read(f.a);
          if (f.name.endsWith(".chapters.txt")) chaptersText = new TextDecoder().decode(data).trim();
          await zip.add(`video/${f.name}`, data);
        }
        await progress(((i + 1) / files.length) * 0.8);
      }
      const thumb = project.settings.thumbnail;
      const art = thumb ? await deps.assets.get(thumb.assetId) : null;
      if (thumb && art && !art.deletedAt && art.projectId === project.id) {
        const bytes = await deps.assets.read(art);
        await zip.add("thumbnail.png", await renderThumbnail(bytes, thumb.title, thumb.subtitle, thumb.side));
        // Every headline on the same art, to compare or to upload to YouTube's Test & compare (three at a time):
        // the headline is composited, so the variants cost no images.
        for (const [i, h] of yt.thumbnailHeadlines.entries()) {
          // Named by number, plus the headline where it has letters a file name keeps (thumbnail-headlines.txt has
          // them all, in the same order).
          const slug = h
            .replace(/[^\w\- ]+/g, "")
            .trim()
            .replace(/\s+/g, "_")
            .toLowerCase()
            .slice(0, 40);
          await zip.add(
            `thumbnails/${i + 1}${slug ? `-${slug}` : ""}.png`,
            await renderThumbnail(bytes, h, thumb.subtitle, thumb.side),
          );
        }
      }
      const description = chaptersText ? `${yt.description.trim()}\n\n${chaptersText}` : yt.description.trim();
      await zip.add("description.txt", enc.encode(`${description}\n`));
      await zip.add("titles.txt", enc.encode(`${yt.titles.join("\n")}\n`));
      await zip.add("tags.txt", enc.encode(`${yt.tags.join(", ")}\n`));
      if (yt.pinnedComment.trim()) await zip.add("pinned-comment.txt", enc.encode(`${yt.pinnedComment.trim()}\n`));
      if (yt.thumbnailHeadlines.length)
        await zip.add("thumbnail-headlines.txt", enc.encode(`${yt.thumbnailHeadlines.join("\n")}\n`));
      await progress(1);
      return [{ name: `${prefix}_youtube.zip`, path: await zip.close(), mime: "application/zip" }];
    }
    case "project_import":
    case "social_publish":
      throw new UnrecoverableError("Imports and publishing make no files");
    case "agent_package": {
      const pkg = await buildAgentPackage(deps, project, opts.chapterId, progress, {
        scale: opts.scale,
        language: opts.language,
        dir,
      });
      await progress(1);
      return [{ name: pkg.name, path: pkg.path, mime: "application/zip" }];
    }
    case "psd_pages":
    case "layered_package": {
      const ids = await pagesFor(deps, opts, project.id);
      if (!ids.length) throw new UnrecoverableError("No pages to export");
      const psd = job.kind === "psd_pages";
      const zip = !psd || ids.length > 1 ? new ZipWriter(join(dir, "layers.zip")) : null;
      const pagesOut: Record<string, unknown>[] = [];
      for (const [i, { id: pid, chapter: chapterNo }] of ids.entries()) {
        const page = await loadRenderPage(deps.db, deps.assets.storage, pid, project.readingDirection, opts.language);
        const l = await pageLayers(page, opts.scale, await panelGuides(deps, page));
        // Page numbers restart in every chapter, so a whole-project export names each page by both.
        const pageNo = `p${String(page.order).padStart(3, "0")}`;
        const stem = opts.chapterId ? pageNo : `ch${String(chapterNo).padStart(2, "0")}_${pageNo}`;
        if (psd) {
          const data = writePsd({
            width: l.width,
            height: l.height,
            dpi: opts.pdf.dpi,
            layers: psdTree(l),
            composite: await rgbPixels(l.composite),
          });
          const name = `${prefix}_${stem}.psd`;
          if (!zip) return [{ name, data, mime: PSD_MIME, width: l.width, height: l.height }];
          await zip.add(name, data);
        } else pagesOut.push(await addLayeredPage(zip!, stem, l, chapterNo, page.order));
        await progress((i + 1) / ids.length);
      }
      if (!psd) {
        const manifest = {
          format: "openmanga-layers",
          version: 1,
          project: project.title,
          readingDirection: project.readingDirection,
          scale: opts.scale,
          pages: pagesOut,
        };
        await zip!.add("manifest.json", new TextEncoder().encode(JSON.stringify(manifest, null, 2)));
      }
      return [{ name: `${prefix}_${psd ? "psd" : "layers"}.zip`, path: await zip!.close(), mime: "application/zip" }];
    }
    case "cbz":
    case "epub": {
      const ids = await pagesFor(deps, opts, project.id);
      if (!ids.length) throw new UnrecoverableError("No pages to export");
      const meta: BookMeta = {
        id: job.id,
        title: opts.chapterId ? `${project.title} — ${chapterTitle}` : project.title,
        series: project.title,
        number: opts.chapterId ? chapter?.order : undefined,
        author: project.settings.author ?? "",
        summary: project.description,
        language: project.language,
        rtl: project.readingDirection === "rtl",
        blackAndWhite: project.colorMode !== "full_color",
      };
      let cover: BookImage | undefined;
      if (job.kind === "epub" && project.coverAssetId) {
        const art = await deps.assets.get(project.coverAssetId);
        if (art) {
          const png = await renderCover(
            await deps.assets.read(art),
            project.title,
            opts.chapterId ? chapterTitle : "",
            meta.author,
          );
          const jpg = await sharp(png)
            .jpeg({ quality: opts.jpgQuality, mozjpeg: true })
            .toBuffer({ resolveWithObject: true });
          cover = {
            data: new Uint8Array(jpg.data),
            width: jpg.info.width,
            height: jpg.info.height,
            alt: `Cover: ${meta.title}`,
          };
        }
      }
      // Each page goes into the archive as it is composed; only its size is kept for the EPUB package files.
      // An EPUB describes each page for screen readers: its panels' alt text in reading order.
      const alts =
        job.kind === "epub"
          ? await altTextFor(
              deps.db,
              ids.map((x) => x.id),
            )
          : new Map();
      async function* rendered() {
        for (const [i, { id: pid }] of ids.entries()) {
          const page = await loadRenderPage(deps.db, deps.assets.storage, pid, project.readingDirection, opts.language);
          const img = await renderPageImage(page, "jpg", { scale: opts.scale, quality: opts.jpgQuality });
          yield { ...img, alt: alts.get(pid)?.alt };
          await progress(((i + 1) / ids.length) * 0.95);
        }
      }
      const ext = job.kind === "cbz" ? "cbz" : "epub";
      const path = await writeBook(job.kind, join(dir, `book.${ext}`), meta, rendered(), cover);
      return [
        {
          name: `${prefix}.${ext}`,
          path,
          mime: job.kind === "cbz" ? "application/vnd.comicbook+zip" : "application/epub+zip",
        },
      ];
    }
    case "zip_package": {
      const zip = new ZipWriter(join(dir, "package.zip"));
      const { doc } = await buildInterchange(deps, project, opts.includeAssets, progress, zip);
      const chaptersRows = await deps.db
        .select()
        .from(chapters)
        .where(eq(chapters.projectId, project.id))
        .orderBy(asc(chapters.order));
      let n = 0;
      const pageRows = await deps.db
        .select({ id: pages.id, chapterId: pages.chapterId, order: pages.order })
        .from(pages)
        .where(eq(pages.projectId, project.id));
      for (const ch of chaptersRows) {
        for (const pg of pageRows.filter((p) => p.chapterId === ch.id).sort((a, b) => a.order - b.order)) {
          const page = await loadRenderPage(
            deps.db,
            deps.assets.storage,
            pg.id,
            project.readingDirection,
            opts.language,
          );
          const img = await renderPageImage(page, "png", { scale: 0.75 });
          await zip.add(
            `pages/${String(ch.order).padStart(2, "0")}_${safeName(ch.title)}/p${String(pg.order).padStart(3, "0")}.png`,
            img.data,
          );
          n++;
          await progress(0.5 + (n / Math.max(1, pageRows.length)) * 0.5);
        }
      }
      await zip.add("project.json", new TextEncoder().encode(JSON.stringify(doc, null, 2)));
      return [{ name: `${base}_package.zip`, path: await zip.close(), mime: "application/zip" }];
    }
  }
}

const PSD_MIME = "application/vnd.adobe.photoshop";

/** Each panel's layout guide image (the pose sketch a panel was drawn from), by panel id. */
async function panelGuides(deps: WorkerDeps, page: RenderPage) {
  const out = new Map<string, Uint8Array>();
  const rows = page.panels.length
    ? await deps.db
        .select({ id: panels.id, guide: panels.guide })
        .from(panels)
        .where(
          inArray(
            panels.id,
            page.panels.map((p) => p.id),
          ),
        )
    : [];
  for (const r of rows) {
    const asset = r.guide ? await deps.assets.get(r.guide.assetId) : null;
    if (asset && !asset.deletedAt) out.set(r.id, await deps.assets.read(asset));
  }
  return out;
}

/**
 * One page of the separated-layers archive under `stem/`: the lettered page, the page without lettering, the
 * lettering as one vector SVG, and every layer as its own transparent PNG. Returns the page's manifest entry, whose
 * `layers` run bottom to top (`z`) with each file's placement on the page in pixels.
 */
async function addLayeredPage(
  zip: ZipWriter,
  stem: string,
  l: Awaited<ReturnType<typeof pageLayers>>,
  chapter: number,
  order: number,
) {
  await zip.add(`${stem}/page.png`, l.composite);
  await zip.add(`${stem}/text-free.png`, l.textFree);
  await zip.add(`${stem}/lettering.svg`, new TextEncoder().encode(l.letteringSvg));
  const layers: Record<string, unknown>[] = [];
  const place = async (file: string, r: Raster, entry: Record<string, unknown>) => {
    await zip.add(`${stem}/${file}`, await rasterPng(r));
    layers.push({
      z: layers.length,
      ...entry,
      file: `${stem}/${file}`,
      x: r.left,
      y: r.top,
      width: r.width,
      height: r.height,
    });
  };
  for (const p of l.panels) {
    const n = String(p.number).padStart(2, "0");
    if (p.guide) await place(`guides/panel-${n}.png`, p.guide, { kind: "guide", panel: p.number, hidden: true });
    if (p.art) await place(`art/panel-${n}.png`, p.art, { kind: "art", panel: p.number });
    if (p.frame) await place(`frames/panel-${n}.png`, p.frame, { kind: "frame", panel: p.number });
  }
  for (const [i, t] of l.lettering.entries())
    if (t.raster)
      await place(`lettering/${String(i + 1).padStart(2, "0")}-${t.kind}.png`, t.raster, {
        kind: t.kind,
        text: t.text,
        svgId: `${t.kind}-${t.id}`,
      });
  return {
    folder: stem,
    chapter,
    page: order,
    width: l.width,
    height: l.height,
    composite: `${stem}/page.png`,
    textFree: `${stem}/text-free.png`,
    lettering: `${stem}/lettering.svg`,
    layers,
  };
}

/** "0:00 Chapter 1: …" lines for a video description, when the film spans more than one chapter. */
/** The social title and caption chosen for a repurposed item, as a text file next to it. */
function captionFile(opts: Opts, name: string) {
  const s = opts.social;
  if (!s?.title && !s?.caption) return [];
  const text = [s.title, s.caption].filter(Boolean).join("\n\n");
  return [{ name: `${name}_caption.txt`, data: new TextEncoder().encode(`${text}\n`), mime: "text/plain" }];
}

async function chapterFile(deps: WorkerDeps, starts: { chapterId: string; startMs: number }[], name: string) {
  if (starts.length < 2) return [];
  const rows = await deps.db
    .select({ id: chapters.id, order: chapters.order, title: chapters.title })
    .from(chapters)
    .where(
      inArray(
        chapters.id,
        starts.map((s) => s.chapterId),
      ),
    );
  const text = youtubeChapters(
    starts.map((s) => {
      const ch = rows.find((r) => r.id === s.chapterId);
      return { startMs: s.startMs, title: ch ? `Chapter ${ch.order}: ${ch.title}` : "Chapter" };
    }),
  );
  return text
    ? [{ name: `${name}.chapters.txt`, data: new TextEncoder().encode(`${text}\n`), mime: "text/plain" }]
    : [];
}

/**
 * The PDF interior one page at a time, placed for the export's print size: the cover (not on a KDP interior, whose
 * cover is a file of its own), the contents page, blank versos before chapters that would open on one, and the
 * lettered pages. The PDF export writes these; the preflight measures the same pages.
 */
async function* interiorPages(
  deps: WorkerDeps,
  opts: Opts,
  project: typeof projects.$inferSelect,
  chapterTitle: string,
) {
  const chs = await printChapters(deps.db, project.id, opts);
  if (!chs.length) throw new UnrecoverableError("No pages to export");
  const cover =
    project.coverAssetId && !KDP_TRIM_IN[opts.pdf.pageSize] ? await deps.assets.get(project.coverAssetId) : null;
  const { entries, toc } = interiorSequence(chs, {
    cover: Boolean(cover),
    toc: Boolean(opts.pdf.toc),
    rectoChapters: Boolean(opts.pdf.rectoChapters),
  });
  // Contents and blank pages take the size of the interior pages around them.
  const [first] = await deps.db
    .select({ width: pages.width, height: pages.height })
    .from(pages)
    .where(eq(pages.id, chs[0]!.pageIds[0]!));
  let size = { width: Math.round(first!.width * opts.scale), height: Math.round(first!.height * opts.scale) };
  const chapterOrder = new Map(chs.map((c) => [c.id, c.order]));
  for (const [index, entry] of entries.entries()) {
    const at = { index, total: entries.length, entry };
    if (entry.kind === "cover") {
      const png = await renderCover(
        await deps.assets.read(cover!),
        project.title,
        opts.chapterId ? chapterTitle : "",
        project.settings.author,
      );
      yield { ...at, page: imagePage(png, 1200, 1800, opts), size: { width: 1200, height: 1800 } };
    } else if (entry.kind === "toc") {
      const png = await renderTocPage(toc, size.width, size.height);
      yield { ...at, page: imagePage(png, size.width, size.height, opts, index), size };
    } else if (entry.kind === "blank") {
      yield { ...at, page: imagePage(undefined, size.width, size.height, opts, index), size };
    } else {
      const render = await loadRenderPage(
        deps.db,
        deps.assets.storage,
        entry.pageId,
        project.readingDirection,
        opts.language,
      );
      const img = await renderPageImage(render, "png", { scale: opts.scale });
      size = { width: img.width, height: img.height };
      yield {
        ...at,
        page: imagePage(img.data, img.width, img.height, opts, index),
        size,
        render,
        chapter: chapterOrder.get(entry.chapterId),
      };
    }
  }
}

export type PreflightPage = {
  /** 1-based PDF page. */
  page: number;
  kind: InteriorEntry["kind"];
  pageId?: string;
  chapter?: number;
  order?: number;
  /** The page image's resolution where it prints. */
  imageDpi?: number;
  /** The lowest resolution of any panel's art where it prints. */
  artDpi?: number | null;
  /** Total ink of the darkest 0.5 mm area, C+M+Y+K in percent. */
  inkPct?: number;
  /** Mean colour change of the CMYK soft proof, 0–100. */
  shiftPct?: number;
  /** Lettering outside the safe area: the first words of each. */
  textOutsideSafe?: string[];
};

/**
 * The print preflight of the interior the PDF export would write with the same options: each page's effective
 * resolution (page image and panel art), total ink, colour shift through CMYK, lettering outside the safe area, the
 * fonts the lettering uses, and the page count's parity. Measured on the rendered pages, never on guesses.
 */
async function preflight(
  deps: WorkerDeps,
  opts: Opts,
  project: typeof projects.$inferSelect,
  chapterTitle: string,
  progress: (p: number) => Promise<void>,
) {
  const kdp = Boolean(KDP_TRIM_IN[opts.pdf.pageSize]);
  const grey = project.colorMode !== "full_color";
  const rtl = (opts.pdf.readingDirection ?? project.readingDirection) === "rtl";
  const bleed = mm(opts.pdf.bleedMm);
  const fontUses = new Map<string, number>();
  const rows: PreflightPage[] = [];
  let total = 0;
  for await (const p of interiorPages(deps, opts, project, chapterTitle)) {
    total = p.total;
    const row: PreflightPage = { page: p.index + 1, kind: p.entry.kind };
    const pg = p.page;
    if (pg.png) {
      const printedIn = pg.image.width / 72;
      row.imageDpi = Math.round(p.size.width / printedIn);
      // 0.5 mm areas: a press cares about patches of ink, not single pixels.
      const ink = await inkCoverage(pg.png, printedIn * 25.4 * 2, grey);
      row.inkPct = ink.maxInkPct;
      row.shiftPct = ink.shiftPct;
    }
    const r: RenderPage | undefined = "render" in p ? p.render : undefined;
    if (r && p.entry.kind === "page") {
      Object.assign(row, { pageId: p.entry.pageId, chapter: "chapter" in p ? p.chapter : undefined, order: r.order });
      let low: number | null = null;
      for (const panel of r.panels) {
        if (!panel.art) continue;
        const meta = await sharp(panel.art).metadata();
        if (!meta.width || !meta.height) continue;
        const dpi = panelArtDpi(meta, panel.frame, panel.imageTransform, r, pg.image.width / 72);
        low = low === null ? dpi : Math.min(low, dpi);
      }
      row.artDpi = low;
      const lettering = [
        ...r.bubbles.map((b) => ({
          text: b.text,
          x: b.bubble.x,
          y: b.bubble.y,
          width: b.bubble.width,
          height: b.bubble.height,
        })),
        // An SFX's box from its anchor (its centre) and the width its letters take.
        ...r.sfx.map((s) => {
          const size = s.style.fontSize * s.style.scale;
          const w = measureText(s.text, size) / r.width;
          const h = size / r.height;
          return { text: s.text, x: s.style.x - w / 2, y: s.style.y - h, width: w, height: h };
        }),
      ];
      const trim = pg.trimBox ?? { x: bleed, y: bleed, width: pg.width - 2 * bleed, height: pg.height - 2 * bleed };
      const outside = outsideSafeZone(lettering, {
        image: pg.image,
        trim,
        kdp,
        pageCount: p.total,
        index: p.index,
        rtl,
      });
      if (outside.length) row.textOutsideSafe = outside.map((o) => o.text.slice(0, 40));
      for (const f of [...r.bubbles.map((b) => b.bubble.font), ...r.sfx.map((s) => s.style.font)])
        fontUses.set(f, (fontUses.get(f) ?? 0) + 1);
    }
    rows.push(row);
    await progress((p.index + 1) / p.total);
  }

  const fonts = fontReport(fontUses, await installedFonts());
  const issues: PrintIssue[] = [];
  const list = (pages: number[]) =>
    pages.length > 12 ? `${pages.slice(0, 12).join(", ")} and ${pages.length - 12} more` : pages.join(", ");
  const minDpi = PRINT_SPEC.minDpi;
  const lowDpi = rows.filter((r) => Math.min(r.imageDpi ?? minDpi, r.artDpi ?? minDpi) < minDpi);
  if (lowDpi.length) {
    const lowest = Math.min(...lowDpi.map((r) => Math.min(r.imageDpi ?? minDpi, r.artDpi ?? minDpi)));
    issues.push({
      code: "low_dpi",
      severity: "warn",
      message: `Page ${list(lowDpi.map((r) => r.page))} print${lowDpi.length > 1 ? "" : "s"} below ${minDpi} DPI (lowest ${lowest}). Raise the export scale or use larger art.`,
    });
  }
  const inky = rows.filter((r) => (r.inkPct ?? 0) > PRINT_SPEC.inkLimitPct);
  if (inky.length)
    issues.push({
      code: "ink_over_limit",
      severity: "warn",
      message: `Page ${list(inky.map((r) => r.page))} go${inky.length > 1 ? "" : "es"} over ${PRINT_SPEC.inkLimitPct}% total ink (most ${Math.max(...inky.map((r) => r.inkPct!))}%): dark areas may smear or take long to dry.`,
    });
  const unsafe = rows.filter((r) => r.textOutsideSafe?.length);
  if (unsafe.length)
    issues.push({
      code: "text_outside_safe",
      severity: "warn",
      message: `Lettering on page ${list(unsafe.map((r) => r.page))} reaches outside the safe area and may be trimmed or lost in the binding.`,
    });
  if (kdp && total < PRINT_SPEC.minPages)
    issues.push({
      code: "page_count_low",
      severity: "warn",
      message: `${total} pages: KDP prints paperbacks of ${PRINT_SPEC.minPages} pages or more.`,
    });
  if (total % 2)
    issues.push({
      code: "odd_page_count",
      severity: "info",
      message: `${total} pages, an odd count: a printed book adds a blank last page.`,
    });
  for (const f of fonts.filter((f) => f.installed === false))
    issues.push({
      code: "font_missing",
      severity: "warn",
      message: `"${f.family}" is not installed on the render server, so its lettering was drawn in Comic Neue or DejaVu Sans instead.`,
    });
  issues.push({
    code: "fonts_rasterized",
    severity: "info",
    message: `The PDF holds page images only: lettering is drawn into the pixels at the page's resolution, so no font needs embedding.`,
  });
  const shifted = rows.reduce<PreflightPage | null>((a, r) => ((r.shiftPct ?? 0) > (a?.shiftPct ?? 0) ? r : a), null);
  return {
    pageCount: total,
    evenPageCount: total % 2 === 0,
    pageSize: opts.pdf.pageSize,
    trimIn: trimSizeIn(opts.pdf.pageSize),
    inkModel: grey ? "black ink only (greyscale interior)" : "CMYK, libvips's built-in generic press profile",
    inkLimitPct: PRINT_SPEC.inkLimitPct,
    minDpi,
    lowestDpi: Math.min(...rows.flatMap((r) => [r.imageDpi, r.artDpi ?? undefined]).filter((v) => v !== undefined)),
    maxInkPct: Math.max(0, ...rows.map((r) => r.inkPct ?? 0)),
    mostShiftedPage: shifted?.pageId
      ? { page: shifted.page, pageId: shifted.pageId, shiftPct: shifted.shiftPct }
      : null,
    fonts,
    issues,
    pages: rows,
  };
}

/** Page size and image placement in points, for the page size, margins and bleed the export asked for. */
function imagePage(
  png: Uint8Array | undefined,
  pxW: number,
  pxH: number,
  opts: Opts,
  /** Interior page index, for which edge is the outside one in a KDP book. */
  index = 0,
): ImagePage {
  const kdp = KDP_TRIM_IN[opts.pdf.pageSize];
  if (kdp) {
    // Full bleed to KDP's spec: the art covers the whole page (cropping a sliver at the edges) and the trim box
    // marks where the book is cut — bleed on the outside edge, which is the right of a recto (odd) page.
    const [tw, th] = [kdp[0] * 72, kdp[1] * 72];
    const [width, height] = [tw + 9, th + 18];
    const k = Math.max(width / pxW, height / pxH);
    return {
      png,
      width,
      height,
      image: { x: (width - pxW * k) / 2, y: (height - pxH * k) / 2, width: pxW * k, height: pxH * k },
      trimBox: { x: index % 2 === 0 ? 0 : 9, y: 9, width: tw, height: th },
      bleedBox: { x: 0, y: 0, width, height },
    };
  }
  const bleed = mm(opts.pdf.bleedMm);
  const margin = mm(opts.pdf.marginMm);
  let pageW: number;
  let pageH: number;
  if (opts.pdf.pageSize === "source") {
    pageW = (pxW / opts.pdf.dpi) * 72 + (margin + bleed) * 2;
    pageH = (pxH / opts.pdf.dpi) * 72 + (margin + bleed) * 2;
  } else {
    const [w, h] = PAGE_SIZES_PT[opts.pdf.pageSize] ?? PAGE_SIZES_PT.A4!;
    pageW = w + bleed * 2;
    pageH = h + bleed * 2;
  }
  const availW = pageW - (margin + bleed) * 2;
  const availH = pageH - (margin + bleed) * 2;
  const k = Math.min(availW / pxW, availH / pxH);
  const w = pxW * k;
  const h = pxH * k;
  return { png, width: pageW, height: pageH, image: { x: (pageW - w) / 2, y: (pageH - h) / 2, width: w, height: h } };
}

/** Stable interchange document (schemaVersion 1). Never raw DB rows; assets referenced by manifest id. */
export async function buildInterchange(
  deps: WorkerDeps,
  project: typeof projects.$inferSelect,
  includeAssetFiles: boolean,
  progress?: (p: number) => Promise<void>,
  /** Asset and story files are streamed into this archive when given. */
  zip?: ZipWriter,
) {
  const db = deps.db;
  const manifest: ProjectInterchange["assets"] = {};
  const assetRef = async (assetId: string | null, folder: string): Promise<string | null> => {
    if (!assetId) return null;
    // Full id, not a prefix: a collision here would alias one panel's artwork onto another and still pass the
    // manifest checksum, because the checksum belongs to whichever asset won.
    const key = `asset-${assetId}`;
    if (manifest[key]) return key;
    const [a] = await db.select().from(assets).where(eq(assets.id, assetId));
    if (!a || a.deletedAt) return null;
    const path = `${folder}/${key}.${extForMime(a.mimeType)}`;
    manifest[key] = {
      path,
      type: a.type,
      mimeType: a.mimeType,
      width: a.width,
      height: a.height,
      sha256: a.sha256,
      status: a.status,
      metadata: {},
    };
    if (includeAssetFiles && zip) {
      // Failing beats writing a zero-byte entry: that ships a package whose images are empty but which imports
      // "successfully", with the loss showing up only as a missing-files warning at the other end.
      const data = await deps.assets.read(a);
      if (!data.length) throw new UnrecoverableError(`Asset ${a.id} (${a.type}) is missing from storage`);
      await zip.add(path, data);
    }
    return key;
  };
  const refsFor = async (
    col: "characterVersionId" | "locationVersionId" | "propVersionId" | "projectStyleId",
    versionId: string,
    folder: string,
  ) => {
    const rows = await db
      .select()
      .from(referenceAssets)
      .where(and(eq(referenceAssets[col], versionId), sql`${referenceAssets.status} <> 'superseded'`))
      // Creation order, id as tiebreak: two exports of the same project must be byte-identical (invariant 7).
      .orderBy(asc(referenceAssets.createdAt), asc(referenceAssets.id));
    const out = [];
    for (const r of rows) {
      const asset = await assetRef(r.assetId, folder);
      if (asset)
        out.push({
          kind: r.kind,
          asset,
          isPrimary: r.isPrimary,
          status: r.status,
          outfit: r.outfitId ? `o-${r.outfitId}` : null,
        });
    }
    return out;
  };

  const revs = await db
    .select()
    .from(storyRevisions)
    .where(eq(storyRevisions.projectId, project.id))
    .orderBy(asc(storyRevisions.revisionNumber));
  for (const r of revs)
    await zip?.add(
      `story/revision_${String(r.revisionNumber).padStart(3, "0")}.txt`,
      new TextEncoder().encode(r.content),
    );

  const [style] = project.currentStyleId
    ? await db
        .select({ s: projectStyles, p: stylePresets })
        .from(projectStyles)
        .leftJoin(stylePresets, eq(stylePresets.id, projectStyles.stylePresetId))
        .where(eq(projectStyles.id, project.currentStyleId))
    : [];

  const chars = await db
    .select()
    .from(characters)
    .where(and(eq(characters.projectId, project.id), isNull(characters.deletedAt)))
    .orderBy(asc(characters.createdAt), asc(characters.id));
  const characterDocs: ProjectInterchange["characters"] = [];
  for (const c of chars) {
    const versions = await db
      .select()
      .from(characterVersions)
      .where(eq(characterVersions.characterId, c.id))
      .orderBy(asc(characterVersions.versionNumber));
    const aliases = await db
      .select()
      .from(characterAliases)
      .where(eq(characterAliases.characterId, c.id))
      .orderBy(asc(characterAliases.alias));
    const outfits = await db
      .select()
      .from(characterOutfits)
      .where(eq(characterOutfits.characterId, c.id))
      .orderBy(asc(characterOutfits.createdAt), asc(characterOutfits.id));
    const vdocs = [];
    for (const v of versions)
      vdocs.push({
        ref: `cv-${v.id}`,
        versionNumber: v.versionNumber,
        status: v.status,
        description: v.description,
        immutableTraits: v.immutableTraits,
        references: await refsFor("characterVersionId", v.id, `characters/${safeName(c.name)}`),
      });
    characterDocs.push({
      ref: `c-${c.id}`,
      name: c.name,
      role: c.role,
      aliases: aliases.map((a) => a.alias),
      outfits: outfits.map((o) => ({
        ref: `o-${o.id}`,
        name: o.name,
        description: o.description,
        isDefault: o.isDefault,
        characterVersion: o.characterVersionId ? `cv-${o.characterVersionId}` : null,
      })),
      currentVersion: c.currentVersionId ? `cv-${c.currentVersionId}` : null,
      versions: vdocs,
    });
  }
  await progress?.(0.15);

  const locs = await db
    .select()
    .from(locations)
    .where(and(eq(locations.projectId, project.id), isNull(locations.deletedAt)))
    .orderBy(asc(locations.createdAt), asc(locations.id));
  const locationDocs: ProjectInterchange["locations"] = [];
  for (const l of locs) {
    const versions = await db
      .select()
      .from(locationVersions)
      .where(eq(locationVersions.locationId, l.id))
      .orderBy(asc(locationVersions.versionNumber));
    const vdocs = [];
    for (const v of versions)
      vdocs.push({
        ref: `lv-${v.id}`,
        versionNumber: v.versionNumber,
        status: v.status,
        description: v.description,
        immutableTraits: v.description.immutableTraits,
        references: await refsFor("locationVersionId", v.id, `locations/${safeName(l.name)}`),
      });
    locationDocs.push({
      ref: `l-${l.id}`,
      name: l.name,
      currentVersion: l.currentVersionId ? `lv-${l.currentVersionId}` : null,
      versions: vdocs,
    });
  }
  const prs = await db
    .select()
    .from(props)
    .where(and(eq(props.projectId, project.id), isNull(props.deletedAt)))
    .orderBy(asc(props.createdAt), asc(props.id));
  const propDocs: ProjectInterchange["props"] = [];
  for (const p of prs) {
    const versions = await db
      .select()
      .from(propVersions)
      .where(eq(propVersions.propId, p.id))
      .orderBy(asc(propVersions.versionNumber));
    const vdocs = [];
    for (const v of versions)
      vdocs.push({
        ref: `pv-${v.id}`,
        versionNumber: v.versionNumber,
        status: v.status,
        description: v.description,
        immutableTraits: v.description.immutableTraits,
        references: await refsFor("propVersionId", v.id, `props/${safeName(p.name)}`),
      });
    propDocs.push({
      ref: `p-${p.id}`,
      name: p.name,
      currentVersion: p.currentVersionId ? `pv-${p.currentVersionId}` : null,
      versions: vdocs,
    });
  }
  await progress?.(0.25);

  const chapterDocs: ProjectInterchange["chapters"] = [];
  const chs = await db.select().from(chapters).where(eq(chapters.projectId, project.id)).orderBy(asc(chapters.order));
  for (const ch of chs) {
    const sc = await db.select().from(scenes).where(eq(scenes.chapterId, ch.id)).orderBy(asc(scenes.order));
    const beats = sc.length
      ? await db
          .select()
          .from(storyBeats)
          .where(
            inArray(
              storyBeats.sceneId,
              sc.map((s) => s.id),
            ),
          )
          .orderBy(asc(storyBeats.order))
      : [];
    const pgs = await db.select().from(pages).where(eq(pages.chapterId, ch.id)).orderBy(asc(pages.order));
    const pageDocs = [];
    for (const pg of pgs) {
      const pns = await db.select().from(panels).where(eq(panels.pageId, pg.id)).orderBy(asc(panels.order));
      const panelDocs = [];
      for (const pn of pns) {
        const [spec] = await db
          .select()
          .from(panelSpecs)
          .where(eq(panelSpecs.panelId, pn.id))
          .orderBy(desc(panelSpecs.versionNumber))
          .limit(1);
        const history = await db
          .select({ id: assets.id })
          .from(assets)
          .where(
            and(
              eq(assets.projectId, project.id),
              eq(assets.type, "panel_art"),
              isNull(assets.deletedAt),
              sql`${assets.metadata}->>'panelId' = ${pn.id}`,
            ),
          )
          .orderBy(asc(assets.createdAt), asc(assets.id));
        const artworkHistory: string[] = [];
        for (const h of history) {
          const r = await assetRef(h.id, "panels");
          if (r) artworkHistory.push(r);
        }
        const dl = await db
          .select()
          .from(dialogueLines)
          .where(eq(dialogueLines.panelId, pn.id))
          .orderBy(asc(dialogueLines.order));
        const sf = await db
          .select()
          .from(soundEffects)
          .where(eq(soundEffects.panelId, pn.id))
          .orderBy(asc(soundEffects.createdAt), asc(soundEffects.id));
        const worn = await db
          .select()
          .from(outfitAssignments)
          .where(eq(outfitAssignments.panelId, pn.id))
          .orderBy(asc(outfitAssignments.createdAt), asc(outfitAssignments.id));
        const guideAsset = await assetRef(pn.guide?.assetId ?? null, "guides");
        panelDocs.push({
          ref: `pn-${pn.id}`,
          order: pn.order,
          frame: pn.frame,
          imageTransform: pn.imageTransform,
          shotType: pn.shotType,
          cameraAngle: pn.cameraAngle,
          storyBeat: pn.storyBeat,
          location: pn.locationVersionId ? `lv-${pn.locationVersionId}` : null,
          characters: pn.characterVersionIds.map((v) => `cv-${v}`),
          props: pn.propVersionIds.map((v) => `pv-${v}`),
          approvalStatus: pn.approvalStatus,
          spec: spec?.spec ?? null,
          promptOverride: pn.promptOverride,
          artwork: await assetRef(pn.activeArtworkAssetId, "panels"),
          artworkHistory,
          dialogue: dl.map((d) => ({
            speaker: d.characterId ? `c-${d.characterId}` : null,
            text: d.text,
            bubble: d.bubble,
          })),
          sfx: sf.map((s) => ({ text: s.text, style: s.style })),
          // Speakers as character refs, like dialogue lines, so they resolve to the imported characters.
          plannedLettering: pn.plannedLettering && {
            ...pn.plannedLettering,
            dialogue: pn.plannedLettering.dialogue.map((d) => ({
              ...d,
              speakerId: d.speakerId ? `c-${d.speakerId}` : null,
            })),
          },
          outfits: worn.map((w) => ({ character: `c-${w.characterId}`, outfit: `o-${w.outfitId}`, scope: w.scope })),
          video: pn.video ?? null,
          guide:
            guideAsset && pn.guide
              ? { asset: guideAsset, strength: pn.guide.strength, pose: pn.guide.pose ?? "" }
              : null,
        });
      }
      pageDocs.push({
        ref: `pg-${pg.id}`,
        order: pg.order,
        scene: pg.sceneId ? `s-${pg.sceneId}` : null,
        layoutTemplate: pg.layoutTemplate,
        width: pg.width,
        height: pg.height,
        purpose: pg.purpose,
        status: pg.status,
        readingDirection: pg.readingDirection,
        panels: panelDocs,
      });
    }
    const lines = await db
      .select()
      .from(narrationLines)
      .where(eq(narrationLines.chapterId, ch.id))
      .orderBy(asc(narrationLines.order));
    const narration = [];
    for (const l of lines) {
      const segs = await db
        .select()
        .from(narrationSegments)
        .where(eq(narrationSegments.narrationLineId, l.id))
        .orderBy(asc(narrationSegments.order));
      const segDocs = [];
      for (const s of segs)
        segDocs.push({
          text: s.text,
          voice: s.voice,
          speed: s.speed,
          pauseAfterMs: s.pauseAfterMs,
          audio: await assetRef(s.activeAudioAssetId, "audio"),
        });
      narration.push({
        language: l.language,
        text: l.text,
        panel: l.panelId ? `pn-${l.panelId}` : null,
        showOnPage: l.showOnPage,
        box: l.box,
        video: l.video && { ...l.video, untilPanelId: l.video.untilPanelId && `pn-${l.video.untilPanelId}` },
        segments: segDocs,
      });
    }
    chapterDocs.push({
      ref: `ch-${ch.id}`,
      order: ch.order,
      title: ch.title,
      summary: ch.summary,
      memory: {
        openingState: ch.openingState,
        closingState: ch.closingState,
        characterStateChanges: ch.characterStateChanges,
        locationStateChanges: ch.locationStateChanges,
        revealedFacts: ch.revealedFacts,
        sourceExcerpt: ch.sourceExcerpt,
      },
      scenes: sc.map((s) => ({
        ref: `s-${s.id}`,
        order: s.order,
        title: s.title,
        summary: s.summary,
        location: s.locationId ? `l-${s.locationId}` : null,
        details: {
          time: s.time,
          weather: s.weather,
          purpose: s.purpose,
          opening: s.opening,
          progression: s.progression,
          climax: s.climax,
          ending: s.ending,
          continuityNotes: s.continuityNotes,
          initialState: s.initialState,
          finalState: s.finalState,
          continuityDeltas: s.continuityDeltas,
          characters: s.characterIds.map((c) => `c-${c}`),
        },
        beats: beats.filter((b) => b.sceneId === s.id).map((b) => b.description),
      })),
      pages: pageDocs,
      narration,
    });
  }
  await progress?.(0.45);

  const styleRefs: string[] = [];
  if (style) for (const r of await refsFor("projectStyleId", style.s.id, "style")) styleRefs.push(r.asset);

  const ref = (prefix: string, id: string | null) => (id ? `${prefix}-${id}` : null);
  const facts = await db
    .select()
    .from(bibleFacts)
    .where(eq(bibleFacts.projectId, project.id))
    .orderBy(asc(bibleFacts.createdAt));
  const states = await db
    .select()
    .from(characterStates)
    .where(eq(characterStates.projectId, project.id))
    .orderBy(asc(characterStates.createdAt));
  const exportedCharacters = new Set(chars.map((c) => c.id));
  const doc: ProjectInterchange = {
    schemaVersion: 1,
    exportedAt: new Date().toISOString(),
    project: {
      title: project.title,
      description: project.description,
      projectType: project.projectType,
      language: project.language,
      readingDirection: project.readingDirection,
      colorMode: project.colorMode,
      settings: project.settings,
      cover: await assetRef(project.coverAssetId, "exports"),
      videoLogo: await assetRef(project.settings.video?.watermark?.assetId ?? null, "exports"),
    },
    style: style
      ? {
          presetKey: style.p?.key ?? null,
          customDescription: style.s.customDescription,
          definition: style.p?.definition ?? {
            summary: "",
            lineTreatment: "",
            colorPolicy: "",
            shading: "",
            detailLevel: "",
            faceRendering: "",
            backgroundRendering: "",
            motionEffects: "",
            contrast: "",
            screenTones: "",
            lighting: "",
            exclusions: [],
          },
          references: styleRefs,
        }
      : null,
    storyRevisions: revs.map((r) => ({
      revisionNumber: r.revisionNumber,
      source: r.source,
      inputKind: r.inputKind,
      title: r.title,
      content: r.content,
      createdAt: r.createdAt.toISOString(),
      lockedAt: r.lockedAt?.toISOString() ?? null,
    })),
    characters: characterDocs,
    locations: locationDocs,
    props: propDocs,
    chapters: chapterDocs,
    bible: {
      facts: facts.map((f) => ({
        kind: f.kind,
        subject: f.subject,
        text: f.text,
        fixed: f.fixed,
        visual: f.visual,
        fromChapter: ref("ch", f.fromChapterId),
        untilChapter: ref("ch", f.untilChapterId),
      })),
      states: states
        .filter((s) => exportedCharacters.has(s.characterId))
        .map((s) => ({
          character: `c-${s.characterId}`,
          kind: s.kind,
          text: s.text,
          chapter: ref("ch", s.chapterId),
          sceneNumber: s.sceneNumber,
          untilChapter: ref("ch", s.untilChapterId),
          outfit: ref("o", s.outfitId),
        })),
    },
    assets: manifest,
  };
  InterchangeSchema.parse(doc);
  return { doc };
}
