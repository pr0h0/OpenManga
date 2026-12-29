import { classifyFetchError, ProviderError, refuseRedirect, withRetry } from "@openmanga/domain/browser";
import { chooseImageDimensions, probeImage, type SizeOption, sharp } from "@openmanga/image-utils";
import { type BaseOpts, dataUrl, JsonImageProvider, MASK_NOTE } from "./compat.ts";
import { GeminiImageProvider, geminiAspectFor } from "./gemini.ts";
import {
  type EditImageRequest,
  type GenerateImageRequest,
  type ImageAIProvider,
  type ImageInputFile,
  type ImageResult,
  OpenAIImageProvider,
} from "./index.ts";

type OfoxImagesResponse = {
  data?: { b64_json?: string; url?: string }[];
  usage?: { input_tokens?: number; output_tokens?: number; [k: string]: unknown };
};

/** Ofox takes reference images in the edit form as PNG or JPEG only; ours are WebP by default. */
async function asPng(f: ImageInputFile): Promise<ImageInputFile> {
  if (f.mime === "image/png" || f.mime === "image/jpeg") return f;
  return { ...f, data: new Uint8Array(await sharp(f.data).png().toBuffer()), mime: "image/png" };
}

/**
 * Seedream and Qwen-Image on Ofox: both generate and edit through `/images/generations`, with references as data URLs
 * in a field of their own (`image` / `input_images`). Neither has a mask, so it is sent as an extra image with an
 * instruction. Qwen answers with a temporary link instead of the image.
 */
class OfoxJsonImageProvider extends JsonImageProvider {
  readonly provider = "ofox";
  protected readonly label = "Ofox";
  private readonly qwen: boolean;

  constructor(
    opts: BaseOpts,
    private readonly sizes: SizeOption[],
  ) {
    super(opts);
    this.qwen = opts.model.startsWith("qwen/");
  }

  sizeFor(aspectRatio: number) {
    return chooseImageDimensions(aspectRatio, this.sizes);
  }

  generate(input: GenerateImageRequest) {
    return this.call(input.prompt, [], input.references, input.aspectRatio, input.signal);
  }

  async edit(input: EditImageRequest) {
    const { width, height } = await probeImage(input.target.data);
    const mask = input.mask ? [{ ...input.mask, mime: "image/png" }] : [];
    const prompt = [
      input.prompt,
      "Image 1 is the image to edit; keep its composition and everything outside the edit region unchanged.",
      ...(mask.length ? [`Image 2 is the edit mask. ${MASK_NOTE}`] : []),
    ].join("\n");
    return this.call(prompt, [input.target, ...mask], input.references, width / height, input.signal);
  }

  private async call(
    prompt: string,
    fixed: ImageInputFile[],
    references: ImageInputFile[],
    aspectRatio: number,
    signal?: AbortSignal,
  ): Promise<ImageResult> {
    // Qwen refuses a fourth image. References come most important first, so the last ones are left out.
    const refs = this.qwen ? references.slice(0, Math.max(0, 3 - fixed.length)) : references;
    if (refs.length < references.length)
      this.opts.logger?.warn("ofox: model takes 3 images, extra references left out", {
        model: this.model,
        sent: refs.length,
        asked: references.length,
      });
    const images = [...fixed, ...refs].map(dataUrl);
    const size = this.sizeFor(aspectRatio);
    // Seedream 5.0 Pro takes exact dimensions; the others document only presets, so the shape is asked for in words.
    const preset = !this.qwen && !this.model.endsWith("-pro");
    const r = await this.post<OfoxImagesResponse>(
      "/images/generations",
      {
        model: this.model,
        prompt: [
          prompt,
          ...refs.map((f, i) => `Image ${fixed.length + i + 1} is a reference: ${f.label}`),
          ...(preset ? [`Aspect ratio of the picture: ${geminiAspectFor(aspectRatio).ratio}.`] : []),
        ].join("\n"),
        size: preset ? "2K" : `${size.width}x${size.height}`,
        ...(preset ? { output_format: "png" } : {}),
        ...(images.length ? { [this.qwen ? "input_images" : "image"]: images } : {}),
      },
      signal,
    );
    const out = r.json.data?.[0];
    return this.finish(
      out?.b64_json ?? (out?.url ? await this.download(out.url, signal) : undefined),
      { ...r, endpoint: "/images/generations", referenceCount: refs.length, quality: "standard" },
      {
        textInputTokens: r.json.usage?.input_tokens ?? 0,
        imageInputTokens: 0,
        imageOutputTokens: r.json.usage?.output_tokens ?? 0,
        cachedInputTokens: 0,
        raw: (r.json.usage ?? {}) as Record<string, unknown>,
      },
    );
  }

  /** Retried on its own: the image is already made and paid for, so asking for a new one would bill it twice. */
  private async download(url: string, signal?: AbortSignal) {
    if (!url.startsWith("https://"))
      throw new ProviderError(this.provider, "invalid_response", "Ofox returned an image link that is not HTTPS");
    return withRetry(
      async () => {
        const limit = AbortSignal.timeout(60_000);
        try {
          const res = await (this.opts.fetch ?? fetch)(url, {
            signal: signal ? AbortSignal.any([signal, limit]) : limit,
            redirect: "manual",
          });
          refuseRedirect(this.provider, res);
          if (!res.ok)
            throw new ProviderError(this.provider, "server_error", `Ofox image download failed (HTTP ${res.status})`, {
              status: res.status,
            });
          return Buffer.from(await res.arrayBuffer()).toString("base64");
        } catch (e) {
          throw classifyFetchError(this.provider, e);
        }
      },
      { retries: this.opts.retries ?? 2, baseMs: 1000 },
    ).catch((e: unknown) => {
      // The image was made, so it was billed: say so even though it never arrived.
      const p = classifyFetchError(this.provider, e);
      throw new ProviderError(this.provider, p.code, p.message, { status: p.status, usage: { images: 1 } });
    });
  }
}

/**
 * Ofox image models, one key for several families that each speak their own dialect: Gemini models through its Gemini
 * endpoint (the only one that sets shape and resolution), Seedream and Qwen above, and GPT Image and the rest through
 * the OpenAI-style Images API.
 */
export function ofoxImageProvider(opts: BaseOpts & { quality: string; sizes: SizeOption[] }): ImageAIProvider {
  if (opts.model.startsWith("google/"))
    return new GeminiImageProvider({
      ...opts,
      provider: "ofox",
      baseUrl: opts.baseUrl.replace(/\/v1\/?$/, "/gemini/v1beta"),
      imageSize: "1K",
    });
  if (/^qwen\/|seedream/.test(opts.model)) return new OfoxJsonImageProvider(opts, opts.sizes);
  const p = new OpenAIImageProvider({
    ...opts,
    provider: "ofox",
    label: "Ofox",
    // Only GPT Image has quality tiers.
    noQuality: !opts.model.startsWith("openai/"),
  });
  const refs = (i: { references: ImageInputFile[] }) => Promise.all(i.references.map(asPng));
  return {
    provider: p.provider,
    model: p.model,
    sizeFor: (a) => p.sizeFor(a),
    generate: async (i) => p.generate({ ...i, references: await refs(i) }),
    edit: async (i) => p.edit({ ...i, target: await asPng(i.target), references: await refs(i) }),
  };
}
