import { open, rm } from "node:fs/promises";
import { join } from "node:path";
import { ffmpegConvert, parseWav, pcmToWav, trimSilenceWav } from "@openmanga/audio";
import { and, assets, type audioAssets, eq, inArray, isNull, type narrationSegments, sql } from "@openmanga/db";
import {
  ConcurrencyLimiter,
  cardFrames,
  cropsToFrame,
  fadeFrames,
  frameSizeFor,
  LINE_BREAK,
  type Motion,
  motionPath,
  type PageFraming,
  pageShotBox,
  panelShotBox,
  scrollPlan,
  shotGroups,
  spokenText,
  timeGroup,
  type VideoAspect,
  videoDriftToleranceMs,
  watermarkBox,
} from "@openmanga/domain";
import { sharp } from "@openmanga/image-utils";
import type { OnScreenText, ProjectSettings, ShortsCaptions } from "@openmanga/schemas";
import {
  type BrandedProject,
  backdrop,
  loadRenderPage,
  narrationSegmentsFor,
  pageRenderFingerprint,
  panelAspect,
  planVideoShots,
  renderPageImage,
  renderPanelWithEffects,
  renderProjectVideoCard,
  type VideoScope,
} from "@openmanga/services";
import { sha256Hex } from "@openmanga/storage";
import type { WorkerDeps } from "../context.ts";

export type VideoOptions = {
  height: number;
  fps: number;
  minHoldMs: number;
  /**
   * Page cut. "width": page at pageWidthRatio of the frame width with a capped slow scroll; "height": whole page;
   * "scroll": the width framing, travelling the whole page from top to bottom over its hold.
   */
  framing: PageFraming;
  pageWidthRatio: number;
  pageHeightRatio: number;
  maxScrollPxPerSec: number;
  /** Panel cut: Ken Burns travel over each hold (0.06 = 6%). */
  zoom?: number;
  /** Silence after a shot's narration before the cut (default VIDEO_BREATH_MS). */
  breathMs?: number;
  /** Clips rendered and encoded at once (shots are independent until the final concat). */
  concurrency?: number;
  /** A partial render: stop after the shot that reaches this length. */
  maxDurationMs?: number;
  /** Frame shape: landscape (default), vertical or square. */
  aspect?: VideoAspect;
  /** A hard length limit (a Shorts cut): the film ends before the shot that would pass it. */
  capMs?: number;
  /** video_shorts: the requested length in seconds, which becomes `capMs`. */
  shortsSeconds?: number;
  /** Intro and outro cards, when the project has them (default true; a Shorts cut has none). */
  cards?: boolean;
  /** Captions drawn into the picture from the narration cues (Shorts only). */
  captions?: ShortsCaptions;
  /** A Shorts cut's opening line, voiced before the first shot's own narration. */
  hook?: string;
  /**
   * A hook variant (panel cut): these panels play first with this narration spread over them, then the intro card and
   * the film. Each variant re-encodes only its own shots; the film's sections are reused.
   */
  opening?: { text: string; panelIds: string[] };
  /** The export's choice of hook variant (settings.video.hooks), resolved into `opening`. */
  hookId?: string;
  /** Whose voice settings the hook uses (the export's user). */
  hookUserId?: string | null;
};

type Project = Parameters<typeof planVideoShots>[1] &
  BrandedProject & {
    language: string;
    settings: Pick<ProjectSettings, "narrationVoice" | "narrationSpeed" | "pronunciation">;
  };

/** The narration line id a Shorts hook takes in the film's plan. */
const HOOK_LINE = "shorts-hook";
/** The narration line id a hook variant's opening takes. */
const OPENING_LINE = "opening-hook";

/**
 * A Shorts hook as a narration line: spoken with the project's narrator voice, speed and pronunciation dictionary on
 * the local voice, trimmed like every take, and stored as an audio file reused while the text, voice and speed stay
 * the same (an unused take, so the storage policy may clear it; it is made again on the next render).
 */
async function hookLine(deps: WorkerDeps, project: Project, text: string, userId: string | null) {
  const voice = project.settings.narrationVoice ?? "af_heart";
  const speed = project.settings.narrationSpeed ?? 1;
  const spoken = spokenText(text, project.settings.pronunciation);
  const key = sha256Hex(JSON.stringify({ spoken, voice, speed }));
  const [cached] = await deps.db
    .select()
    .from(assets)
    .where(
      and(
        eq(assets.projectId, project.id),
        isNull(assets.deletedAt),
        sql`${assets.metadata}->'shortsHook'->>'key' = ${key}`,
      ),
    )
    .limit(1);
  let asset = cached;
  if (!asset) {
    const tts = await deps.resolver.tts(null, userId);
    if (!tts) throw new Error("A hook line needs narration synthesis, which is turned off on this server");
    const raw = await tts.synthesize({ text: spoken, voice, speed, language: project.language });
    const wav = deps.config.TTS_TRIM_SILENCE
      ? trimSilenceWav(raw.wav, {
          thresholdDb: deps.config.TTS_TRIM_THRESHOLD_DB,
          keepMs: deps.config.TTS_TRIM_KEEP_MS,
        }).wav
      : raw.wav;
    asset = await deps.assets.store({
      projectId: project.id,
      ownerUserId: userId,
      type: "audio",
      data: wav,
      mimeType: "audio/wav",
      durationMs: parseWav(wav).durationMs,
      metadata: { shortsHook: { key, text, voice, speed } },
    });
  }
  // Shaped like the segment rows the film reads: its text for captions and subtitles, its pause, its audio.
  return [
    {
      s: { id: HOOK_LINE, text, pauseAfterMs: 450 } as typeof narrationSegments.$inferSelect,
      a: { assetId: asset.id } as typeof audioAssets.$inferSelect,
    },
  ];
}

const SAMPLE_RATE = 24_000;

/** No ffmpeg invocation in an export should outlive this; a wedged encoder would otherwise hold the export queue. */
const FFMPEG_TIMEOUT_MS = 60 * 60 * 1000;

export async function run(cmd: string[], label: string, timeoutMs = FFMPEG_TIMEOUT_MS, cwd?: string) {
  const proc = Bun.spawn(cmd, { stdout: "pipe", stderr: "pipe", cwd });
  const timer = setTimeout(() => proc.kill(), timeoutMs);
  try {
    const [code, stdout, stderr] = await Promise.all([
      proc.exited,
      new Response(proc.stdout).text(),
      new Response(proc.stderr).text(),
    ]);
    if (code !== 0) {
      if (proc.killed) throw new Error(`${label} timed out after ${Math.round(timeoutMs / 60000)} minutes`);
      throw new Error(`${label} failed (${code}): ${stderr.slice(-600)}`);
    }
    return { stdout, stderr };
  } finally {
    clearTimeout(timer);
  }
}

/** A title card prepared for the render: its PNG at frame size, its length in frames and its section key. */
type Card = { path: string; frames: number; key: string };
/** The logo prepared for the render: scaled to its box, placed at x/y over every clip; `key` is what it looks like. */
type Watermark = { path: string; x: number; y: number; opacity: number; key: string };
type Branding = {
  intro: Card | null;
  outro: Card | null;
  watermark: Watermark | null;
  /** Title cards before chapters, by chapter id. */
  chapters: Map<string, Card>;
};

