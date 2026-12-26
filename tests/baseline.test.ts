import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Task } from '../src/config.js';
import { runFactory, type RunOptions } from '../src/factory.js';
import { cleanupTemps, FakeAgent, FakeHost, makeFactory, makeRemote, tempDir } from './helpers.js';

afterEach(cleanupTemps);
const TASK: Task = { id: 'APP-7', source: 'jira', title: 'Change the greeting', description: 'app.txt must say hello.', acceptanceCriteria: [], comments: [], fields: {}, projectKey: 'APP' };
const ON = 'limits: { baseline: true }\n';

function setup(profile: string, files: Record<string, string> = { 'app.txt': 'hi\n', 'lint.sh': 'exit 0\n' }): { agent: FakeAgent; host: FakeHost; go: (o?: Partial<RunOptions>) => ReturnType<typeof runFactory> } {
  const remote = makeRemote(['main'], files);
  const agent = new FakeAgent((cwd) => writeFileSync(join(cwd, 'app.txt'), 'hello\n'));
  const host = new FakeHost();
  const config = makeFactory(remote.url, { profile, registryExtra: ON });
  return { agent, host, go: (o = {}) => runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a'), plan: false, ...o }, { config, agent, codeHost: host }) };
}

describe('the check of the profile on the untouched base commit', () => {
  it('a base that passes lets the run go on, and the report shows what was checked', async () => {
    const { agent, host, go } = setup('setup:\n  - "true"\nverification:\n  - sh lint.sh\n  - test -f app.txt\n');
    const { report, artifactsDir } = await go();
    expect(report.status).toBe('succeeded');
    expect(report.baseline!.checks.map((c) => `${c.id}:${c.status}`)).toEqual(['verify:1:passed', 'verify:2:passed']);
    expect(agent.coderRuns).toHaveLength(1);
    expect(host.opened).toHaveLength(1);
    expect(readFileSync(join(artifactsDir, 'report.md'), 'utf8')).toContain('## The profile on the untouched base commit');
  });

  it('a mandatory command that fails on the base stops the run before any agent is paid for', async () => {
    // Development tools were never installed, so the test command cannot start: no change could ever pass this.
    const { agent, host, go } = setup('verification:\n  - sh lint.sh\n  - name: tests\n    run: c8-is-not-installed npm test\n');
    const { report, exitCode, artifactsDir } = await go();
    expect(report.status).toBe('infra_error');
    expect(exitCode).toBe(2);
    expect(report.reason).toMatch(/does not pass on the untouched base commit, so no change could pass it: `c8-is-not-installed npm test` could not run \(exit 127\)\. No agent was run\./);
    expect(report.reason).toMatch(/mandatory: false/);
    expect([agent.planRuns.length, agent.authorRuns.length, agent.coderRuns.length, agent.reviewRuns.length]).toEqual([0, 0, 0, 0]);
    expect(report.costUsd).toBe(0);
    expect(host.opened).toHaveLength(0);
    expect(readFileSync(join(artifactsDir, 'report.md'), 'utf8')).toMatch(/verify:2 output on the base \(end\)/);
  });

  it('a setup that fails on the base stops the run the same way', async () => {
    const { agent, go } = setup('setup:\n  - echo "no lockfile"; exit 5\nverification:\n  - "true"\n');
    const { report } = await go();
    expect(report.status).toBe('infra_error');
    expect(report.reason).toMatch(/Setup fails on the untouched base commit: `echo "no lockfile"; exit 5` failed\. No agent was run\./);
    expect(agent.coderRuns).toHaveLength(0);
  });

  it('a check that is known to fail and marked optional does not stop the run', async () => {
    const { go } = setup('verification:\n  - sh lint.sh\n  - { name: known red, run: "exit 1", mandatory: false }\n');
    const { report } = await go();
    expect(report.status).toBe('succeeded');
    expect(report.baseline!.checks.map((c) => c.status)).toEqual(['passed', 'failed']);
  });

  it('can be switched off for one run, and then a red base is found the expensive way', async () => {
    const { agent, go } = setup('verification:\n  - exit 1\n');
    const { report } = await go({ baseline: false, repairAttempts: 0 });
    expect(report.baseline).toBeUndefined();
    expect(agent.coderRuns).toHaveLength(1);
    expect(report.status).toBe('verification_failed');
  });

  it('an application that does not start on the base stops the run too', async () => {
    const { agent, go } = setup('verification:\n  - sh lint.sh\nstart: echo "missing DATABASE_URL"; exit 1\nreadiness: { url: "http://localhost:9/", timeoutSeconds: 3 }\n');
    const { report } = await go();
    expect(report.status).toBe('infra_error');
    expect(report.reason).toMatch(/browser and API verification could not run: the application did not become ready/);
    expect(agent.coderRuns).toHaveLength(0);
  });

  it('the acceptance author reuses the same clean copy of the base', async () => {
    const files = { 'app.txt': 'hi\n', 'run-tests.sh': 'for f in "$@"; do sh "$f" || { echo "not ok 1 - check"; exit 1; }; echo "ran $f"; done\n', 'tests/existing.sh': 'true\n' };
    const remote = makeRemote(['main'], files);
    const agent = new FakeAgent((cwd) => writeFileSync(join(cwd, 'app.txt'), 'hello\n'), undefined, { author: (cwd) => writeFileSync(join(cwd, 'tests', 'says_hello.acceptance.sh'), 'grep -q hello app.txt\n') });
    const config = makeFactory(remote.url, { profile: 'verification:\n  - test -f app.txt\ntestFiles: sh run-tests.sh\npolicy: { testPaths: ["tests/**"] }\n', registryExtra: ON });
    const { report } = await runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a'), plan: false }, { config, agent, codeHost: new FakeHost() });
    expect(report.status).toBe('succeeded');
    expect(report.generatedAcceptance!.checks).toEqual([{ path: 'tests/says_hello.acceptance.sh', titles: [], kept: true, reason: 'fails on the base commit (exit 1), as a check of missing behaviour should' }]);
    expect(report.rounds[0]!.acceptance).toMatchObject({ status: 'passed', total: 1 });
  });
});
