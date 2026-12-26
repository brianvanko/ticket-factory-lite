// Git operations of the trusted orchestrator. Parts adapted from ticket-factory src/util/git.ts, src/prset/push.ts and
// src/sandbox/capture.ts (MIT). The force-with-lease push of the reference is not here: this file never forces.
import { randomBytes } from 'node:crypto';
import { chmodSync, copyFileSync, lstatSync, mkdirSync, readdirSync, rmSync, type Dirent } from 'node:fs';
import { join } from 'node:path';
import { must, run } from './util/exec.js';
import { redactEmails } from './util/pii.js';

export type GitAuth = NodeJS.ProcessEnv;

/**
 * A credential for every git request to URLs under `urlPrefix`. It travels in the environment of the orchestrator's own git
 * calls, so it is never written to a checkout's config, a remote URL or a command line, and no agent process inherits it.
 */
export function gitAuth(urlPrefix: string, token: string): GitAuth {
  return {
    GIT_CONFIG_COUNT: '1',
    GIT_CONFIG_KEY_0: `http.${urlPrefix}.extraheader`,
    GIT_CONFIG_VALUE_0: `Authorization: Basic ${Buffer.from(`x-access-token:${token}`).toString('base64')}`,
  };
}

/** Git environment that ignores the operator's config and never prompts. */
export function gitEnv(auth: GitAuth = {}, extra: NodeJS.ProcessEnv = {}): NodeJS.ProcessEnv {
  return { PATH: process.env.PATH, HOME: process.env.HOME, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1', GIT_TERMINAL_PROMPT: '0', ...auth, ...extra };
}

const GIT_TIMEOUT_MS = 300_000;
const SAFE = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'core.quotepath=off'];
export const BOT = { name: 'ticket-factory-lite', email: 'factory-bot@example.invalid' };

export async function git(cwd: string, args: string[], env: NodeJS.ProcessEnv = {}, input?: string, timeoutMs = GIT_TIMEOUT_MS): Promise<string> {
  return must('git', args, { cwd, env: gitEnv({}, env), input, timeoutMs });
}

export type RemoteErrorKind = 'authentication' | 'not_found_or_inaccessible' | 'network' | 'unknown';

/** The remote could not be read. This is never the same as "the branch does not exist". */
export class RemoteError extends Error {
  constructor(
    readonly kind: RemoteErrorKind,
    message: string,
  ) {
    super(message);
    this.name = 'RemoteError';
  }
}

export function classifyRemoteFailure(stderr: string, timedOut = false): RemoteErrorKind {
  if (timedOut || /Could not resolve host|Failed to connect|Connection (timed out|refused|reset)|Network is unreachable|Operation timed out|SSL|TLS|unable to access .* (Could not|Failed)|early EOF|RPC failed/i.test(stderr)) return 'network';
  if (/Authentication failed|could not read Username|could not read Password|terminal prompts disabled|HTTP 401|HTTP 403|returned error: 40[13]|Permission denied|Bad credentials|access denied/i.test(stderr)) return 'authentication';
  if (/Repository not found|not found|does not appear to be a git repository|does not exist|No such file or directory/i.test(stderr)) return 'not_found_or_inaccessible';
  return 'unknown';
}

const REMOTE_HELP: Record<RemoteErrorKind, string> = {
  authentication: 'authentication failed: check the GitHub credential and that it covers this repository',
  not_found_or_inaccessible: 'the repository was not found or this credential cannot see it',
  network: 'the remote could not be reached (network error)',
  unknown: 'git could not read the remote',
};

/**
 * The commit each of `names` points at on the remote. A name the remote does not have is simply absent from the map. Any failure
 * to read the remote throws `RemoteError`: an infrastructure fault is never taken as proof that a branch is missing.
 */
