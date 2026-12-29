import {
  classifyFetchError,
  classifyHttpStatus,
  ProviderError,
  parseRetryAfter,
  refuseRedirect,
  withRetry,
} from "@openmanga/domain/browser";
import type { SynthesizeRequest, SynthesizeResult, TTSProvider, TTSStatus, Voice } from "./index.ts";

/** Wrap raw 16-bit little-endian PCM in a WAV header so cloud audio concatenates with Kokoro output. */
export function pcmToWav(pcm: Uint8Array, sampleRate = 24_000, channels = 1) {
  const out = new Uint8Array(44 + pcm.length);
  const v = new DataView(out.buffer);
  const str = (o: number, s: string) => {
    for (let i = 0; i < s.length; i++) v.setUint8(o + i, s.charCodeAt(i));
  };
  str(0, "RIFF");
  v.setUint32(4, 36 + pcm.length, true);
  str(8, "WAVE");
  str(12, "fmt ");
  v.setUint32(16, 16, true);
  v.setUint16(20, 1, true);
  v.setUint16(22, channels, true);
  v.setUint32(24, sampleRate, true);
  v.setUint32(28, sampleRate * channels * 2, true);
  v.setUint16(32, channels * 2, true);
  v.setUint16(34, 16, true);
  str(36, "data");
  v.setUint32(40, pcm.length, true);
  out.set(pcm, 44);
  return out;
}

type CloudOpts = { apiKey: string; baseUrl: string; model: string; timeoutMs?: number; fetch?: typeof fetch };

abstract class CloudTTS implements TTSProvider {
  abstract readonly provider: string;
  protected abstract readonly label: string;
  constructor(protected readonly opts: CloudOpts) {
    if (!opts.apiKey) throw new Error("TTS API key is not configured");
  }

  async health(): Promise<TTSStatus> {
    return { ok: true, state: "ready", modelVersion: this.opts.model };
  }
  abstract voices(): Promise<Voice[]>;
  protected abstract request(r: SynthesizeRequest): {
    url: string;
    init: RequestInit;
    pcm: (res: Response) => Promise<{ pcm: Uint8Array; rate: number }>;
  };

  synthesize(r: SynthesizeRequest): Promise<SynthesizeResult> {
    return withRetry(
      async () => {
        const { url, init, pcm } = this.request(r);
        let res: Response;
        try {
          res = await (this.opts.fetch ?? fetch)(url, {
            ...init,
            signal: AbortSignal.timeout(this.opts.timeoutMs ?? 180_000),
            redirect: "manual",
          });
        } catch (e) {
          throw classifyFetchError(this.provider, e);
        }
        refuseRedirect(this.provider, res);
        if (!res.ok) {
          const body = await res.text().catch(() => "");
          let msg = body.slice(0, 300);
          try {
            const j = JSON.parse(body) as {
              error?: { message?: string } | string;
              detail?: { message?: string } | string;
            };
            msg =
              (typeof j.error === "string" ? j.error : j.error?.message) ??
              (typeof j.detail === "string" ? j.detail : j.detail?.message) ??
              msg;
          } catch {}
          throw new ProviderError(
            this.provider,
            classifyHttpStatus(res.status),
            `${this.label} TTS HTTP ${res.status}: ${msg}`,
            {
              status: res.status,
              retryAfterMs: parseRetryAfter(res.headers.get("retry-after")),
            },
          );
        }
        const { pcm: data, rate } = await pcm(res);
        if (!data.length) throw new ProviderError(this.provider, "synthesis_error", `${this.label} returned no audio`);
        const wav = pcmToWav(data.length % 2 ? data.slice(0, -1) : data, rate);
        return {
          wav,
          sampleRate: rate,
          durationMs: Math.round((data.length / 2 / rate) * 1000),
          modelVersion: this.opts.model,
          provider: this.provider,
        };
      },
      { retries: 2, baseMs: 2000 },
    );
  }
}

const rawPcm = async (res: Response) => ({ pcm: new Uint8Array(await res.arrayBuffer()), rate: 24_000 });

/** ffmpeg demuxer per container signature, for servers that answer with a file instead of the PCM they were asked for. */
const AUDIO_CONTAINERS: [signature: string, demuxer: string][] = [
  ["RIFF", "wav"],
  ["ID3", "mp3"],
  ["OggS", "ogg"],
  ["fLaC", "flac"],
];

