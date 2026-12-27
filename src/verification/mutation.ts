// Mutation testing of the changed JavaScript and TypeScript files with StrykerJS. It reports and decides nothing: no gate
// reads its result. It runs only in the verification container, on its own copy of the verified commit, with a
// configuration the factory writes and names on the command line, so that no Stryker file of the repository is loaded.
// The tests it runs are the candidate's own code, in the same container as the report it writes: treat the numbers as
// information from inside the sandbox, not as proof.
import { lstatSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { Profile } from '../config.js';
import { shq } from '../util/exec.js';
import { matchesAny } from '../util/glob.js';
import type { Bench } from './bench.js';
import { runSetup } from './runner.js';

/** Where the verification image keeps StrykerJS: owned by root, apart from the candidate and the journey runner. */
export const STRYKER = '/opt/stryker/node_modules/.bin/stryker';
const DIR = '.tfl-mutation';
const MAX_REPORT = 20 * 1024 * 1024;
const MAX_SURVIVORS = 30;

export interface MutationResult {
  status: 'completed' | 'timed_out' | 'could_not_run' | 'not_run';
  detail: string;
  /** The commit that was mutated. */
  sha: string;
  files: string[];
  /** Changed source files that were left out: over the file limit, or with a name Stryker would read as a pattern. */
  skipped: string[];
  counts?: { killed: number; survived: number; noCoverage: number; timeout: number; errors: number };
  /** Percent of valid mutants the tests noticed. Null when there were none. */
  score?: number | null;
  survivors?: { file: string; line: number; mutator: string }[];
}

const SOURCE = /\.[cm]?[jt]sx?$/;
/** Declarations, and files that configure a tool rather than run in the product. */
const NOT_SOURCE = /\.d\.[cm]?ts$|(^|\/)\.[^/]+$|\.config\.[cm]?[jt]sx?$/;

export function mutationTargets(files: { status: string; path: string }[], testPaths: string[], max: number): { files: string[]; skipped: string[] } {
  const changed = files.filter((f) => f.status !== 'D' && SOURCE.test(f.path) && !NOT_SOURCE.test(f.path) && !matchesAny(f.path, testPaths)).map((f) => f.path).sort();
  // `*`, `?`, braces, extended globs, a leading `!` and `:` (a line range) cannot be named literally.
  const usable = changed.filter((p) => !/[*?{}:\\]|[@+!|]\(|^!/.test(p));
  const chosen = usable.slice(0, max);
  return { files: chosen, skipped: changed.filter((p) => !chosen.includes(p)) };
}

/** A path as a Stryker `mutate` pattern that matches only itself: `[id]` is a folder name in several frameworks. */
export const literalPattern = (path: string): string => path.replace(/[[\]]/g, (c) => `[${c}]`);

export function strykerConfig(command: string, files: string[]): object {
  return {
    testRunner: 'command',
    commandRunner: { command },
    mutate: files.map(literalPattern),
    plugins: [],
    appendPlugins: [],
    checkers: [],
    reporters: ['json'],
    jsonReporter: { fileName: `${DIR}/report.json` },
    coverageAnalysis: 'off',
    // The repository's TypeScript configuration is not rewritten for the sandbox copy.
    tsconfigFile: `${DIR}/no-tsconfig`,
    concurrency: 2,
    thresholds: { high: 80, low: 60, break: null },
  };
}

/** Reads Stryker's report as untrusted data: only the files asked for, known statuses, numbers and plain names. */
export function summarize(raw: string, files: string[]): Pick<MutationResult, 'counts' | 'score' | 'survivors'> {
  const report = JSON.parse(raw) as { files?: Record<string, { mutants?: { status?: unknown; mutatorName?: unknown; location?: { start?: { line?: unknown } } }[] }> };
  if (!report.files || typeof report.files !== 'object') throw new Error('unexpected report');
  const counts = { killed: 0, survived: 0, noCoverage: 0, timeout: 0, errors: 0 };
  const survivors: NonNullable<MutationResult['survivors']> = [];
  const KEY: Record<string, keyof typeof counts> = { Killed: 'killed', Survived: 'survived', NoCoverage: 'noCoverage', Timeout: 'timeout', CompileError: 'errors', RuntimeError: 'errors' };
  for (const file of files) {
    for (const m of report.files[file]?.mutants ?? []) {
      const key = KEY[String(m.status)];
      if (!key) continue;
      counts[key]++;
      if ((key === 'survived' || key === 'noCoverage') && survivors.length < MAX_SURVIVORS) survivors.push({ file, line: Number(m.location?.start?.line) || 0, mutator: String(m.mutatorName ?? '').replace(/[^A-Za-z]/g, '').slice(0, 40) });
    }
  }
  const noticed = counts.killed + counts.timeout;
  const valid = noticed + counts.survived + counts.noCoverage;
  return { counts, score: valid ? Math.round((noticed / valid) * 1000) / 10 : null, survivors };
}

/**
 * Sets up the copy and mutates it, all within `profile.mutation.timeoutMinutes`. The caller stops the bench, which ends
 * whatever is still running in it. Never throws.
 */
export async function runMutation(bench: Bench, profile: Profile, o: { sha: string; targets: { files: string[]; skipped: string[] }; artifacts: string; signal?: AbortSignal }): Promise<MutationResult> {
  const { files, skipped } = o.targets;
  const made = (status: MutationResult['status'], detail: string): MutationResult => ({ status, detail, sha: o.sha, files, skipped });
  if (bench.kind !== 'docker') return made('not_run', 'mutation testing runs only in the verification container (verification.mode: docker)');
  if (files.length === 0) return made('not_run', 'the change has no JavaScript or TypeScript source file to mutate');

  const limitMs = profile.mutation.timeoutMinutes * 60_000;
  const ends = Date.now() + limitMs;
  const clock = AbortSignal.timeout(limitMs);
  const signal = o.signal ? AbortSignal.any([o.signal, clock]) : clock;
  const late = (): MutationResult => made('timed_out', `stopped at the limit of ${profile.mutation.timeoutMinutes} minute(s); there is no partial score`);
  const over = (): boolean => clock.aborted || Date.now() >= ends;
  try {
    const setup = await runSetup(bench, { ...profile, commandTimeoutMinutes: Math.min(profile.commandTimeoutMinutes, profile.mutation.timeoutMinutes) }, { artifacts: o.artifacts, rel: 'mutation', signal });
    if (over()) return late();
    if (setup.some((c) => c.status !== 'passed')) return made('could_not_run', 'setup did not pass on the copy made for mutation testing');

    const seconds = Math.max(1, Math.ceil((ends - Date.now()) / 1000));
    const config = shq(JSON.stringify(strykerConfig(profile.mutation.command, files)));
    // A report the repository already holds under this name is removed first, so it is never read as this run's.
    const script = `test -x ${STRYKER} || exit 127; rm -rf ${DIR} && mkdir ${DIR} && printf '%s' ${config} > ${DIR}/config.json && timeout -s KILL ${seconds} ${STRYKER} run ${DIR}/config.json`;
    const r = await bench.exec(script, { timeoutMs: seconds * 1000 + 5000, logFile: join(o.artifacts, 'mutation', 'logs', 'stryker.log'), signal });
    if (r.timedOut || over()) return late();
    if (r.code === 127) return made('could_not_run', `the verification image has no StrykerJS at ${STRYKER}; rebuild it from docker/verify`);
    if (r.code !== 0) return made('could_not_run', `StrykerJS exited ${r.code}; its first run of the test command may have failed (see mutation/logs/stryker.log)`);

    const kept = join(o.artifacts, 'mutation', 'stryker-report.json');
    if (!(await bench.collect(`${DIR}/report.json`, kept))) return made('could_not_run', 'StrykerJS left no report');
    const st = lstatSync(kept);
    if (!st.isFile() || st.size > MAX_REPORT) return made('could_not_run', 'the report is not a file of a readable size');
    const summary = summarize(readFileSync(kept, 'utf8'), files);
    const c = summary.counts!;
    return { ...made('completed', summary.score === null ? 'no valid mutant was made' : `score ${summary.score}%: ${c.killed + c.timeout} mutant(s) noticed, ${c.survived + c.noCoverage} survived`), ...summary };
  } catch (err) {
    return over() ? late() : made('could_not_run', String(err instanceof Error ? err.message : err).slice(0, 300));
  }
}