/**
 * The project's video branding as files in the temp dir: intro and outro cards drawn by the same
 * `renderProjectVideoCard` the preview loads, and the logo scaled to its `watermarkBox`. A logo whose asset is gone
 * is left out rather than failing the render.
 */
async function prepareBranding(
  deps: WorkerDeps,
  project: Project,
  frameW: number,
  frameH: number,
  fps: number,
  dir: string,
  cards = true,
): Promise<Branding> {
  const video = project.settings.video;
  const card = async (which: "intro" | "outro" | { chapterId: string }) => {
    if (!cards) return null;
    const def =
      typeof which === "object" ? video?.chapterCards?.find((c) => c.chapterId === which.chapterId) : video?.[which];
    const png = await renderProjectVideoCard(deps.db, deps.assets, project, which, frameW, frameH);
    if (!png || !def) return null;
    const path = join(dir, `${typeof which === "object" ? `chapter-${which.chapterId}` : which}.png`);
    await Bun.write(path, png);
    const frames = cardFrames(def.durationMs, fps);
    return { path, frames, key: sha256Hex(JSON.stringify({ card: sha256Hex(png), frames })) };
  };
  const chapters = new Map<string, Card>();
  for (const c of video?.chapterCards ?? []) {
    const k = await card({ chapterId: c.chapterId });
    if (k) chapters.set(c.chapterId, k);
  }
  const wm = video?.watermark;
  const logo = wm ? await deps.assets.get(wm.assetId) : null;
  let watermark: Watermark | null = null;
  if (wm && logo?.width && logo.height && !logo.deletedAt && logo.projectId === project.id) {
    const box = watermarkBox(frameW, frameH, { width: logo.width, height: logo.height }, wm.corner, wm.size);
    const path = join(dir, "watermark.png");
    const png = await sharp(await deps.assets.read(logo))
      .resize(box.w, box.h, { fit: "fill" })
      .png()
      .toBuffer();
    await Bun.write(path, new Uint8Array(png));
    watermark = { path, ...box, opacity: wm.opacity, key: `${logo.sha256}:${JSON.stringify(box)}:${wm.opacity}` };
  }
  return { intro: await card("intro"), outro: await card("outro"), watermark, chapters };
}

/** The project's music bed, copied next to the render, or null. */
async function prepareMusic(deps: WorkerDeps, project: BrandedProject, dir: string) {
  const m = project.settings.video?.music;
  if (!m?.assetId || m.volume <= 0) return null;
  const a = await deps.assets.get(m.assetId);
  if (!a || a.deletedAt || a.projectId !== project.id || !a.mimeType.startsWith("audio/")) return null;
  const path = join(dir, "music");
  await Bun.write(path, new Response(deps.assets.storage.stream(a.storageKey)));
  return { path, volume: m.volume, duck: m.duck !== false, sha: a.sha256 };
}

/**
 * The zoompan filter for a camera move over `frames` output frames, at box size `w`×`h`. `motionPath` is the same
 * curve the preview plays: zoom, and where the window sits in the slack the zoom leaves. It makes all `frames` from
 * one input frame (d), so the still is decoded once rather than once per frame (`-loop 1` re-decoded the 3x
 * supersampled PNG every frame, most of a shot's encode time).
 */
export function zoompanFor(
  motion: Motion,
  zoom: number,
  focus: { x: number; y: number },
  frames: number,
  w: number,
  h: number,
  fps: number,
) {
  const n = Math.max(1, frames);
  const path = motionPath(motion, zoom, focus);
  const lerp = ([a, b]: [number, number]) =>
    a === b ? a.toFixed(4) : `(${a.toFixed(4)}${b > a ? "+" : "-"}${Math.abs(b - a).toFixed(4)}*on/${n})`;
  return `zoompan=z='${lerp(path.z)}':x='(iw-iw/zoom)*${lerp(path.x)}':y='(ih-ih/zoom)*${lerp(path.y)}':d=${n}:s=${w}x${h}:fps=${fps}`;
}

/** ffmpeg fades for a scene break at either end of a clip (fadeOpacity is the same ramp for the preview). */
export function fadeFilter(fade: { in: boolean; out: boolean }, frames: number, fps: number) {
  const n = fadeFrames(frames, fps);
  if (!n) return "";
  return `${fade.in ? `,fade=t=in:s=0:n=${n}` : ""}${fade.out ? `,fade=t=out:s=${frames - n}:n=${n}` : ""}`;
}

const srtTime = (ms: number) => {
  const t = Math.max(0, Math.round(ms));
  const p = (n: number, w = 2) => String(n).padStart(w, "0");
  return `${p(Math.floor(t / 3_600_000))}:${p(Math.floor(t / 60_000) % 60)}:${p(Math.floor(t / 1000) % 60)},${p(t % 1000, 3)}`;
};

export function toSrt(cues: { startMs: number; endMs: number; text: string }[]) {
  return cues.map((c, i) => `${i + 1}\n${srtTime(c.startMs)} --> ${srtTime(c.endMs)}\n${c.text.trim()}\n`).join("\n");
}

type Cue = { startMs: number; endMs: number; text: string };
type CaptionStyle = Exclude<ShortsCaptions, "off">;

/**
 * Words per caption, the longest word before it is broken (a long compound, a URL, or a script written without spaces),
 * size as a share of the frame's short side, ASS alignment and bottom margin per style.
 */
const CAPTION: Record<CaptionStyle, { words: number; chars: number; size: number; align: number; marginV: number }> = {
  bottom: { words: 5, chars: 16, size: 0.065, align: 2, marginV: 0.22 },
  center: { words: 3, chars: 10, size: 0.09, align: 5, marginV: 0 },
  two_line: { words: 8, chars: 18, size: 0.06, align: 2, marginV: 0.22 },
};

/**
 * Narration cues cut into short captions: evenly sized groups of words (no one-word orphan at the end), each shown for
 * its share of the cue by length. Two-line captions break at the middle word.
 */
export function captionChunks(cues: Cue[], style: CaptionStyle): Cue[] {
  const { words: max, chars } = CAPTION[style];
  const long = new RegExp(`.{1,${chars}}`, "gu");
  return cues.flatMap((c) => {
    const words = c.text
      .trim()
      .split(LINE_BREAK)
      .filter(Boolean)
      .flatMap((w) => ([...w].length > chars ? w.split(/\s+/) : [w]))
      .flatMap((w) => w.match(long) ?? [w]);
    if (!words.length) return [];
    const size = Math.ceil(words.length / Math.ceil(words.length / max));
    const groups: string[][] = [];
    for (let i = 0; i < words.length; i += size) groups.push(words.slice(i, i + size));
    const total = groups.reduce((n, g) => n + g.join(" ").length, 0);
    let at = c.startMs;
    return groups.map((g, k) => {
      const end = k === groups.length - 1 ? c.endMs : at + ((c.endMs - c.startMs) * g.join(" ").length) / total;
      const half = Math.ceil(g.length / 2);
      const text =
        style === "two_line" && g.length > 3
          ? `${g.slice(0, half).join(" ")}\n${g.slice(half).join(" ")}`
          : g.join(" ");
      const out = { startMs: Math.round(at), endMs: Math.round(end), text };
      at = end;
      return out;
    });
  });
}

