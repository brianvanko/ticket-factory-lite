// Hidden acceptance: cases a person wrote, kept outside the agent's workspace, run by the factory on the candidate.
// Adapted from ticket-factory src/verify/overlay.ts and src/acceptance.ts (MIT).
//
//   <acceptance root>/<repo key>/_always/      cases that apply to every task on the repository
//   <acceptance root>/<repo key>/<TASK-ID>/    cases for one task
//     *.json            journeys, run against the running application
//     overlay/**        test files in the repository's own layout, laid over the candidate and run by name
//
// What leaves this file is counts and case numbers only. No case text, file name or failure message reaches a log, the
// report, the PR or the agent's feedback.
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { basename, join } from 'node:path';
import type { Profile } from '../config.js';
import { shq } from '../util/exec.js';
import type { Bench } from './bench.js';
import { journeyFiles } from './journeys.js';
import type { JourneySetResult } from './browser.js';
import { jestFileState, printedPath } from './test-match.js';

export interface SealedResult {
  /** `none`: there are no hidden cases for this task. `did_not_run` is never a pass. */
  status: 'passed' | 'failed' | 'did_not_run' | 'none';
  total: number;
  passed: number;
  failedCases: number[];
  reason?: string;
  /**
   * Plain-word titles of failed checks that an agent wrote from the task before the code existed. They restate the task, so
   * they may be shown. A case a person wrote never appears here.
   */
  failedTitles?: string[];
}

export interface AcceptanceDirs {
  journeyDirs: string[];
  overlayDirs: string[];
}

const SAFE = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

export function acceptanceDirs(root: string, repoKey: string, taskId: string): AcceptanceDirs {
  if (!SAFE.test(repoKey) || !SAFE.test(taskId)) return { journeyDirs: [], overlayDirs: [] };
  const dirs = [join(root, repoKey, '_always'), join(root, repoKey, taskId)].filter((d) => existsSync(d) && statSync(d).isDirectory());
  const hasFiles = (d: string): boolean => existsSync(d) && statSync(d).isDirectory() && listFiles(d).length > 0;
  return { journeyDirs: dirs.filter((d) => journeyFiles(d).length > 0), overlayDirs: dirs.map((d) => join(d, 'overlay')).filter(hasFiles) };
}

/** All hidden journeys in one folder, numbered in a stable order, so a case number means the same thing every round. */
export function stageHiddenJourneys(dirs: string[], dest: string): number {
  mkdirSync(dest, { recursive: true });
  let n = 0;
  for (const d of dirs) for (const f of journeyFiles(d)) cpSync(join(d, f), join(dest, `${String(++n).padStart(3, '0')}.json`));
  return n;
}

function listFiles(dir: string, prefix = ''): string[] {
  return readdirSync(join(dir, prefix), { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? listFiles(dir, join(prefix, e.name)) : e.isFile() ? [join(prefix, e.name)] : []));
}