export async function remoteBranches(url: string, names: string[], auth: GitAuth = {}): Promise<Map<string, string>> {
  const r = await run('git', ['ls-remote', '--heads', url, ...names.map((n) => `refs/heads/${n}`)], { env: gitEnv(auth), timeoutMs: 60_000 });
  if (r.code !== 0 || r.timedOut) {
    const kind = classifyRemoteFailure(r.stderr, r.timedOut);
    throw new RemoteError(kind, `${REMOTE_HELP[kind]} (${url}): ${r.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300) || `exit ${r.code}`}`);
  }
  const out = new Map<string, string>();
  for (const line of r.stdout.split('\n')) {
    const [sha, ref] = line.trim().split(/\s+/);
    if (sha && ref?.startsWith('refs/heads/')) out.set(ref.slice('refs/heads/'.length), sha);
  }
  return out;
}

export class BranchError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'BranchError';
  }
}

export interface BaseSelection {
  branch: string;
  sha: string;
  reason: 'explicit override' | 'set in the registry' | 'main exists' | 'develop exists (no main)';
}

const BRANCH_NAME = /^(?!-)(?!.*\.\.)(?!.*[\s~^:?*[\\])(?!.*@\{)(?!.*\/\/)[A-Za-z0-9._/-]{1,200}(?<![./])$/;

/**
 * The base branch, decided by the orchestrator and by nothing else:
 *   1. an explicit override, if it is authorized for the repository and exists on the remote;
 *   2. `main`, if it exists;
 *   3. `develop`, if it exists;
 *   4. otherwise an error. Never `master`, never the repository's default branch.
 */
export async function selectBaseBranch(o: { url: string; auth?: GitAuth; override?: string; configured?: string; isAllowed: (branch: string) => boolean }): Promise<BaseSelection> {
  if (o.override !== undefined) {
    const name = o.override.trim();
    if (!BRANCH_NAME.test(name)) throw new BranchError(`"${o.override}" is not a valid branch name`);
    if (!o.isAllowed(name)) throw new BranchError(`base branch "${name}" is not authorized for this repository (see allowedBaseBranches in the registry)`);
    const found = await remoteBranches(o.url, [name], o.auth);
    const sha = found.get(name);
    if (!sha) throw new BranchError(`base branch "${name}" does not exist on the remote`);
    return { branch: name, sha, reason: 'explicit override' };
  }
  if (o.configured !== undefined) {
    const name = o.configured.trim();
    if (!BRANCH_NAME.test(name)) throw new BranchError(`"${o.configured}" (baseBranch in the registry) is not a valid branch name`);
    const sha = (await remoteBranches(o.url, [name], o.auth)).get(name);
    if (!sha) throw new BranchError(`base branch "${name}" (baseBranch in the registry) does not exist on the remote`);
    return { branch: name, sha, reason: 'set in the registry' };
  }
  const found = await remoteBranches(o.url, ['main', 'develop'], o.auth);
  const main = found.get('main');
  if (main) return { branch: 'main', sha: main, reason: 'main exists' };
  const develop = found.get('develop');
  if (develop) return { branch: 'develop', sha: develop, reason: 'develop exists (no main)' };
  throw new BranchError('the remote has neither a main nor a develop branch. The factory does not fall back to master or to the default branch; set baseBranch for the repository in the registry, or pass --base with an authorized branch.');
}

export const newRunId = (): string => randomBytes(3).toString('hex').slice(0, 5);

/** Lower-case letters, digits and dashes, at most `max` characters. Ticket keys keep their case. */
export function slug(text: string, max = 40): string {
  return text.normalize('NFKD').replace(/[^\x20-\x7e]/g, '').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, max).replace(/-+$/, '') || 'task';
}

export const FEATURE_PREFIX = 'factory/';

/** `factory/PROJ-123-a8f21` or `factory/manual-checkout-validation-a8f21`. The run id makes each run's branch its own. */
export function featureBranch(taskId: string, runId: string): string {
  const id = /^[A-Za-z][A-Za-z0-9]*-\d+$/.test(taskId) ? taskId : slug(taskId, 50);
  const name = `${FEATURE_PREFIX}${id}-${slug(runId, 12)}`;
  if (!BRANCH_NAME.test(name)) throw new BranchError(`could not build a safe branch name from "${taskId}"`);
  return name;
}

const NEVER_PUSH = new Set(['main', 'develop', 'master']);

/** The one rule every push passes through: only `factory/*`, and never the base or a long-lived branch. */
export function assertPushable(branch: string, base: string): void {
  if (branch === base || NEVER_PUSH.has(branch)) throw new BranchError(`refusing to push to ${branch}: the factory never pushes to a base branch`);
  if (!branch.startsWith(FEATURE_PREFIX) || !BRANCH_NAME.test(branch)) throw new BranchError(`refusing to push ${branch}: the factory only pushes ${FEATURE_PREFIX}* branches`);
}

/**
 * A bare copy of the base branch at one commit, fetched once per run. It is the only thing fetched from the code host; the
 * agent's workspace and every candidate are cloned from it, and no agent process is given its path as writable.
 */
export async function fetchBase(url: string, branch: string, dest: string, auth: GitAuth = {}): Promise<string> {
  mkdirSync(dest, { recursive: true });
  await git(dest, ['init', '-q', '--bare']);
  const r = await run('git', ['fetch', '-q', '--no-tags', url, `+refs/heads/${branch}:refs/heads/${branch}`], { cwd: dest, env: gitEnv(auth), timeoutMs: 900_000 });
  if (r.code !== 0 || r.timedOut) {
    const kind = classifyRemoteFailure(r.stderr, r.timedOut);
    throw new RemoteError(kind, `${REMOTE_HELP[kind]} while fetching ${branch}: ${r.stderr.trim().slice(-300)}`);
  }
  // The branch may have moved between the first look and the fetch. The fetched commit is the base from here on.
  const sha = (await git(dest, ['rev-parse', `refs/heads/${branch}^{commit}`])).trim();
  await git(dest, ['config', 'uploadpack.allowAnySHA1InWant', 'true']);
  return sha;
}

export async function mergeBase(repo: string, a: string, b: string): Promise<string> {
  return (await git(repo, ['merge-base', a, b])).trim();
}

/** Fresh checkout of `source` at exactly `sha`, optionally on a new local branch. */
export async function cloneAt(source: string, sha: string, dest: string, branch?: string): Promise<void> {
  rmSync(dest, { recursive: true, force: true });
  mkdirSync(dest, { recursive: true });
  await git(dest, ['init', '-q']);
  await git(dest, ['fetch', '-q', '--no-tags', source, sha], {}, undefined, 900_000);
  await git(dest, ['checkout', '-q', ...(branch ? ['-b', branch] : ['--detach']), 'FETCH_HEAD']);
}

/**
 * Deletes every `.git` below the top of the workspace. Where the base commit has a submodule, git runs `status` inside that
 * folder, which obeys the config of a repository found there, so a clean filter the agent wrote would run on the host. No
 * option of the outer git reliably stops this, so the nested repository goes before git looks. Call it before any git
 * command that uses the workspace as its work tree. A folder that cannot be checked fails the run.
 */
function removeNestedGit(workspace: string): void {
  const walk = (dir: Buffer, top: boolean): void => {
    const under = (name: string | Buffer): Buffer => Buffer.concat([dir, Buffer.from('/'), Buffer.from(name)]);
    let entries: Dirent<Buffer>[];
    try {
      // git reaches a path it knows through a folder that may be entered and not listed. Such a folder is opened up first.
      const { mode } = lstatSync(dir);
      if ((mode & 0o700) !== 0o700) chmodSync(dir, mode | 0o700);
      // Names as bytes: a name that is not valid UTF-8 must still be found again.
      // Asked for by name, so that the filesystem decides what counts as `.git` (`.GIT` does on a case-insensitive one).
      if (!top && lstatSync(under('.git'), { throwIfNoEntry: false })) {
        rmSync(under('.git').toString(), { recursive: true, force: true });
        if (lstatSync(under('.git'), { throwIfNoEntry: false })) throw new Error('.git could not be removed');
      }
      entries = readdirSync(dir, { withFileTypes: true, encoding: 'buffer' });
    } catch (err) {
      throw new Error(`cannot check ${dir.toString()} for nested git repositories: ${String(err)}`);
    }
    for (const e of entries) {
      // The workspace's own `.git` is never read and stays.
      if (e.isDirectory() && !(top && e.name.toString().toLowerCase() === '.git')) walk(under(e.name), false);
    }
  };
  walk(Buffer.from(workspace), true);
}

/**
 * The agent's work as a patch against the base commit. The workspace is untrusted, so its own `.git` folder is never read:
 * git runs with the orchestrator's bare base repository as the git directory and the workspace as the work tree, with a
 * throwaway index, no hooks and no configured filters. `exclude` lists paths the factory itself put there (skills).
 */
export async function capturePatch(baseGit: string, workspace: string, baseSha: string, exclude: string[] = []): Promise<string> {
  return captured(baseGit, workspace, baseSha, exclude, ['--no-ext-diff', '--no-textconv', '--binary', '--no-color']);
}

/**
 * The paths that differ from the base commit right now. Called after setup and before the agent starts, so that what setup
 * itself wrote (a lock file the repository does not commit, a virtual environment it does not ignore) is not later taken
 * for the agent's change. A folder that is new as a whole comes back as one entry, not as its thousands of files.
 */
export async function changedPaths(baseGit: string, workspace: string, baseSha: string): Promise<string[]> {
  const index = join(baseGit, `capture-index-${randomBytes(4).toString('hex')}`);
  const env = { GIT_INDEX_FILE: index };
  const base = ['--git-dir', baseGit, '--work-tree', workspace, ...SAFE];
  const list = (out: string): string[] => out.split('\0').filter(Boolean).map((p) => p.replace(/\/$/, ''));
  try {
    removeNestedGit(workspace);
    await git(workspace, [...base, 'read-tree', baseSha], env);
    const untracked = list(await git(workspace, [...base, 'ls-files', '--others', '--exclude-standard', '--directory', '--no-empty-directory', '-z'], env));
    const modified = list(await git(workspace, [...base, 'diff', '--name-only', '--no-renames', '--no-ext-diff', '-z'], env));
    return [...new Set([...untracked, ...modified])].sort();
  } finally {
    rmSync(index, { force: true });
  }
}

/** Files that exist in the work tree and not in the base commit, as paths. Judged with the trusted git directory. */
export async function addedFiles(baseGit: string, workspace: string, baseSha: string, exclude: string[] = []): Promise<string[]> {
  const parts = (await captured(baseGit, workspace, baseSha, exclude, ['--name-status', '--no-renames', '-z'])).split('\0').filter(Boolean);
  const out: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) if (parts[i] === 'A') out.push(parts[i + 1]!);
  return out;
}

