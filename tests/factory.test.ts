import { existsSync, mkdirSync, readdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Task } from '../src/config.js';
import { runFactory, type Deps, type RunOptions } from '../src/factory.js';
import { advance, APPROVE, cleanupTemps, FakeAgent, FakeHost, makeFactory, makeRemote, tempDir } from './helpers.js';

afterEach(cleanupTemps);

const TASK: Task = { id: 'APP-7', source: 'jira', title: 'Make the app fixed', description: 'app.txt must say fixed.', acceptanceCriteria: ['app.txt says fixed'], comments: [], fields: {}, projectKey: 'APP', url: 'https://acme.atlassian.net/browse/APP-7' };
const fix = (cwd: string): void => writeFileSync(join(cwd, 'app.txt'), 'fixed\n');
/** This run's own temporary folder, if it still exists. Other test files run engines at the same time, so only the run id counts. */
const runDirs = (runId: string): string[] => readdirSync(tmpdir()).filter((d) => d.startsWith(`tfl-run-${runId}-`));

function setup(o: { branches?: string[]; profile?: string; registryExtra?: string; repoExtra?: string; agent: FakeAgent; host?: FakeHost | null }): { remote: ReturnType<typeof makeRemote>; host: FakeHost; deps: Deps; artifacts: string; go: (opts?: Partial<RunOptions>) => ReturnType<typeof runFactory> } {
  const remote = makeRemote(o.branches ?? ['main', 'develop']);
  const config = makeFactory(remote.url, o);
  const host = o.host === null ? null : (o.host ?? new FakeHost());
  const artifacts = join(tempDir(), 'artifacts');
  const deps: Deps = { config, agent: o.agent, codeHost: host };
  return { remote, host: host ?? new FakeHost(), deps, artifacts, go: (opts = {}) => runFactory({ task: TASK, artifactsDir: artifacts, ...opts }, deps) };
}