/** The demuxer for an answer that is an audio file, or null for the raw PCM that was asked for. */
function fileDemuxer(b: Uint8Array, contentType: string | null) {
  const head = String.fromCharCode(...b.subarray(0, 4));
  const known = AUDIO_CONTAINERS.find(([signature]) => head.startsWith(signature));
  if (known) return known[1];
  // An MP3 without a tag starts at its first frame. Two bytes could be PCM too, so the server must also call it MP3.
  const mp3Frame = b[0] === 0xff && (b[1]! & 0xe6) === 0xe2;
  return mp3Frame && /mpeg|mp3/i.test(contentType ?? "") ? "mp3" : null;
}

/** Any container ffmpeg reads as 24 kHz mono 16-bit PCM, the format every narration segment is joined in. */
async function decodeToPcm(audio: Uint8Array, demuxer: string): Promise<Uint8Array> {
  const p = Bun.spawn(
    // biome-ignore format: one flag group per line
    [
      "ffmpeg", "-hide_banner", "-loglevel", "error", "-protocol_whitelist", "pipe",
      "-f", demuxer, "-i", "pipe:0",
      "-map", "0:a:0", "-f", "s16le", "-ac", "1", "-ar", "24000", "pipe:1",
    ],
    { stdin: audio, stdout: "pipe", stderr: "pipe", timeout: 60_000 },
  );
  const [out, err, code] = await Promise.all([new Response(p.stdout).bytes(), new Response(p.stderr).text(), p.exited]);
  if (code !== 0) throw new Error(err.trim().slice(0, 200) || `ffmpeg exited with ${code}`);
  return out;
}

export const OPENAI_TTS_VOICES = [
  "marin",
  "cedar",
  "alloy",
  "ash",
  "ballad",
  "coral",
  "echo",
  "fable",
  "nova",
  "onyx",
  "sage",
  "shimmer",
  "verse",
];

/** tts-1 / tts-1-hd reject the voices added with gpt-4o-mini-tts (HTTP 400 on marin, cedar, ballad, verse). */
export const OPENAI_LEGACY_TTS_VOICES = ["alloy", "ash", "coral", "echo", "fable", "nova", "onyx", "sage", "shimmer"];
export const openaiVoicesFor = (model: string) =>
  /^(openai\/)?tts-1/.test(model) ? OPENAI_LEGACY_TTS_VOICES : OPENAI_TTS_VOICES;

/** Voice lists of self-hosted servers come as names or objects, bare or under `voices`; anything else is skipped. */
function parseVoiceList(json: unknown): Voice[] {
  const list = Array.isArray(json) ? json : (json as { voices?: unknown } | null)?.voices;
  if (!Array.isArray(list)) return [];
  const str = (v: unknown) => (typeof v === "string" ? v.trim() : "");
  return list.flatMap((item: unknown) => {
    const v = (typeof item === "string" ? { id: item } : (item ?? {})) as Record<string, unknown>;
    const id = str(v.id) || str(v.voice_id) || str(v.name);
    return id ? [{ id, name: str(v.name) || id, language: str(v.language), gender: str(v.gender) || undefined }] : [];
  });
}

/**
 * OpenAI (or OpenAI-compatible) /audio/speech, asked for PCM 24 kHz. Self-hosted servers often ignore that and answer
 * with a WAV or MP3 file, which is decoded.
 */
export class OpenAITTSProvider extends CloudTTS {
  readonly provider: string;
  protected readonly label: string;
  constructor(opts: CloudOpts, provider = "openai", label = "OpenAI") {
    super(opts);
    this.provider = provider;
    this.label = label;
  }
  /** A custom endpoint's own list (`/audio/voices` or `/voices`); OpenAI's voices when it publishes none. */
  private async serverVoices(): Promise<Voice[]> {
    for (const path of ["/audio/voices", "/voices"]) {
      try {
        const res = await (this.opts.fetch ?? fetch)(`${this.opts.baseUrl.replace(/\/$/, "")}${path}`, {
          headers: { authorization: `Bearer ${this.opts.apiKey}` },
          signal: AbortSignal.timeout(10_000),
          redirect: "manual",
        });
        const voices = res.ok ? parseVoiceList(await res.json()) : [];
        if (voices.length) return voices;
      } catch {
        // Neither path is part of the OpenAI API, so a server without one is normal.
      }
    }
    return [];
  }
  async voices(): Promise<Voice[]> {
    if (this.provider === "openai_compatible") {
      const own = await this.serverVoices();
      if (own.length) return own;
    }
    return openaiVoicesFor(this.opts.model).map((id) => ({
      id,
      name: id[0]!.toUpperCase() + id.slice(1),
      language: "multilingual",
    }));
  }
  /** The audio format and speed fields of the request. */
  protected format(r: SynthesizeRequest): Record<string, unknown> {
    return { response_format: "pcm", speed: Math.min(4, Math.max(0.25, r.speed)) };
  }
  protected request(r: SynthesizeRequest) {
    return {
      url: `${this.opts.baseUrl.replace(/\/$/, "")}/audio/speech`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json", authorization: `Bearer ${this.opts.apiKey}` },
        body: JSON.stringify({ model: this.opts.model, voice: r.voice, input: r.text, ...this.format(r) }),
      },
      pcm: async (res: Response) => {
        const raw = await rawPcm(res);
        const demuxer = fileDemuxer(raw.pcm, res.headers.get("content-type"));
        if (!demuxer) return raw;
        if (!Bun.which("ffmpeg", { PATH: process.env.PATH }))
          throw new ProviderError(
            this.provider,
            "synthesis_error",
            `${this.label} returned ${demuxer} audio, and this machine has no ffmpeg to decode it`,
            { retryable: false },
          );
        try {
          return { pcm: await decodeToPcm(raw.pcm, demuxer), rate: 24_000 };
        } catch (e) {
          throw new ProviderError(
            this.provider,
            "synthesis_error",
            `${this.label} returned ${demuxer} audio that could not be read: ${(e as Error).message}`,
            { retryable: false },
          );
        }
      },
    };
  }
}