async function captured(baseGit: string, workspace: string, baseSha: string, exclude: string[], diffArgs: string[]): Promise<string> {
  const index = join(baseGit, `capture-index-${randomBytes(4).toString('hex')}`);
  const env = { GIT_INDEX_FILE: index };
  const base = ['--git-dir', baseGit, '--work-tree', workspace, ...SAFE];
  try {
    removeNestedGit(workspace);
    await git(workspace, [...base, 'read-tree', baseSha], env);
    // A path the repository's own .gitignore covers is never added, and git refuses a pathspec that names one, so those
    // are dropped from the exclusions. `literal` so that a glob character in a name excludes that path and nothing else.
    const ignored = new Set<string>();
    if (exclude.length > 0) {
      const r = await run('git', [...base, 'check-ignore', '-z', '--stdin'], { cwd: workspace, env: gitEnv({}, env), input: exclude.join('\0') + '\0' });
      // Exit 1 means "none of them is ignored". Anything else that is not 0 is a real failure.
      if (r.code !== 0 && r.code !== 1) throw new Error(`git check-ignore failed: ${r.stderr.trim().slice(0, 300)}`);
      for (const p of r.stdout.split('\0').filter(Boolean)) ignored.add(p);
    }
    const pathspec = ['--', '.', ...exclude.filter((p) => !ignored.has(p)).map((p) => `:(exclude,literal)${p}`)];
    await git(workspace, [...base, 'add', '-A', ...pathspec], env);
    return await git(workspace, [...base, 'diff', '--cached', ...diffArgs, baseSha], env);
  } finally {
    rmSync(index, { force: true });
  }
}

