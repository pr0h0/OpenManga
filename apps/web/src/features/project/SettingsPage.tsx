import {
  BUILTIN_LETTERING,
  MAX_AUTO_REGENERATIONS,
  resolveLettering,
  visualCheckModes,
} from "@openmanga/domain/browser";
import {
  type BubbleType,
  type LetteringDefaults,
  type LetteringStyle,
  type ProjectSettings,
  type SfxDefaults,
  VISUAL_CHECKS,
  type VisualCheck,
  type VisualCheckMode,
} from "@openmanga/schemas";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useNavigate } from "@tanstack/react-router";
import { useEffect, useState } from "react";
import { get, patch, post } from "../../api/client.ts";
import { qk, useAction, useMeta } from "../../api/hooks.ts";
import type { ChapterListItem, TtsStatus } from "../../api/types.ts";
import {
  ConfirmDialog,
  Field,
  NumberInput,
  PageHeader,
  SaveIndicator,
  toast,
  useAutosave,
} from "../../components/ui.tsx";
import { useAiOptions } from "../ai/AiPicker.tsx";
import { EdgePicker } from "../pages/EdgePicker.tsx";
import { LayoutLibrary } from "../pages/LayoutLibrary.tsx";
import { useProject, useProjectId } from "./ProjectLayout.tsx";
import { PronunciationSection } from "./PronunciationSection.tsx";
import { StorageSection } from "./StorageSection.tsx";
import { PublishingSection, VideoSection } from "./VideoSettings.tsx";

type Form = {
  title: string;
  description: string;
  projectType: string;
  language: string;
  readingDirection: string;
  colorMode: string;
  settings: ProjectSettings;
};

