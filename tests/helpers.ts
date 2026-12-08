import { execFileSync } from 'node:child_process';
import { cpSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import type { AgentRunner, ClaudeRequest, ClaudeResult } from '../src/claude.js';
import { loadConfig, type FactoryConfig } from '../src/config.js';
import type { CodeHost, PullRequest } from '../src/github.js';
import type { Review } from '../src/verification/reviewer.js';

export const REPO_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
const temps: string[] = [];

export function tempDir(prefix = 'tfl-test-'): string {
  const d = realpathSync(mkdtempSync(join(tmpdir(), prefix)));
  temps.push(d);
  return d;
}
export function cleanupTemps(): void {
  for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
}

const GIT_ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.invalid', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.invalid', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
export const sh = (cwd: string, cmd: string, args: string[]): string => execFileSync(cmd, args, { cwd, env: GIT_ENV, encoding: 'utf8' }).trim();

/** A disposable bare repository standing in for the code host, with the given branches all at one commit. */
export function makeRemote(branches: string[], files: Record<string, string> = { 'app.txt': 'broken\n', 'README.md': '# demo\n' }): { url: string; sha: string; branchSha: (b: string) => string | null; branches: () => string[] } {
  const dir = tempDir();
  const work = join(dir, 'work');
  mkdirSync(work);
  sh(work, 'git', ['init', '-q', '-b', branches[0] ?? 'trunk']);
  for (const [name, text] of Object.entries(files)) {
    mkdirSync(dirname(join(work, name)), { recursive: true });
    writeFileSync(join(work, name), text);
  }
  sh(work, 'git', ['add', '-A']);
  sh(work, 'git', ['commit', '-q', '-m', 'init']);
  for (const b of branches.slice(1)) sh(work, 'git', ['branch', b]);
  const url = join(dir, 'remote.git');
  sh(dir, 'git', ['clone', '-q', '--bare', work, url]);
  const branchSha = (b: string): string | null => {
    try {
      return sh(url, 'git', ['rev-parse', '--verify', '-q', `refs/heads/${b}`]);
    } catch {
      return null;
    }
  };
  return { url, sha: sh(work, 'git', ['rev-parse', 'HEAD']), branchSha, branches: () => sh(url, 'git', ['for-each-ref', '--format=%(refname:short)', 'refs/heads']).split('\n').filter(Boolean) };
}

/** Adds a commit to a branch of the remote, as another developer would. */
export function advance(url: string, branch: string): string {
  const d = tempDir();
  sh(d, 'git', ['clone', '-q', '--branch', branch, url, 'c']);
  writeFileSync(join(d, 'c', `other-${Date.now()}.txt`), 'x\n');
  sh(join(d, 'c'), 'git', ['add', '-A']);
  sh(join(d, 'c'), 'git', ['commit', '-q', '-m', 'someone else']);
  sh(join(d, 'c'), 'git', ['push', '-q', 'origin', branch]);
  return sh(join(d, 'c'), 'git', ['rev-parse', 'HEAD']);
}

export const DEFAULT_PROFILE = 'verification:\n  - grep -q fixed app.txt\n';

/** A factory root (registry, profile, agent briefs) that authorizes one disposable repository. */
export function makeFactory(remoteUrl: string, o: { profile?: string; registryExtra?: string; repoExtra?: string } = {}): FactoryConfig {
  const root = tempDir('tfl-root-');
  mkdirSync(join(root, 'profiles'));
  cpSync(join(REPO_ROOT, 'agents'), join(root, 'agents'), { recursive: true });
  writeFileSync(join(root, 'profiles', 'p.yaml'), o.profile ?? DEFAULT_PROFILE);
  writeFileSync(
    join(root, 'repositories.yaml'),
    `organization: acme\n${o.registryExtra ?? 'limits: { baseline: false }\n'}\nrepositories:\n  app:\n    repository: acme/app\n    url: ${remoteUrl}\n    jiraProjects: [APP]\n    profile: p\n${o.repoExtra ?? ''}`,
  );
  return loadConfig(join(root, 'repositories.yaml'));
}

export const APPROVE = (ids: string[]): Review => ({ verdict: 'approve', summary: 'Fine.', reliedOn: ids, findings: [], criteria: [] });

const ok = (extra: Partial<ClaudeResult>): ClaudeResult => ({ ok: true, exitCode: 0, timedOut: false, aborted: false, costUsd: 0.5, turns: 2, durationMs: 5, subtype: 'success', resultText: 'done', permissionDenials: 0, ...extra });

/** A scripted agent. `code` is called once per coder run with the round number; `review` once per reviewer run. */
export class FakeAgent implements AgentRunner {
  coderRuns: ClaudeRequest[] = [];
  reviewRuns: ClaudeRequest[] = [];
  constructor(
    private readonly code: (cwd: string, round: number, req: ClaudeRequest) => void | Partial<ClaudeResult> | Promise<void | Partial<ClaudeResult>>,
    private readonly review: (n: number, req: ClaudeRequest) => unknown = (_n, req) => APPROVE([...req.prompt.matchAll(/^\| (\S+:\d+) \|.*\| passed \|/gm)].map((m) => m[1]!).slice(-1)),
    /** The planner's answer, and what the acceptance author does in its own copy of the repository. */
    private readonly extra: { plan?: (req: ClaudeRequest) => unknown; author?: (cwd: string, req: ClaudeRequest) => void | Partial<ClaudeResult> } = {},
  ) {}
  planRuns: ClaudeRequest[] = [];
  authorRuns: ClaudeRequest[] = [];

  async run(req: ClaudeRequest): Promise<ClaudeResult> {
    if (req.prompt.startsWith('# Role: planner')) {
      this.planRuns.push(req);
      const out = this.extra.plan ? this.extra.plan(req) : { summary: 'Make the change the task asks for.', steps: ['Change the file', 'Run the checks'] };
      return ok({ structured: out, resultText: JSON.stringify(out), costUsd: 0 });
    }
    if (req.prompt.includes('# Role: acceptance author')) {
      this.authorRuns.push(req);
      return ok({ costUsd: 0, ...(this.extra.author?.(req.cwd, req) ?? {}) });
    }
    if (req.jsonSchema) {
      this.reviewRuns.push(req);
      const out = this.review(this.reviewRuns.length - 1, req);
      return ok({ structured: out, resultText: JSON.stringify(out) });
    }
    this.coderRuns.push(req);
    const round = Number(/## Repair attempt (\d+)/.exec(req.prompt)?.[1] ?? 0);
    return ok((await this.code(req.cwd, round, req)) ?? {});
  }
}

export class FakeHost implements CodeHost {
  opened: { slug: string; branch: string; base: string; title: string; body: string }[] = [];
  existing: PullRequest[] = [];
  async openPrsWithPrefix(_slug: string, prefix: string): Promise<PullRequest[]> {
    return this.existing.filter((p) => p.branch.startsWith(prefix));
  }
  async openDraftPr(o: { slug: string; branch: string; base: string; title: string; body: string }): Promise<PullRequest> {
    this.opened.push(o);
    return { number: this.opened.length, url: `https://example.invalid/${o.slug}/pull/${this.opened.length}`, branch: o.branch, base: o.base, draft: true, headSha: '' };
  }
}

/** A fetch that answers from a table of `METHOD path-prefix` to response. Records what was asked. */
export function fakeFetch(routes: Record<string, { status?: number; body?: unknown } | ((url: string, init: RequestInit) => { status?: number; body?: unknown })>): { fetch: typeof fetch; calls: { method: string; url: string; body?: string; headers: Record<string, string> }[] } {
  const calls: { method: string; url: string; body?: string; headers: Record<string, string> }[] = [];
  const impl = async (input: string | URL | Request, init: RequestInit = {}): Promise<Response> => {
    const url = String(input);
    const method = init.method ?? 'GET';
    calls.push({ method, url, body: init.body as string | undefined, headers: (init.headers ?? {}) as Record<string, string> });
    const path = new URL(url).pathname + new URL(url).search;
    const key = Object.keys(routes).sort((a, b) => b.length - a.length).find((k) => `${method} ${path}`.startsWith(k));
    if (!key) return new Response(JSON.stringify({ message: 'no such route' }), { status: 404 });
    const r = routes[key]!;
    const out = typeof r === 'function' ? r(url, init) : r;
    return new Response(out.body === undefined ? '' : JSON.stringify(out.body), { status: out.status ?? 200 });
  };
  return { fetch: impl as typeof fetch, calls };
}