export async function applyPatch(repo: string, patch: string): Promise<{ ok: boolean; error: string }> {
  const r = await run('git', [...SAFE, 'apply', '--index', '--whitespace=nowarn'], { cwd: repo, env: gitEnv(), input: patch });
  return { ok: r.code === 0, error: r.stderr.trim() };
}

/** The candidate: the base commit plus the validated patch, committed by the factory's bot identity. Returns the commit. */
export async function buildCandidate(o: { baseGit: string; baseSha: string; patch: string; dest: string; branch: string; message: string }): Promise<string> {
  await cloneAt(o.baseGit, o.baseSha, o.dest, o.branch);
  const applied = await applyPatch(o.dest, o.patch);
  if (!applied.ok) throw new Error(`the validated patch does not apply to ${o.baseSha.slice(0, 8)}: ${applied.error.slice(0, 500)}`);
  const env = { GIT_AUTHOR_NAME: BOT.name, GIT_AUTHOR_EMAIL: BOT.email, GIT_COMMITTER_NAME: BOT.name, GIT_COMMITTER_EMAIL: BOT.email };
  await git(o.dest, [...SAFE, 'commit', '-q', '--no-verify', '-m', redactEmails(o.message)], env);
  return (await git(o.dest, ['rev-parse', 'HEAD'])).trim();
}

