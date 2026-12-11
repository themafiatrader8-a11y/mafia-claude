import { spawn } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { z } from 'zod';
import type { ToolDef } from './types.js';

const In = z.object({ code: z.string().min(1).max(100_000), input_data: z.string().max(500_000).optional() });

/**
 * Runs JavaScript in a separate Node process with the permission model on:
 * no file-system writes, no child processes, no worker threads, no native addons,
 * file reads limited to the temp script, empty environment, 128 MB heap, 15 s timeout.
 */
export async function runSandboxedJs(code: string, inputData: string | undefined, signal: AbortSignal): Promise<{ stdout: string; stderr: string; code: number | null; timedOut: boolean }> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'mc-run-'));
  const file = path.join(dir, 'main.mjs');
  await fs.writeFile(file, `const INPUT = ${JSON.stringify(inputData ?? '')};\n${code}\n`);
  return new Promise((resolve) => {
    const permFlag = Number(process.versions.node.split('.')[0]) >= 23 ? '--permission' : '--experimental-permission';
    const child = spawn(process.execPath, [permFlag, `--allow-fs-read=${file}`, '--max-old-space-size=128', file],
      { cwd: dir, env: {}, stdio: ['ignore', 'pipe', 'pipe'] });
    let out = '', err = '', timedOut = false;
    const cap = (s: string, d: Buffer) => (s.length < 200_000 ? s + d.toString() : s);
    child.stdout.on('data', (d) => { out = cap(out, d); });
    child.stderr.on('data', (d) => { err = cap(err, d); });
    const kill = () => { try { child.kill('SIGKILL'); } catch { /* gone */ } };
    const t = setTimeout(() => { timedOut = true; kill(); }, 15_000);
    signal.addEventListener('abort', kill, { once: true });
    child.on('close', async (c) => {
      clearTimeout(t);
      await fs.rm(dir, { recursive: true, force: true });
      resolve({ stdout: out, stderr: err.replace(/^\(node:\d+\) ExperimentalWarning.*\n(\(Use .*\n)?/m, ''), code: c, timedOut });
    });
  });
}

export const runJavascript: ToolDef<typeof In> = {
  id: 'run_javascript', name: 'Run code (JavaScript)', category: 'development',
  description: 'Execute JavaScript (Node.js, ES modules) in an isolated sandbox and return stdout/stderr. Use for calculations, data analysis, parsing, testing code logic. Print results with console.log. A string variable INPUT holds input_data. No file system writes, no child processes, 15 s limit.',
  input: In,
  schema: { type: 'object', properties: { code: { type: 'string' }, input_data: { type: 'string', description: 'Optional data (e.g. CSV text) exposed as INPUT' } }, required: ['code'] },
  auth: 'None.', permission: 'auto', timeoutMs: 20_000,
  available: async () => ({ ok: true }),
  async run(args, ctx) {
    const r = await runSandboxedJs(args.code, args.input_data, ctx.signal);
    const parts = [`exit code: ${r.code}${r.timedOut ? ' (timed out after 15 s)' : ''}`];
    if (r.stdout) parts.push(`stdout:\n${r.stdout.slice(0, 50_000)}`);
    if (r.stderr) parts.push(`stderr:\n${r.stderr.slice(0, 20_000)}`);
    return { content: parts.join('\n'), isError: r.code !== 0 };
  },
};
