import { q } from '../db/pool.js';
import { runChat, type BrainEvent } from './orchestrator.js';

/**
 * A reply keeps running on the server even if the phone loses network or the app goes to the background
 * (like Claude). Every event is buffered, so a client can re-attach and replay the whole reply.
 */
interface Run { userId: string; events: BrainEvent[]; listeners: Set<(e: BrainEvent) => void>; done: boolean; ctrl: AbortController }

const runs = new Map<string, Run>();
/** Finished runs stay attachable for a short while, so a client that reconnects late still gets the end. */
const KEEP_FINISHED_MS = 2 * 60_000;
const MAX_EVENTS = 20_000;

export const INTERRUPTED = 'The reply was interrupted before it finished (the server restarted or lost the connection). Tap Retry to answer again.';

/** Marks replies that can no longer finish as failed, so they never stay "typing…" forever. */
export async function failStaleReplies(chatId?: string): Promise<void> {
  const err = JSON.stringify({ error: INTERRUPTED });
  if (chatId) await q(`UPDATE messages SET status='error', content = content || $2 WHERE chat_id=$1 AND status='streaming'`, [chatId, err]);
  else await q(`UPDATE messages SET status='error', content = content || $1 WHERE status='streaming'`, [err]);
}

export function activeRun(chatId: string, userId: string): Run | undefined {
  const r = runs.get(chatId);
  return r && r.userId === userId ? r : undefined;
}

export function startRun(userId: string, chatId: string, decision?: { callId: string; approve: boolean }): Run {
  const run: Run = { userId, events: [], listeners: new Set(), done: false, ctrl: new AbortController() };
  runs.set(chatId, run);
  const emit = (e: BrainEvent) => {
    if (run.events.length < MAX_EVENTS) run.events.push(e);
    for (const l of run.listeners) l(e);
  };
  (async () => {
    try {
      await runChat({ userId, chatId, emit, signal: run.ctrl.signal, decision });
    } catch (e) {
      console.error(e);
      emit({ type: 'error', error: 'Something went wrong on the server while answering. Tap Retry.', code: 'server_error' });
      emit({ type: 'done', status: 'error' });
    } finally {
      // Safety net: whatever happened, no reply of this chat stays "streaming".
      await failStaleReplies(chatId).catch(() => {});
      if (!run.events.some((e) => e.type === 'done')) emit({ type: 'done', status: 'error' });
      run.done = true;
      setTimeout(() => { if (runs.get(chatId) === run) runs.delete(chatId); }, KEEP_FINISHED_MS).unref();
    }
  })();
  return run;
}

/** Replays events from index `from`, then follows live events. Resolves when the run is done or the client leaves. */
export function follow(run: Run, from: number, send: (e: BrainEvent, index: number) => void, closed: Promise<void>): Promise<void> {
  return new Promise((resolve) => {
    let i = Math.max(0, from);
    const flush = () => { while (i < run.events.length) { send(run.events[i], i); i++; } };
    flush();
    if (run.done) { resolve(); return; }
    const l = () => { flush(); if (run.done || run.events.at(-1)?.type === 'done') finish(); };
    const finish = () => { run.listeners.delete(l); resolve(); };
    run.listeners.add(l);
    closed.then(finish);
  });
}