/**
 * Makes the candidate's tree a child of `parent` (a commit that is already on the factory's branch), so that publishing it
 * is an ordinary fast-forward. Returns null when the tree is the parent's: there is nothing new to publish.
 */
export async function commitOnto(o: { repoDir: string; parentFrom: string; parent: string; message: string }): Promise<string | null> {
  await git(o.repoDir, ['fetch', '-q', '--no-tags', o.parentFrom, o.parent]);
  const tree = (await git(o.repoDir, ['rev-parse', 'HEAD^{tree}'])).trim();
  if (tree === (await git(o.repoDir, ['rev-parse', `${o.parent}^{tree}`])).trim()) return null;
  const env = { GIT_AUTHOR_NAME: BOT.name, GIT_AUTHOR_EMAIL: BOT.email, GIT_COMMITTER_NAME: BOT.name, GIT_COMMITTER_EMAIL: BOT.email };
  const sha = (await git(o.repoDir, [...SAFE, 'commit-tree', tree, '-p', o.parent, '-m', redactEmails(o.message)], env)).trim();
  await git(o.repoDir, [...SAFE, 'reset', '-q', '--hard', sha]);
  return sha;
}

/** Adds commits to a branch the factory made. No force: if anyone else has pushed to it, nothing happens. */
export async function pushFollowUp(o: { repoDir: string; url: string; auth?: GitAuth; branch: string; base: string; expected: string; sha: string }): Promise<void> {
  assertPushable(o.branch, o.base);
  const now = (await remoteBranches(o.url, [o.branch], o.auth)).get(o.branch);
  if (now !== o.expected) throw new BranchError(`${o.branch} is not where the factory left it (${now ? 'someone else pushed to it' : 'it was deleted'}); nothing was pushed`);
  const r = await run('git', [...SAFE, 'push', '-q', o.url, `${o.sha}:refs/heads/${o.branch}`], { cwd: o.repoDir, env: gitEnv(o.auth), timeoutMs: GIT_TIMEOUT_MS });
  if (r.code !== 0 || r.timedOut) {
    if (/\[rejected\]|non-fast-forward|fetch first/i.test(r.stderr)) throw new BranchError(`${o.branch} moved during the push; nothing was overwritten`);
    const kind = classifyRemoteFailure(r.stderr, r.timedOut);
    throw new RemoteError(kind, `${REMOTE_HELP[kind]} while pushing ${o.branch}: ${r.stderr.trim().slice(-300)}`);
  }
}