const ANSI = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*[A-Za-z]`, 'g');
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
export type TestRunner = 'vitest' | 'jest' | 'pytest' | 'node-test' | 'gotest' | null;

export function detectRunner(command: string): TestRunner {
  if (/\bgo test\b/.test(command)) return 'gotest';
  if (/\bvitest\b/.test(command)) return 'vitest';
  if (/\bjest\b/.test(command)) return 'jest';
  if (/\bpytest\b/.test(command)) return 'pytest';
  // Node's own test runner, started directly or through a TypeScript loader: `node --test`, `tsx --test`, `node --import tsx --test`.
  if (/\b(node|tsx|ts-node)\b(\s+\S+)*\s+--test\b/.test(command)) return 'node-test';
  return null;
}

/**
 * Did the runner say it ran this file, with at least one test, and none of them skipped? "No test files found for
 * hidden.test.ts" names the file too, so the name alone proves nothing: this looks for the runner's own result line.
 */
export function reportedAsRun(rawOutput: string, file: string, runner: TestRunner, source = ''): boolean {
  const out = rawOutput.replace(ANSI, '');
  const printed = printedPath(out, file);
  const name = printed === null ? null : escapeRe(printed);
  if (runner === 'vitest') {
    if (name === null) return false;
    const m = new RegExp(`^\\s*[✓❯×✗↓]\\s+${name}\\s+\\((\\d+) tests?([^)]*)\\)`, 'm').exec(out);
    return Boolean(m && Number(m[1]) > 0 && !/skipped/.test(m[2] ?? ''));
  }
  if (runner === 'jest') {
    if (name === null || /no tests found/i.test(out)) return false;
    const j = jestFileState(out, printed);
    if (!j.listed) return false;
    return j.verbose ? !j.skipped : (j.runSkipped ?? 0) === 0;
  }
  if (runner === 'pytest') {
    if (name === null) return false;
    const verbose = [...out.matchAll(new RegExp(`^${name}::\\S.*?\\s(PASSED|FAILED|ERROR|SKIPPED|XFAIL|XPASS)\\b`, 'gm'))].map((x) => x[1]);
    if (verbose.length > 0) return verbose.every((x) => x === 'PASSED');
    const m = new RegExp(`${name}\\s+([.FEsxX]+)`).exec(out);
    return Boolean(m && /\./.test(m[1]!) && !/[sxX]/.test(m[1]!) && !/no tests ran/i.test(out));
  }
  if (runner === 'gotest') {
    const names = [...source.matchAll(/^func (Test\w+)\(/gm)].map((x) => x[1]!);
    return names.length > 0 && names.every((n) => new RegExp(`^\\s*--- PASS: ${n} `, 'm').test(out) && !new RegExp(`^\\s*--- SKIP: ${n} `, 'm').test(out));
  }
  if (runner === 'node-test') {
    // node --test prints totals, not file names: "ℹ tests 3 / ℹ pass 3 / ℹ skipped 0" (or "# pass 3" as TAP). The run was
    // given only the hidden files, so the totals are theirs.
    const num = (label: string): number | null => {
      const m = new RegExp(`^(?:#|ℹ)\\s+${label}\\s+(\\d+)`, 'm').exec(out);
      return m ? Number(m[1]) : null;
    };
    return (num('pass') ?? 0) > 0 && (num('fail') ?? 0) === 0 && (num('skipped') ?? 0) === 0 && (num('todo') ?? 0) === 0;
  }
  return printed !== null && !/no tests? (found|ran)/i.test(out);
}

export interface OverlayOutcome {
  /** null means the tests did not run. That says nothing about the change, and it is never a pass. */
  passed: boolean | null;
  detail: string;
  /** False when the tests ran with the network still attached (the host bench cannot cut it). */
  isolated: boolean;
  /** The tests started and did not finish. Unlike other ways of not running, the change itself can cause this. */
  timedOut?: boolean;
  /** Set for a check an agent wrote from the task: what it checks, in plain words. */
  title?: string;
}

/** One hidden case made of test files: the folders that hold them, and a title when the case may be named. */
export interface OverlayGroup {
  dirs: string[];
  title?: string;
}

const DATA_FILE = /\.(json5?|jsonc|ya?ml|toml|ini|txt|md|csv|tsv|xml|html?|css|svg|png|jpe?g|gif|webp|pdf|bin|snap|sql|graphql|env|lock)$/i;
const SUPPORT_DIR = /(^|\/)(fixtures|__fixtures__|__mocks__|__snapshots__|testdata)\//;
const TEST_NAME: Partial<Record<NonNullable<TestRunner>, RegExp>> = {
  vitest: /\.(test|spec)\.[cm]?[jt]sx?$/,
  jest: /(\.(test|spec)\.[cm]?[jt]sx?$)|((^|\/)__tests__\/.*\.[cm]?[jt]sx?$)/,
  pytest: /(^|\/)(test_[^/]*|[^/]*_test)\.py$/,
  'node-test': /([._-]test|(^|\/)test-[^/]*)\.[cm]?[jt]sx?$/,
};

/**
 * Which files of a hidden overlay are named to the test command. The others (fixtures, helpers) are only laid into the
 * checkout. Where no file follows the runner's naming convention, every file that is not plainly data is taken for a test,
 * so a repository with its own convention loses none.
 */
