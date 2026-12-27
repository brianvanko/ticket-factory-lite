// The acceptance author: a separate agent that writes the checks a task is judged by, before any code is written, from the
// task and the base commit alone. The factory then decides which of its files are usable:
//   - only new files under the repository's test paths count; anything else it did is ignored;
//   - a file must fail on the untouched base commit, because a check that already passes proves nothing;
//   - the runner's output must show a test that ran and failed: a helper or a file that cannot be loaded is not a check.
// The coder never sees these files. They are run on every candidate like any other hidden case, and are shown to the
// person who reviews the pull request once the run is over.
import { assetPath } from '../util/assets.js';
import { cpSync, existsSync, lstatSync, mkdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { CODER_DENIED, CODER_TOOLS, type AgentRunner } from '../claude.js';
import type { Profile, Task } from '../config.js';
import { addedFiles, changedPaths, cloneAt } from '../git.js';
import { taskSection } from '../plan.js';
import { shq } from '../util/exec.js';
import { matchesAny } from '../util/glob.js';
import { redactEmails } from '../util/pii.js';
import { scrub } from '../util/scrub.js';
import { findSecrets } from '../util/secret-screen.js';
import { detectRunner, reportedFailedTest } from './acceptance.js';
import { HostBench, type Bench } from './bench.js';
import { runSetup } from './runner.js';
import type { ServiceSet } from './services.js';

export const AUTHOR_MARK = '# Role: acceptance author';
const MANIFEST = '.factory-acceptance.json';
const MAX_FILES = 6;
const MAX_BYTES = 200 * 1024;

export interface GeneratedCheck {
  /** Path of the test file, as it sits in the repository. */
  path: string;
  /** What the file checks, in plain words, from the author's own list. */
  titles: string[];
  kept: boolean;
  /** Why it was kept or thrown away, in the factory's words. */
  reason: string;
  /** Folder that holds the kept file at its repository path, for the overlay run. */
  dir?: string;
}

export interface AuthorRun {
  checks: GeneratedCheck[];
  costUsd: number;
  /** Why there are no checks, when there are none. */
  note?: string;
  /** The author could not do its work, so the gate is missing. Not set when it ran and left nothing usable. */
  failure?: 'infra' | 'budget';
}

export interface AuthorInput {
  agent: AgentRunner;
  root: string;
  task: Task;
  profile: Profile;
  baseGit: string;
  baseSha: string;
  runDir: string;
  artifacts: string;
  testPaths: string[];
  protectedPaths: string[];
  /** Synthetic profile values and service addresses for the agent's own commands, and the services already running for it. */
  agentEnv?: Record<string, string>;
  agentServices?: ServiceSet | null;
  /** Install dependencies in the author's copy first (host agent mode). In a container the agent installs them itself. */
  setupFirst: boolean;
  /** A bench on a clean copy of the base commit, with setup already run. The files are tried there. */
  baseBench: Bench;
  model: string;
  maxTurns: number;
  timeoutMs: number;
  maxBudgetUsd?: number;
  signal?: AbortSignal;
}

function titlesFrom(dir: string): Map<string, string[]> {
  const out = new Map<string, string[]>();
  try {
    const raw = JSON.parse(readFileSync(join(dir, MANIFEST), 'utf8')) as { checks?: { file?: unknown; title?: unknown }[] };
    for (const c of raw.checks ?? []) {
      if (typeof c.file !== 'string' || typeof c.title !== 'string') continue;
      const title = scrub(redactEmails(c.title.replace(/\s+/g, ' ').trim())).slice(0, 240);
      if (title) out.set(c.file, [...(out.get(c.file) ?? []), title].slice(0, 30));
    }
  } catch {
    // No list, or not readable: the file names stand in for titles.
  }
  return out;
}

export async function authorAcceptance(o: AuthorInput): Promise<AuthorRun> {
  if (!o.profile.testFiles) return { checks: [], costUsd: 0, note: 'the profile has no testFiles command, so acceptance checks cannot be written or run for this repository' };
  const dir = join(o.runDir, 'author');
  await cloneAt(o.baseGit, o.baseSha, dir);
  if (o.setupFirst && o.profile.setup.length > 0) {
    const setup = await runSetup(new HostBench(dir, o.profile.env, o.agentServices ?? undefined), o.profile, { artifacts: o.artifacts, rel: 'author', signal: o.signal });
    if (setup.some((c) => c.status !== 'passed')) return { checks: [], costUsd: 0, failure: 'infra', note: 'setup failed in the acceptance author\'s copy of the repository' };
  }
  const before = await changedPaths(o.baseGit, dir, o.baseSha);

  const read = (f: string): string => readFileSync(assetPath(o.root, `agents/${f}`), 'utf8');
  const prompt = [
    read('common.md'),
    read('acceptance-author.md'),
    ...taskSection(o.task),
    '',
    '## How to run a test file here',
    ...(o.profile.setup.length ? [`Dependencies: ${o.setupFirst ? 'already installed with' : 'install them first with'} ${o.profile.setup.map((c) => `\`${c}\``).join(', ')}`] : []),
    `Run named test files with: \`${o.profile.testFiles} <file> [<file> ...]\``,
    `New test files must sit under one of: ${o.testPaths.map((p) => `\`${p}\``).join(', ')}`,
  ].join('\n');
  const res = await o.agent.run({ prompt, cwd: dir, model: o.model, maxTurns: o.maxTurns, timeoutMs: o.timeoutMs, maxBudgetUsd: o.maxBudgetUsd, allowedTools: CODER_TOOLS, disallowedTools: CODER_DENIED, permissionMode: 'acceptEdits', env: o.agentEnv, logFile: join(o.artifacts, 'author', 'logs', 'agent.jsonl'), signal: o.signal });
  const costUsd = res.costUsd ?? 0;
  if (res.aborted || res.timedOut) return { checks: [], costUsd, failure: 'infra', note: 'the acceptance author ran out of time' };
  if (!res.ok && res.subtype !== 'error_max_turns') return { checks: [], costUsd, failure: res.subtype === 'error_max_budget_usd' ? 'budget' : 'infra', note: `the acceptance author run failed: ${scrub(res.error ?? res.subtype).slice(0, 200)}` };

  // What the author left behind is untrusted. Only new, plain, modest test files are taken; nothing else it did counts.
  const titles = titlesFrom(dir);
  const checks: GeneratedCheck[] = [];
  const added = (await addedFiles(o.baseGit, dir, o.baseSha, before)).filter((p) => p !== MANIFEST);
  for (const path of added) {
    const drop = (reason: string): void => void checks.push({ path, titles: titles.get(path) ?? [], kept: false, reason });
    if (!matchesAny(path, o.testPaths)) continue; // not a test file: ignored without comment (caches, notes)
    if (matchesAny(path, o.protectedPaths)) drop('it is test configuration, which only a person changes');
    else if (checks.filter((c) => c.reason === '').length >= MAX_FILES) drop(`more than ${MAX_FILES} files`);
    else {
      const st = lstatSync(join(dir, path));
      if (!st.isFile()) drop('not a regular file');
      else if (st.size > MAX_BYTES) drop('the file is too large');
      else if (findSecrets(readFileSync(join(dir, path), 'utf8')).length > 0) drop('it contains something shaped like a credential');
      else checks.push({ path, titles: titles.get(path) ?? [], kept: false, reason: '' });
    }
  }
  const candidates = checks.filter((c) => c.reason === '');
  if (candidates.length === 0) return { checks, costUsd, note: 'the acceptance author left no usable new test file' };

  // Each file goes into a folder of its own, at its repository path, and is tried on a clean copy of the base commit.
  const bench = o.baseBench;
  const runner = detectRunner(o.profile.testFiles);
  const timeoutMs = o.profile.commandTimeoutMinutes * 60_000;
  {
    for (const [i, c] of candidates.entries()) {
      const staged = join(o.runDir, 'generated', String(i + 1));
      mkdirSync(dirname(join(staged, c.path)), { recursive: true });
      cpSync(join(dir, c.path), join(staged, c.path));
      await bench.copyIn(join(staged, c.path), c.path);
      const r = await bench.exec(`${o.profile.testFiles} ${shq(c.path)}`, { timeoutMs, signal: o.signal });
      await bench.exec(`rm -f ${shq(c.path)}`, { timeoutMs: 30_000 });
      if (r.timedOut || r.aborted) c.reason = 'it did not finish on the base commit';
      else if (r.code === 0) c.reason = 'it already passes on the base commit, so it proves nothing';
      else if (r.code === 126 || r.code === 127) c.reason = 'the test command could not be started';
      // pytest: 1 is "tests failed"; 2 to 5 mean the file could not be collected, a usage error, or no tests.
      else if (runner === 'pytest' && r.code !== 1) c.reason = `it could not be loaded or holds no tests (pytest exit ${r.code})`;
      else if (!reportedFailedTest(`${r.stdout}\n${r.stderr}`, c.path, runner)) c.reason = `the output shows no test that ran and failed (exit ${r.code})`;
      else {
        c.kept = true;
        c.reason = `fails on the base commit (exit ${r.code}), as a check of missing behaviour should`;
        c.dir = staged;
      }
    }
  }
  const kept = checks.filter((c) => c.kept);
  return { checks, costUsd, ...(kept.length === 0 ? { note: 'none of the acceptance author\'s files failed on the base commit in a usable way' } : {}) };
}

/** Copies the kept checks into the artifacts folder. Called when the run is over, never while the coder can still act. */
export function publishGenerated(checks: GeneratedCheck[], artifacts: string): void {
  for (const c of checks.filter((x) => x.kept && x.dir && existsSync(join(x.dir, x.path)))) {
    const dest = join(artifacts, 'acceptance-generated', c.path);
    mkdirSync(dirname(dest), { recursive: true });
    cpSync(join(c.dir!, c.path), dest);
  }
}