/**
 * Publishes the verified commit as a new branch. It refuses a base branch, refuses a branch that already exists, and pushes
 * without any force option, so git itself rejects a push that would move someone else's branch.
 */
export async function pushNewBranch(o: { repoDir: string; url: string; auth?: GitAuth; branch: string; base: string; sha: string }): Promise<void> {
  assertPushable(o.branch, o.base);
  const existing = await remoteBranches(o.url, [o.branch], o.auth);
  if (existing.has(o.branch)) throw new BranchError(`${o.branch} already exists on the remote; the factory never reuses or overwrites a branch`);
  const r = await run('git', [...SAFE, 'push', '-q', o.url, `${o.sha}:refs/heads/${o.branch}`], { cwd: o.repoDir, env: gitEnv(o.auth), timeoutMs: GIT_TIMEOUT_MS });
  if (r.code !== 0 || r.timedOut) {
    if (/\[rejected\]|non-fast-forward|already exists/i.test(r.stderr)) throw new BranchError(`${o.branch} was created by someone else during the push; nothing was overwritten`);
    const kind = classifyRemoteFailure(r.stderr, r.timedOut);
    throw new RemoteError(kind, `${REMOTE_HELP[kind]} while pushing ${o.branch}: ${r.stderr.trim().slice(-300)}`);
  }
}

export async function changedFiles(repo: string, base: string, head: string): Promise<{ status: string; path: string }[]> {
  const out = await git(repo, ['diff', '--name-status', '--no-renames', base, head]);
  return out.split('\n').filter(Boolean).map((line) => {
    const [status = '', path = ''] = line.split('\t');
    return { status, path };
  });
}

/**
 * Publishes evidence pictures as their own branch with one parentless commit, and returns that commit. The pull request's
 * branch is not touched, so its head stays exactly the commit that was verified. The branch name must pass the same push
 * rule as every other branch the factory creates.
 */
export async function pushEvidence(o: { files: { from: string; name: string }[]; workDir: string; url: string; auth?: GitAuth; branch: string; base: string; message: string }): Promise<string> {
  assertPushable(o.branch, o.base);
  rmSync(o.workDir, { recursive: true, force: true });
  mkdirSync(o.workDir, { recursive: true });
  await git(o.workDir, ['init', '-q']);
  for (const f of o.files) {
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(f.name)) throw new Error(`not a safe evidence file name: ${f.name}`);
    copyFileSync(f.from, join(o.workDir, f.name));
  }
  const env = { GIT_AUTHOR_NAME: BOT.name, GIT_AUTHOR_EMAIL: BOT.email, GIT_COMMITTER_NAME: BOT.name, GIT_COMMITTER_EMAIL: BOT.email };
  await git(o.workDir, [...SAFE, 'add', '-A'], env);
  await git(o.workDir, [...SAFE, 'commit', '-q', '--no-verify', '-m', redactEmails(o.message)], env);
  const sha = (await git(o.workDir, ['rev-parse', 'HEAD'])).trim();
  await pushNewBranch({ repoDir: o.workDir, url: o.url, auth: o.auth, branch: o.branch, base: o.base, sha });
  return sha;
}