const assTime = (ms: number) => {
  const cs = Math.max(0, Math.round(ms / 10));
  const p = (n: number) => String(n).padStart(2, "0");
  return `${Math.floor(cs / 360_000)}:${p(Math.floor(cs / 6000) % 60)}:${p(Math.floor(cs / 100) % 60)}.${p(cs % 100)}`;
};

/** Text over a shot (an ad's headline, offer or call to action) for the time it is on screen. */
export type Overlay = { startMs: number; endMs: number } & OnScreenText;

/** Size (share of the short side) of each on-screen text style; a call to action sits in a box. */
const OVERLAY = { headline: 0.085, caption: 0.055, cta: 0.07 } as const;
const OVERLAY_ALIGN = { top: 8, center: 5, bottom: 2 } as const;

/**
 * An ASS subtitle file for burning text into a frame of this size: captions (white bold text with a black outline,
 * when `style` is set) and on-screen texts, each in its own style and place.
 */
export function toAss(
  cues: Cue[],
  style: CaptionStyle | null,
  frameW: number,
  frameH: number,
  overlays: Overlay[] = [],
) {
  const st = CAPTION[style ?? "bottom"];
  const size = Math.round(Math.min(frameW, frameH) * st.size);
  const side = Math.round(frameW * 0.08);
  const assText = (t: string) => t.replace(/[\\{}]/g, "").replace(/\n/g, "\\N");
  const short = Math.min(frameW, frameH);
  const overlayStyle = (name: string, k: keyof typeof OVERLAY) => {
    const fs = Math.round(short * OVERLAY[k]);
    // A call to action is drawn in an opaque box (BorderStyle 3), the others outlined like captions.
    const box = k === "cta";
    return `Style: ${name},DejaVu Sans,${fs},&H00FFFFFF,&H00FFFFFF,${box ? "&H00202020" : "&H00000000"},${box ? "&H00202020" : "&H80000000"},-1,0,0,0,100,100,0,0,${box ? 3 : 1},${box ? Math.round(fs * 0.35) : Math.max(2, Math.round(fs * 0.08))},${box ? 0 : 2},2,${side},${side},${Math.round(frameH * 0.08)},1`;
  };
  return [
    "[Script Info]",
    "ScriptType: v4.00+",
    `PlayResX: ${frameW}`,
    `PlayResY: ${frameH}`,
    "WrapStyle: 0",
    "ScaledBorderAndShadow: yes",
    "",
    "[V4+ Styles]",
    "Format: Name, Fontname, Fontsize, PrimaryColour, SecondaryColour, OutlineColour, BackColour, Bold, Italic, Underline, StrikeOut, ScaleX, ScaleY, Spacing, Angle, BorderStyle, Outline, Shadow, Alignment, MarginL, MarginR, MarginV, Encoding",
    `Style: Default,DejaVu Sans,${size},&H00FFFFFF,&H00FFFFFF,&H00000000,&H80000000,-1,0,0,0,100,100,0,0,1,${Math.max(2, Math.round(size * 0.09))},2,${st.align},${side},${side},${Math.round(frameH * st.marginV)},1`,
    overlayStyle("Headline", "headline"),
    overlayStyle("Caption", "caption"),
    overlayStyle("Cta", "cta"),
    "",
    "[Events]",
    "Format: Layer, Start, End, Style, Name, MarginL, MarginR, MarginV, Effect, Text",
    ...(style ? captionChunks(cues, style) : []).map(
      (c) => `Dialogue: 0,${assTime(c.startMs)},${assTime(c.endMs)},Default,,0,0,0,,${assText(c.text)}`,
    ),
    ...overlays.map(
      (o) =>
        `Dialogue: 1,${assTime(o.startMs)},${assTime(o.endMs)},${o.style === "headline" ? "Headline" : o.style === "cta" ? "Cta" : "Caption"},,0,0,0,,{\\an${OVERLAY_ALIGN[o.position]}}${assText(o.text)}`,
    ),
    "",
  ].join("\n");
}

type Narration = {
  byLine: Awaited<ReturnType<typeof narrationSegmentsFor>>;
  /** Each line's start and end offsets. */
  offsets: Map<string, { startOffsetMs: number; endOffsetMs: number }>;
};

type Shot = {
  /** Narration line ids spoken over this shot, in order. */
  lineIds: string[];
  /** Shares one hold with the next shot (a narration line spans the cut). */
  joinNext: boolean;
  /** This shot's own minimum hold, in place of the export's (`ShotVideo.holdMs`). */
  minHoldMs?: number | null;
  fade: { in: boolean; out: boolean };
  report: Record<string, unknown>;
  label: string;
};

type EncodeShot<S extends Shot> = (
  shot: S,
  i: number,
  frames: number,
  holdSec: number,
  clipPath: string,
) => Promise<void>;

/**
 * Bump when a clip's pixels change for the same inputs (the encoder settings, a filter, the compositor), so cached
 * sections are encoded again.
 */
const SECTION_VERSION = 1;

/** What a render needs besides its shots: the frame, the branding, and how to describe a shot for the section cache. */
type FilmSetup<S extends Shot> = {
  projectId: string;
  frameW: number;
  frameH: number;
  branding: Branding;
  /** Everything besides the common frame, fps and logo that decides a shot clip's pixels: hashed into its key. */
  describe: (shot: S, frames: number) => Promise<Record<string, unknown>>;
  /** Told every section key of the film before any clip is encoded, so the export can claim them. */
  onSections?: (keys: string[]) => Promise<void>;
  /** Cards before the shot at this index: a chapter's title card before its first shot, the intro after an opening. */
  cardsBefore?: Map<number, Card[]>;
  /** Text drawn over a shot for its whole hold. */
  overlayOf?: (shot: S) => OnScreenText | null;
  /** A shot's own sound (a generated clip's), mixed under the narration from the shot's start for its hold. */
  audioOf?: (shot: S) => Promise<{ path: string; volume: number } | null>;
  /** A music bed under the whole film, looped, turned down while the narration speaks when `duck` is on. */
  music?: { path: string; volume: number; duck: boolean } | null;
};

/**
 * The audio graph mixing shots' own sound and a music bed under the narration (input 0). Each shot's sound starts at
 * its shot and stops with it; the music loops under the whole film and, with `duck`, is pressed down by the
 * narration (a sidechain compressor). Nothing extra: no filter, the narration is mapped as it is.
 */
export function audioMix(
  shots: { path: string; volume: number; startMs: number; durationMs: number }[],
  music: { path: string; volume: number; duck: boolean } | null,
) {
  if (!shots.length && !music) return { inputs: [] as string[], filter: "" };
  const inputs = shots.flatMap((s) => ["-i", s.path]);
  const parts: string[] = [];
  const mixed: string[] = [];
  const first = 1;
  shots.forEach((s, k) => {
    const d = Math.round(s.startMs);
    parts.push(
      `[${first + k}:a]atrim=0:${(s.durationMs / 1000).toFixed(3)},asetpts=PTS-STARTPTS,aresample=48000,volume=${s.volume.toFixed(3)},adelay=${d}|${d}[s${k}]`,
    );
    mixed.push(`[s${k}]`);
  });
  const narration = music?.duck ? "[nar]" : "[0:a]";
  if (music) {
    const m = first + shots.length;
    inputs.push("-stream_loop", "-1", "-i", music.path);
    if (music.duck) {
      parts.push("[0:a]asplit=2[nar][key]");
      parts.push(
        `[${m}:a]aresample=48000,volume=${music.volume.toFixed(3)}[mraw];[mraw][key]sidechaincompress=threshold=0.02:ratio=10:attack=15:release=350[mus]`,
      );
    } else parts.push(`[${m}:a]aresample=48000,volume=${music.volume.toFixed(3)}[mus]`);
    mixed.push("[mus]");
  }
  // duration=first: the narration track is the film's length; normalize=0 keeps every level as set.
  parts.push(`${narration}${mixed.join("")}amix=inputs=${mixed.length + 1}:duration=first:normalize=0[aout]`);
  return { inputs, filter: parts.join(";") };
}