export const GEMINI_TTS_VOICES = [
  "Kore",
  "Puck",
  "Charon",
  "Zephyr",
  "Fenrir",
  "Leda",
  "Orus",
  "Aoede",
  "Callirrhoe",
  "Autonoe",
  "Enceladus",
  "Iapetus",
  "Umbriel",
  "Algieba",
  "Despina",
  "Erinome",
  "Algenib",
  "Rasalgethi",
  "Laomedeia",
  "Achernar",
  "Alnilam",
  "Schedar",
  "Gacrux",
  "Pulcherrima",
  "Achird",
  "Zubenelgenubi",
  "Vindemiatrix",
  "Sadachbia",
  "Sadaltager",
  "Sulafat",
];

const geminiVoices = (): Voice[] => GEMINI_TTS_VOICES.map((id) => ({ id, name: id, language: "multilingual" }));

/** Gemini TTS via generateContent with AUDIO modality (base64 L16 PCM). Speed is conveyed as a style hint. */
export class GeminiTTSProvider extends CloudTTS {
  readonly provider = "google";
  protected readonly label = "Gemini";
  async voices() {
    return geminiVoices();
  }
  protected request(r: SynthesizeRequest) {
    const pace = r.speed > 1.1 ? "Read briskly: " : r.speed < 0.9 ? "Read slowly and calmly: " : "";
    return {
      url: `${this.opts.baseUrl.replace(/\/$/, "")}/models/${this.opts.model}:generateContent`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json", "x-goog-api-key": this.opts.apiKey },
        body: JSON.stringify({
          contents: [{ parts: [{ text: `${pace}${r.text}` }] }],
          generationConfig: {
            responseModalities: ["AUDIO"],
            speechConfig: { voiceConfig: { prebuiltVoiceConfig: { voiceName: r.voice } } },
          },
        }),
      },
      pcm: async (res: Response) => {
        const j = (await res.json()) as {
          candidates?: {
            content?: { parts?: { inlineData?: { mimeType?: string; data?: string } }[] };
            finishReason?: string;
          }[];
        };
        const part = j.candidates?.[0]?.content?.parts?.find((p) => p.inlineData?.data)?.inlineData;
        if (!part?.data)
          throw new ProviderError(
            this.provider,
            /SAFETY|PROHIBITED/.test(j.candidates?.[0]?.finishReason ?? "") ? "content_policy" : "synthesis_error",
            `Gemini returned no audio (${j.candidates?.[0]?.finishReason ?? "no candidate"})`,
          );
        const rate = Number(part.mimeType?.match(/rate=(\d+)/)?.[1] ?? 24_000);
        return { pcm: new Uint8Array(Buffer.from(part.data, "base64")), rate };
      },
    };
  }
}