export function testFilesOf<T extends { rel: string }>(files: T[], runner: TestRunner): T[] {
  const code = files.filter((f) => !DATA_FILE.test(f.rel) && !SUPPORT_DIR.test(f.rel));
  // `go test` compiles only the files it is given, so helper sources are named too.
  const convention = runner ? TEST_NAME[runner] : undefined;
  const named = convention ? code.filter((f) => convention.test(f.rel)) : [];
  return named.length > 0 ? named : code;
}

/**
 * Did the output show a test that ran and failed? A non-zero exit alone does not: a helper module, a syntax error or a
 * missing import also ends that way. For a runner the factory does not know, any of the known result formats counts.
 */
export function reportedFailedTest(rawOutput: string, file: string, runner: TestRunner): boolean {
  const out = rawOutput.replace(ANSI, '');
  const patterns: Record<NonNullable<TestRunner>, () => boolean> = {
    vitest: () => /^\s*Tests\s+[1-9]\d* failed/m.test(out),
    jest: () => /^\s*Tests:\s+[1-9]\d* failed/m.test(out),
    pytest: () => /\b[1-9]\d* failed\b/.test(out),
    gotest: () => /^\s*--- FAIL: /m.test(out),
    // node --test reports a file that cannot be loaded as one failed "test" named after the file. That one does not count.
    'node-test': () => [...out.matchAll(/^\s*(?:not ok \d+ -|✖)\s+(.+?)(?:\s+\([\d.]+m?s\))?\s*$/gm)].some((m) => m[1] !== 'failing tests:' && !m[1]!.endsWith(basename(file))),
  };
  if (runner) return patterns[runner]();
  return Object.values(patterns).some((p) => p()) || /^\s*[1-9]\d* failing\b/m.test(out);
}

/**
 * Runs hidden test files against a fresh copy of the candidate. The candidate is untrusted code, so:
 *  - setup runs first, with no hidden test present, so an install hook cannot read them;
 *  - then the bench is taken off the network (in a container), and only then are the tests copied in;
 *  - the tests are run by their file names, not by the candidate's whole-suite command, so a test configuration that leaves
 *    them out fails instead of passing, and the run counts only if the runner's own output shows every hidden file ran.
 */
export async function runOverlay(bench: Bench, profile: Profile, overlayDirs: string[], signal?: AbortSignal): Promise<OverlayOutcome> {
  return (await runOverlayGroups(bench, profile, [{ dirs: overlayDirs }], signal))[0]!;
}

/** As `runOverlay`, for several cases on one bench: setup once, off the network once, then each group is run and judged alone. */
export async function runOverlayGroups(bench: Bench, profile: Profile, groups: OverlayGroup[], signal?: AbortSignal): Promise<OverlayOutcome[]> {
  const all = (passed: null, detail: string, isolated = false): OverlayOutcome[] => groups.map((g) => ({ passed, detail, isolated, ...(g.title ? { title: g.title } : {}) }));
  if (!profile.testFiles) return all(null, 'the profile has no testFiles command, so hidden test files cannot be run');
  const timeoutMs = profile.commandTimeoutMinutes * 60_000;
  for (const command of profile.setup) {
    const r = await bench.exec(command, { timeoutMs, signal, network: true });
    if (r.code !== 0) return all(null, r.timedOut ? 'setup timed out, so the hidden tests could not run' : 'setup failed, so the hidden tests could not run');
  }
  const isolated = await bench.cutNetwork();
  if (!isolated && bench.kind === 'docker') return all(null, 'could not take the test container off the network, so the hidden tests were not run', isolated);
  const runner = detectRunner(profile.testFiles);
  const verbosity = runner === 'pytest' ? ' -v -v' : '';
  const staged: { rel: string; source: string }[][] = [];
  for (const g of groups) {
    const files: { rel: string; source: string }[] = [];
    for (const dir of g.dirs) {
      for (const rel of listFiles(dir)) {
        await bench.copyIn(join(dir, rel), rel);
        files.push({ rel, source: readFileSync(join(dir, rel), 'utf8') });
      }
    }
    staged.push(testFilesOf(files, runner));
  }
  const out: OverlayOutcome[] = [];
  for (const [i, files] of staged.entries()) {
    const title = groups[i]!.title;
    const done = (passed: boolean | null, detail: string): void => void out.push({ passed, detail, isolated, ...(title ? { title } : {}) });
    if (files.length === 0) {
      done(null, 'the hidden overlay holds no test file');
      continue;
    }
    const run = await bench.exec(`${profile.testFiles}${verbosity} ${files.map((f) => shq(f.rel)).join(' ')}`, { timeoutMs, signal });
    if (run.timedOut || run.aborted) {
      done(null, 'the hidden tests timed out, so they say nothing about the change');
      out[out.length - 1]!.timedOut = true;
    }
    else if (run.code === 126 || run.code === 127) done(null, 'the testFiles command could not be started');
    else if (run.code !== 0) done(false, `exit ${run.code}`);
    else {
      const output = `${run.stdout}\n${run.stderr}`;
      const unseen = files.filter((f) => !reportedAsRun(output, f.rel, runner, f.source));
      if (unseen.length > 0) done(false, `the test runner exited 0 but did not report running ${unseen.length} of ${files.length} hidden test file(s)`);
      else done(true, 'passed');
    }
  }
  return out;
}

