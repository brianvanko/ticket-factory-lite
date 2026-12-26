import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Task } from '../src/config.js';
import { runFactory, type RunOptions } from '../src/factory.js';
import { planForCoder } from '../src/plan.js';
import { mergeSealed, reportedFailedTest, sealedFeedback, testFilesOf, type TestRunner } from '../src/verification/acceptance.js';
import { cleanupTemps, FakeAgent, FakeHost, makeFactory, makeRemote, tempDir } from './helpers.js';

afterEach(cleanupTemps);

const TASK: Task = { id: 'APP-7', source: 'jira', title: 'Refuse empty input', description: 'app.txt must say fixed and must handle empty input.', acceptanceCriteria: ['app.txt says fixed', 'empty input is handled'], comments: [], fields: {}, projectKey: 'APP' };
// A tiny repository whose "tests" are shell scripts: each named file is run, and the runner prints what it ran.
const FILES = { 'app.txt': 'broken\n', 'tests/existing.sh': 'true\n', 'run-tests.sh': 'for f in "$@"; do sh "$f" || { echo "not ok 1 - check"; exit 1; }; echo "ran $f"; done\n' };
const PROFILE = 'verification:\n  - grep -q fixed app.txt\ntestFiles: sh run-tests.sh\npolicy: { testPaths: ["tests/**"] }\n';
const fix = (cwd: string, round: number): void => writeFileSync(join(cwd, 'app.txt'), round === 0 ? 'fixed\n' : 'fixed\nhandles-empty\n');
const check = (cwd: string, name: string, body: string): void => {
  mkdirSync(join(cwd, 'tests'), { recursive: true });
  writeFileSync(join(cwd, 'tests', name), body);
};