/** ElevenLabs text-to-speech, pcm_24000. Voices come from the account. */
export class ElevenLabsTTSProvider extends CloudTTS {
  readonly provider = "elevenlabs";
  protected readonly label = "ElevenLabs";
  async voices() {
    let res: Response;
    try {
      res = await (this.opts.fetch ?? fetch)(`${this.opts.baseUrl.replace(/\/$/, "")}/v1/voices`, {
        headers: { "xi-api-key": this.opts.apiKey },
        signal: AbortSignal.timeout(15_000),
        redirect: "manual",
      });
    } catch (e) {
      throw classifyFetchError(this.provider, e);
    }
    refuseRedirect(this.provider, res);
    if (!res.ok)
      throw new ProviderError(this.provider, classifyHttpStatus(res.status), `ElevenLabs voices HTTP ${res.status}`);
    const j = (await res.json()) as { voices?: { voice_id: string; name: string; labels?: Record<string, string> }[] };
    return (j.voices ?? []).map((v) => ({
      id: v.voice_id,
      name: v.name,
      language: v.labels?.language ?? v.labels?.accent ?? "",
      gender: v.labels?.gender,
    }));
  }
  protected request(r: SynthesizeRequest) {
    return {
      url: `${this.opts.baseUrl.replace(/\/$/, "")}/v1/text-to-speech/${encodeURIComponent(r.voice)}?output_format=pcm_24000`,
      init: {
        method: "POST",
        headers: { "content-type": "application/json", "xi-api-key": this.opts.apiKey },
        body: JSON.stringify({
          text: r.text,
          model_id: this.opts.model,
          voice_settings: { speed: Math.min(1.2, Math.max(0.7, r.speed)) },
        }),
      },
      pcm: rawPcm,
    };
  }
}

/** ElevenLabs' stock voices (its public `/v1/voices` list, 2026-12). Ofox takes voice ids but has no list of its own. */
const ELEVENLABS_STOCK_VOICES: [id: string, name: string, gender: string][] = [
  ["JBFqnCBsd6RMkjVDRZzb", "George", "male"],
  ["CwhRBWXzGAHq8TQ4Fs17", "Roger", "male"],
  ["EXAVITQu4vr4xnSDxMaL", "Sarah", "female"],
  ["FGY2WhTYpPnrIDTdsKH5", "Laura", "female"],
  ["IKne3meq5aSn9XLyUdCD", "Charlie", "male"],
  ["N2lVS1w4EtoT3dr4eOWO", "Callum", "male"],
  ["SAz9YHcvj6GT2YYXdXww", "River", "neutral"],
  ["SOYHLrjzK2X1ezoPC6cr", "Harry", "male"],
  ["TX3LPaxmHKxFdv7VOQHJ", "Liam", "male"],
  ["Xb7hH8MSUJpSbSDYk0k2", "Alice", "female"],
  ["XrExE9yKIg1WjnnlVkGX", "Matilda", "female"],
  ["bIHbv24MWmeRgasZH58o", "Will", "male"],
  ["cgSgspJ2msm6clMCkdW9", "Jessica", "female"],
  ["cjVigY5qzO86Huf0OWal", "Eric", "male"],
  ["hpp4J3VqNfWAUOO0d1Us", "Bella", "female"],
  ["iP95p4xoKVk53GoZ742B", "Chris", "male"],
  ["nPczCjzI2devNBz1zQrb", "Brian", "male"],
  ["onwK4e9ZLuTAKqWW03F9", "Daniel", "male"],
  ["pFZP5JQG7iQjIQuC4Bku", "Lily", "female"],
  ["pNInz6obpgDQGcFmaJgB", "Adam", "male"],
  ["pqHfZKP75CvOlQylNhV4", "Bill", "male"],
];

/**
 * Ofox `/audio/speech`: Gemini and ElevenLabs voices behind one key. Gemini answers with 24 kHz PCM and takes its pace
 * as an instruction. ElevenLabs' PCM is only 16 kHz there, so its 44.1 kHz MP3 is asked for and decoded. Any other
 * model is spoken to as OpenAI's API, which the endpoint follows.
 */
export class OfoxTTSProvider extends OpenAITTSProvider {
  private readonly eleven: boolean;
  private readonly gemini: boolean;
  constructor(opts: CloudOpts) {
    super(opts, "ofox", "Ofox");
    this.eleven = /eleven/i.test(opts.model);
    this.gemini = /gemini/i.test(opts.model);
  }
  override async voices(): Promise<Voice[]> {
    if (this.gemini) return geminiVoices();
    if (!this.eleven) return super.voices();
    return ELEVENLABS_STOCK_VOICES.map(([id, name, gender]) => ({ id, name, language: "multilingual", gender }));
  }
  protected override format(r: SynthesizeRequest): Record<string, unknown> {
    const { speed } = r;
    if (this.eleven)
      return {
        response_format: "mp3",
        ...(speed === 1
          ? {}
          : {
              provider_options: { elevenlabs: { voice_settings: { speed: Math.min(1.2, Math.max(0.7, speed)) } } },
            }),
      };
    if (!this.gemini) return super.format(r);
    const pace = speed > 1.1 ? "Read briskly." : speed < 0.9 ? "Read slowly and calmly." : null;
    return { response_format: "pcm", ...(pace ? { instructions: pace } : {}) };
  }
}