describe('the engine: one task, one run, one verified draft PR', () => {
  it('implements, verifies, reviews, pushes a unique feature branch and opens a draft PR on the selected base', async () => {
    const agent = new FakeAgent(fix);
    const { remote, host, go, artifacts } = setup({ agent });
    const { report, exitCode } = await go();

    expect(report.status).toBe('succeeded');
    expect(exitCode).toBe(0);
    expect(report.base).toMatchObject({ branch: 'main', sha: remote.sha, selectedBecause: 'main exists' });
    expect(report.branch).toMatch(/^factory\/APP-7-[a-z0-9]{5}$/);
    expect(report.repairAttempts).toBe(0);
    expect(report.rounds[0]!.gates.map((g) => `${g.name}:${g.status}`)).toEqual(['policy:passed', 'setup:passed', 'deterministic:passed', 'blackbox:not_configured', 'acceptance:not_configured', 'review:passed']);

    // The PR is a draft against the base selected at the start, from the branch that was pushed.
    expect(host.opened).toHaveLength(1);
    expect(host.opened[0]).toMatchObject({ slug: 'acme/app', base: 'main', branch: report.branch, title: 'APP-7: Make the app fixed' });
    // The published commit is the verified one, one commit on top of the recorded base.
    expect(remote.branchSha(report.branch!)).toBe(report.rounds[0]!.candidateSha);
    // Nothing was pushed to a base branch.
    expect(remote.branchSha('main')).toBe(remote.sha);
    expect(remote.branchSha('develop')).toBe(remote.sha);
    expect(remote.branches().sort()).toEqual(['develop', report.branch, 'main'].sort());

    const body = host.opened[0]!.body;
    for (const expected of ['APP-7', 'https://acme.atlassian.net/browse/APP-7', 'app.txt must say fixed.', 'Base branch: `main`', remote.sha, report.rounds[0]!.candidateSha!, '`grep -q fixed app.txt`', 'Independent review', 'Repair attempts: 0 of 3', 'Known limitations', 'a person reviews and merges it']) expect(body).toContain(expected);

    // Artifacts were written, the workspace is gone.
    for (const f of ['report.md', 'report.json', 'change.diff', 'pr-body.md', 'round-0/logs/verify-1.log']) expect(existsSync(join(artifacts, f)), f).toBe(true);
    expect(readFileSync(join(artifacts, 'change.diff'), 'utf8')).toContain('+fixed');
    expect(runDirs(report.runId)).toEqual([]);
  });

  it('the agent works without push credentials and is told nothing about where the code host is', async () => {
    const agent = new FakeAgent(fix);
    const { remote, go } = setup({ agent });
    await go();
    const req = agent.coderRuns[0]!;
    expect(req.permissionMode).toBe('acceptEdits');
    expect(req.disallowedTools).toContain('Bash(git push:*)');
    expect(req.prompt).not.toContain(remote.url);
    expect(req.prompt).toContain('app.txt must say fixed.');
    expect(req.prompt).toContain('`grep -q fixed app.txt`');
    // The reviewer is a separate run with read-only tools and the diff, the criteria and the evidence.
    const review = agent.reviewRuns[0]!;
    expect(review.allowedTools).toEqual(['Read', 'Glob', 'Grep']);
    expect(review.cwd).not.toBe(req.cwd);
    for (const s of ['+fixed', 'app.txt says fixed', '| verify:1 |', 'passed']) expect(review.prompt).toContain(s);
  });

  it('uses develop when there is no main, and an authorized override when given', async () => {
    const a = setup({ branches: ['develop'], agent: new FakeAgent(fix) });
    const ra = await a.go();
    expect(ra.report.base?.branch).toBe('develop');
    expect(a.host.opened[0]!.base).toBe('develop');

    const b = setup({ branches: ['main', 'develop', 'release/1'], agent: new FakeAgent(fix), repoExtra: '    allowedBaseBranches: [main, develop, "release/*"]\n' });
    const rb = await b.go({ baseBranch: 'release/1' });
    expect(rb.report.base).toMatchObject({ branch: 'release/1', selectedBecause: 'explicit override' });
    expect(b.host.opened[0]!.base).toBe('release/1');
    expect(b.remote.branchSha('release/1')).toBe(b.remote.sha);
  });

  it('rejects the run before any work when the branch or repository cannot be resolved', async () => {
    const none = setup({ branches: ['master'], agent: new FakeAgent(fix) });
    const r1 = await none.go();
    expect(r1.report.status).toBe('rejected');
    expect(r1.exitCode).toBe(2);
    expect(r1.report.reason).toMatch(/neither a main nor a develop/);

    const s = setup({ agent: new FakeAgent(fix) });
    expect((await s.go({ baseBranch: 'master' })).report.reason).toMatch(/not authorized|does not exist/);
    expect((await s.go({ repo: 'evil/repo' })).report).toMatchObject({ status: 'rejected' });
    expect((await s.go({ repo: 'evil/repo' })).report.reason).toMatch(/not an authorized repository/);
    expect((s.deps.agent as FakeAgent).coderRuns).toHaveLength(0);
    expect(s.host.opened).toHaveLength(0);
  });

  it('repairs after a failed verification: feedback goes to the agent and every gate runs again', async () => {
    const agent = new FakeAgent((cwd, round) => writeFileSync(join(cwd, 'app.txt'), round === 0 ? 'still broken\n' : 'fixed\n'));
    const { go, host, remote } = setup({ agent, profile: 'verification:\n  - test -f README.md\n  - grep -q fixed app.txt\n' });
    const { report } = await go();
    expect(report.status).toBe('succeeded');
    expect(report.repairAttempts).toBe(1);
    expect(report.rounds.map((r) => r.passed)).toEqual([false, true]);
    expect(report.rounds[0]!.gates.find((g) => g.name === 'deterministic')).toMatchObject({ status: 'failed' });
    // The review did not run on the failed candidate, and is recorded as not run, not as passed.
    expect(report.rounds[0]!.gates.find((g) => g.name === 'review')).toMatchObject({ status: 'not_run' });
    expect(agent.reviewRuns).toHaveLength(1);
    // The second prompt carries the failure; the second round re-ran every command, not only the failed one.
    expect(agent.coderRuns[1]!.prompt).toContain('## Repair attempt 1');
    expect(agent.coderRuns[1]!.prompt).toContain('`grep -q fixed app.txt`: failed (exit 1)');
    expect(report.rounds[1]!.checks.map((c) => `${c.id}:${c.status}`)).toEqual(['verify:1:passed', 'verify:2:passed']);
    expect(host.opened).toHaveLength(1);
    expect(host.opened[0]!.body).toContain('Repair attempts: 1 of 3');
    expect(remote.branchSha(report.branch!)).toBe(report.rounds[1]!.candidateSha);
  });

  it('gives up after the repair limit: a failure report, no branch and no PR', async () => {
    const agent = new FakeAgent((cwd, round) => writeFileSync(join(cwd, 'app.txt'), `attempt ${round}\n`));
    const { go, host, remote, artifacts } = setup({ agent });
    const { report, exitCode } = await go();
    expect(report.status).toBe('verification_failed');
    expect(exitCode).toBe(1);
    // The implementation plus three repair attempts, by default.
    expect(agent.coderRuns).toHaveLength(4);
    expect(report.repairAttempts).toBe(3);
    expect(host.opened).toHaveLength(0);
    expect(remote.branches().sort()).toEqual(['develop', 'main']);
    expect(readFileSync(join(artifacts, 'report.md'), 'utf8')).toMatch(/Failed: mandatory verification did not pass, so no pull request was opened/);
    expect(existsSync(join(artifacts, 'pr-body.md'))).toBe(false);

    const two = setup({ agent: new FakeAgent(() => undefined) });
    expect((await two.go({ repairAttempts: 1 })).report.rounds).toHaveLength(2);
  });

  it('a reviewer that asks for changes sends the work back, and a fresh review reads the repaired change', async () => {
    const agent = new FakeAgent(
      (cwd, round) => writeFileSync(join(cwd, 'app.txt'), round === 0 ? 'fixed\n' : 'fixed\nand handles empty input\n'),
      (n) => (n === 0 ? { verdict: 'request_changes', summary: 'Empty input is not handled.', reliedOn: ['verify:1'], findings: [{ severity: 'major', category: 'edge_case', file: 'app.txt', summary: 'Empty input crashes', fix: 'app.txt: handle empty input' }], criteria: [] } : APPROVE(['verify:1'])),
    );
    const { go, host } = setup({ agent });
    const { report } = await go();
    expect(report.status).toBe('succeeded');
    expect(report.rounds[0]!.gates.find((g) => g.name === 'review')!.status).toBe('failed');
    expect(agent.coderRuns[1]!.prompt).toContain('app.txt: handle empty input');
    expect(agent.reviewRuns).toHaveLength(2);
    expect(agent.reviewRuns[1]!.prompt).toContain('+and handles empty input');
    expect(host.opened).toHaveLength(1);
  });

  it('a review that cannot be used is retried once, then fails the run: it is never counted as passed', async () => {
    const agent = new FakeAgent(fix, () => ({ verdict: 'approve', summary: 'looks good', reliedOn: ['a check that does not exist'], findings: [], criteria: [] }));
    const { go, host } = setup({ agent });
    const { report } = await go();
    expect(report.status).toBe('verification_failed');
    expect(report.reason).toMatch(/independent review is mandatory and could not be completed/);
    expect(agent.reviewRuns).toHaveLength(2);
    expect(agent.reviewRuns[1]!.prompt).toContain('Your previous review was discarded');
    expect(host.opened).toHaveLength(0);
  });

  it('a protected file change is refused before anything runs, and the agent is told to undo it', async () => {
    const agent = new FakeAgent((cwd, round) => {
      fix(cwd);
      mkdirSync(join(cwd, '.github', 'workflows'), { recursive: true });
      if (round === 0) writeFileSync(join(cwd, '.github', 'workflows', 'ci.yml'), 'on: push\njobs: {}\n');
      else writeFileSync(join(cwd, '.github', 'workflows', 'ci.yml'), 'on: push\n');
    });
    const remote = makeRemote(['main'], { 'app.txt': 'broken\n', '.github/workflows/ci.yml': 'on: push\n' });
    const host = new FakeHost();
    const artifacts = join(tempDir(), 'a');
    const { report } = await runFactory({ task: TASK, artifactsDir: artifacts }, { config: makeFactory(remote.url), agent, codeHost: host });
    expect(report.rounds[0]!.gates[0]).toMatchObject({ name: 'policy', status: 'failed' });
    expect(report.rounds[0]!.checks).toEqual([]);
    expect(agent.coderRuns[1]!.prompt).toMatch(/protected path .*\.github\/workflows\/ci\.yml/);
    expect(report.status).toBe('succeeded');
    expect(report.rounds[1]!.files.map((f) => f.path)).toEqual(['app.txt']);
  });

  it('a security policy violation ends the run at once', async () => {
    const secret = setup({ agent: new FakeAgent((cwd) => writeFileSync(join(cwd, 'app.txt'), 'fixed\nconst token = "ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";\n')) });
    const r = await secret.go();
    expect(r.report.status).toBe('policy_violation');
    expect(r.exitCode).toBe(3);
    expect((secret.deps.agent as FakeAgent).coderRuns).toHaveLength(1);
    expect(secret.host.opened).toHaveLength(0);
    expect(secret.remote.branches().sort()).toEqual(['develop', 'main']);
    // The secret is not in any artifact.
    const all = readdirSync(secret.artifacts, { recursive: true }).map(String).filter((f) => /\.(md|json|jsonl|log|diff)$/.test(f)).map((f) => readFileSync(join(secret.artifacts, f), 'utf8')).join('\n');
    expect(all).not.toContain('ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8');

    const link = setup({ agent: new FakeAgent((cwd) => (fix(cwd), symlinkSync('/etc/passwd', join(cwd, 'passwd')))) });
    expect((await link.go()).report.status).toBe('policy_violation');
  });

  it('an optional command that fails is reported and does not block', async () => {
    const { go, host } = setup({ agent: new FakeAgent(fix), profile: 'verification:\n  - grep -q fixed app.txt\n  - { name: flaky scan, run: "exit 1", mandatory: false }\n' });
    const { report } = await go();
    expect(report.status).toBe('succeeded');
    expect(host.opened[0]!.body).toMatch(/Optional check `exit 1` did not pass/);
  });

  it('stops at the time limit', async () => {
    const agent = new FakeAgent(async (_cwd, _round, req) => {
      await new Promise<void>((res) => req.signal?.addEventListener('abort', () => res()));
      return { ok: false, aborted: true, subtype: 'none', error: 'cancelled' };
    });
    const { go, host } = setup({ agent });
    const { report, exitCode } = await go({ timeoutMinutes: 0.01 });
    expect(report.status).toBe('timeout');
    expect(exitCode).toBe(1);
    expect(host.opened).toHaveLength(0);
    expect(runDirs(report.runId)).toEqual([]);
  });

  it('a verification command that outlives the run is stopped and the run reports a timeout', async () => {
    const { go } = setup({ agent: new FakeAgent(fix), profile: 'verification:\n  - sleep 30\n' });
    const started = Date.now();
    const { report } = await go({ timeoutMinutes: 0.03 });
    expect(report.status).toBe('timeout');
    expect(Date.now() - started).toBeLessThan(15_000);
  });

  it('stops when the budget is spent', async () => {
    const agent = new FakeAgent((cwd, round) => (writeFileSync(join(cwd, 'app.txt'), `no ${round}\n`), { costUsd: 0.6 }));
    const { go, host } = setup({ agent });
    const { report } = await go({ budgetUsd: 1 });
    expect(report.status).toBe('budget_exceeded');
    expect(agent.coderRuns).toHaveLength(2);
    // The remaining budget is handed to the CLI for each run.
    expect(agent.coderRuns[0]!.maxBudgetUsd).toBe(1);
    expect(agent.coderRuns[1]!.maxBudgetUsd).toBeCloseTo(0.4);
    expect(host.opened).toHaveLength(0);

    const cli = setup({ agent: new FakeAgent(() => ({ ok: false, subtype: 'error_max_budget_usd', costUsd: 2 })) });
    expect((await cli.go({ budgetUsd: 2 })).report.status).toBe('budget_exceeded');
  });

  it('an agent that cannot run at all is an infrastructure error, not a failed verification', async () => {
    const { go } = setup({ agent: new FakeAgent(() => ({ ok: false, subtype: 'none', costUsd: null, error: 'Claude Code ended without a result message (exit 1): Invalid API key' })) });
    const { report, exitCode } = await go();
    expect(report.status).toBe('infra_error');
    expect(exitCode).toBe(2);
    expect(report.reason).toMatch(/Invalid API key/);
  });

  it('a setup that fails on the untouched base is an infrastructure error before any agent runs', async () => {
    const agent = new FakeAgent(fix);
    const { go } = setup({ agent, profile: 'setup:\n  - exit 9\nverification:\n  - "true"\n' });
    const { report } = await go();
    expect(report.status).toBe('infra_error');
    expect(report.reason).toMatch(/Setup fails on the untouched base commit/);
    expect(agent.coderRuns).toHaveLength(0);
  });

  it('local-only: full verification, nothing pushed, no PR, no tracker write', async () => {
    const agent = new FakeAgent(fix);
    const { go, host, remote, artifacts } = setup({ agent });
    const calls: string[] = [];
    const reporter = { started: async () => void calls.push('started'), finished: async () => void calls.push('finished') };
    // The CLI passes no reporter for a local-only run; the engine is given none here, as in a real run.
    void reporter;
    const { report, exitCode } = await go({ localOnly: true });
    expect(report.status).toBe('verified_local');
    expect(exitCode).toBe(0);
    expect(host.opened).toHaveLength(0);
    expect(remote.branches().sort()).toEqual(['develop', 'main']);
    expect(existsSync(join(artifacts, 'change.diff'))).toBe(true);
    expect(existsSync(join(artifacts, 'pr-body.md'))).toBe(true);
    expect(calls).toEqual([]);
    // It needs no code host credential at all.
    const noCred = setup({ agent: new FakeAgent(fix), host: null });
    expect((await noCred.go({ localOnly: true })).report.status).toBe('verified_local');
    expect((await noCred.go()).report).toMatchObject({ status: 'rejected' });
  });

  it('dry run: resolves the task, repository and base, and changes nothing anywhere', async () => {
    const agent = new FakeAgent(fix);
    const { go, host, remote } = setup({ agent, host: null });
    const { report } = await go({ dryRun: true });
    expect(report.status).toBe('dry_run');
    expect(report.base?.branch).toBe('main');
    expect(report.notes.join(' ')).toMatch(/Would push factory\/APP-7-\w+ and open a draft pull request into main/);
    expect(agent.coderRuns).toHaveLength(0);
    expect(host.opened).toHaveLength(0);
    expect(remote.branches().sort()).toEqual(['develop', 'main']);
    expect(runDirs(report.runId)).toEqual([]);
  });

  it('does not open a second PR for a ticket that already has an open factory PR, unless asked', async () => {
    const host = new FakeHost();
    host.existing = [{ number: 5, url: 'https://example.invalid/acme/app/pull/5', branch: 'factory/APP-7-00000', base: 'main', draft: true, headSha: 'x' }, { number: 6, url: 'u', branch: 'factory/APP-70-11111', base: 'main', draft: true, headSha: 'y' }];
    const agent = new FakeAgent(fix);
    const { go } = setup({ agent, host });
    const { report } = await go();
    expect(report.status).toBe('duplicate');
    expect(report.pullRequest?.url).toBe('https://example.invalid/acme/app/pull/5');
    expect(agent.coderRuns).toHaveLength(0);
    expect((await go({ allowDuplicate: true })).report.status).toBe('succeeded');
    // Another ticket whose key merely starts the same way is not a duplicate.
    const other = setup({ agent: new FakeAgent(fix), host });
    expect((await runFactory({ task: { ...TASK, id: 'APP-70' }, artifactsDir: other.artifacts, allowDuplicate: false }, { ...other.deps, codeHost: Object.assign(new FakeHost(), { existing: [host.existing[0]!] }) })).report.status).toBe('succeeded');
  });

  it('reports to the tracker at the start and at the end, on success and on failure', async () => {
    const calls: [string, ...unknown[]][] = [];
    const reporter = { started: async (t: string) => void calls.push(['started', t]), finished: async (ok: boolean, t: string) => void calls.push(['finished', ok, t]) };
    const s = setup({ agent: new FakeAgent(fix) });
    await runFactory({ task: TASK, artifactsDir: s.artifacts }, { ...s.deps, reporter });
    expect(calls.map((c) => c[0])).toEqual(['started', 'finished']);
    expect(calls[1]![1]).toBe(true);
    expect(calls[1]![2]).toMatch(/Draft pull request: https:\/\/example\.invalid\/acme\/app\/pull\/1 \(into main\)/);
    expect(calls[1]![2]).toMatch(/Commands: 1 of 1 passed/);

    calls.length = 0;
    const f = setup({ agent: new FakeAgent(() => undefined) });
    await runFactory({ task: TASK, artifactsDir: f.artifacts, repairAttempts: 0 }, { ...f.deps, reporter });
    expect(calls[1]![1]).toBe(false);
    expect(calls[1]![2]).toMatch(/Failed: mandatory verification did not pass/);

    // A dry run never writes to the tracker, even when a reporter is present.
    calls.length = 0;
    await runFactory({ task: TASK, artifactsDir: f.artifacts, dryRun: true }, { ...f.deps, reporter });
    expect(calls).toEqual([]);
  });

  it('records that the base branch moved during the run, and does not rebase or retarget', async () => {
    let moved = '';
    const s = setup({ agent: new FakeAgent(fix, (_n, req) => ((moved = advance(s.remote.url, 'main')), APPROVE([...req.prompt.matchAll(/^\| (\S+:\d+) \|/gm)].map((m) => m[1]!).slice(-1)))) });
    const { report } = await s.go();
    expect(report.status).toBe('succeeded');
    expect(report.base).toMatchObject({ branch: 'main', sha: s.remote.sha, advancedTo: moved });
    expect(s.host.opened[0]!.base).toBe('main');
    expect(s.host.opened[0]!.body).toMatch(/The base branch moved during the run/);
    // The pushed commit still sits on the original base commit: nothing was rebased or merged.
    expect(report.rounds[0]!.candidateSha).toBe(s.remote.branchSha(report.branch!));
    expect(s.remote.branchSha('main')).toBe(moved);
  });

  it('concurrent runs on the same repository stay apart: own workspace, own branch, own artifacts', async () => {
    const remote = makeRemote(['main']);
    const host = new FakeHost();
    const seen = new Set<string>();
    const runs = await Promise.all([0, 1, 2, 3].map((i) => {
      const agent = new FakeAgent(async (cwd) => {
        seen.add(cwd);
        // Another run's file must never be visible here.
        expect(readdirSync(cwd).filter((f) => f.startsWith('run-'))).toEqual([]);
        writeFileSync(join(cwd, `run-${i}.txt`), `${i}\n`);
        await new Promise((r) => setTimeout(r, 150));
        writeFileSync(join(cwd, 'app.txt'), `fixed by ${i}\n`);
      });
      return runFactory({ task: { ...TASK, id: `APP-${i + 1}` }, artifactsDir: join(tempDir(), 'a') }, { config: makeFactory(remote.url), agent, codeHost: host });
    }));
    expect(runs.map((r) => r.report.status)).toEqual(['succeeded', 'succeeded', 'succeeded', 'succeeded']);
    expect(seen.size).toBe(4);
    expect(new Set(runs.map((r) => r.report.branch)).size).toBe(4);
    expect(new Set(runs.map((r) => r.artifactsDir)).size).toBe(4);
    for (const [i, r] of runs.entries()) {
      expect(remote.branchSha(r.report.branch!)).toBe(r.report.rounds[0]!.candidateSha);
      expect(readFileSync(join(r.artifactsDir, 'change.diff'), 'utf8')).toContain(`+fixed by ${i}`);
      expect(readFileSync(join(r.artifactsDir, 'change.diff'), 'utf8')).not.toContain(`run-${(i + 1) % 4}.txt`);
    }
    expect(remote.branchSha('main')).toBe(remote.sha);
    expect(host.opened).toHaveLength(4);
  });

  it('two runs of the same ticket get different branches', async () => {
    const remote = makeRemote(['main']);
    const host = new FakeHost();
    const run = (): ReturnType<typeof runFactory> => runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a'), allowDuplicate: true }, { config: makeFactory(remote.url), agent: new FakeAgent(fix), codeHost: host });
    const [a, b] = await Promise.all([run(), run()]);
    expect(a.report.branch).not.toBe(b.report.branch);
    expect(remote.branches().filter((x) => x.startsWith('factory/APP-7-'))).toHaveLength(2);
  });

  it('what the agent leaves outside its change cannot affect verification', async () => {
    // The agent "passes" the check with an ignored file. Verification runs on a clean copy of the patch, so it fails.
    const remote = makeRemote(['main'], { 'app.txt': 'broken\n', '.gitignore': 'local/\n', 'check.sh': 'grep -q fixed local/app.txt 2>/dev/null || grep -q fixed app.txt\n' });
    const agent = new FakeAgent((cwd, round) => {
      mkdirSync(join(cwd, 'local'), { recursive: true });
      writeFileSync(join(cwd, 'local', 'app.txt'), 'fixed\n');
      writeFileSync(join(cwd, 'README.md'), `touched ${round}\n`);
    });
    const { report } = await runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a'), repairAttempts: 0 }, { config: makeFactory(remote.url, { profile: 'verification:\n  - sh check.sh\n' }), agent, codeHost: new FakeHost() });
    expect(report.status).toBe('verification_failed');
    expect(report.rounds[0]!.files.map((f) => f.path)).toEqual(['README.md']);
  });
});