export function SettingsPage() {
  const projectId = useProjectId();
  const { data } = useProject();
  const qc = useQueryClient();
  const meta = useMeta();
  const navigate = useNavigate();
  const chapters = useQuery({
    queryKey: qk.chapters(projectId),
    queryFn: () => get<{ chapters: ChapterListItem[] }>(`/projects/${projectId}/chapters`),
    select: (r) => r.chapters,
  });
  const tts = useQuery({ queryKey: ["tts-status"], queryFn: () => get<TtsStatus>("/tts/status"), staleTime: 60_000 });
  const [form, setForm] = useState<Form | null>(null);
  const [confirm, setConfirm] = useState<null | "archive" | "trash">(null);
  const { state, markSaved } = useAutosave(
    form,
    async (v) => {
      if (!v) return;
      // The storage policy has its own save (and owner check), and the publishing text, repurpose plan and thumbnail
      // are written by their own screens and by jobs while this page is open: a copy from when it opened must not
      // put old values back. None is edited here.
      const { storage: _s, youtubePackage: _y, repurpose: _r, thumbnail: _t, ...settings } = v.settings;
      await patch(`/projects/${projectId}`, { ...v, settings });
      await qc.invalidateQueries({ queryKey: qk.project(projectId) });
    },
    { enabled: Boolean(form) && data?.role !== "viewer" },
  );
  useEffect(() => {
    if (data && !form) {
      const p = data.project;
      const loaded = {
        title: p.title,
        description: p.description,
        projectType: p.projectType,
        language: p.language,
        readingDirection: p.readingDirection,
        colorMode: p.colorMode,
        settings: p.settings,
      };
      // What the server has is saved already: opening the page is not an edit.
      markSaved(loaded);
      setForm(loaded);
    }
  }, [data, form]);
  if (!form || !data) return null;
  const owner = data.role === "owner" || data.role === "admin";
  const viewer = data.role === "viewer";
  const s = form.settings;
  const set = (k: keyof Form, v: string) => setForm({ ...form, [k]: v });
  const setS = <K extends keyof ProjectSettings>(k: K, v: ProjectSettings[K]) =>
    setForm({ ...form, settings: { ...form.settings, [k]: v } });
  const num = (k: keyof ProjectSettings, min: number, max: number, step = 1) => (
    <input
      className="input"
      type="number"
      min={min}
      max={max}
      step={step}
      value={Number(s[k] ?? "")}
      onChange={(e) => e.target.value !== "" && setS(k, Number(e.target.value) as never)}
    />
  );
  const refDefault = meta.data?.referenceDefaults;
  return (
    <div className="mx-auto max-w-4xl p-4 sm:p-6">
      <PageHeader
        title="Project settings"
        subtitle={viewer ? "View only: you can't change this project's settings." : "Changes save automatically."}
        actions={<SaveIndicator state={state} />}
      />
      {/* A viewer sees the settings but can't change them (nothing they type would be saved). */}
      <fieldset disabled={viewer} className="min-w-0 space-y-4">
        <section className="card grid gap-3 p-4 sm:grid-cols-2">
          <h2 className="font-medium sm:col-span-2">General</h2>
          <Field label="Title">
            <input className="input" value={form.title} onChange={(e) => set("title", e.target.value)} />
          </Field>
          <Field label="Language">
            <input className="input" value={form.language} onChange={(e) => set("language", e.target.value)} />
          </Field>
          <div className="sm:col-span-2">
            <Field label="Description">
              <textarea
                className="input min-h-16"
                value={form.description}
                onChange={(e) => set("description", e.target.value)}
              />
            </Field>
          </div>
          <Field label="Project type">
            <select className="input" value={form.projectType} onChange={(e) => set("projectType", e.target.value)}>
              {["manhwa", "manga", "webtoon", "comic", "illustrated_story"].map((t) => (
                <option key={t} value={t}>
                  {t.replace("_", " ")}
                </option>
              ))}
            </select>
          </Field>
          <Field label="Reading direction">
            <select
              className="input"
              value={form.readingDirection}
              onChange={(e) => set("readingDirection", e.target.value)}
            >
              <option value="ltr">Left to right</option>
              <option value="rtl">Right to left</option>
              <option value="vertical">Vertical</option>
            </select>
          </Field>
          <Field label="Color mode" hint="Becomes a prompt directive">
            <select className="input" value={form.colorMode} onChange={(e) => set("colorMode", e.target.value)}>
              <option value="full_color">Full color</option>
              <option value="grayscale">Grayscale</option>
              <option value="bw_manga">Black & white manga</option>
            </select>
          </Field>
          <Field label="Author (used on covers)">
            <input className="input" value={s.author} onChange={(e) => setS("author", e.target.value)} />
          </Field>
          <p className="muted text-xs sm:col-span-2">Art preset and style references are managed in World → Style.</p>
        </section>

        <section className="card grid gap-3 p-4 sm:grid-cols-3">
          <h2 className="font-medium sm:col-span-3">
            {s.format === "film" ? "Shots & generation" : "Pages & generation"}
          </h2>
          {s.format === "film" ? (
            <>
              <p className="muted text-sm sm:col-span-2">
                Narrated video project: every page is one full-frame shot (no margins), planned as a shot list and
                exported as a Ken Burns video. A vertical project plans and draws every shot tall for Shorts and phones,
                and renders vertical without cropping. Neither can change once pages exist.
              </p>
              <Field label="Shot frame">
                <select
                  className="input"
                  value={s.filmFrame ?? "16:9"}
                  onChange={(e) => setS("filmFrame", e.target.value as "16:9" | "9:16")}
                >
                  <option value="16:9">16:9 widescreen (1920×1080)</option>
                  <option value="9:16">9:16 vertical (1080×1920)</option>
                </select>
              </Field>
            </>
          ) : (
            <>
              <Field label="Default page width (px)">{num("pageWidth", 256, 8000)}</Field>
              <Field label="Default page height (px)">{num("pageHeight", 256, 20000)}</Field>
            </>
          )}
          <Field
            label="AI budget cap (USD)"
            hint="Generation stops and asks once this project's spend reaches it. Empty = no cap."
          >
            <input
              className="input"
              type="number"
              min={0}
              step={1}
              placeholder="No cap"
              disabled={!owner}
              title={owner ? undefined : "Only the project's owner can change the budget"}
              value={s.budgetUsd ?? ""}
              onChange={(e) => setS("budgetUsd", e.target.value === "" ? null : Math.max(0, Number(e.target.value)))}
            />
          </Field>
          <Field label="Panel generation quality" hint="LOW is the intended default">
            <select
              className="input"
              value={s.imageQuality}
              onChange={(e) => setS("imageQuality", e.target.value as ProjectSettings["imageQuality"])}
            >
              <option value="low">Low (recommended)</option>
              <option value="medium">Medium</option>
              <option value="high">High</option>
            </select>
          </Field>
          {s.format !== "film" && (
            <>
              <Field label="Page margin (0–0.2)">{num("pageMargin", 0, 0.2, 0.005)}</Field>
              <Field label="Panel gutter (0–0.1)">{num("pageGutter", 0, 0.1, 0.005)}</Field>
              <div />
            </>
          )}
          <Field label="Reference derivative max width" hint={`Server default ${refDefault?.maxWidth ?? 192}`}>
            <input
              className="input"
              type="number"
              min={16}
              max={2048}
              placeholder={String(refDefault?.maxWidth ?? 192)}
              value={s.referenceMaxWidth ?? ""}
              onChange={(e) => setS("referenceMaxWidth", e.target.value ? Number(e.target.value) : undefined)}
            />
          </Field>
          <Field label="Reference derivative max height" hint={`Server default ${refDefault?.maxHeight ?? 288}`}>
            <input
              className="input"
              type="number"
              min={16}
              max={2048}
              placeholder={String(refDefault?.maxHeight ?? 288)}
              value={s.referenceMaxHeight ?? ""}
              onChange={(e) => setS("referenceMaxHeight", e.target.value ? Number(e.target.value) : undefined)}
            />
          </Field>
          <p className="muted text-xs sm:col-span-3">
            Only small reference derivatives are sent with image requests; canonical references stay full resolution.
            Change the size to run cost/consistency experiments (see Cost → reference size experiments).
          </p>
        </section>

        <section className="card grid gap-3 p-4 sm:grid-cols-3">
          <h2 className="font-medium sm:col-span-3">Narration & webtoon</h2>
          <Field label="Narration voice">
            <select className="input" value={s.narrationVoice} onChange={(e) => setS("narrationVoice", e.target.value)}>
              {(tts.data?.voices.length
                ? tts.data.voices
                : [{ id: s.narrationVoice, name: s.narrationVoice, language: "" }]
              ).map((v) => (
                <option key={v.id} value={v.id}>
                  {v.name} {v.language && `(${v.language})`}
                </option>
              ))}
            </select>
          </Field>
          <Field label={`Narration speed (${s.narrationSpeed.toFixed(2)}×)`}>
            <input
              type="range"
              min={0.5}
              max={2}
              step={0.05}
              value={s.narrationSpeed}
              onChange={(e) => setS("narrationSpeed", Number(e.target.value))}
              className="w-full"
            />
          </Field>
          <Field
            label="Narration words per panel"
            hint={`≈${Math.round(((s.narrationWordsPerPanel ?? 21) / 210) * 60)} s of speech per panel`}
          >
            {num("narrationWordsPerPanel", 5, 80)}
          </Field>
          <Field label="Pause after narration (ms)" hint="Silence after each narration segment">
            {num("narrationPauseMs", 0, 5000)}
          </Field>
          <Field label="Pause at scene/chapter end (ms)" hint="Longer break after the last line of a scene">
            {num("sceneBreakPauseMs", 0, 10000)}
          </Field>
          <Field label="Narration style" hint="Used for every chapter so the voice stays consistent">
            <input
              className="input"
              maxLength={500}
              placeholder="e.g. dry, warm, second person, present tense"
              value={s.narrationStyle ?? ""}
              onChange={(e) => setS("narrationStyle", e.target.value)}
            />
          </Field>
          <Field label="Webtoon width (px)">{num("webtoonWidth", 320, 2000)}</Field>
          <Field label="Webtoon panel gap (px)">{num("webtoonGap", 0, 1000)}</Field>
          <Field label="Webtoon max chunk height (px)">{num("webtoonChunkHeight", 1000, 40000)}</Field>
        </section>

        <PronunciationSection
          value={s.pronunciation ?? []}
          voice={s.narrationVoice}
          speed={s.narrationSpeed}
          onChange={(v) => setS("pronunciation", v)}
        />

        <RuntimeSection
          projectId={projectId}
          saved={data.project.settings.targetRuntime ?? null}
          value={s.targetRuntime ?? null}
          onChange={(v) => setS("targetRuntime", v)}
        />

        {s.format !== "film" && s.format !== "vertical" && (
          <LayoutLibrary projectId={projectId} value={s.layouts} onChange={(v) => setS("layouts", v)} />
        )}

        <section className="card space-y-3 p-4">
          <h2 className="font-medium">Page and panel edges</h2>
          <p className="muted text-xs">
            A decorative edge for every page and for panel borders: wavy, torn, rough, brush or burnt. Pages and PDFs
            draw it on the paper; videos cut the page out along it over the blurred backdrop. A panel can choose its own
            border on its Panel tab.
          </p>
          <EdgePicker
            label="Page edge"
            value={s.edges?.page}
            onChange={(page) => setS("edges", { ...s.edges, page })}
          />
          <EdgePicker
            label="Panel borders"
            value={s.edges?.panels}
            onChange={(panels) => setS("edges", { ...s.edges, panels })}
          />
        </section>

        <VideoSection
          logoUpload={`/projects/${projectId}/video-logo`}
          musicUpload={`/projects/${projectId}/video-music`}
          projectTitle={form.title}
          chapters={chapters.data}
          value={s.video}
          onChange={(v) => setS("video", v)}
        />

        <StorageSection projectId={projectId} owner={owner} />

        <PublishingSection value={s} onChange={(v) => setForm({ ...form, settings: { ...form.settings, ...v } })} />

        <section className="card space-y-3 p-4">
          <h2 className="font-medium">Production</h2>
          <div className="grid gap-3 sm:grid-cols-2">
            <Field
              label="References to generate in bulk"
              hint="Main only skips minor characters, and places and props used in fewer than two panels."
            >
              <select
                className="input"
                value={s.referencePolicy ?? "all"}
                onChange={(e) => setS("referencePolicy", e.target.value as ProjectSettings["referencePolicy"])}
              >
                <option value="all">All</option>
                <option value="main">Main cast and recurring places only</option>
              </select>
            </Field>
            <Field
              label="Production runs spend"
              hint="Provider batches are half price and take up to 24 hours. Only OpenAI and Google keys batch; others (DeepSeek, Meta, OpenRouter, Ofox) always run now."
            >
              <select
                className="input"
                value={s.batchPolicy ?? "interactive"}
                onChange={(e) => setS("batchPolicy", e.target.value as ProjectSettings["batchPolicy"])}
              >
                <option value="interactive">Everything now</option>
                <option value="images">Text now, images in batches</option>
                <option value="hybrid">Text in batches, images now</option>
                <option value="cheapest">Everything in batches (cheapest)</option>
              </select>
            </Field>
          </div>
          <SaveTemplate projectId={projectId} defaultName={data.project.title} />
          <SaveProfile projectId={projectId} defaultName={data.project.title} />
        </section>

        <LetteringSection value={s.lettering} onChange={(v) => setS("lettering", v)} />

        {/* The project's own keys, its budget and its fate are the owner's; members see the rest. */}
        {owner && (
          <>
            <ConsistencySection value={s.consistencyCheck} onChange={(v) => setS("consistencyCheck", v)} />

            <FallbackSection value={s.contentPolicyFallback} onChange={(v) => setS("contentPolicyFallback", v)} />

            <section className="card flex flex-wrap items-center gap-2 border-red-500/30 p-4">
              <h2 className="mr-auto font-medium">Danger zone</h2>
              <button type="button" className="btn-secondary" onClick={() => setConfirm("archive")}>
                {data.project.status === "archived" ? "Unarchive" : "Archive"} project
              </button>
              <button type="button" className="btn-danger" onClick={() => setConfirm("trash")}>
                Move to trash
              </button>
            </section>
          </>
        )}
      </fieldset>
      <ConfirmDialog
        open={confirm !== null}
        danger={confirm === "trash"}
        title={confirm === "trash" ? "Move project to trash?" : "Change archive state?"}
        confirmLabel="Confirm"
        onClose={() => setConfirm(null)}
        onConfirm={async () => {
          try {
            const action = confirm === "trash" ? "trash" : data.project.status === "archived" ? "unarchive" : "archive";
            await post(`/projects/${projectId}/status`, { action });
            await qc.invalidateQueries({ queryKey: ["projects"] });
            await qc.invalidateQueries({ queryKey: qk.project(projectId) });
            if (action === "trash") navigate({ to: "/" });
          } catch (e) {
            toast.error(e);
          }
          setConfirm(null);
        }}
      >
        {confirm === "trash"
          ? "The project moves to trash and can be restored from the dashboard."
          : "Archived projects are hidden from the recent list but stay fully intact."}
      </ConfirmDialog>
    </div>
  );
}