/**
 * Shared film pipeline. Pass 1 in shot order, one hold group at a time (a shot, or the run of shots a narration line
 * spans): narration audio written to disk at its place on the film clock (never the whole film in memory),
 * frame-exact holds from `timeGroup` (narration + breath, at least minHold) and subtitle cues. Pass 2: shots encoded
 * in parallel.
 * While they encode, the soundtrack is mixed and measured (loudnorm's first pass). Then ONE pass joins the shots
 * (video copied, or captions burnt in), normalises the soundtrack (loudnorm's second pass) and muxes; and a duration
 * check against the source audio rather than the build log.
 */
async function buildFilm<S extends Shot>(
  deps: WorkerDeps,
  shots: S[],
  narration: Narration,
  opts: VideoOptions,
  dir: string,
  progress: (p: number) => Promise<void>,
  film: FilmSetup<S>,
  encodeShot: EncodeShot<S>,
) {
  const { branding } = film;
  // Wall time of each phase, and the time spent encoding sections (shots and cards) summed: they run
  // VIDEO_ENCODE_CONCURRENCY at once.
  const clock = performance.now();
  const timingsMs: Record<string, number> = {};
  const lap = (phase: string) => {
    timingsMs[phase] = Math.round(performance.now() - clock - Object.values(timingsMs).reduce((a, b) => a + b, 0));
  };
  let encodeMs = 0;
  const audioPath = join(dir, "narration.wav");
  const audioFile = await open(audioPath, "w");
  let audioBytes = 0;
  const appendPcm = async (data: Uint8Array, offset: number, length: number) => {
    await audioFile.write(data, offset, length, 44 + audioBytes);
    audioBytes += length;
  };
  // Silence up to a sample position on the film clock. Positions are absolute, so rounding never accumulates.
  const padTo = async (sample: number) => {
    const bytes = Math.max(0, sample * 2 - audioBytes);
    if (bytes) await appendPcm(new Uint8Array(bytes), 0, bytes);
  };
  const sampleAt = (ms: number) => Math.round((ms / 1000) * SAMPLE_RATE);
  const cues: Cue[] = [];
  const holds: { frames: number; holdSec: number }[] = [];
  /** Where each shot starts in the film (its chapter's card, for a chapter's first), for chapter timestamps. */
  const startsMs: number[] = [];
  /** Where each shot's own picture starts and ends (after any card before it). */
  const spans: { startMs: number; endMs: number }[] = [];
  let totalFrames = 0;
  // A card is silence on the audio track; everything after it (cues, chapter marks) starts that much later.
  const holdCard = async (card: Card) => {
    totalFrames += card.frames;
    await padTo(sampleAt((totalFrames * 1000) / opts.fps));
  };
  let partial = false;
  const groups = shotGroups(shots.map((s) => s.joinNext));
  // A chapter card plays at the start of a group: one inside a run of shots a line spans would split its narration.
  const cardAt = new Map([...(film.cardsBefore ?? [])].filter(([i]) => groups.some((g) => g.first === i)));
  try {
    if (branding.intro) await holdCard(branding.intro);
    for (const [gi, g] of groups.entries()) {
      const cardStartMs = (totalFrames * 1000) / opts.fps;
      const chapterCard = cardAt.get(g.first);
      for (const card of chapterCard ?? []) await holdCard(card);
      const members = shots.slice(g.first, g.last + 1);
      const lines: { wav: Uint8Array; text: string; pauseAfterMs: number; ms: number }[][] = [];
      const ownLines: number[] = [];
      for (const [m, shot] of members.entries()) {
        let missing = 0;
        for (const lineId of shot.lineIds) {
          const parts: (typeof lines)[number] = [];
          for (const { s: seg, a } of narration.byLine.get(lineId) ?? []) {
            const asset = a ? await deps.assets.get(a.assetId) : null;
            if (!asset) {
              missing++;
              continue;
            }
            let wav = await deps.assets.read(asset);
            const info = parseWav(wav);
            if (info.sampleRate !== SAMPLE_RATE || info.channels !== 1 || info.bitsPerSample !== 16)
              wav = await ffmpegConvert(wav, "wav", { tempDir: dir });
            parts.push({ wav, text: seg.text, pauseAfterMs: seg.pauseAfterMs, ms: parseWav(wav).durationMs });
          }
          lines.push(parts);
          ownLines.push(m);
        }
        Object.assign(shot.report, {
          segments: lines.filter((_, k) => ownLines[k] === m).reduce((n, l) => n + l.length, 0),
          missingAudio: missing,
        });
      }
      const lineIds = members.flatMap((s) => s.lineIds);
      // Whole frames, so the clips and their padded audio are exactly the same length (no -shortest, no drift).
      const timing = timeGroup(
        lines.map((parts, k) => ({
          startOffsetMs: narration.offsets.get(lineIds[k]!)?.startOffsetMs ?? 0,
          endOffsetMs: narration.offsets.get(lineIds[k]!)?.endOffsetMs ?? 0,
          segments: parts,
        })),
        members.length,
        {
          minHoldMs: opts.minHoldMs,
          fps: opts.fps,
          breathMs: opts.breathMs,
          minHolds: members.map((s) => s.minHoldMs),
        },
      );
      // A capped film (a Shorts cut) ends before the first shot that would run past the limit.
      if (opts.capMs && gi > 0 && ((totalFrames + timing.totalFrames) * 1000) / opts.fps > opts.capMs) {
        shots.splice(g.first);
        partial = true;
        break;
      }
      const groupMs = (totalFrames * 1000) / opts.fps;
      for (const [k, parts] of lines.entries()) {
        for (const [j, part] of parts.entries()) {
          const at = groupMs + timing.starts[k]![j]!;
          cues.push({ startMs: at, endMs: at + part.ms, text: part.text });
          await padTo(sampleAt(at));
          const info = parseWav(part.wav);
          await appendPcm(part.wav, info.dataOffset, info.dataLength);
        }
      }
      for (const [m, shot] of members.entries()) {
        const frames = timing.frames[m]!;
        // A chapter mark points at the chapter's title card when it has one.
        startsMs.push(m === 0 && chapterCard ? cardStartMs : (totalFrames * 1000) / opts.fps);
        spans.push({ startMs: (totalFrames * 1000) / opts.fps, endMs: ((totalFrames + frames) * 1000) / opts.fps });
        totalFrames += frames;
        holds.push({ frames, holdSec: frames / opts.fps });
        Object.assign(shot.report, {
          holdMs: Math.round((frames * 1000) / opts.fps),
          ...(m === 0 ? { narrationMs: timing.narrationMs } : {}),
          ...(members.length > 1 ? { spanShots: members.length } : {}),
          ...(shot.fade.in || shot.fade.out ? { fade: shot.fade } : {}),
        });
      }
      await padTo(sampleAt((totalFrames * 1000) / opts.fps));
      await progress(0.02 + ((gi + 1) / groups.length) * 0.08);
      // A partial render ends on a whole shot (or span) once the requested length is reached.
      const clockMs = (totalFrames * 1000) / opts.fps;
      if (opts.maxDurationMs && clockMs >= opts.maxDurationMs && g.last < shots.length - 1) {
        shots.splice(g.last + 1);
        partial = true;
        break;
      }
    }
    // A partial render is for checking the film itself, so it ends without the outro.
    if (branding.outro && !partial) await holdCard(branding.outro);
  } catch (e) {
    await audioFile.close().catch(() => {});
    throw e;
  }

  lap("narration");
  // Clips in film order: the intro card, the shots, the outro card. Each is a section: its key hashes everything that
  // decides its pixels and length, and a clip a previous render stored under the same key is reused, not encoded.
  const clipPath = (n: number) => join(dir, `clip-${String(n).padStart(5, "0")}.mp4`);
  const common = {
    v: SECTION_VERSION,
    frame: [film.frameW, film.frameH],
    fps: opts.fps,
    watermark: branding.watermark?.key ?? null,
  };
  const keyOf = (part: unknown) => sha256Hex(JSON.stringify({ ...common, part }));
  const cardJob = (card: Card, n: number) => ({
    clip: clipPath(n),
    key: keyOf(card.key),
    encode: (clip: string) =>
      encodeClip(null, card.path, "[0:v]null", card.frames, opts.fps, clip, "card", true, branding.watermark),
  });
  const jobs = [
    ...(branding.intro ? [cardJob(branding.intro, 0)] : []),
    ...(
      await Promise.all(
        shots.map(async (shot, i) => {
          const job = {
            clip: clipPath(i + 1),
            key: keyOf(await film.describe(shot, holds[i]!.frames)),
            encode: (clip: string) => encodeShot(shot, i, holds[i]!.frames, holds[i]!.holdSec, clip),
          };
          // A chapter's title card (or the intro after an opening) plays right before this shot.
          const cards = (cardAt.get(i) ?? []).map((card, k) => ({
            ...cardJob(card, 0),
            clip: join(dir, `card-${String(i).padStart(5, "0")}-${k}.mp4`),
          }));
          return [...cards, job];
        }),
      )
    ).flat(),
    ...(branding.outro && !partial ? [cardJob(branding.outro, shots.length + 1)] : []),
  ];
  const clips = jobs.map((j) => j.clip);
  const keys = [...new Set(jobs.map((j) => j.key))];
  await film.onSections?.(keys);
  const cached = new Map(
    (
      await deps.db
        .select()
        .from(assets)
        .where(
          and(
            eq(assets.projectId, film.projectId),
            isNull(assets.deletedAt),
            inArray(sql<string>`${assets.metadata}->'renderSection'->>'key'`, keys),
          ),
        )
    ).map((a) => [(a.metadata.renderSection as { key: string }).key, a]),
  );
  lap("sectionLookup");
  const header = pcmToWav(new Uint8Array(0), SAMPLE_RATE);
  const hv = new DataView(header.buffer);
  hv.setUint32(4, 36 + audioBytes, true);
  hv.setUint32(40, audioBytes, true);
  await audioFile.write(header, 0, 44, 0);
  await audioFile.close();
  const audioMs = Math.round((audioBytes / (SAMPLE_RATE * 2)) * 1000);
  // Shots' own sound and the music bed, mixed under the narration (which runs the whole film, so it sets the length).
  const shotAudio: { path: string; volume: number; startMs: number; durationMs: number }[] = [];
  if (film.audioOf)
    for (const [i, shot] of shots.entries()) {
      const a = spans[i] ? await film.audioOf(shot) : null;
      if (a) shotAudio.push({ ...a, startMs: spans[i]!.startMs, durationMs: spans[i]!.endMs - spans[i]!.startMs });
    }
  const mix = audioMix(shotAudio, film.music ?? null);
  const target = "I=-14:TP=-1.5:LRA=11";
  // The soundtrack needs no picture: mixed and measured while the shots encode. It is measured in the film's own
  // layout (48 kHz stereo): mono narration spread over two channels peaks 3 dB lower at the same loudness, and
  // measured as mono its peak left loudnorm no room to reach the target (a film came out at -16 LUFS, not -14).
  const soundtrack = (async () => {
    const path = join(dir, "soundtrack.wav");
    const graph = mix.filter ? ["-filter_complex", mix.filter, "-map", "[aout]"] : [];
    await run(
      ["ffmpeg", "-y", "-hide_banner", "-loglevel", "error", "-i", audioPath, ...mix.inputs, ...graph].concat([
        "-c:a",
        "pcm_s16le",
        "-ar",
        "48000",
        "-ac",
        "2",
        path,
      ]),
      "soundtrack",
    );
    const measure = await run(
      ["ffmpeg", "-hide_banner", "-i", path, "-af", `loudnorm=${target}:print_format=json`, "-f", "null", "-"],
      "loudness measure",
    );
    const m = JSON.parse(
      measure.stderr.slice(measure.stderr.lastIndexOf("{"), measure.stderr.lastIndexOf("}") + 1),
    ) as Record<string, string>;
    return { path, m };
  })();
  // Its error, if any, surfaces where it is awaited; this only keeps it from being reported as unhandled first.
  soundtrack.catch(() => {});
  let reused = 0;
  const limiter = new ConcurrencyLimiter(Math.max(1, opts.concurrency ?? 1));
  let failed: unknown = null;
  let done = 0;
  // A cached section is copied in; anything else is encoded and stored for the next render.
  const section = async (job: (typeof jobs)[number]) => {
    const hit = cached.get(job.key);
    if (hit) {
      const copied = await Bun.write(job.clip, new Response(deps.assets.storage.stream(hit.storageKey))).catch(() => 0);
      if (copied > 0) {
        reused++;
        return;
      }
    }
    const started = performance.now();
    await job.encode(job.clip);
    encodeMs += performance.now() - started;
    if (cached.has(job.key)) return;
    cached.set(
      job.key,
      await deps.assets.store({
        projectId: film.projectId,
        ownerUserId: null,
        type: "export",
        filePath: job.clip,
        mimeType: "video/mp4",
        metadata: { renderSection: { key: job.key } },
      }),
    );
  };
  // Wait for every running encode before surfacing the first error, so nothing writes into a removed temp dir.
  await Promise.all(
    jobs.map((job) =>
      limiter.run(async () => {
        if (failed) return;
        try {
          await section(job);
          done++;
          await progress(0.1 + (done / jobs.length) * 0.55);
        } catch (e) {
          failed ??= e;
        }
      }),
    ),
  );
  if (failed) {
    await soundtrack.catch(() => {});
    throw failed;
  }
  lap("sections");
  const { path: soundtrackPath, m } = await soundtrack;
  lap("soundtrackWait");
  const listPath = join(dir, "clips.txt");
  await Bun.write(listPath, `${clips.map((c) => `file '${c}'`).join("\n")}\n`);

  const aac = ["-c:a", "aac", "-b:a", "192k", "-ar", "48000", "-ac", "2"];
  const outPath = join(dir, "video.mp4");
  // Captions are drawn over the joined film, so its cached sections stay caption-free; the video is encoded once more.
  // The filter names the file relative to the temp dir (ffmpeg runs there), so no character of its path can break the
  // filtergraph's syntax.
  const captions = opts.captions && opts.captions !== "off" && cues.length ? opts.captions : null;
  const overlays: Overlay[] = film.overlayOf
    ? shots.flatMap((shot, i) => {
        const o = spans[i] ? film.overlayOf!(shot) : null;
        return o ? [{ ...o, ...spans[i]! }] : [];
      })
    : [];
  const burn = Boolean(captions || overlays.length);
  if (burn) await Bun.write(join(dir, "captions.ass"), toAss(cues, captions, film.frameW, film.frameH, overlays));
  const videoOut = burn
    ? ["-vf", "ass=captions.ass", "-c:v", "libx264", "-preset", "veryfast", "-crf", "20", "-pix_fmt", "yuv420p"]
    : ["-c:v", "copy"];
  await run(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-f",
      "concat",
      "-safe",
      "0",
      "-i",
      listPath,
      "-i",
      soundtrackPath,
      "-map",
      "0:v",
      "-map",
      "1:a",
      ...videoOut,
      // A film with no narration is silence, which measures -inf: there is nothing to normalise, and the second
      // pass given -inf breaks.
      ...(Number.isFinite(Number(m.input_i))
        ? [
            "-af",
            `loudnorm=${target}:measured_I=${m.input_i}:measured_TP=${m.input_tp}:measured_LRA=${m.input_lra}:measured_thresh=${m.input_thresh}:offset=${m.target_offset}:linear=true`,
          ]
        : []),
      ...aac,
      "-t",
      (totalFrames / opts.fps).toFixed(3),
      "-movflags",
      "+faststart",
      outPath,
    ],
    "video mux",
    FFMPEG_TIMEOUT_MS,
    dir,
  );
  await Promise.all([...clips, audioPath, soundtrackPath].map((f) => rm(f, { force: true })));
  await progress(0.92);
  lap(burn ? "captionsAndMux" : "mux");

  const probe = await run(
    ["ffprobe", "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", outPath],
    "ffprobe",
  );
  const videoMs = Math.round(Number(probe.stdout.trim()) * 1000);
  const drift = Math.abs(videoMs - audioMs);
  const tolerance = videoDriftToleranceMs(clips.length);
  if (!Number.isFinite(videoMs) || drift > tolerance)
    throw new Error(
      `Rendered video is ${videoMs} ms but the narration is ${audioMs} ms (drift ${drift} ms > ${tolerance} ms)`,
    );
  return {
    path: outPath,
    srt: toSrt(cues),
    durationMs: videoMs,
    startsMs,
    stats: {
      audioMs,
      videoMs,
      driftMs: drift,
      driftPerClipMs: Math.round((videoMs - audioMs) / clips.length),
      clips: clips.length,
      sections: { reused, encoded: clips.length - reused },
      subtitleCues: cues.length,
      ...(captions ? { captions } : {}),
      ...(overlays.length ? { onScreenTexts: overlays.length } : {}),
      ...(shotAudio.length ? { shotAudio: shotAudio.length } : {}),
      ...(film.music ? { music: { volume: film.music.volume, duck: film.music.duck } } : {}),
      loudness: m,
      timingsMs: { ...timingsMs, encodesSummed: Math.round(encodeMs) },
    },
  };
}

