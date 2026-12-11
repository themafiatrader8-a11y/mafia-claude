import { ProviderError } from './types.js';

/** Turns raw provider errors into one short sentence a person can act on. The raw text stays in usage logs. */
export function friendlyProviderError(e: unknown): string {
  const raw = e instanceof Error ? e.message : String(e);
  const name = raw.match(/^([A-Za-z][\w ().-]{1,40}):/)?.[1] ?? 'The AI provider';
  if (e instanceof ProviderError) {
    if (e.status === 429) {
      return /limit:\s*0\b/.test(raw)
        ? `${name}: your API key has no quota left right now (free keys have small limits and often none for Pro models). Wait a bit, or add another provider in Settings → AI Providers.`
        : `${name}: usage limit reached for your API key. Wait a minute and try again, or add another provider in Settings → AI Providers.`;
    }
    if (e.status === 401 || e.status === 403) return `${name} rejected the API key. Check it in Settings → AI Providers and press Test.`;
    if (e.status === 404) return `${name}: this model isn't available for your key. Press Test in Settings → AI Providers to refresh the model list.`;
    if (e.status === 400) return `${name} could not process this request: ${raw.replace(/^[^:]+:\s*(HTTP \d+\s*)?/, '').slice(0, 160)}`;
    if ((e.status ?? 0) >= 500) return `${name} is having problems right now. Please try again in a moment.`;
  }
  if (/fetch failed|ECONN|ENOTFOUND|ETIMEDOUT|TimeoutError|timed out/i.test(raw)) return `Could not reach ${name === 'The AI provider' ? 'the AI provider' : name}. Check the internet connection or the server address.`;
  return raw.length > 220 ? `${raw.slice(0, 220)}…` : raw;
}