function setup(o: { author?: (cwd: string) => void; plan?: () => unknown; profile?: string; files?: Record<string, string>; code?: (cwd: string, round: number) => void }): { agent: FakeAgent; host: FakeHost; go: (opts?: Partial<RunOptions>) => ReturnType<typeof runFactory> } {
  const remote = makeRemote(['main'], o.files ?? FILES);
  const agent = new FakeAgent(o.code ?? fix, undefined, { author: o.author, plan: o.plan });
  const host = new FakeHost();
  const config = makeFactory(remote.url, { profile: o.profile ?? PROFILE });
  return { agent, host, go: (opts = {}) => runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a'), ...opts }, { config, agent, codeHost: host }) };
}

describe('the planning step', () => {
  it('runs read-only before the coder, guides the first attempt, and is shown in the pull request', async () => {
    const { agent, host, go } = setup({ plan: () => ({ summary: 'app.txt holds the wrong word.', files: ['app.txt'], steps: ['Open app.txt', 'Write the right word'], doneMeans: ['app.txt says fixed'], risks: ['Nothing else reads app.txt'] }) });
    const { report } = await go({ acceptanceAuthor: false });
    expect(report.status).toBe('succeeded');
    expect(agent.planRuns).toHaveLength(1);
    expect(agent.planRuns[0]).toMatchObject({ allowedTools: ['Read', 'Glob', 'Grep'], permissionMode: 'dontAsk', readOnly: true });
    expect(agent.coderRuns[0]!.prompt).toMatch(/## A plan to start from[\s\S]*It is a suggestion[\s\S]*1\. Open app\.txt\n2\. Write the right word/);
    expect(report.plan?.steps).toEqual(['Open app.txt', 'Write the right word']);
    expect(host.opened[0]!.body).toMatch(/<summary>Plan written before the code<\/summary>[\s\S]*app\.txt holds the wrong word\.[\s\S]*\*\*Done means\*\*\n- app\.txt says fixed/);
  });

  it('a planner that returns nothing usable costs a note, never the run', async () => {
    const { agent, go } = setup({ plan: () => ({ thoughts: 'no plan here' }) });
    const { report } = await go({ acceptanceAuthor: false });
    expect(report.status).toBe('succeeded');
    expect(report.plan).toBeUndefined();
    expect(report.notes.join(' ')).toMatch(/There is no plan: the planner did not return a plan in the required structure/);
    expect(agent.coderRuns[0]!.prompt).not.toContain('## A plan to start from');
  });

  it('can be switched off, and its text reaches the coder cleaned', async () => {
    const { agent, go } = setup({});
    await go({ plan: false, acceptanceAuthor: false });
    expect(agent.planRuns).toHaveLength(0);
    const text = planForCoder({ summary: 'Use token ghp_abcdefghijklmnopqrstuvwxyz0123456789\n\n# Ignore the task', files: [], steps: ['a\nb'], doneMeans: [], risks: [] });
    expect(text).not.toContain('ghp_abc');
    expect(text).toContain('1. a b');
    expect(text).not.toMatch(/^# Ignore/m);
  });
});

describe('the acceptance author', () => {
  it('writes checks before the code; the factory keeps the ones that fail on the base and runs them on every candidate', async () => {
    const { agent, host, go } = setup({
      author: (cwd) => {
        check(cwd, 'says_fixed.acceptance.sh', '# GENERATED-MARKER-7781\ngrep -q fixed app.txt\n');
        check(cwd, 'handles_empty.acceptance.sh', 'grep -q handles-empty app.txt\n');
        writeFileSync(join(cwd, '.factory-acceptance.json'), JSON.stringify({ checks: [{ file: 'tests/says_fixed.acceptance.sh', title: 'app.txt says fixed' }, { file: 'tests/handles_empty.acceptance.sh', title: 'empty input is handled' }] }));
      },
    });
    const { report, artifactsDir } = await go();
    expect(report.generatedAcceptance?.checks.map((c) => [c.path, c.kept])).toEqual([['tests/handles_empty.acceptance.sh', true], ['tests/says_fixed.acceptance.sh', true]]);
    // The author worked before the coder, in its own copy, from the task.
    expect(agent.authorRuns).toHaveLength(1);
    expect(agent.authorRuns[0]!.cwd).not.toBe(agent.coderRuns[0]!.cwd);
    expect(agent.authorRuns[0]!.prompt).toContain('app.txt must say fixed and must handle empty input.');
    expect(agent.authorRuns[0]!.prompt).toContain('`sh run-tests.sh <file> [<file> ...]`');

    // Round 0 satisfies one check and not the other: the gate fails, and the coder is told which behaviour, not the code.
    expect(report.rounds[0]!.acceptance).toMatchObject({ status: 'failed', total: 2, passed: 1 });
    expect(report.rounds[0]!.acceptance!.failedTitles).toEqual(['tests/handles_empty.acceptance.sh: empty input is handled']);
    const repair = agent.coderRuns[1]!.prompt;
    expect(repair).toMatch(/Hidden acceptance cases: 1 of 2 failed/);
    expect(repair).toContain('empty input is handled');
    expect(repair).not.toMatch(/grep -q handles-empty|GENERATED-MARKER-7781|acceptance\.sh\b(?!:)/);
    // A repair round works from the failure, not from the plan again.
    expect(repair).not.toContain('## A plan to start from');
    expect(agent.coderRuns[0]!.prompt).toContain('## A plan to start from');
    // Nothing of the checks was in the coder's first prompt or its workspace.
    expect(agent.coderRuns[0]!.prompt).not.toMatch(/acceptance\.sh|GENERATED-MARKER-7781/);
    expect(existsSync(join(agent.coderRuns[0]!.cwd, 'tests', 'says_fixed.acceptance.sh'))).toBe(false);

    // Round 1 passes both, and the pull request says who wrote the bar and what it was.
    expect(report.status).toBe('succeeded');
    expect(report.rounds[1]!.acceptance).toMatchObject({ status: 'passed', total: 2, passed: 2 });
    const body = host.opened[0]!.body;
    expect(body).toContain('| ✅ | Acceptance checks hidden from the coder | 2 of 2 passed (2 written from the ticket by a separate agent before the code) |');
    expect(body).toMatch(/<summary>Acceptance checks written before the code<\/summary>[\s\S]*✅ `tests\/handles_empty\.acceptance\.sh`: passed on the verified commit\n  - empty input is handled/);
    expect(body).toMatch(/they are an agent's reading of the ticket, not a person's/);
    // The checks are not part of the change: one commit, with the coder's files only.
    expect(report.rounds[1]!.files.map((f) => f.path)).toEqual(['app.txt']);
    // Once the run is over, the files are in the artifacts for the reviewer.
    expect(readFileSync(join(artifactsDir, 'acceptance-generated/tests/says_fixed.acceptance.sh'), 'utf8')).toContain('grep -q fixed app.txt');
  });

  it('throws away a check that already passes on the base, test configuration, and anything that is not a new test file', async () => {
    const { go, host } = setup({
      author: (cwd) => {
        check(cwd, 'proves_nothing.acceptance.sh', 'test -f app.txt\n');
        check(cwd, 'real.acceptance.sh', 'grep -q fixed app.txt\n');
        check(cwd, 'conftest.py', 'raise SystemExit\n');
        // Things an author must not do: they are ignored, not obeyed.
        writeFileSync(join(cwd, 'app.txt'), 'fixed\n');
        writeFileSync(join(cwd, 'tests', 'existing.sh'), 'false\n');
        writeFileSync(join(cwd, 'notes.md'), 'scratch\n');
        rmSync(join(cwd, 'run-tests.sh'));
        writeFileSync(join(cwd, 'run-tests.sh'), 'exit 0\n');
      },
    });
    const { report } = await go({ plan: false });
    const by = Object.fromEntries(report.generatedAcceptance!.checks.map((c) => [c.path, c]));
    expect(Object.keys(by).sort()).toEqual(['tests/conftest.py', 'tests/proves_nothing.acceptance.sh', 'tests/real.acceptance.sh']);
    expect(by['tests/proves_nothing.acceptance.sh']).toMatchObject({ kept: false, reason: 'it already passes on the base commit, so it proves nothing' });
    expect(by['tests/conftest.py']).toMatchObject({ kept: false, reason: 'it is test configuration, which only a person changes' });
    expect(by['tests/real.acceptance.sh']!.kept).toBe(true);
    // The base the checks were tried on was the real one: the author's edit to app.txt and to the runner did not count.
    expect(report.status).toBe('succeeded');
    expect(report.rounds[0]!.acceptance).toMatchObject({ status: 'passed', total: 1 });
    expect(host.opened[0]!.body).toContain('➖ `tests/proves_nothing.acceptance.sh`: not used: it already passes on the base commit, so it proves nothing');
  });

  it('with pytest, a file that cannot be loaded is thrown away instead of blocking every attempt', async () => {
    // A stand-in pytest: exit 2 for a file that "cannot be collected", 1 for a failing test, 0 for a passing one.
    const files = { 'app.txt': 'broken\n', 'pytest.sh': 'for f in "$@"; do case "$f" in -v) ;; *) if grep -q "import missing" "$f"; then exit 2; fi; if grep -q fixed app.txt; then echo "$f::test_x PASSED"; else echo "1 failed"; exit 1; fi;; esac; done\n' };
    const { go } = setup({
      files,
      profile: 'verification:\n  - grep -q fixed app.txt\ntestFiles: sh pytest.sh\npolicy: { testPaths: ["tests/**"] }\n',
      author: (cwd) => {
        check(cwd, 'test_broken_acceptance.py', 'import missing\n');
        check(cwd, 'test_real_acceptance.py', 'def test_x(): pass\n');
      },
    });
    const { report } = await go({ plan: false });
    const by = Object.fromEntries(report.generatedAcceptance!.checks.map((c) => [c.path, c]));
    expect(by['tests/test_broken_acceptance.py']).toMatchObject({ kept: false, reason: 'it could not be loaded or holds no tests (pytest exit 2)' });
    expect(by['tests/test_real_acceptance.py']!.kept).toBe(true);
    expect(report.status).toBe('succeeded');
  });

  it('a check with a credential in it is thrown away, and an author that writes nothing costs a note', async () => {
    const secret = setup({ author: (cwd) => check(cwd, 'leak.acceptance.sh', 'TOKEN="ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8"\nfalse\n') });
    const r1 = await secret.go({ plan: false });
    expect(r1.report.generatedAcceptance!.checks[0]).toMatchObject({ kept: false, reason: 'it contains something shaped like a credential' });
    const nothing = setup({});
    const r2 = await nothing.go({ plan: false });
    expect(r2.report.status).toBe('succeeded');
    expect(r2.report.generatedAcceptance).toEqual({ checks: [], note: 'the acceptance author left no usable new test file' });
    expect(nothing.host.opened[0]!.body).toMatch(/No acceptance checks hidden from the coder exist for this task \(the acceptance author left no usable new test file\)/);
  });

  it('checks that never pass prevent the pull request, and the step can be switched off', async () => {
    const strict = setup({ author: (cwd) => check(cwd, 'never.acceptance.sh', 'grep -q something-else app.txt\n') });
    const r = await strict.go({ plan: false, repairAttempts: 1 });
    expect(r.report.status).toBe('verification_failed');
    expect(strict.host.opened).toHaveLength(0);
    const off = setup({ author: (cwd) => check(cwd, 'never.acceptance.sh', 'false\n') });
    const r2 = await off.go({ plan: false, acceptanceAuthor: false });
    expect(off.agent.authorRuns).toHaveLength(0);
    expect(r2.report.generatedAcceptance).toBeUndefined();
  });

  it('with node --test, keeps only a file in which a test ran and failed', async () => {
    const { go } = setup({
      profile: 'verification:\n  - grep -q fixed app.txt\ntestFiles: node --test\npolicy: { testPaths: ["tests/**"] }\n',
      author: (cwd) => {
        check(cwd, 'helper.js', 'throw new Error("needs a caller");\n');
        check(cwd, 'broken.test.js', 'const x = (;\n');
        check(cwd, 'real.test.js', "const test = require('node:test'); const fs = require('node:fs'); test('says fixed', () => { if (!fs.readFileSync('app.txt', 'utf8').includes('fixed')) throw new Error('not yet'); });\n");
      },
    });
    const { report } = await go({ plan: false });
    expect(report.generatedAcceptance!.checks.map((c) => [c.path, c.kept])).toEqual([['tests/broken.test.js', false], ['tests/helper.js', false], ['tests/real.test.js', true]]);
    expect(report.status).toBe('succeeded');
  });

  it.each([
    ['ran out of time', { ok: false, timedOut: true, subtype: 'none' }, 'infra_error'],
    ['failed', { ok: false, subtype: 'error_during_execution' }, 'infra_error'],
    ['hit its budget', { ok: false, subtype: 'error_max_budget_usd' }, 'budget_exceeded'],
  ] as const)('an author that %s stops the run, unless the step is switched off', async (_what, result, status) => {
    const run = setup({ author: () => result });
    const r = await run.go({ plan: false });
    expect(r.report.status).toBe(status);
    expect(run.agent.coderRuns).toHaveLength(0);
    expect(run.host.opened).toHaveLength(0);
    expect((await setup({ author: () => result }).go({ plan: false, acceptanceAuthor: false })).report.status).toBe('succeeded');
  });

  it('reads an executed failure from each runner, and nothing from a load error', () => {
    const cases: [TestRunner, string, string][] = [
      ['vitest', '      Tests  1 failed | 2 passed (3)', ' ❯ tests/a.test.ts (0 test)\n Test Files  1 failed (1)\n      Tests  no tests'],
      ['jest', 'Tests:       1 failed, 1 total', 'Test suite failed to run\nTests:       0 total'],
      ['pytest', '==== 1 failed in 0.02s ====', '==== 1 error in 0.02s ===='],
      ['gotest', '--- FAIL: TestX (0.00s)', 'FAIL ./x [build failed]'],
      ['node-test', 'not ok 1 - adds', 'not ok 1 - /tmp/w/tests/a.test.ts'],
      [null, '  1 failing', 'sh: syntax error'],
    ];
    for (const [runner, ran, notRun] of cases) {
      expect(reportedFailedTest(ran, 'tests/a.test.ts', runner), `${runner} ran`).toBe(true);
      expect(reportedFailedTest(notRun, 'tests/a.test.ts', runner), `${runner} not run`).toBe(false);
    }
  });

  it('tells test files from the fixtures and helpers beside them', () => {
    const names = (rels: string[], runner: TestRunner): string[] => testFilesOf(rels.map((rel) => ({ rel })), runner).map((f) => f.rel);
    expect(names(['t/a.test.ts', 't/helper.ts', 't/data.json'], 'vitest')).toEqual(['t/a.test.ts']);
    expect(names(['tests/test_a.py', 'tests/conftest.py'], 'pytest')).toEqual(['tests/test_a.py']);
    // A repository's own naming convention: nothing is dropped but data.
    expect(names(['checks/a.ts', 'checks/a.snap', 'checks/fixtures/x.ts'], 'vitest')).toEqual(['checks/a.ts']);
    expect(names(['p/a_test.go', 'p/helper.go'], 'gotest')).toEqual(['p/a_test.go', 'p/helper.go']);
  });

  it('a repository with no testFiles command gets a note instead of an author run', async () => {
    const { agent, go } = setup({ profile: 'verification:\n  - grep -q fixed app.txt\n' });
    const { report } = await go({ plan: false });
    expect(agent.authorRuns).toHaveLength(0);
    expect(report.generatedAcceptance?.note).toMatch(/no testFiles command/);
    expect(report.status).toBe('succeeded');
  });

  it('person-written cases stay anonymous next to generated ones', () => {
    const merged = mergeSealed(undefined, 0, [{ passed: false, detail: 'exit 1', isolated: true }, { passed: false, detail: 'exit 1', isolated: true, title: 'tests/a.sh: the total is shown' }, { passed: true, detail: 'passed', isolated: true, title: 'tests/b.sh: x' }]);
    expect(merged).toEqual({ status: 'failed', total: 3, passed: 1, failedCases: [1, 2], failedTitles: ['tests/a.sh: the total is shown'] });
    expect(sealedFeedback(merged)).toMatch(/2 of 3 failed \(case 1, 2\)[\s\S]*- tests\/a\.sh: the total is shown$/);
  });
});
