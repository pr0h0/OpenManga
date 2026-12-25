import { videoModelsOf } from "./video-models.ts";

/** Providers users can bring their own key for. Browser-safe: drives the settings form and model pickers. */
export type ProviderKind =
  | "deepseek"
  | "openai"
  | "anthropic"
  | "google"
  | "meta"
  | "openrouter"
  | "ofox"
  | "elevenlabs"
  | "fal"
  | "kling"
  | "runway"
  | "minimax"
  | "byteplus"
  | "openai_compatible"
  | "claude_code"
  | "codex"
  | "chatgpt"
  /** Not AI: social publishing of finished videos through the user's Zernio workspace. */
  | "zernio";
export type AiCapability = "text" | "image" | "tts" | "video";

export type ProviderCatalogEntry = {
  kind: ProviderKind;
  label: string;
  baseUrl: string | null;
  keyUrl: string | null;
  /** Suggested models; any model id the provider accepts can also be typed in. */
  textModels: string[];
  imageModels: string[];
  ttsModels: string[];
  /** Video models (image-to-video / text-to-video): ids of `VIDEO_MODELS` for this provider. */
  videoModels: string[];
  /**
   * How the key field is filled: `token` = a `claude setup-token` token pasted like a key; `server` = no key, the
   * run uses the server's own subscription sign-in (admins only); `oauth` = no key, connected with "Sign in with
   * ChatGPT". Absent = an ordinary API key.
   */
  auth?: "token" | "server" | "oauth";
};

