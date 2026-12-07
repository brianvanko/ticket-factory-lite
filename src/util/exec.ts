// Adapted from ticket-factory src/util/exec.ts (MIT). Adds cancellation and a process-group kill.
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export interface ExecResult {
  code: number;
  stdout: string;
  stderr: string;
  durationMs: number;
  timedOut: boolean;
  /** True when the run was stopped through `signal`. */
  aborted?: boolean;
  /** True when the command wrote more than the capture limit and the rest was dropped. The text here is then incomplete. */
  truncated?: boolean;
}

export interface ExecOptions {
  cwd?: string;
  env?: NodeJS.ProcessEnv;
  input?: string;
  timeoutMs?: number;
  /** Append combined output to this file as it arrives. */
  logFile?: string;
  /** Called with each stdout chunk (used for stream-json parsing). */
  onStdout?: (chunk: string) => void;
  /** For `must`: accept output that was cut at the capture limit. */
  allowTruncated?: boolean;
  /** Stops the command when aborted. */
  signal?: AbortSignal;
  /** Start the command in its own process group and kill the whole group, so a test runner's children do not outlive it. */
  group?: boolean;
}

const MAX_CAPTURE = 8 * 1024 * 1024;

/** Runs a command without a shell. Never throws on a non-zero exit. */
export function run(cmd: string, args: string[], opts: ExecOptions = {}): Promise<ExecResult> {
  const started = Date.now();
  if (opts.logFile) {
    mkdirSync(dirname(opts.logFile), { recursive: true });
    appendFileSync(opts.logFile, `$ ${cmd} ${args.join(' ')}\n`);
  }
  return new Promise((resolve) => {
    if (opts.signal?.aborted) return resolve({ code: 130, stdout: '', stderr: 'aborted before start', durationMs: 0, timedOut: false, aborted: true });
    const child = spawn(cmd, args, { cwd: opts.cwd, env: opts.env ?? process.env, stdio: ['pipe', 'pipe', 'pipe'], detached: opts.group === true });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let aborted = false;
    let truncated = false;
    let settled = false;
    const kill = (): void => {
      try {
        if (opts.group && child.pid) process.kill(-child.pid, 'SIGKILL');
        else child.kill('SIGKILL');
      } catch {
        // already gone
      }
    };
    const finish = (r: ExecResult): void => {
      if (settled) return;
      settled = true;
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(r);
    };
    const stop = (): void => {
      kill();
      // A killed command's own children can keep its output pipes open, and then 'close' never comes.
      setTimeout(() => finish({ code: 137, stdout, stderr, durationMs: Date.now() - started, timedOut, aborted }), 1000).unref();
    };
    const onAbort = (): void => {
      aborted = true;
      stop();
    };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    const timer = opts.timeoutMs
      ? setTimeout(() => {
          timedOut = true;
          stop();
        }, opts.timeoutMs)
      : undefined;
    child.stdout.on('data', (d: Buffer) => {
      const s = d.toString();
      if (stdout.length < MAX_CAPTURE) stdout += s;
      else truncated = true;
      opts.onStdout?.(s);
      if (opts.logFile) appendFileSync(opts.logFile, s);
    });
    child.stderr.on('data', (d: Buffer) => {
      const s = d.toString();
      if (stderr.length < MAX_CAPTURE) stderr += s;
      else truncated = true;
      if (opts.logFile) appendFileSync(opts.logFile, s);
    });
    child.on('error', (err) => {
      if (timer) clearTimeout(timer);
      finish({ code: 127, stdout, stderr: stderr + String(err), durationMs: Date.now() - started, timedOut, aborted });
    });
    child.on('close', (code) => {
      if (timer) clearTimeout(timer);
      finish({ code: code ?? 137, stdout, stderr, durationMs: Date.now() - started, timedOut, aborted, ...(truncated ? { truncated } : {}) });
    });
    child.stdin.on('error', () => {});
    if (opts.input !== undefined) child.stdin.write(opts.input);
    child.stdin.end();
  });
}

/** Like run, but throws with the captured stderr when the command fails. */
export async function must(cmd: string, args: string[], opts: ExecOptions = {}): Promise<string> {
  const r = await run(cmd, args, opts);
  if (r.timedOut) throw new Error(`${cmd} ${args.join(' ')} timed out after ${Math.round((opts.timeoutMs ?? 0) / 1000)} s`);
  if (r.code !== 0) throw new Error(`${cmd} ${args.join(' ')} exited ${r.code}: ${(r.stderr || r.stdout).trim().slice(-2000)}`);
  if (r.truncated && !opts.allowTruncated) throw new Error(`${cmd} ${args.join(' ')} wrote more than ${MAX_CAPTURE} characters and the rest was cut; refusing to use a partial result`);
  return r.stdout;
}

export const shq = (s: string): string => `'${s.replace(/'/g, `'\\''`)}'`;