/**
 * One result for all hidden cases. Journeys are numbered first; the overlay tests count together as the last case. A failure
 * anywhere fails it; anything that did not run keeps it from passing.
 */
export function mergeSealed(journeys: JourneySetResult | undefined, journeyCount: number, overlay: OverlayOutcome | OverlayOutcome[] | undefined): SealedResult {
  const j = journeys && journeys.status !== 'none' ? journeys : undefined;
  const overlays = overlay === undefined ? [] : Array.isArray(overlay) ? overlay : [overlay];
  if (!j && overlays.length === 0) return { status: 'none', total: 0, passed: 0, failedCases: [] };
  const jTotal = j ? journeyCount : 0;
  const total = jTotal + overlays.length;
  const jRan = j && j.status !== 'could_not_run';
  const failedCases = [...(jRan ? j.results.flatMap((r, i) => (r.passed ? [] : [i + 1])) : []), ...overlays.flatMap((o, i) => (o.passed === false ? [jTotal + i + 1] : []))];
  const passed = (jRan ? j.results.filter((r) => r.passed).length : 0) + overlays.filter((o) => o.passed === true).length;
  const notRun = j?.status === 'could_not_run' || overlays.some((o) => o.passed === null);
  const status = failedCases.length > 0 ? 'failed' : notRun ? 'did_not_run' : 'passed';
  // Only the factory's own words about why something did not run. Never a case's failure text.
  const reason = notRun ? [...new Set([j?.status === 'could_not_run' ? j.detail : undefined, ...overlays.filter((o) => o.passed === null).map((o) => o.detail)].filter(Boolean))].join('; ') : undefined;
  const failedTitles = overlays.filter((o) => o.passed === false && o.title).map((o) => o.title!);
  return { status, total, passed, failedCases, ...(reason ? { reason } : {}), ...(failedTitles.length ? { failedTitles } : {}) };
}

/** What the agent is told about hidden cases: how many failed and which numbers. Nothing else. */
export function sealedFeedback(s: SealedResult): string {
  if (s.status === 'failed') {
    return [
      `Hidden acceptance cases: ${s.failedCases.length} of ${s.total} failed (case ${s.failedCases.join(', ')}). You cannot see these cases. They check the behaviour the task asks for; re-read the task and its acceptance criteria and fix the behaviour, not the symptom.`,
      ...(s.failedTitles?.length ? ['What some of the failed cases check, in plain words (their code stays hidden):', ...s.failedTitles.slice(0, 12).map((t) => `- ${t.replace(/\s+/g, ' ').slice(0, 300)}`)] : []),
    ].join('\n');
  }
  if (s.status === 'did_not_run') return `Hidden acceptance cases could not run: ${s.reason ?? 'unknown reason'}.`;
  return '';
}