type Scoped = VideoOptions & {
  language?: string;
  scope?: VideoScope;
  onSections?: (keys: string[]) => Promise<void>;
};

/**
 * Cards inside the film, by the shot they play before: each chapter's title card before the first shot of that
 * chapter, and with an opening (its `openingShots` come first) the intro card after it, before the film itself.
 */
function cardsBefore(shots: { page: { chapterId: string } }[], branding: Branding, openingShots: number) {
  const out = new Map<number, Card[]>();
  if (openingShots && branding.intro) out.set(openingShots, [branding.intro]);
  for (const [i, s] of shots.entries())
    if (i >= openingShots && (i === openingShots || shots[i - 1]!.page.chapterId !== s.page.chapterId)) {
      const card = branding.chapters.get(s.page.chapterId);
      if (card) out.set(i, [...(out.get(i) ?? []), card]);
    }
  return out;
}

/** The first shot of each chapter and where it starts, in film order. */
function chapterStarts(shots: { page: { chapterId: string } }[], startsMs: number[]) {
  const out: { chapterId: string; startMs: number }[] = [];
  shots.forEach((s, i) => {
    if (out.at(-1)?.chapterId !== s.page.chapterId)
      out.push({ chapterId: s.page.chapterId, startMs: startsMs[i] ?? 0 });
  });
  return out;
}