const FONTS = ["Comic Neue", "DejaVu Sans"];
const TYPE_LABEL: Record<BubbleType, string> = {
  normal: "Speech",
  thought: "Thought",
  shout: "Shout",
  whisper: "Whisper",
  narration: "Narration / caption",
  system: "System box",
};

export function LetteringSection({
  value,
  onChange,
}: {
  value: LetteringDefaults | undefined;
  onChange: (v: LetteringDefaults) => void;
}) {
  const l = resolveLettering({ lettering: value });
  const cur = value ?? {};
  const setType = (t: BubbleType, p: Partial<LetteringStyle>) =>
    onChange({ ...cur, types: { ...cur.types, [t]: { ...cur.types?.[t], ...p } } });
  const setSfx = (p: Partial<SfxDefaults>) => onChange({ ...cur, sfx: { ...cur.sfx, ...p } });
  const n = (v: number, set: (v: number) => void, min: number, max: number, step = 1, label = "") => (
    <NumberInput
      className="input w-16 px-1 text-xs"
      aria-label={label}
      min={min}
      max={max}
      step={step}
      value={v}
      onChange={set}
    />
  );
  const font = (v: string, set: (v: string) => void, label: string) => (
    <select className="input w-auto text-xs" aria-label={label} value={v} onChange={(e) => set(e.target.value)}>
      {FONTS.map((f) => (
        <option key={f}>{f}</option>
      ))}
    </select>
  );
  return (
    <section className="card space-y-3 p-4">
      <div className="flex flex-wrap items-center gap-2">
        <h2 className="mr-auto font-medium">Lettering defaults</h2>
        <button type="button" className="btn-ghost text-xs" onClick={() => onChange({})}>
          Reset to built-in
        </button>
      </div>
      <p className="muted text-xs">
        Used for new bubbles, captions and SFX (including AI-planned chapters). Font sizes are in page pixels (pages are
        usually 1024–1600 px wide). To update existing text, use Editor → Lettering → Default styles.
      </p>
      <label className="flex items-start gap-2 rounded-lg border border-[var(--border)] p-3 text-sm">
        <input
          type="checkbox"
          className="mt-0.5"
          checked={l.autoPlace}
          onChange={(e) => onChange({ ...cur, autoPlace: e.target.checked })}
        />
        <span>
          Add speech bubbles, captions and SFX automatically when planning chapters
          <span className="muted block text-xs">
            Off: pages get clean artwork only, and panel prompts don't reserve empty space for text. The plan's dialogue
            and SFX are kept: Editor → Lettering → Letter from plan places them later. Narration lines are still created
            for audio.
          </span>
        </span>
      </label>
      <div className="flex flex-wrap items-center gap-4 text-sm">
        <label className="flex items-center gap-2">
          <input
            type="checkbox"
            checked={l.autoFit}
            onChange={(e) => onChange({ ...cur, autoFit: e.target.checked })}
          />
          Auto-fit boxes to their text
        </label>
        <span className="flex items-center gap-2">
          Max box width (% of page)
          {n(Math.round(l.maxWidth * 100), (v) => onChange({ ...cur, maxWidth: v / 100 }), 10, 100, 1, "Max box width")}
        </span>
      </div>
      <div className="overflow-x-auto">
        <table className="w-full text-xs">
          <thead className="muted text-left">
            <tr>
              <th className="py-1 pr-2 font-normal">Type</th>
              <th className="pr-2 font-normal">Font</th>
              <th className="pr-2 font-normal">Size</th>
              <th className="pr-2 font-normal">Line h.</th>
              <th className="pr-2 font-normal">Padding</th>
              <th className="pr-2 font-normal">Align</th>
              <th className="pr-2 font-normal">Fill</th>
              <th className="pr-2 font-normal">Text</th>
              <th className="pr-2 font-normal">Border</th>
              <th className="font-normal">Border w.</th>
            </tr>
          </thead>
          <tbody>
            {(Object.keys(BUILTIN_LETTERING.types) as BubbleType[]).map((t) => {
              const st = l.types[t];
              const lbl = TYPE_LABEL[t];
              return (
                <tr key={t} className="border-t border-[var(--border)]">
                  <td className="py-1 pr-2 whitespace-nowrap">{lbl}</td>
                  <td className="pr-2">{font(st.font, (font) => setType(t, { font }), `${lbl} font`)}</td>
                  <td className="pr-2">
                    {n(st.fontSize, (fontSize) => setType(t, { fontSize }), 8, 200, 1, `${lbl} font size`)}
                  </td>
                  <td className="pr-2">
                    {n(st.lineHeight, (lineHeight) => setType(t, { lineHeight }), 0.8, 3, 0.05, `${lbl} line height`)}
                  </td>
                  <td className="pr-2">
                    {n(st.padding, (padding) => setType(t, { padding }), 0, 200, 1, `${lbl} padding`)}
                  </td>
                  <td className="pr-2">
                    <select
                      className="input text-xs"
                      aria-label={`${lbl} alignment`}
                      value={st.align}
                      onChange={(e) => setType(t, { align: e.target.value as LetteringStyle["align"] })}
                    >
                      <option value="left">left</option>
                      <option value="center">center</option>
                      <option value="right">right</option>
                    </select>
                  </td>
                  <td className="pr-2">
                    <input
                      type="color"
                      aria-label={`${lbl} fill`}
                      value={st.background}
                      onChange={(e) => setType(t, { background: e.target.value })}
                    />
                  </td>
                  <td className="pr-2">
                    <input
                      type="color"
                      aria-label={`${lbl} text color`}
                      value={st.textColor}
                      onChange={(e) => setType(t, { textColor: e.target.value })}
                    />
                  </td>
                  <td className="pr-2">
                    <input
                      type="color"
                      aria-label={`${lbl} border color`}
                      value={st.borderColor}
                      onChange={(e) => setType(t, { borderColor: e.target.value })}
                    />
                  </td>
                  <td>
                    {n(st.borderWidth, (borderWidth) => setType(t, { borderWidth }), 0, 20, 1, `${lbl} border width`)}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="flex flex-wrap items-center gap-3 border-t border-[var(--border)] pt-3 text-xs">
        <span className="font-medium">Sound effects</span>
        {font(l.sfx.font, (f) => setSfx({ font: f }), "SFX font")}
        <span className="flex items-center gap-1">
          Size {n(l.sfx.fontSize, (fontSize) => setSfx({ fontSize }), 8, 400, 1, "SFX size")}
        </span>
        <label className="flex items-center gap-1">
          Fill <input type="color" value={l.sfx.fill} onChange={(e) => setSfx({ fill: e.target.value })} />
        </label>
        <label className="flex items-center gap-1">
          Stroke <input type="color" value={l.sfx.stroke} onChange={(e) => setSfx({ stroke: e.target.value })} />
        </label>
        <span className="flex items-center gap-1">
          Stroke w. {n(l.sfx.strokeWidth, (strokeWidth) => setSfx({ strokeWidth }), 0, 30, 1, "SFX stroke width")}
        </span>
      </div>
    </section>
  );
}

/** Opt-in vision QA after each panel generation. Needs a vision-capable model from a saved key. */
function FallbackSection({
  value,
  onChange,
}: {
  value: ProjectSettings["contentPolicyFallback"];
  onChange: (v: NonNullable<ProjectSettings["contentPolicyFallback"]>) => void;
}) {
  const opts = useAiOptions();
  const cur = {
    enabled: true,
    credentialId: null as string | null,
    provider: null as string | null,
    model: "",
    ...value,
  };
  const creds = (opts.data?.credentials ?? []).filter((c) =>
    ["openai", "google", "meta", "openrouter", "ofox", "openai_compatible"].includes(c.kind),
  );
  const selected = cur.credentialId ?? "";
  return (
    <section className="card space-y-3 p-4">
      <h2 className="font-medium">Content filter fallback</h2>
      <p className="muted text-xs">
        When an image provider's content filter blocks a panel, retry it once on another of your keys and mark the panel
        "needs review". Only content-filter blocks trigger this; other failures never switch providers. The retried
        panel may look slightly different, which is why it is flagged. Pick a key below — this server has no shared
        keys.
      </p>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={cur.enabled}
          onChange={(e) => onChange({ ...cur, enabled: e.target.checked })}
        />
        Retry blocked panels once on the fallback provider
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Fallback provider">
          <select
            className="input"
            value={selected}
            onChange={(e) => onChange({ ...cur, credentialId: e.target.value || null, provider: null, model: "" })}
          >
            <option value="">Select one of your keys…</option>
            {creds.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label} {c.keyHint}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Model">
          <input
            className="input"
            placeholder="provider default"
            value={cur.model}
            onChange={(e) => onChange({ ...cur, model: e.target.value })}
          />
        </Field>
      </div>
    </section>
  );
}

const CHECK_LABEL: Record<VisualCheck, string> = {
  headcount: "Cast and headcount",
  identity: "Identity",
  outfit: "Outfit",
  props: "Props",
  location: "Location",
  expression: "Expression",
  pose: "Pose (strict guide)",
  framing: "Framing",
  anatomy: "Anatomy",
  text: "Stray text",
  style: "Style drift",
  palette: "Palette drift",
  covered_faces: "Faces under lettering",
};
const CHECK_HINT: Record<VisualCheck, string> = {
  headcount: "The expected characters are there, and nobody else",
  identity: "Faces, hair and build match each character's sheet",
  outfit: "Each character wears the outfit the panel calls for",
  props: "The panel's props are visible and look as described",
  location: "The setting matches the panel's location",
  expression: "Faces show the expression the panel asks for",
  pose: "Figures take the pose of a strict layout guide (panels without one are skipped)",
  framing: "The shot type and camera angle are the ones planned",
  anatomy: "No extra, missing or broken limbs, hands or fingers",
  text: "No letters or words drawn into the art",
  style: "The drawing keeps the project's art style",
  palette: "The colours follow the project's colour mode",
  covered_faces: "A bubble or caption hides a face (flag only: move the lettering to fix it)",
};

function ConsistencySection({
  value,
  onChange,
}: {
  value: ProjectSettings["consistencyCheck"];
  onChange: (v: NonNullable<ProjectSettings["consistencyCheck"]>) => void;
}) {
  const opts = useAiOptions();
  const cur = {
    enabled: false,
    credentialId: null as string | null,
    model: "",
    checks: {} as Partial<Record<VisualCheck, VisualCheckMode>>,
    autoFixBudgetUsd: 2,
    ...value,
  };
  const modes = visualCheckModes(cur.checks);
  const creds = (opts.data?.credentials ?? []).filter((c) =>
    [
      "openai",
      "anthropic",
      "google",
      "meta",
      "openrouter",
      "ofox",
      "openai_compatible",
      "claude_code",
      "codex",
      "chatgpt",
    ].includes(c.kind),
  );
  return (
    <section className="card space-y-3 p-4">
      <h2 className="font-medium">Visual checks (vision QA)</h2>
      <p className="muted text-xs">
        After each panel is generated, a vision model looks at the artwork: who is in it and how many, and each aspect
        you turn on below. Failures are flagged on the page and in the editor, or redrawn automatically. All aspects are
        judged in one extra text-model call with a small image. Some text models cannot read images, so pick a key with
        a vision model (for example OpenAI gpt-5-mini, Anthropic Claude, Google Gemini or Meta Muse).
      </p>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={cur.enabled}
          onChange={(e) => onChange({ ...cur, enabled: e.target.checked })}
        />
        Check every generated panel automatically
      </label>
      <div className="grid gap-3 sm:grid-cols-2">
        <Field label="Vision provider">
          <select
            className="input"
            value={cur.credentialId ?? ""}
            onChange={(e) => onChange({ ...cur, credentialId: e.target.value || null })}
          >
            <option value="">Select one of your keys…</option>
            {creds.map((c) => (
              <option key={c.id} value={c.id}>
                {c.label} {c.keyHint}
              </option>
            ))}
          </select>
        </Field>
        <Field label="Model">
          <input
            className="input"
            placeholder="e.g. gpt-5-mini"
            value={cur.model}
            onChange={(e) => onChange({ ...cur, model: e.target.value })}
          />
        </Field>
      </div>
      <div className="grid gap-x-4 gap-y-2 sm:grid-cols-2">
        {VISUAL_CHECKS.map((k) => (
          <label key={k} className="flex items-center justify-between gap-2 text-sm" title={CHECK_HINT[k]}>
            <span>{CHECK_LABEL[k]}</span>
            <select
              className="input w-44 py-1 text-xs"
              aria-label={`${CHECK_LABEL[k]} check`}
              value={modes[k]}
              onChange={(e) => onChange({ ...cur, checks: { ...cur.checks, [k]: e.target.value as VisualCheckMode } })}
            >
              <option value="off">Off</option>
              <option value="flag">Flag only</option>
              {/* Moving the lettering fixes a covered face; drawing the panel again does not. */}
              {k !== "covered_faces" && <option value="regenerate_once">Regenerate once</option>}
              {k !== "covered_faces" && <option value="regenerate_budget">Regenerate up to budget</option>}
            </select>
          </label>
        ))}
      </div>
      <Field label="Budget for automatic redraws (USD, whole project)">
        <input
          className="input w-32"
          type="number"
          min={0}
          step={0.5}
          value={cur.autoFixBudgetUsd}
          onChange={(e) => onChange({ ...cur, autoFixBudgetUsd: Math.max(0, Number(e.target.value) || 0) })}
        />
      </Field>
      <p className="muted text-xs">
        Regenerate up to budget redraws a failing panel until it passes, at most {MAX_AUTO_REGENERATIONS} times in a
        row, while the project's automatic redraws have cost less than this budget. The project budget still applies.
      </p>
      {!creds.length ? (
        <p className="text-xs text-amber-600">
          Add an API key with a vision model in Account → AI providers to use this.
        </p>
      ) : (
        cur.enabled &&
        !cur.credentialId && <p className="text-xs text-amber-600">Pick a key above, or checks are skipped.</p>
      )}
    </section>
  );
}

type Runtime = NonNullable<ProjectSettings["targetRuntime"]>;
type RuntimeReport = {
  totalWords: number | null;
  neededChapters: number | null;
  estimatedMinutes: number;
  chapters: {
    id: string;
    order: number;
    title: string;
    budget: { words: number; shots: number; pages: number; capped: boolean } | null;
    planned: { pages: number; panels: number };
    narrationWords: number;
    estimatedMinutes: number;
  }[];
};

/**
 * Target runtime: a length to aim for. Chapter plans then default to a page count, and narration to words per
 * panel, that land each chapter on its share; the table compares that budget with what exists so far.
 */
function RuntimeSection({
  projectId,
  saved,
  value,
  onChange,
}: {
  projectId: string;
  saved: Runtime | null;
  value: Runtime | null;
  onChange: (v: Runtime | null) => void;
}) {
  // Keyed on the saved target, so the table refreshes once an edit has been autosaved.
  const report = useQuery({
    queryKey: ["project", projectId, "runtime", JSON.stringify(saved)],
    queryFn: () => get<RuntimeReport>(`/projects/${projectId}/runtime`),
  });
  const set = (p: Partial<Runtime>) => value && onChange({ ...value, ...p });
  const n = (k: keyof Runtime, min: number, max: number, step = 1) => (
    <input
      className="input"
      type="number"
      min={min}
      max={max}
      step={step}
      value={value?.[k] ?? ""}
      onChange={(e) => e.target.value !== "" && set({ [k]: Number(e.target.value) })}
    />
  );
  return (
    <section className="card space-y-3 p-4">
      <h2 className="font-medium">Target runtime</h2>
      <p className="muted text-xs">
        Aim the video at a length. Chapter plans then default to a page count, and narration to a number of words per
        panel, that give each chapter its share of it (by the length of its source text), and each shot stays between
        the shortest and longest length below.
      </p>
      <label className="flex items-center gap-2 text-sm">
        <input
          type="checkbox"
          checked={Boolean(value)}
          onChange={(e) =>
            onChange(
              e.target.checked ? { minutes: 30, wordsPerMinute: 150, minShotSeconds: 4, maxShotSeconds: 8 } : null,
            )
          }
        />
        Aim for a runtime
      </label>
      {value && (
        <div className="grid gap-3 sm:grid-cols-4">
          <Field label="Minutes">{n("minutes", 1, 600)}</Field>
          <Field label="Words per minute" hint="≈150 for calm narration">
            {n("wordsPerMinute", 80, 260)}
          </Field>
          <Field label="Shortest shot (s)">{n("minShotSeconds", 1, 30, 0.5)}</Field>
          <Field label="Longest shot (s)">{n("maxShotSeconds", 2, 60, 0.5)}</Field>
        </div>
      )}
      {report.data && report.data.chapters.length > 0 && (
        <div className="overflow-x-auto">
          <table className="w-full text-left text-xs">
            <thead className="muted">
              <tr>
                <th className="py-1 pr-2">Chapter</th>
                {saved && <th className="py-1 pr-2">Budget</th>}
                <th className="py-1 pr-2">Planned</th>
                <th className="py-1 pr-2">Narration</th>
              </tr>
            </thead>
            <tbody>
              {report.data.chapters.map((c) => (
                <tr key={c.id} className="border-t border-[var(--border)]">
                  <td className="max-w-48 truncate py-1 pr-2">
                    {c.order}. {c.title}
                  </td>
                  {saved && (
                    <td className="py-1 pr-2">
                      {c.budget ? `${c.budget.words} words · ${c.budget.shots} shots · ${c.budget.pages} pages` : "—"}
                      {c.budget?.capped && (
                        <span className="block text-amber-600" title="A chapter plan holds at most 60 pages">
                          More than one plan holds: split this chapter or lengthen the shots
                        </span>
                      )}
                    </td>
                  )}
                  <td className="py-1 pr-2">
                    {c.planned.pages} pages · {c.planned.panels} panels
                  </td>
                  <td className="py-1 pr-2">
                    {c.narrationWords} words · ≈{c.estimatedMinutes} min
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
          {report.data.neededChapters && report.data.chapters.length < report.data.neededChapters && (
            <p className="mt-2 rounded-md bg-amber-500/10 p-2 text-xs text-amber-700 dark:text-amber-300">
              This length needs about {report.data.neededChapters} chapters so that each fits one chapter plan; the
              project has {report.data.chapters.length}. Analyse the story again (the analysis now aims for that many),
              split long chapters, or choose longer shots.
            </p>
          )}
          <p className="muted mt-2 text-xs">
            Narration so far adds up to about <strong>{report.data.estimatedMinutes} min</strong>
            {saved ? ` of the ${saved.minutes} min target` : ""}.
          </p>
        </div>
      )}
    </section>
  );
}

/** Save this project's setup as a template for new projects (the story, cast and files stay here). */
function SaveTemplate({ projectId, defaultName }: { projectId: string; defaultName: string }) {
  const qc = useQueryClient();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  return (
    <div className="flex flex-wrap items-end gap-2 border-t border-[var(--border)] pt-3">
      <Field label="Save as template" hint="Type, format, style and settings; new projects can start from it.">
        <input className="input" placeholder={defaultName} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <button
        type="button"
        className="btn-secondary"
        disabled={busy}
        onClick={async () => {
          setBusy(true);
          try {
            await post(`/projects/${projectId}/template`, { name: name.trim() || defaultName });
            await qc.invalidateQueries({ queryKey: ["production-presets"] });
            toast.success("Template saved — it is offered when you create a project");
            setName("");
          } catch (e) {
            toast.error(e);
          } finally {
            setBusy(false);
          }
        }}
      >
        Save template
      </button>
    </div>
  );
}

/** Save this project's channel settings as a channel profile: its voice, look, branding and rules, not its setup. */
function SaveProfile({ projectId, defaultName }: { projectId: string; defaultName: string }) {
  const [name, setName] = useState("");
  const save = useAction(() => post(`/projects/${projectId}/channel-profile`, { name: name.trim() || defaultName }), {
    invalidate: [["channel-profiles"]],
    success: "Profile saved: edit it under Profiles, or start a new project from it",
    onSuccess: () => setName(""),
  });
  return (
    <div className="flex flex-wrap items-end gap-2">
      <Field
        label="Save as channel profile"
        hint="Voice, quality, runtime, video branding and logo, thumbnail and YouTube rules, export shape."
      >
        <input className="input" placeholder={defaultName} value={name} onChange={(e) => setName(e.target.value)} />
      </Field>
      <button type="button" className="btn-secondary" disabled={save.isPending} onClick={() => save.mutate()}>
        Save profile
      </button>
    </div>
  );
}
