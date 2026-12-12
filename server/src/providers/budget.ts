import { one } from '../db/pool.js';
import { getSettings } from '../lib/settings.js';
import type { ProviderRow } from './store.js';

/**
 * Budget mode: a monthly spending cap (default ₹159) for pay-per-use AI keys (OpenRouter, OpenAI, Anthropic).
 * Costs are ESTIMATES from token counts × the model's list price (live price from OpenRouter's model list when
 * available, otherwise the rough table below). The provider's own dashboard is the real bill.
 */
export interface Price { in: number; out: number } // USD per 1M tokens

const ROUGH: [RegExp, Price][] = [
  [/opus/i, { in: 5, out: 25 }],
  [/sonnet/i, { in: 3, out: 15 }],
  [/haiku/i, { in: 1, out: 5 }],
  [/gpt-5.*nano|nano/i, { in: 0.05, out: 0.4 }],
  [/gpt-5.*mini|gpt-4\.1-mini|gpt-4o-mini|mini/i, { in: 0.25, out: 2 }],
  [/gpt-5|gpt-4\.1|gpt-4o|o3|o4/i, { in: 1.25, out: 10 }],
  [/gemini.*flash-lite/i, { in: 0.1, out: 0.4 }],
  [/gemini.*flash/i, { in: 0.3, out: 2.5 }],
  [/gemini.*pro/i, { in: 1.25, out: 10 }],
  [/deepseek/i, { in: 0.3, out: 1.2 }],
  [/qwen|llama|mistral|gemma/i, { in: 0.2, out: 0.8 }],
];
/** Unknown paid model: assume a mid/high price so the cap errs on the safe side. */
const UNKNOWN: Price = { in: 3, out: 15 };

/** Free = local, a free-tier key (Gemini/Groq), the ChatGPT plan, or an OpenRouter ":free" model. */
export function isFree(p: Pick<ProviderRow, 'kind'>, model: string): boolean {
  return p.kind === 'ollama' || p.kind === 'gemini' || p.kind === 'groq' || p.kind === 'chatgpt' || /:free$/.test(model);
}

export function priceOf(p: Pick<ProviderRow, 'kind' | 'models'>, model: string): Price {
  if (isFree(p, model)) return { in: 0, out: 0 };
  const live = (p.models ?? []).find((m) => m.id === model)?.price;
  if (live) return live;
  return ROUGH.find(([re]) => re.test(model))?.[1] ?? UNKNOWN;
}

/** Premium = expensive per token (Claude Sonnet/Opus, GPT-5, Gemini Pro…): only for hard tasks, and only while budget is left. */
export function isPremium(p: Pick<ProviderRow, 'kind' | 'models'>, model: string): boolean {
  return priceOf(p, model).in >= 1;
}

export function costUsd(p: Pick<ProviderRow, 'kind' | 'models'>, model: string, input: number, output: number): number {
  const pr = priceOf(p, model);
  return (input * pr.in + output * pr.out) / 1_000_000;
}

export interface BudgetState { enabled: boolean; monthlyInr: number; usdInr: number; spentUsd: number; spentInr: number; left: number; warn: boolean; over: boolean; resetsOn: string }

export const DEFAULT_BUDGET_INR = 159;
export const DEFAULT_USD_INR = 88;

export async function budgetState(userId: string): Promise<BudgetState> {
  const { data } = await getSettings(userId);
  const b = data.budget ?? {};
  const enabled = b.enabled !== false;
  const monthlyInr = b.monthlyInr ?? DEFAULT_BUDGET_INR;
  const usdInr = b.usdInr ?? DEFAULT_USD_INR;
  const r = await one<{ usd: number }>(`SELECT COALESCE(sum(cost_usd),0)::float8 AS usd FROM usage_events WHERE user_id=$1 AND created_at >= date_trunc('month', now())`, [userId]);
  const spentUsd = r?.usd ?? 0;
  const spentInr = spentUsd * usdInr;
  const now = new Date();
  const resetsOn = new Date(Date.UTC(now.getUTCFullYear(), now.getUTCMonth() + 1, 1)).toISOString().slice(0, 10);
  return { enabled, monthlyInr, usdInr, spentUsd, spentInr, left: Math.max(0, monthlyInr - spentInr), warn: enabled && spentInr >= 0.8 * monthlyInr, over: enabled && spentInr >= monthlyInr, resetsOn };
}

export function inr(x: number): string { return `₹${x < 10 ? x.toFixed(2) : Math.round(x)}`; }

export class BudgetError extends Error {
  constructor(s: BudgetState) {
    super(`Your monthly AI budget of ${inr(s.monthlyInr)} is used up (about ${inr(s.spentInr)} spent, estimate). Paid AIs are paused until ${s.resetsOn}, and the free AIs couldn't answer right now. Tap Retry in a few minutes, add another free key, or raise the budget in Settings → AI Providers.`);
  }
}