async function plan(deps: WorkerDeps, project: Project, chapterId: string | null, opts: Scoped, cut: "page" | "panel") {
  const language = opts.language || project.language;
  const { frameW, frameH } = frameSizeFor(opts.height, opts.aspect);
  const planned = await planVideoShots(deps.db, project, opts.scope ?? { chapterId }, cut, language, {
    cropAspect: cropsToFrame(opts.aspect ?? "16:9") ? frameW / frameH : undefined,
  });
  const byLine = await narrationSegmentsFor(
    deps.db,
    planned.shots.flatMap((s) => s.lineIds),
  );
  const shots = planned.shots.map((s) => ({
    ...s,
    // A shot with a clip holds at least the clip, so the whole of it plays.
    minHoldMs: s.panel?.video?.holdMs ?? s.clip?.durationMs ?? null,
    report: {
      chapter: s.page.chapterOrder,
      page: s.page.order,
      ...(s.panelIndex ? { panel: s.panelIndex, shotType: s.panel!.shotType } : {}),
    } as Record<string, unknown>,
  }));
  const offsets = new Map(
    planned.lines.map((l) => [
      l.id,
      { startOffsetMs: l.video?.startOffsetMs ?? 0, endOffsetMs: l.video?.endOffsetMs ?? 0 },
    ]),
  );
  // A Shorts hook is said first, over the first shot, which holds long enough for it as for any narration.
  const hook = opts.hook?.trim();
  if (hook && shots[0]) {
    byLine.set(HOOK_LINE, await hookLine(deps, project, hook, opts.hookUserId ?? null));
    offsets.set(HOOK_LINE, { startOffsetMs: 0, endOffsetMs: 0 });
    shots[0] = { ...shots[0], lineIds: [HOOK_LINE, ...shots[0].lineIds] };
    shots[0].report.hook = hook;
  }
  // A hook variant: its panels first, one shared hold over which its narration is spoken (a line spanning them).
  let openingShots = 0;
  const opening = opts.opening;
  if (opening?.text.trim() && opening.panelIds.length && cut === "panel") {
    const lead = await planVideoShots(deps.db, project, { panelIds: opening.panelIds }, cut, language, {
      cropAspect: cropsToFrame(opts.aspect ?? "16:9") ? frameW / frameH : undefined,
    });
    if (!lead.shots.length) throw new Error("None of the hook's panels can be shown");
    byLine.set(OPENING_LINE, await hookLine(deps, project, opening.text.trim(), opts.hookUserId ?? null));
    offsets.set(OPENING_LINE, { startOffsetMs: 0, endOffsetMs: 0 });
    shots.unshift(
      ...lead.shots.map((s, i) => ({
        ...s,
        key: `opening-${s.key}`,
        lineIds: i === 0 ? [OPENING_LINE] : [],
        joinNext: i < lead.shots.length - 1,
        fade: { in: false, out: false },
        minHoldMs: null,
        report: { opening: true, panel: s.panelIndex } as Record<string, unknown>,
      })),
    );
    openingShots = lead.shots.length;
  }
  return {
    language,
    shots,
    narration: { byLine, offsets },
    unplacedLines: planned.unplacedLines,
    disabledPanels: planned.disabledPanels,
    openingShots,
  };
}

