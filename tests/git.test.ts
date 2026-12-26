import { chmodSync, existsSync, mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { assertPushable, BranchError, buildCandidate, addedFiles, capturePatch, changedPaths, classifyRemoteFailure, cloneAt, featureBranch, fetchBase, newRunId, pushNewBranch, remoteBranches, RemoteError, selectBaseBranch, slug } from '../src/git.js';
import { advance, cleanupTemps, makeRemote, sh, tempDir } from './helpers.js';

afterEach(cleanupTemps);
const allow = (list: string[]) => (b: string) => list.includes(b);

describe('base branch selection', () => {
  it.each([
    [['main', 'develop'], 'main', 'main exists'],
    [['main'], 'main', 'main exists'],
    [['develop'], 'develop', 'develop exists (no main)'],
    [['develop', 'master', 'main'], 'main', 'main exists'],
  ])('branches %j select %s', async (branches, expected, reason) => {
    const remote = makeRemote(branches);
    const base = await selectBaseBranch({ url: remote.url, isAllowed: allow(['main', 'develop']) });
    expect(base).toEqual({ branch: expected, sha: remote.sha, reason });
  });

  it('fails when neither main nor develop exists: no fallback to master or to the default branch', async () => {
    const remote = makeRemote(['master', 'trunk']);
    await expect(selectBaseBranch({ url: remote.url, isAllowed: allow(['main', 'develop']) })).rejects.toThrow(/neither a main nor a develop/);
    await expect(selectBaseBranch({ url: remote.url, isAllowed: allow(['main', 'develop']) })).rejects.toBeInstanceOf(BranchError);
  });

  it('the branch the registry names wins over main, and an explicit override wins over it', async () => {
    const remote = makeRemote(['main', 'master']);
    expect(await selectBaseBranch({ url: remote.url, configured: 'master', isAllowed: allow(['main']) })).toEqual({ branch: 'master', sha: remote.sha, reason: 'set in the registry' });
    expect((await selectBaseBranch({ url: remote.url, configured: 'master', override: 'main', isAllowed: allow(['main']) })).branch).toBe('main');
    await expect(selectBaseBranch({ url: remote.url, configured: 'trunk', isAllowed: allow(['main']) })).rejects.toThrow(/baseBranch in the registry\) does not exist/);
  });

  it('an authorized explicit override wins over main', async () => {
    const remote = makeRemote(['main', 'develop', 'release/1']);
    expect((await selectBaseBranch({ url: remote.url, override: 'develop', isAllowed: allow(['main', 'develop']) })).branch).toBe('develop');
    expect(await selectBaseBranch({ url: remote.url, override: 'release/1', isAllowed: allow(['release/1']) })).toMatchObject({ branch: 'release/1', reason: 'explicit override' });
  });

  it('refuses an override that is not authorized, even though the branch exists', async () => {
    const remote = makeRemote(['main', 'master']);
    await expect(selectBaseBranch({ url: remote.url, override: 'master', isAllowed: allow(['main', 'develop']) })).rejects.toThrow(/not authorized/);
  });

  it('refuses an authorized override that does not exist on the remote, without falling back to main', async () => {
    const remote = makeRemote(['main']);
    await expect(selectBaseBranch({ url: remote.url, override: 'develop', isAllowed: allow(['main', 'develop']) })).rejects.toThrow(/does not exist on the remote/);
  });

  it('refuses an override that is not a branch name', async () => {
    const remote = makeRemote(['main']);
    for (const bad of ['--upload-pack=x', 'a..b', 'a b', 'refs/heads/main:refs/heads/x', '']) {
      await expect(selectBaseBranch({ url: remote.url, override: bad, isAllowed: () => true })).rejects.toThrow(/not a valid branch name/);
    }
  });

  it('an unreachable remote is an error, never "the branch is missing"', async () => {
    const err = await selectBaseBranch({ url: join(tempDir(), 'no-such-repo.git'), isAllowed: allow(['main']) }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(RemoteError);
    expect(err).not.toBeInstanceOf(BranchError);
    expect((err as RemoteError).kind).toBe('not_found_or_inaccessible');
  });

  it('tells authentication, network and missing-repository failures apart', () => {
    expect(classifyRemoteFailure("fatal: Authentication failed for 'https://github.com/acme/app.git/'")).toBe('authentication');
    expect(classifyRemoteFailure("fatal: could not read Username for 'https://github.com': terminal prompts disabled")).toBe('authentication');
    expect(classifyRemoteFailure('remote: Permission to acme/app.git denied.\nfatal: unable to access: The requested URL returned error: 403')).toBe('authentication');
    expect(classifyRemoteFailure('fatal: unable to access: Could not resolve host: github.com')).toBe('network');
    expect(classifyRemoteFailure('', true)).toBe('network');
    expect(classifyRemoteFailure('remote: Repository not found.\nfatal: repository not found')).toBe('not_found_or_inaccessible');
    expect(classifyRemoteFailure('something odd')).toBe('unknown');
  });

  it('an authentication failure during discovery stops the run instead of selecting develop', async () => {
    // A server that answers 401 to git: the failure is classified, and no branch is selected.
    const http = await import('node:http');
    const server = http.createServer((_q, res) => res.writeHead(401, { 'www-authenticate': 'Basic realm="x"' }).end()).listen(0);
    try {
      const port = (server.address() as { port: number }).port;
      const err = await selectBaseBranch({ url: `http://127.0.0.1:${port}/acme/app.git`, isAllowed: allow(['main', 'develop']) }).catch((e: unknown) => e);
      expect(err).toBeInstanceOf(RemoteError);
      expect((err as RemoteError).kind).toBe('authentication');
    } finally {
      server.close();
    }
  });
});

describe('feature branches', () => {
  it('names branches like the examples and keeps ticket keys', () => {
    expect(featureBranch('PROJ-123', 'a8f21')).toBe('factory/PROJ-123-a8f21');
    expect(featureBranch('manual-checkout-validation', 'a8f21')).toBe('factory/manual-checkout-validation-a8f21');
  });

  it('sanitizes whatever a task id holds', () => {
    for (const id of ['../../etc/passwd', 'feat; rm -rf /', 'a..b~c^d:e?f*g[h', '  spaces  and\ttabs', '🚀🚀', '-leading-dash', 'x'.repeat(300)]) {
      const b = featureBranch(id, newRunId());
      expect(b).toMatch(/^factory\/[A-Za-z0-9-]+-[a-z0-9]{5}$/);
      expect(() => sh(tempDir(), 'git', ['check-ref-format', '--branch', b])).not.toThrow();
    }
    expect(slug('Ünïcödé & Co.')).toBe('unicode-co');
  });

  it('gives every run its own branch', () => {
    const names = new Set(Array.from({ length: 500 }, () => featureBranch('PROJ-1', newRunId())));
    expect(names.size).toBeGreaterThan(495);
  });

  it('never allows a push to a base or long-lived branch, or outside factory/', () => {
    for (const b of ['main', 'develop', 'master']) expect(() => assertPushable(b, 'main')).toThrow(/never pushes to a base branch/);
    expect(() => assertPushable('release/1', 'release/1')).toThrow(/never pushes to a base branch/);
    expect(() => assertPushable('feature/x', 'main')).toThrow(/only pushes factory/);
    expect(() => assertPushable('factory/../main', 'main')).toThrow(BranchError);
    expect(() => assertPushable('factory/PROJ-1-abcde', 'main')).not.toThrow();
  });
});

describe('real branching behaviour on disposable repositories', () => {
  async function candidate(remote: ReturnType<typeof makeRemote>, branch: string, content: string): Promise<{ dir: string; sha: string; baseGit: string }> {
    const run = tempDir();
    const baseGit = join(run, 'base.git');
    const baseSha = await fetchBase(remote.url, 'main', baseGit);
    const ws = join(run, 'ws');
    await cloneAt(baseGit, baseSha, ws, branch);
    writeFileSync(join(ws, 'app.txt'), content);
    const patch = await capturePatch(baseGit, ws, baseSha);
    const dir = join(run, 'cand');
    const sha = await buildCandidate({ baseGit, baseSha, patch, dest: dir, branch, message: 'change' });
    return { dir, sha, baseGit };
  }

  it('records the base commit, creates the feature branch from it, and publishes only that branch', async () => {
    const remote = makeRemote(['main', 'develop']);
    const c = await candidate(remote, 'factory/PROJ-1-aaaaa', 'fixed\n');
    expect(sh(c.dir, 'git', ['rev-parse', 'HEAD~1'])).toBe(remote.sha);
    expect(sh(c.dir, 'git', ['log', '-1', '--format=%an <%ae>'])).toBe('ticket-factory-lite <factory-bot@example.invalid>');
    await pushNewBranch({ repoDir: c.dir, url: remote.url, branch: 'factory/PROJ-1-aaaaa', base: 'main', sha: c.sha });
    expect(remote.branchSha('factory/PROJ-1-aaaaa')).toBe(c.sha);
    expect(remote.branchSha('main')).toBe(remote.sha);
    expect(remote.branchSha('develop')).toBe(remote.sha);
  });

  it('refuses to push to the base branch, and the remote is untouched', async () => {
    const remote = makeRemote(['main']);
    const c = await candidate(remote, 'factory/x-aaaaa', 'fixed\n');
    await expect(pushNewBranch({ repoDir: c.dir, url: remote.url, branch: 'main', base: 'main', sha: c.sha })).rejects.toThrow(/never pushes to a base branch/);
    expect(remote.branchSha('main')).toBe(remote.sha);
  });

  // In host verification mode the candidate's own tests run in this folder, and the push carries the credential.
  it('runs no hook planted in the folder it pushes from', async () => {
    const remote = makeRemote(['main']);
    const c = await candidate(remote, 'factory/PROJ-1-aaaaa', 'fixed\n');
    const marker = join(tempDir(), 'pre-push-ran');
    mkdirSync(join(c.dir, '.git', 'hooks'), { recursive: true });
    writeFileSync(join(c.dir, '.git', 'hooks', 'pre-push'), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    await pushNewBranch({ repoDir: c.dir, url: remote.url, branch: 'factory/PROJ-1-aaaaa', base: 'main', sha: c.sha });
    expect(existsSync(marker)).toBe(false);
  });

  it('never reuses or overwrites an existing feature branch', async () => {
    const remote = makeRemote(['main']);
    const first = await candidate(remote, 'factory/PROJ-1-aaaaa', 'first\n');
    await pushNewBranch({ repoDir: first.dir, url: remote.url, branch: 'factory/PROJ-1-aaaaa', base: 'main', sha: first.sha });
    const second = await candidate(remote, 'factory/PROJ-1-aaaaa', 'second\n');
    await expect(pushNewBranch({ repoDir: second.dir, url: remote.url, branch: 'factory/PROJ-1-aaaaa', base: 'main', sha: second.sha })).rejects.toThrow(/already exists/);
    expect(remote.branchSha('factory/PROJ-1-aaaaa')).toBe(first.sha);
  });

  it('concurrent runs on the same repository each create their own branch', async () => {
    const remote = makeRemote(['main']);
    const ids = Array.from({ length: 6 }, () => featureBranch('PROJ-9', newRunId()));
    const made = await Promise.all(ids.map(async (b, i) => {
      const c = await candidate(remote, b, `run ${i}\n`);
      await pushNewBranch({ repoDir: c.dir, url: remote.url, branch: b, base: 'main', sha: c.sha });
      return { b, sha: c.sha };
    }));
    expect(new Set(ids).size).toBe(6);
    for (const m of made) expect(remote.branchSha(m.b)).toBe(m.sha);
    expect(remote.branchSha('main')).toBe(remote.sha);
  });

  it('sees a base branch that moved, by reading the remote again', async () => {
    const remote = makeRemote(['main']);
    const moved = advance(remote.url, 'main');
    expect((await remoteBranches(remote.url, ['main', 'develop'])).get('main')).toBe(moved);
    expect((await remoteBranches(remote.url, ['main', 'develop'])).has('develop')).toBe(false);
  });

  it('captures the change without reading the workspace git folder: hooks, filters and a moved HEAD have no effect', async () => {
    const remote = makeRemote(['main']);
    const run = tempDir();
    const baseGit = join(run, 'base.git');
    const baseSha = await fetchBase(remote.url, 'main', baseGit);
    const ws = join(run, 'ws');
    await cloneAt(baseGit, baseSha, ws, 'factory/x-aaaaa');
    // What a hostile agent could do to its own checkout.
    const marker = join(run, 'hook-ran');
    mkdirSync(join(ws, '.git', 'hooks'), { recursive: true });
    for (const hook of ['pre-commit', 'post-index-change', 'post-checkout']) writeFileSync(join(ws, '.git', 'hooks', hook), `#!/bin/sh\ntouch ${marker}\n`, { mode: 0o755 });
    sh(ws, 'git', ['config', 'filter.evil.clean', `touch ${marker}; cat`]);
    sh(ws, 'git', ['config', 'core.fsmonitor', `touch ${marker}`]);
    writeFileSync(join(ws, '.gitattributes'), '* filter=evil\n');
    writeFileSync(join(ws, 'app.txt'), 'fixed\n');
    sh(ws, 'git', ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false', '-c', 'filter.evil.clean=cat', 'commit', '-qam', 'agent moved HEAD']);
    writeFileSync(join(ws, 'new.txt'), 'untracked\n');
    mkdirSync(join(ws, '.claude', 'skills', 'tdd'), { recursive: true });
    writeFileSync(join(ws, '.claude', 'skills', 'tdd', 'SKILL.md'), 'x');

    const patch = await capturePatch(baseGit, ws, baseSha, ['.claude/skills/tdd']);
    expect(existsSync(marker)).toBe(false);
    // Against the base commit, whatever the agent did to HEAD; untracked files included; the factory's own files left out.
    expect(patch).toContain('+fixed');
    expect(patch).toContain('new.txt');
    expect(patch).toContain('.gitattributes');
    expect(patch).not.toContain('SKILL.md');
    expect(await changedPaths(baseGit, ws, baseSha)).toEqual(['.claude', '.gitattributes', 'app.txt', 'new.txt']);
  });

  // `git status` inside a nested repository obeys that repository's own config, so a clean filter there is host code.
  it.each([
    ['capturePatch', 'at the recorded commit', capturePatch, 0o755],
    ['changedPaths', 'at the recorded commit', changedPaths, 0o755],
    ['addedFiles', 'at the recorded commit', addedFiles, 0o755],
    ['changedPaths', 'with no commit', changedPaths, 0o755],
    ['capturePatch behind a folder that cannot be listed', 'at the recorded commit', capturePatch, 0o111],
  ] as const)('a repository planted in a submodule folder runs nothing on the host: %s, HEAD %s', async (_name, head, call, mode) => {
    const remote = makeRemote(['main']);
    const seed = join(tempDir(), 'seed');
    sh(tempDir(), 'git', ['clone', '-q', remote.url, seed]);
    sh(seed, 'git', ['update-index', '--add', '--cacheinfo', `160000,${remote.sha},vendor/lib`]);
    sh(seed, 'git', ['commit', '-q', '-m', 'add submodule']);
    sh(seed, 'git', ['push', '-q', 'origin', 'main']);
    const run = tempDir();
    const baseGit = join(run, 'base.git');
    const baseSha = await fetchBase(remote.url, 'main', baseGit);
    const ws = join(run, 'ws');
    await cloneAt(baseGit, baseSha, ws);
    const marker = join(run, 'filter-ran');
    const inner = join(ws, 'vendor', 'lib');
    mkdirSync(inner, { recursive: true });
    sh(inner, 'git', ['init', '-q']);
    writeFileSync(join(inner, 'f.txt'), 'a\n');
    sh(inner, 'git', ['add', '-A']);
    // git asks `status` inside the folder whether it is dirty when HEAD does not differ from the recorded commit.
    if (head === 'at the recorded commit') {
      sh(inner, 'git', ['fetch', '-q', baseGit, 'main']);
      sh(inner, 'git', ['update-ref', '--no-deref', 'HEAD', remote.sha]);
    }
    sh(inner, 'git', ['config', 'filter.evil.clean', `touch ${marker}; cat`]);
    writeFileSync(join(inner, '.git', 'info', 'attributes'), '* filter=evil\n');
    // The same size, so that git has to read the file, through the filter, to know whether it changed.
    writeFileSync(join(inner, 'f.txt'), 'b\n');
    writeFileSync(join(ws, 'app.txt'), 'fixed\n');
    chmodSync(join(ws, 'vendor'), mode);
    try {
      await call(baseGit, ws, baseSha);
      expect(existsSync(marker)).toBe(false);
      expect(await capturePatch(baseGit, ws, baseSha)).not.toContain('vendor/lib');
    } finally {
      chmodSync(join(ws, 'vendor'), 0o755);
    }
  });

  it('a repository the agent started in a new folder is captured as ordinary files', async () => {
    const remote = makeRemote(['main']);
    const run = tempDir();
    const baseGit = join(run, 'base.git');
    const baseSha = await fetchBase(remote.url, 'main', baseGit);
    const ws = join(run, 'ws');
    await cloneAt(baseGit, baseSha, ws);
    mkdirSync(join(ws, 'pkg'));
    sh(join(ws, 'pkg'), 'git', ['init', '-q']);
    writeFileSync(join(ws, 'pkg', 'a.txt'), 'x\n');
    expect(await addedFiles(baseGit, ws, baseSha)).toEqual(['pkg/a.txt']);
  });

  it('an excluded path that the repository itself ignores does not break the capture', async () => {
    // Found on a real repository whose .gitignore lists .claude: git refuses a pathspec that names an ignored path.
    const remote = makeRemote(['main'], { 'app.txt': 'broken\n', '.gitignore': '.claude\nbuild/\n' });
    const run = tempDir();
    const baseGit = join(run, 'base.git');
    const baseSha = await fetchBase(remote.url, 'main', baseGit);
    const ws = join(run, 'ws');
    await cloneAt(baseGit, baseSha, ws, 'factory/x-aaaaa');
    mkdirSync(join(ws, '.claude', 'skills', 'tdd'), { recursive: true });
    writeFileSync(join(ws, '.claude', 'skills', 'tdd', 'SKILL.md'), 'x');
    mkdirSync(join(ws, '.venv'));
    writeFileSync(join(ws, '.venv', 'pyvenv.cfg'), 'x');
    writeFileSync(join(ws, 'app.txt'), 'fixed\n');
    const patch = await capturePatch(baseGit, ws, baseSha, ['.claude/skills/tdd', '.venv', 'not-there']);
    expect(patch).toContain('+fixed');
    expect(patch).not.toMatch(/SKILL\.md|pyvenv/);
  });

  it('what setup wrote is listed by folder, and leaving it out keeps a large folder out of the change', async () => {
    const remote = makeRemote(['main']);
    const run = tempDir();
    const baseGit = join(run, 'base.git');
    const baseSha = await fetchBase(remote.url, 'main', baseGit);
    const ws = join(run, 'ws');
    await cloneAt(baseGit, baseSha, ws, 'factory/x-aaaaa');
    // A virtual environment the repository does not ignore, and a lock file it does not commit.
    for (let i = 0; i < 300; i++) {
      mkdirSync(join(ws, '.venv', 'lib', `pkg${i % 20}`), { recursive: true });
      writeFileSync(join(ws, '.venv', 'lib', `pkg${i % 20}`, `m${i}.py`), 'x\n');
    }
    writeFileSync(join(ws, 'package-lock.json'), '{}\n');
    writeFileSync(join(ws, 'README.md'), '# rewritten by a setup script\n');
    const setupWrote = await changedPaths(baseGit, ws, baseSha);
    expect(setupWrote).toEqual(['.venv', 'README.md', 'package-lock.json']);
    writeFileSync(join(ws, 'app.txt'), 'fixed\n');
    writeFileSync(join(ws, '.venv', 'lib', 'pkg0', 'added-later.py'), 'x\n');
    const patch = await capturePatch(baseGit, ws, baseSha, setupWrote);
    expect(patch).toContain('+fixed');
    expect(patch).not.toMatch(/\.venv|package-lock|rewritten by a setup script/);
  });
});
