// Black-box verification: start the application, wait until it answers, and run journeys against it from outside.
// Browser steps use Playwright (see journey-runner.mjs); HTTP steps are covered in api.ts.
import { join } from 'node:path';
import type { Profile } from '../config.js';
import { scrub } from '../util/scrub.js';
import type { Bench } from './bench.js';
import { journeyFiles, journeyProblems, parseJourneyOutput, type JourneyResult } from './journeys.js';

export interface AppState {
  ready: boolean;
  detail: string;
  baseUrl: string;
  /** Log of the application's own output, relative to the artifacts folder. */
  log: string;
  durationMs: number;
}

/** Starts the application with the profile's command and polls the readiness URL. An answer below 500 means ready. */
export async function startApp(bench: Bench, profile: Profile, artifacts: string, rel: string, signal?: AbortSignal): Promise<AppState> {
  const log = join(rel, 'logs', 'application.log');
  const started = Date.now();
  const url = profile.readiness?.url ?? profile.baseUrl ?? '';
  const baseUrl = (profile.baseUrl ?? (url ? new URL(url).origin : '')).replace(/\/$/, '');
  const state = (ready: boolean, detail: string): AppState => ({ ready, detail, baseUrl, log, durationMs: Date.now() - started });
  if (!profile.start) return state(false, 'the profile has no start command');
  if (!url) return state(false, 'the profile has no readiness URL');
  await bench.startApp(profile.start, join(artifacts, log));
  const deadline = started + (profile.readiness?.timeoutSeconds ?? 120) * 1000;
  let last = 'no answer';
  while (Date.now() < deadline) {
    if (signal?.aborted) return state(false, 'the run was cancelled');
    const p = await bench.probe(url);
    if (p.status !== null && p.status < 500) return state(true, `answered ${p.status} on ${url} after ${Math.round((Date.now() - started) / 1000)} s`);
    if (p.exited) {
      await bench.appLog(join(artifacts, log));
      return state(false, `the start command exited before the application answered on ${url}`);
    }
    last = p.status === null ? 'no answer' : `status ${p.status}`;
    await new Promise((r) => setTimeout(r, 500));
  }
  await bench.appLog(join(artifacts, log));
  return state(false, `not ready after ${profile.readiness?.timeoutSeconds ?? 120} s on ${url} (${last})`);
}

export interface JourneySetResult {
  /** `could_not_run` is never a pass and never a failed journey: the set says nothing about the change. */
  status: 'passed' | 'failed' | 'could_not_run' | 'none';
  results: JourneyResult[];
  detail: string;
  /** Captures folder, relative to the artifacts folder. Absent for hidden sets. */
  evidenceDir?: string;
}

/**
 * Runs every journey file in `casesDir` against the running application. With `capturesRel`, screenshots, a video, a
 * Playwright trace, the browser console and network errors are kept. Never pass it for hidden cases.
 */
export async function runJourneySet(bench: Bench, profile: Profile, app: AppState, casesDir: string | undefined, o: { artifacts: string; capturesRel?: string; signal?: AbortSignal }): Promise<JourneySetResult> {
  if (journeyFiles(casesDir).length === 0) return { status: 'none', results: [], detail: 'no journeys' };
  const problems = journeyProblems(casesDir!);
  if (problems.length > 0) return { status: 'could_not_run', results: [], detail: o.capturesRel ? `unreadable journey file(s): ${problems.join('; ')}` : `${problems.length} case file(s) are not readable journeys` };
  if (!app.ready) return { status: 'could_not_run', results: [], detail: `the application is not running: ${app.detail}` };
  const r = await bench.runJourneys({ casesDir: casesDir!, baseUrl: app.baseUrl, capturesDir: o.capturesRel ? join(o.artifacts, o.capturesRel) : undefined, openapi: profile.api?.openapi, signal: o.signal });
  const results = parseJourneyOutput(r.stdout);
  if (!results) return { status: 'could_not_run', results: [], detail: `the journey runner produced no result (exit ${r.code})${o.capturesRel ? `: ${scrub(r.stderr.trim().slice(-300))}` : ''}` };
  const errored = results.filter((j) => j.errored);
  // A journey that could not run is not a failed journey. The whole set is then "not run".
  if (errored.length > 0) return { status: 'could_not_run', results, detail: o.capturesRel ? errored.flatMap((j) => j.failures).slice(0, 3).join('; ') : `${errored.length} case(s) could not run`, ...(o.capturesRel ? { evidenceDir: o.capturesRel } : {}) };
  const failed = results.filter((j) => !j.passed);
  return { status: failed.length > 0 ? 'failed' : 'passed', results, detail: `${results.length - failed.length} of ${results.length} journeys passed`, ...(o.capturesRel ? { evidenceDir: o.capturesRel } : {}) };
}

export interface BlackboxResult {
  status: 'passed' | 'failed' | 'could_not_run' | 'not_configured';
  detail: string;
  app?: AppState;
  journeys?: JourneySetResult;
}

/**
 * The black-box gate. Not configured is only acceptable when the profile does not require it. A configured gate that cannot
 * run (the application does not start, the browser is missing) is a failure of the gate, never a silent skip.
 */
export function judgeBlackbox(profile: Profile, app: AppState | undefined, journeys: JourneySetResult | undefined): BlackboxResult {
  if (!profile.start) {
    if (profile.blackbox.required) return { status: 'could_not_run', detail: 'black-box verification is required but the profile has no start command' };
    if (journeys && journeys.status !== 'none') return { status: 'could_not_run', detail: 'journeys exist for this repository but the profile has no start command', journeys };
    return { status: 'not_configured', detail: 'the profile defines no application to start' };
  }
  if (!app?.ready) return { status: 'could_not_run', detail: `the application did not become ready: ${app?.detail ?? 'not started'}`, app, journeys };
  if (!journeys || journeys.status === 'none') {
    if (profile.blackbox.required) return { status: 'could_not_run', detail: 'black-box verification is required but there are no journeys for this repository', app };
    return { status: 'passed', detail: `the application started and became ready (${app.detail}); no journeys are defined`, app };
  }
  if (journeys.status === 'could_not_run') return { status: 'could_not_run', detail: journeys.detail, app, journeys };
  return { status: journeys.status === 'passed' ? 'passed' : 'failed', detail: journeys.detail, app, journeys };
}