/**
 * Page cut: each page stays on screen for its own narration (at least `minHoldMs`), then cuts to the next.
 * `chapterId` null renders the whole project, chapters in order, as one film.
 */
export async function renderPageCutVideo(
  deps: WorkerDeps,
  project: Project,
  chapterId: string | null,
  opts: Scoped,
  dir: string,
  progress: (p: number) => Promise<void>,
) {
  const { frameW, frameH } = frameSizeFor(opts.height, opts.aspect);
  const { language, shots, narration, unplacedLines, disabledPanels, openingShots } = await plan(
    deps,
    project,
    chapterId,
    opts,
    "page",
  );
  const branding = await prepareBranding(deps, project, frameW, frameH, opts.fps, dir, opts.cards !== false);
  const film = await buildFilm(
    deps,
    shots,
    narration,
    opts,
    dir,
    progress,
    {
      projectId: project.id,
      frameW,
      frameH,
      // After an opening, the intro plays between it and the film (see cardsBefore).
      branding: openingShots ? { ...branding, intro: null } : branding,
      cardsBefore: cardsBefore(shots, branding, openingShots),
      onSections: opts.onSections,
      music: await prepareMusic(deps, project, dir),
      // The lettered page (its render fingerprint), its framing and scroll, its length and its fades.
      describe: async (shot, frames) => ({
        cut: "page",
        page: await pageRenderFingerprint(deps.db, shot.page.id, project.readingDirection),
        size: [shot.page.width, shot.page.height],
        framing: [opts.framing, opts.pageWidthRatio, opts.pageHeightRatio, opts.maxScrollPxPerSec],
        frames,
        fade: shot.fade,
      }),
    },
    async (shot, i, frames, holdSec, clip) => {
      const pg = shot.page;
      const { w: fgW, h: fgH } = pageShotBox(pg.width, pg.height, frameW, frameH, opts);
      const n = String(i + 1).padStart(5, "0");
      const render = await loadRenderPage(deps.db, deps.assets.storage, pg.id, project.readingDirection, opts.language);
      // A decorative page edge is cut out, so the blurred backdrop shows around it.
      const png = await renderPageImage(render, "png", {
        scale: Math.min(3, Math.max(0.25, (fgW / pg.width) * 1.25)),
        cutout: true,
      });
      const bgPath = join(dir, `bg-${n}.png`);
      const fgPath = join(dir, `fg-${n}.png`);
      await Bun.write(bgPath, await backdrop(png.data, frameW, frameH));
      await Bun.write(fgPath, new Uint8Array(await sharp(png.data).resize(fgW, fgH, { fit: "fill" }).png().toBuffer()));
      const { y0, travel } = scrollPlan(fgH - frameH, holdSec, opts.maxScrollPxPerSec, opts.framing);
      shot.report.scrollPxPerSec = travel ? Math.round(travel / holdSec) : 0;
      const fg =
        fgH > frameH
          ? `[1:v]crop=${fgW}:${frameH}:0:'${y0}+${travel}*t/${holdSec.toFixed(3)}'[fg];[0:v][fg]overlay=(W-w)/2:0`
          : `[0:v][1:v]overlay=(W-w)/2:(H-h)/2`;
      const filter = fg + fadeFilter(shot.fade, frames, opts.fps);
      await encodeClip(bgPath, fgPath, filter, frames, opts.fps, clip, shot.label, true, branding.watermark);
      await Promise.all([rm(bgPath), rm(fgPath)]);
    },
  );
  return {
    path: film.path,
    srt: film.srt,
    width: frameW,
    height: frameH,
    durationMs: film.durationMs,
    chapterStarts: chapterStarts(shots.slice(openingShots), film.startsMs.slice(openingShots)),
    report: { language, ...film.stats, pages: shots.map((s) => s.report), unplacedLines, disabledPanels },
  };
}

/**
 * Panel cut (reference cut B): every panel gets the frame to itself for its own narration, with a slow camera move
 * — by default wide shots push in and close shots pull out, varied so neighbours differ; each shot can set its own —
 * anchored on the image focus, over a blurred backdrop of the same art. Shots already in the frame's 16:9 shape
 * (film projects) fill the frame. Uses the clean artwork cropped exactly as on the page, no bubbles; a panel with
 * no artwork falls back to its lettered crop of the rendered page.
 */
