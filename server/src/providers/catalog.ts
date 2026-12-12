import { anthropicAdapter } from './anthropic.js';
import { chatgptAdapter } from './chatgpt.js';
import { geminiAdapter } from './gemini.js';
import { makeOpenAIAdapter } from './openai.js';
import type { ProviderAdapter, ProviderKind } from './types.js';

export interface ProviderMeta {
  kind: ProviderKind;
  name: string;
  defaultBaseUrl: string;
  needsKey: boolean;
  baseUrlEditable: boolean;
  keyHelp: string;
  /** Connected by signing in to an account instead of pasting a key. */
  signIn?: boolean;
  /** Where to get a key (shown as a button in quick setup). */
  keyUrl?: string;
  /**
   * Preferred model id patterns per task, most preferred first. Used only when the user has not pinned one.
   * `backup` lists models to try (same provider, same key) when the chosen one is rate-limited or unavailable.
   */
  prefer: Partial<Record<TaskKind | 'default' | 'backup', RegExp[]>>;
}

export type TaskKind = 'general' | 'coding' | 'research' | 'analysis' | 'vision' | 'quick';

export const PROVIDERS: Record<ProviderKind, ProviderMeta> = {
  anthropic: { kind: 'anthropic', name: 'Anthropic (Claude)', defaultBaseUrl: 'https://api.anthropic.com', needsKey: true, baseUrlEditable: false,
    keyHelp: 'Create a key at console.anthropic.com → API keys. (Anthropic does not let other apps use a Claude.ai subscription, so a key is the only way.)', keyUrl: 'https://console.anthropic.com/settings/keys',
    prefer: { default: [/opus-5-5/, /opus/, /sonnet/], coding: [/opus-5-5/, /opus/, /sonnet/], quick: [/haiku-5-5/, /haiku/, /sonnet/], backup: [/sonnet-5-5/, /sonnet/, /haiku-5-5/, /haiku/] } },
  openai: { kind: 'openai', name: 'OpenAI', defaultBaseUrl: 'https://api.openai.com/v1', needsKey: true, baseUrlEditable: false,
    keyHelp: 'Create a key at platform.openai.com → API keys.', keyUrl: 'https://platform.openai.com/api-keys',
    prefer: { default: [/^gpt-5(?!.*(mini|nano|codex|pro))/, /^gpt-4\.1$/, /^gpt-4o$/], quick: [/^gpt-5.*mini/, /mini/, /nano/], backup: [/^gpt-5.*mini/, /^gpt-4\.1-mini/, /^gpt-4o-mini/, /nano/] } },
  gemini: { kind: 'gemini', name: 'Google Gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com', needsKey: true, baseUrlEditable: false,
    keyHelp: 'Create a free key at aistudio.google.com → Get API key.', keyUrl: 'https://aistudio.google.com/apikey',
    // Flash first: free Gemini keys have little or no quota on Pro models. Pro is still used for coding when the key allows it.
    prefer: {
      default: [/^gemini-\d+(\.\d+)?-flash$/, /^gemini-flash-latest$/, /flash(?!.*(lite|tts|image|preview|exp|live|thinking))/, /flash/],
      coding: [/^gemini-\d+(\.\d+)?-pro$/, /^gemini-pro-latest$/, /^gemini-\d+(\.\d+)?-flash$/, /flash/],
      quick: [/^gemini-\d+(\.\d+)?-flash-lite$/, /flash-lite/, /^gemini-\d+(\.\d+)?-flash$/, /flash/],
      backup: [/^gemini-\d+(\.\d+)?-flash$/, /^gemini-flash-latest$/, /^gemini-\d+(\.\d+)?-flash-lite$/, /^gemini-flash-lite-latest$/, /flash/],
    } },
  groq: { kind: 'groq', name: 'Groq', defaultBaseUrl: 'https://api.groq.com/openai/v1', needsKey: true, baseUrlEditable: false,
    keyHelp: 'Create a free key at console.groq.com → API Keys.', keyUrl: 'https://console.groq.com/keys',
    prefer: { default: [/llama-3\.3-70b/, /70b/, /gpt-oss-120b/], quick: [/8b/, /instant/], backup: [/gpt-oss-120b/, /8b/, /instant/] } },
  openai_compatible: { kind: 'openai_compatible', name: 'OpenAI-compatible endpoint', defaultBaseUrl: '', needsKey: false, baseUrlEditable: true,
    keyHelp: 'Any server that speaks the OpenAI /chat/completions API (OpenRouter, Together, LM Studio, vLLM…). Base URL usually ends with /v1.',
    prefer: {} },
  ollama: { kind: 'ollama', name: 'Ollama (local models)', defaultBaseUrl: 'http://localhost:11434/v1', needsKey: false, baseUrlEditable: true,
    keyHelp: 'Install Ollama on the machine running this server, then `ollama pull <model>`. Base URL must end with /v1.',
    prefer: {} },
  chatgpt: { kind: 'chatgpt', name: 'ChatGPT account (Sign in with ChatGPT)', defaultBaseUrl: 'https://api.openai.com/v1', needsKey: false, baseUrlEditable: false, signIn: true,
    keyHelp: 'Uses your ChatGPT Plus or Pro plan through OpenAI’s official “Sign in with ChatGPT” preview. Plain chat only: web search, files and agents use your other providers.',
    prefer: { default: [/^gpt-(?!.*(mini|nano|codex))/, /^gpt-/], quick: [/mini/, /^gpt-/], backup: [/mini/, /^gpt-/] } },
};

const ADAPTERS: Record<ProviderKind, ProviderAdapter> = {
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
  openai: makeOpenAIAdapter('openai'),
  groq: makeOpenAIAdapter('groq'),
  openai_compatible: makeOpenAIAdapter('openai_compatible'),
  ollama: makeOpenAIAdapter('ollama'),
  chatgpt: chatgptAdapter,
};

export function adapterFor(kind: ProviderKind): ProviderAdapter {
  const a = ADAPTERS[kind];
  if (!a) throw new Error(`Unknown provider kind ${kind}`);
  return a;
}

