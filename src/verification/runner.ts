// Deterministic verification: the profile's commands, run by the orchestrator on the candidate. The result of a command is
// its exit code. Nothing an agent said is read here.
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { profileCommands, type Profile } from '../config.js';
import { scrub } from '../util/scrub.js';
import type { Bench } from './bench.js';

export type CheckStatus = 'passed' | 'failed' | 'timed_out' | 'could_not_run';

/** One command the factory ran itself. Only these count as proof. */
export interface Check {
  id: string;
  name: string;
  command: string;
  mandatory: boolean;
  status: CheckStatus;
  exitCode: number | null;
  durationMs: number;
  /** Log file, relative to the artifacts folder. */
  log: string;
  /** The end of the output, for feedback to the agent and the report. Redacted. */
  tail: string;
  /** Evidence the command left behind, relative to the artifacts folder. */
  artifacts: string[];
  note?: string;
}

export interface RunContext {
  /** The artifacts folder; logs go to `<artifacts>/<rel>/`. */
  artifacts: string;
  /** For example `round-1`. */
  rel: string;
  signal?: AbortSignal;
}

const tailOf = (file: string, lines = 60, chars = 6000): string => {
  try {
    return scrub(readFileSync(file, 'utf8').split('\n').slice(-lines).join('\n').slice(-chars));
  } catch {
    return '';
  }
};

export async function runCheck(bench: Bench, ctx: RunContext, c: { id: string; name: string; command: string; mandatory: boolean; timeoutMs: number; artifacts?: string[]; network?: boolean }): Promise<Check> {
  const log = join(ctx.rel, 'logs', `${c.id.replace(/[^a-z0-9]+/gi, '-')}.log`);
  const logFile = join(ctx.artifacts, log);
  let r;
  try {
    r = await bench.exec(c.command, { timeoutMs: c.timeoutMs, logFile, signal: ctx.signal, network: c.network });
  } catch (err) {
    return { id: c.id, name: c.name, command: c.command, mandatory: c.mandatory, status: 'could_not_run', exitCode: null, durationMs: 0, log, tail: '', artifacts: [], note: scrub(String(err instanceof Error ? err.message : err)).slice(0, 300) };
  }
  // 126 and 127 are the shell saying the command could not be started at all.
  const status: CheckStatus = r.aborted ? 'could_not_run' : r.timedOut ? 'timed_out' : r.code === 0 ? 'passed' : r.code === 126 || r.code === 127 ? 'could_not_run' : 'failed';
  const kept: string[] = [];
  for (const a of c.artifacts ?? []) {
    const dest = join(ctx.rel, 'evidence', c.id.replace(/[^a-z0-9]+/gi, '-'), a.replace(/[^A-Za-z0-9._-]+/g, '_'));
    if (await bench.collect(a, join(ctx.artifacts, dest))) kept.push(dest);
  }
  const note = r.aborted ? 'the run was cancelled' : status === 'could_not_run' ? 'the command could not be started' : status === 'timed_out' ? `stopped after ${Math.round(c.timeoutMs / 60_000)} minutes` : undefined;
  return { id: c.id, name: c.name, command: c.command, mandatory: c.mandatory, status, exitCode: r.timedOut || r.aborted ? null : r.code, durationMs: r.durationMs, log, tail: tailOf(logFile), artifacts: kept, ...(note ? { note } : {}) };
}

/** Setup commands. The first failure stops the list: nothing later can mean anything. */
export async function runSetup(bench: Bench, profile: Profile, ctx: RunContext): Promise<Check[]> {
  const out: Check[] = [];
  for (const [i, command] of profile.setup.entries()) {
    const check = await runCheck(bench, ctx, { id: `setup:${i + 1}`, name: command, command, mandatory: true, timeoutMs: profile.commandTimeoutMinutes * 60_000, network: true });
    out.push(check);
    if (check.status !== 'passed') break;
  }
  return out;
}

/**
 * Every verification command of the profile, in order. All of them run even when one fails, so one repair round sees every
 * failure, and a later round never runs "only the test that failed last time".
 */
export async function runVerification(bench: Bench, profile: Profile, ctx: RunContext): Promise<Check[]> {
  const out: Check[] = [];
  for (const [i, c] of profileCommands(profile).entries()) {
    out.push(await runCheck(bench, ctx, { id: `verify:${i + 1}`, name: c.name, command: c.run, mandatory: c.mandatory, timeoutMs: (c.timeoutMinutes ?? profile.commandTimeoutMinutes) * 60_000, artifacts: c.artifacts }));
  }
  return out;
}

export const mandatoryFailures = (checks: Check[]): Check[] => checks.filter((c) => c.mandatory && c.status !== 'passed');