export async function renderPanelCutVideo(
  deps: WorkerDeps,
  project: Project,
  chapterId: string | null,
  opts: Scoped,
  dir: string,
  progress: (p: number) => Promise<void>,
) {
  const { frameW, frameH } = frameSizeFor(opts.height, opts.aspect);
  const zoom = opts.zoom ?? 0.06;
  const { language, shots, narration, unplacedLines, disabledPanels, openingShots } = await plan(
    deps,
    project,
    chapterId,
    opts,
    "panel",
  );
  const branding = await prepareBranding(deps, project, frameW, frameH, opts.fps, dir, opts.cards !== false);
  const film = await buildFilm(
    deps,
    shots,
    narration,
    opts,
    dir,
    progress,
    {
      projectId: project.id,
      frameW,
      frameH,
      // After an opening, the intro plays between it and the film (see cardsBefore).
      branding: openingShots ? { ...branding, intro: null } : branding,
      cardsBefore: cardsBefore(shots, branding, openingShots),
      onSections: opts.onSections,
      music: await prepareMusic(deps, project, dir),
      overlayOf: (shot) => shot.panel?.video?.onScreenText ?? null,
      // A clip's own sound, when the shot mixes it in: the clip file itself (ffmpeg reads its audio stream).
      audioOf: async (shot) => {
        if (!shot.clip || shot.panel?.video?.clipAudio !== "mix" || !shot.clip.metadata.audio) return null;
        const path = join(dir, `clip-audio-${shot.clip.id}.mp4`);
        if (!(await Bun.file(path).exists()))
          await Bun.write(path, new Response(deps.assets.storage.stream(shot.clip.storageKey)));
        return { path, volume: 0.6 };
      },
      // The artwork (its hash) and how it is cropped, or the lettered page when there is none; the move, its length
      // and its fades. A clip instead: its file, how it fills the frame, its length and fades.
      describe: async (shot, frames) => {
        const pn = shot.panel!;
        if (shot.clip)
          return { cut: "clip", clip: shot.clip.sha256, aspect: opts.aspect ?? "16:9", frames, fade: shot.fade };
        return {
          cut: "panel",
          art: shot.art?.sha256 ?? null,
          lettered: shot.art ? null : await pageRenderFingerprint(deps.db, shot.page.id, project.readingDirection),
          transform: pn.imageTransform,
          frame: pn.frame,
          size: [shot.page.width, shot.page.height],
          motion: shot.motion,
          focus: shot.focus,
          zoom,
          frames,
          fade: shot.fade,
        };
      },
    },
    async (shot, i, frames, _holdSec, clip) => {
      const pg = shot.page;
      const pn = shot.panel!;
      const n = String(i + 1).padStart(5, "0");
      if (shot.clip) {
        const src = join(dir, `src-${n}.mp4`);
        await Bun.write(src, new Response(deps.assets.storage.stream(shot.clip.storageKey)));
        Object.assign(shot.report, { source: "clip", clipAssetId: shot.clip.id, clipMs: shot.clip.durationMs });
        await encodeVideoClip(src, frameW, frameH, frames, opts.fps, shot.fade, clip, shot.label, branding.watermark);
        await rm(src);
        return;
      }
      const { art, focus } = shot;
      // Vertical and square frames crop the art to their own shape around its focal point; landscape keeps the panel.
      const fill = Boolean(art) && cropsToFrame(opts.aspect ?? "16:9");
      const aspect = fill ? frameW / frameH : panelAspect(pn, pg);
      const box = fill ? { full: true, w: frameW, h: frameH } : panelShotBox(aspect, frameW, frameH);
      // Supersample 3x before zoompan: zooming at display size quantises the crop and visibly shakes.
      const superW = box.w * 3;
      const superH = Math.max(2, Math.round(superW / aspect / 2) * 2);
      let fgPng: Uint8Array;
      if (art) {
        fgPng = await renderPanelWithEffects(
          await deps.assets.read(art),
          superW,
          superH,
          pn.imageTransform,
          pn.effects,
          pn.id,
        );
        shot.report.source = "art";
      } else {
        const render = await loadRenderPage(
          deps.db,
          deps.assets.storage,
          pg.id,
          project.readingDirection,
          opts.language,
        );
        const scale = Math.min(3, Math.max(0.5, superW / Math.max(1, pn.frame.width * pg.width)));
        const page = await renderPageImage(render, "png", { scale });
        const left = Math.max(0, Math.round(pn.frame.x * page.width));
        const top = Math.max(0, Math.round(pn.frame.y * page.height));
        const width = Math.max(1, Math.min(page.width - left, Math.round(pn.frame.width * page.width)));
        const height = Math.max(1, Math.min(page.height - top, Math.round(pn.frame.height * page.height)));
        fgPng = new Uint8Array(
          await sharp(page.data)
            .extract({ left, top, width, height })
            .resize(superW, superH, { fit: "fill" })
            .png()
            .toBuffer(),
        );
        shot.report.source = "lettered-page-crop";
      }
      const bgPath = box.full ? null : join(dir, `bg-${n}.png`);
      const fgPath = join(dir, `fg-${n}.png`);
      if (bgPath) await Bun.write(bgPath, await backdrop(fgPng, frameW, frameH));
      await Bun.write(fgPath, fgPng);
      const motion = shot.motion ?? "static";
      Object.assign(shot.report, { motion, fullFrame: box.full, cropped: fill, focus });
      const move = zoompanFor(motion, zoom, focus, frames, box.w, box.h, opts.fps);
      const filter = bgPath ? `[1:v]${move}[fg];[0:v][fg]overlay=(W-w)/2:(H-h)/2` : `[0:v]${move}`;
      const fade = fadeFilter(shot.fade, frames, opts.fps);
      await encodeClip(
        bgPath,
        fgPath,
        filter + fade,
        frames,
        opts.fps,
        clip,
        shot.label,
        false,
        branding.watermark,
        true,
      );
      await Promise.all([bgPath ? rm(bgPath) : null, rm(fgPath)]);
    },
  );
  return {
    path: film.path,
    srt: film.srt,
    width: frameW,
    height: frameH,
    durationMs: film.durationMs,
    chapterStarts: chapterStarts(shots.slice(openingShots), film.startsMs.slice(openingShots)),
    report: { language, ...film.stats, panels: shots.map((s) => s.report), unplacedLines, disabledPanels },
  };
}

/**
 * Encodes one clip. `filter` ends on the picture's stream (no label); the watermark (over any fade, so the logo stays
 * up through a scene break), the pixel format and the output label are added here.
 */
async function encodeClip(
  bgPath: string | null,
  fgPath: string,
  filter: string,
  frames: number,
  fps: number,
  clip: string,
  label: string,
  still = true,
  watermark: Watermark | null = null,
  /** The filter makes every frame from the foreground's one frame (zoompan with d = frames): read it once. */
  fgOnce = false,
) {
  const logo = bgPath ? 2 : 1;
  const graph = watermark
    ? `${filter}[base];[${logo}:v]format=rgba,colorchannelmixer=aa=${watermark.opacity.toFixed(3)}[wm];[base][wm]overlay=${watermark.x}:${watermark.y},format=yuv420p[v]`
    : `${filter},format=yuv420p[v]`;
  await run(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      ...(bgPath ? ["-loop", "1", "-framerate", String(fps), "-i", bgPath] : []),
      ...(fgOnce ? [] : ["-loop", "1", "-framerate", String(fps)]),
      "-i",
      fgPath,
      ...(watermark ? ["-loop", "1", "-framerate", String(fps), "-i", watermark.path] : []),
      "-filter_complex",
      graph,
      "-map",
      "[v]",
      "-frames:v",
      String(frames),
      "-r",
      String(fps),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "20",
      ...(still ? ["-tune", "stillimage"] : []),
      clip,
    ],
    `${label} clip`,
  );
}

/**
 * Encodes one shot from a generated clip: filled to the frame (cropped around the centre when its shape differs),
 * at the film's frame rate, held on its last frame when the shot runs longer than the clip and cut when shorter, with
 * the shot's fades and the watermark. The clip's own sound is mixed separately (audioMix).
 */
async function encodeVideoClip(
  src: string,
  frameW: number,
  frameH: number,
  frames: number,
  fps: number,
  fade: { in: boolean; out: boolean },
  out: string,
  label: string,
  watermark: Watermark | null,
) {
  const holdSec = (frames / fps).toFixed(3);
  const base = `[0:v]fps=${fps},scale=${frameW}:${frameH}:force_original_aspect_ratio=increase,crop=${frameW}:${frameH},setsar=1,tpad=stop_mode=clone:stop_duration=${holdSec}${fadeFilter(fade, frames, fps)}`;
  const graph = watermark
    ? `${base}[base];[1:v]format=rgba,colorchannelmixer=aa=${watermark.opacity.toFixed(3)}[wm];[base][wm]overlay=${watermark.x}:${watermark.y},format=yuv420p[v]`
    : `${base},format=yuv420p[v]`;
  await run(
    [
      "ffmpeg",
      "-y",
      "-hide_banner",
      "-loglevel",
      "error",
      "-i",
      src,
      ...(watermark ? ["-loop", "1", "-framerate", String(fps), "-i", watermark.path] : []),
      "-filter_complex",
      graph,
      "-map",
      "[v]",
      "-an",
      "-frames:v",
      String(frames),
      "-r",
      String(fps),
      "-c:v",
      "libx264",
      "-preset",
      "veryfast",
      "-crf",
      "20",
      out,
    ],
    `${label} clip`,
  );
}