export const PROVIDER_CATALOG: ProviderCatalogEntry[] = [
  {
    kind: "deepseek",
    label: "DeepSeek",
    baseUrl: "https://api.deepseek.com",
    keyUrl: "https://platform.deepseek.com/api_keys",
    textModels: ["deepseek-flash", "deepseek-v4-pro"],
    imageModels: [],
    ttsModels: [],
    videoModels: [],
  },
  {
    kind: "openai",
    label: "OpenAI",
    baseUrl: "https://api.openai.com/v1",
    keyUrl: "https://platform.openai.com/api-keys",
    textModels: ["gpt-5.6-luna", "gpt-5", "gpt-5-mini"],
    imageModels: ["gpt-image-2", "gpt-image-1-mini"],
    ttsModels: ["gpt-4o-mini-tts", "tts-1-hd", "tts-1"],
    videoModels: [],
  },
  {
    kind: "anthropic",
    label: "Anthropic",
    baseUrl: "https://api.anthropic.com",
    keyUrl: "https://console.anthropic.com/settings/keys",
    textModels: ["claude-opus-5", "claude-sonnet-5", "claude-haiku-4-5-20251001"],
    imageModels: [],
    ttsModels: [],
    videoModels: [],
  },
  {
    kind: "google",
    label: "Google Gemini",
    baseUrl: "https://generativelanguage.googleapis.com/v1beta",
    keyUrl: "https://aistudio.google.com/apikey",
    textModels: ["gemini-3.6-flash"],
    imageModels: ["gemini-3.1-flash-lite-image", "gemini-2.5-flash-image", "gemini-3.1-flash-image"],
    ttsModels: ["gemini-2.5-flash-preview-tts", "gemini-2.5-pro-preview-tts"],
    videoModels: videoModelsOf("google").map((m) => m.id),
  },
  {
    kind: "meta",
    label: "Meta Muse",
    baseUrl: "https://api.meta.ai/v1",
    keyUrl: "https://dev.meta.ai",
    textModels: ["muse-spark-1.3-contributor", "muse-spark-1.3"],
    imageModels: ["muse-image-1.0"],
    ttsModels: [],
    videoModels: [],
  },
  {
    kind: "openrouter",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    keyUrl: "https://openrouter.ai/settings/keys",
    textModels: ["deepseek/deepseek-chat"],
    imageModels: ["google/gemini-2.5-flash-image", "openai/gpt-image-2"],
    ttsModels: [],
    videoModels: [],
  },
  {
    kind: "ofox",
    label: "Ofox",
    baseUrl: "https://api.ofox.ai/v1",
    keyUrl: "https://app.ofox.ai/manage/api-keys",
    textModels: ["deepseek/deepseek-v4.1-flash", "openai/gpt-5.6-luna", "google/gemini-3.8-flash"],
    imageModels: [
      "google/gemini-3.1-flash-lite-image",
      "google/gemini-3.1-flash-image",
      "openai/gpt-image-2",
      "volcengine/doubao-seedream-5.0-pro",
      "qwen/qwen-image-3.0",
    ],
    ttsModels: ["google/gemini-3.8-flash-tts", "google/gemini-3.8-flash-lite-tts", "elevenlabs/eleven_v4"],
    videoModels: videoModelsOf("ofox").map((m) => m.id),
  },
  {
    kind: "elevenlabs",
    label: "ElevenLabs",
    baseUrl: "https://api.elevenlabs.io",
    keyUrl: "https://elevenlabs.io/app/settings/api-keys",
    textModels: [],
    imageModels: [],
    ttsModels: ["eleven_multilingual_v2", "eleven_flash_v2_5", "eleven_turbo_v2_5"],
    videoModels: [],
  },
  {
    kind: "fal",
    label: "fal.ai (video)",
    baseUrl: "https://queue.fal.run",
    keyUrl: "https://fal.ai/dashboard/keys",
    textModels: [],
    imageModels: [],
    ttsModels: [],
    // From the video model catalog, so the picker and the adapter never disagree.
    videoModels: videoModelsOf("fal").map((m) => m.id),
  },
  {
    kind: "kling",
    label: "Kling (video)",
    baseUrl: "https://api-singapore.klingai.com",
    keyUrl: "https://app.klingai.com/global/dev",
    textModels: [],
    imageModels: [],
    ttsModels: [],
    videoModels: videoModelsOf("kling").map((m) => m.id),
  },
  {
    kind: "runway",
    label: "Runway (video)",
    baseUrl: "https://api.dev.runwayml.com/v1",
    keyUrl: "https://dev.runwayml.com",
    textModels: [],
    imageModels: [],
    ttsModels: [],
    videoModels: videoModelsOf("runway").map((m) => m.id),
  },
  {
    kind: "minimax",
    label: "MiniMax Hailuo (video)",
    baseUrl: "https://api.minimax.io/v1",
    keyUrl: "https://platform.minimax.io/user-center/basic-information/interface-key",
    textModels: [],
    imageModels: [],
    ttsModels: [],
    videoModels: videoModelsOf("minimax").map((m) => m.id),
  },
  {
    kind: "byteplus",
    label: "BytePlus ModelArk (Seedance video)",
    baseUrl: "https://ark.ap-southeast.bytepluses.com/api/v3",
    keyUrl: "https://console.byteplus.com/ark/region:ark+ap-southeast-1/apiKey",
    textModels: [],
    imageModels: [],
    ttsModels: [],
    videoModels: videoModelsOf("byteplus").map((m) => m.id),
  },
  {
    kind: "claude_code",
    label: "Claude subscription (Claude Code)",
    baseUrl: null,
    keyUrl: "https://docs.anthropic.com/en/docs/claude-code/sdk/sdk-overview#authentication",
    textModels: ["sonnet", "opus", "haiku"],
    imageModels: [],
    ttsModels: [],
    videoModels: [],
    auth: "token",
  },
  {
    kind: "codex",
    label: "ChatGPT subscription (Codex)",
    baseUrl: null,
    keyUrl: null,
    textModels: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna"],
    imageModels: [],
    ttsModels: [],
    videoModels: [],
    auth: "server",
  },
  {
    kind: "chatgpt",
    label: "ChatGPT subscription (sign in)",
    baseUrl: "https://api.openai.com/v1",
    keyUrl: "https://chatgpt.com/#settings/Usage",
    textModels: ["gpt-6.2-sol", "gpt-6.2-astra", "gpt-6-luna"],
    imageModels: [],
    ttsModels: [],
    videoModels: [],
    auth: "oauth",
  },
  {
    kind: "zernio",
    label: "Zernio (publish to social accounts)",
    baseUrl: "https://zernio.com/api",
    keyUrl: "https://zernio.com/dashboard",
    textModels: [],
    imageModels: [],
    ttsModels: [],
    videoModels: [],
  },
  {
    kind: "openai_compatible",
    label: "OpenAI-compatible (custom URL)",
    baseUrl: null,
    keyUrl: null,
    textModels: [],
    imageModels: [],
    ttsModels: [],
    videoModels: [],
  },
];

/** Which bundled CLIs this server's image has (build settings WITH_CLAUDE_CODE / WITH_CODEX_CLI). */
export type InstalledClis = { claude: boolean; codex: boolean };
/** The CLI a provider runs; one an image was built without is hidden and refused. */
const CLI_OF: Partial<Record<ProviderKind, keyof InstalledClis>> = { claude_code: "claude", codex: "codex" };
export const cliMissing = (kind: ProviderKind, installed: InstalledClis) => {
  const cli = CLI_OF[kind];
  return cli !== undefined && !installed[cli];
};

export const providerCatalog = (kind: string) => PROVIDER_CATALOG.find((p) => p.kind === kind);
/** A provider's suggested models for a capability. */
export const catalogModels = (p: ProviderCatalogEntry, cap: AiCapability) =>
  cap === "text" ? p.textModels : cap === "image" ? p.imageModels : cap === "tts" ? p.ttsModels : p.videoModels;
export const providerSupports = (kind: string, cap: AiCapability) => {
  const p = providerCatalog(kind);
  if (!p) return false;
  // Custom endpoints may serve text, images or voices; the call fails clearly if the model can't. Never video.
  if (p.kind === "openai_compatible") return cap !== "video";
  return catalogModels(p, cap).length > 0;
};
