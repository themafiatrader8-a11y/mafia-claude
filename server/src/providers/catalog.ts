import { anthropicAdapter } from './anthropic.js';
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
  /** Preferred model id patterns per task, most preferred first. Used only when the user has not pinned one. */
  prefer: Partial<Record<TaskKind | 'default', RegExp[]>>;
}

export type TaskKind = 'general' | 'coding' | 'research' | 'analysis' | 'vision' | 'quick';

export const PROVIDERS: Record<ProviderKind, ProviderMeta> = {
  anthropic: { kind: 'anthropic', name: 'Anthropic (Claude)', defaultBaseUrl: 'https://api.anthropic.com', needsKey: true, baseUrlEditable: false,
    keyHelp: 'Create a key at console.anthropic.com → API keys.',
    prefer: { default: [/opus-5-5/, /opus/, /sonnet/], coding: [/opus-5-5/, /opus/, /sonnet/], quick: [/haiku-5-5/, /haiku/, /sonnet/] } },
  openai: { kind: 'openai', name: 'OpenAI', defaultBaseUrl: 'https://api.openai.com/v1', needsKey: true, baseUrlEditable: false,
    keyHelp: 'Create a key at platform.openai.com → API keys.',
    prefer: { default: [/^gpt-5(?!.*(mini|nano))/, /^gpt-4\.1$/, /^gpt-4o$/], quick: [/mini/, /nano/] } },
  gemini: { kind: 'gemini', name: 'Google Gemini', defaultBaseUrl: 'https://generativelanguage.googleapis.com', needsKey: true, baseUrlEditable: false,
    keyHelp: 'Create a key at aistudio.google.com → Get API key.',
    prefer: { default: [/pro(?!.*(vision|tts|image))/, /flash(?!.*(lite|tts|image))/], quick: [/flash-lite/, /flash/] } },
  groq: { kind: 'groq', name: 'Groq', defaultBaseUrl: 'https://api.groq.com/openai/v1', needsKey: true, baseUrlEditable: false,
    keyHelp: 'Create a key at console.groq.com → API Keys.',
    prefer: { default: [/llama-3\.3-70b/, /70b/, /gpt-oss-120b/], quick: [/8b/, /instant/] } },
  openai_compatible: { kind: 'openai_compatible', name: 'OpenAI-compatible endpoint', defaultBaseUrl: '', needsKey: false, baseUrlEditable: true,
    keyHelp: 'Any server that speaks the OpenAI /chat/completions API (OpenRouter, Together, LM Studio, vLLM…). Base URL usually ends with /v1.',
    prefer: {} },
  ollama: { kind: 'ollama', name: 'Ollama (local models)', defaultBaseUrl: 'http://localhost:11434/v1', needsKey: false, baseUrlEditable: true,
    keyHelp: 'Install Ollama on the machine running this server, then `ollama pull <model>`. Base URL must end with /v1.',
    prefer: {} },
};

const ADAPTERS: Record<ProviderKind, ProviderAdapter> = {
  anthropic: anthropicAdapter,
  gemini: geminiAdapter,
  openai: makeOpenAIAdapter('openai'),
  groq: makeOpenAIAdapter('groq'),
  openai_compatible: makeOpenAIAdapter('openai_compatible'),
  ollama: makeOpenAIAdapter('ollama'),
};

export function adapterFor(kind: ProviderKind): ProviderAdapter {
  const a = ADAPTERS[kind];
  if (!a) throw new Error(`Unknown provider kind ${kind}`);
  return a;
}