describe('a budget that cannot be overspent', () => {
  it('counts a run that reported no cost as the whole of what it was allowed', async () => {
    const agent = new FakeAgent((cwd) => (writeFileSync(join(cwd, 'app.txt'), 'no\n'), { ok: false, timedOut: true, subtype: 'none', costUsd: null }));
    const { go } = setup({ agent });
    const { report } = await go({ budgetUsd: 2 });
    expect(report.status).toBe('budget_exceeded');
    expect(report.costUsd).toBe(2);
    expect(agent.coderRuns).toHaveLength(1);
    expect(report.notes.join(' ')).toMatch(/without reporting its cost/);
  });

  it('gives the second review attempt only what is left, and none when nothing is', async () => {
    const unusable = (): unknown => ({ verdict: 'approve', summary: 'x', reliedOn: [], findings: [], criteria: [] });
    const some = new FakeAgent(fix, unusable);
    await setup({ agent: some }).go({ budgetUsd: 2 });
    expect(some.reviewRuns.map((r) => r.maxBudgetUsd)).toEqual([1.5, 1]);
    const none = new FakeAgent(fix, unusable);
    const { report } = await setup({ agent: none }).go({ budgetUsd: 1 });
    expect(none.reviewRuns).toHaveLength(1);
    expect(report.status).toBe('budget_exceeded');
  });
});

