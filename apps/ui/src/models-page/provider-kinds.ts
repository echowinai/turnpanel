import type { ToolOutput } from "../api/tools";

export type ProviderInfo = ToolOutput<"providers.list">["items"][number];
export type ProviderKind = ProviderInfo["kind"];
export type ProviderModel = ProviderInfo["models"][number];

/** The kinds of provider the server speaks to, with what a person needs to know to connect one. */
export const KINDS: {
  value: ProviderKind;
  label: string;
  defaultName: string;
  blurb: string;
  keys?: { text: string; href: string };
}[] = [
  {
    value: "openrouter",
    label: "OpenRouter",
    defaultName: "openrouter",
    blurb: "One key for hundreds of online models from many makers.",
    keys: { text: "openrouter.ai/keys", href: "https://openrouter.ai/keys" },
  },
  {
    value: "anthropic",
    label: "Anthropic",
    defaultName: "anthropic",
    blurb: "Claude models with an API key.",
    keys: { text: "console.anthropic.com", href: "https://console.anthropic.com/settings/keys" },
  },
  {
    value: "google",
    label: "Google",
    defaultName: "google",
    blurb: "Gemini models with an API key.",
    keys: { text: "aistudio.google.com", href: "https://aistudio.google.com/apikey" },
  },
  {
    value: "openai_compatible",
    label: "OpenAI-compatible provider",
    defaultName: "",
    blurb:
      "Your own models on any server that speaks the OpenAI API: vLLM, llama.cpp, Ollama, LM Studio, TGI, SGLang, a gateway such as LiteLLM, Together, Groq or Fireworks, or OpenAI itself.",
  },
];