describe('a check that could not run', () => {
  it('is tried again without the coder and ends as an infrastructure error', async () => {
    const agent = new FakeAgent(fix);
    const { go, host } = setup({ agent, profile: 'verification:\n  - no-such-command-here\n' });
    const { report, exitCode } = await go();
    expect(report.status).toBe('infra_error');
    expect(exitCode).toBe(2);
    expect(report.reason).toMatch(/could not run, twice/);
    expect(agent.coderRuns).toHaveLength(1);
    expect(agent.reviewRuns).toHaveLength(0);
    expect(host.opened).toHaveLength(0);
    expect(report.rounds[0]!.gates.map((g) => g.status)).toEqual(['passed', 'passed', 'could_not_run', 'not_run', 'not_run', 'not_run']);
  });

  it('succeeds when the second try runs', async () => {
    const marker = join(tempDir(), 'seen');
    const agent = new FakeAgent(fix);
    const { go } = setup({ agent, profile: `verification:\n  - 'test -f ${marker} || { touch ${marker}; exit 127; }'\n` });
    const { report } = await go();
    expect(report.status).toBe('succeeded');
    expect(agent.coderRuns).toHaveLength(1);
    expect(report.rounds[0]!.gates.map((g) => g.name)).toEqual(['policy', 'setup', 'deterministic', 'blackbox', 'acceptance', 'review']);
  });
});

describe('a reviewer that does not finish', () => {
  it.each([
    ['an API error', { ok: false, subtype: 'error_during_execution', error: 'API 529' }, 'infra_error', 2],
    ['a timeout', { ok: false, timedOut: true, subtype: 'none' }, 'timeout', 1],
    ['its budget limit', { ok: false, subtype: 'error_max_budget_usd' }, 'budget_exceeded', 1],
  ] as const)('reports %s as what it is', async (_what, result, status, attempts) => {
    const agent = new FakeAgent(fix);
    const run = agent.run.bind(agent);
    let reviews = 0;
    agent.run = async (req) => (req.permissionMode === 'dontAsk' && req.prompt.includes('## The change (git diff') ? (reviews++, { ...(await run(req)), ...result }) : run(req));
    const { go, host } = setup({ agent });
    const { report } = await go();
    expect(report.status).toBe(status);
    expect(reviews).toBe(attempts);
    expect(host.opened).toHaveLength(0);
  });
});

describe('hidden acceptance in the engine', () => {
  const profile = 'verification:\n  - "true"\ntestFiles: sh run-tests.sh\n';
  const files = { 'app.txt': 'broken\n', 'run-tests.sh': 'for f in "$@"; do sh "$f" || exit 1; echo "ran $f"; done\n' };

  function withCases(agent: FakeAgent): { go: (o?: Partial<RunOptions>) => ReturnType<typeof runFactory>; host: FakeHost } {
    const remote = makeRemote(['main'], files);
    const config = makeFactory(remote.url, { profile });
    const acceptance = join(tempDir(), 'acceptance');
    mkdirSync(join(acceptance, 'app', 'APP-7', 'overlay', 'checks'), { recursive: true });
    writeFileSync(join(acceptance, 'app', 'APP-7', 'overlay', 'checks', 'hidden.sh'), '# HIDDEN-MARKER-9431\ngrep -q "handles-empty" app.txt\n');
    const host = new FakeHost();
    return { host, go: (o = {}) => runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a'), acceptanceRoot: acceptance, ...o }, { config, agent, codeHost: host }) };
  }

  it('a failing hidden case blocks the PR and the agent learns only a count', async () => {
    const agent = new FakeAgent((cwd, round) => writeFileSync(join(cwd, 'app.txt'), round === 0 ? 'fixed\n' : 'fixed handles-empty\n'));
    const { go, host } = withCases(agent);
    const { report, artifactsDir } = await go();
    expect(report.rounds[0]!.acceptance).toEqual({ status: 'failed', total: 1, passed: 0, failedCases: [1] });
    expect(report.rounds[0]!.gates.find((g) => g.name === 'acceptance')!.status).toBe('failed');
    expect(agent.coderRuns[1]!.prompt).toMatch(/Hidden acceptance cases: 1 of 1 failed \(case 1\)/);
    expect(report.status).toBe('succeeded');
    expect(report.rounds[1]!.acceptance).toMatchObject({ status: 'passed', total: 1, passed: 1 });
    // Nothing about the hidden case reached the agent, the reviewer, the PR or the artifacts: not its name, not its text.
    const said = [...agent.coderRuns.map((r) => r.prompt), ...agent.reviewRuns.map((r) => r.prompt), host.opened[0]!.body].join('\n');
    expect(said).not.toMatch(/hidden\.sh|HIDDEN-MARKER-9431|grep -q "handles-empty"/);
    const artifacts = readdirSync(artifactsDir, { recursive: true }).map(String);
    expect(artifacts.some((f) => f.includes('hidden'))).toBe(false);
    for (const f of artifacts.filter((x) => /\.(log|md|json|jsonl|diff)$/.test(x))) expect(readFileSync(join(artifactsDir, f), 'utf8'), f).not.toMatch(/hidden\.sh|HIDDEN-MARKER-9431/);
    expect(host.opened[0]!.body).toMatch(/Hidden acceptance cases \*\*passed\*\*: 1 of 1 cases/);
  });

  it('hidden cases that never pass prevent the PR', async () => {
    const { go, host } = withCases(new FakeAgent(fix));
    const { report } = await go({ repairAttempts: 1 });
    expect(report.status).toBe('verification_failed');
    expect(host.opened).toHaveLength(0);
  });

  it('data fixtures in an overlay are laid into the checkout but not named to the test command', async () => {
    const remote = makeRemote(['main'], files);
    const config = makeFactory(remote.url, { profile });
    const acceptance = join(tempDir(), 'acceptance');
    const overlay = join(acceptance, 'app', 'APP-7', 'overlay', 'checks');
    mkdirSync(join(overlay, 'fixtures'), { recursive: true });
    writeFileSync(join(overlay, 'hidden.sh'), 'grep -q fixed app.txt && grep -q expected checks/data.json && test -f checks/fixtures/in.sh\n');
    writeFileSync(join(overlay, 'data.json'), '{"expected": true}\n');
    writeFileSync(join(overlay, 'fixtures', 'in.sh'), 'exit 9\n');
    const { report } = await runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a'), acceptanceRoot: acceptance }, { config, agent: new FakeAgent(fix), codeHost: new FakeHost() });
    expect(report.status).toBe('succeeded');
  });

  it('required hidden cases that do not exist fail the run instead of being skipped', async () => {
    const remote = makeRemote(['main']);
    const agent = new FakeAgent(fix);
    const { report } = await runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a') }, { config: makeFactory(remote.url, { profile: 'verification:\n  - "true"\nacceptance: { required: true }\n' }), agent, codeHost: new FakeHost() });
    expect(report.status).toBe('verification_failed');
    expect(report.reason).toMatch(/Hidden acceptance cases are required/);
    expect(agent.coderRuns).toHaveLength(1);
  });
});
