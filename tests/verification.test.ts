import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { Profile } from '../src/config.js';
import { acceptanceDirs, detectRunner, mergeSealed, reportedAsRun, runOverlay, sealedFeedback, stageHiddenJourneys } from '../src/verification/acceptance.js';
import { apiSummary, loadOpenapi, validateResponse } from '../src/verification/api.js';
import { findUnsafeOutput, HostBench } from '../src/verification/bench.js';
import { judgeBlackbox, runJourneySet, startApp } from '../src/verification/browser.js';
import { journeyProblems } from '../src/verification/journeys.js';
import { checkReview, reviewFeedback } from '../src/verification/reviewer.js';
import { mandatoryFailures, runSetup, runVerification } from '../src/verification/runner.js';
import { cleanupTemps, REPO_ROOT, tempDir } from './helpers.js';

const benches: HostBench[] = [];
afterEach(async () => {
  for (const b of benches.splice(0)) await b.stop();
  cleanupTemps();
});

const SAMPLE = join(REPO_ROOT, 'examples', 'sample-app');
const FIXED = join(REPO_ROOT, 'examples', 'scenario', 'round-1', 'src', 'cart.js');
let nextPort = 4400 + Math.floor(Math.random() * 400);

function profile(over: Record<string, unknown> = {}): Profile {
  const base = { setup: [], verification: [], env: {}, blackbox: { required: false }, acceptance: { required: false }, review: { required: true }, commandTimeoutMinutes: 1, policy: {} };
  return { ...base, ...over } as unknown as Profile;
}
function sampleApp(fixed: boolean): { dir: string; profile: Profile; bench: HostBench; artifacts: string } {
  const dir = join(tempDir(), 'app');
  cpSync(SAMPLE, dir, { recursive: true });
  if (fixed) cpSync(FIXED, join(dir, 'src', 'cart.js'));
  const port = nextPort++;
  const p = profile({ ...(parse(readFileSync(join(REPO_ROOT, 'profiles', 'sample-app.yaml'), 'utf8')) as object), setup: [], env: { PORT: String(port) }, readiness: { url: `http://localhost:${port}/health`, timeoutSeconds: 20 } });
  const bench = new HostBench(dir, p.env);
  benches.push(bench);
  return { dir, profile: p, bench, artifacts: tempDir() };
}

describe('deterministic verification', () => {
  it('uses real exit codes and captures output, duration and a log for every command', async () => {
    const dir = tempDir();
    const artifacts = tempDir();
    const bench = new HostBench(dir);
    const p = profile({ setup: ['echo installing'], verification: ['echo lint ok', { name: 'unit tests', run: 'echo "2 failed" >&2; exit 3' }, { run: 'exit 1', mandatory: false }, 'echo still runs'] });
    expect((await runSetup(bench, p, { artifacts, rel: 'round-0' })).map((c) => c.status)).toEqual(['passed']);
    const checks = await runVerification(bench, p, { artifacts, rel: 'round-0' });
    expect(checks.map((c) => [c.id, c.status, c.exitCode, c.mandatory])).toEqual([
      ['verify:1', 'passed', 0, true],
      ['verify:2', 'failed', 3, true],
      ['verify:3', 'failed', 1, false],
      // A failure does not stop the list: one repair round sees every failing command.
      ['verify:4', 'passed', 0, true],
    ]);
    expect(checks[1]!.tail).toContain('2 failed');
    expect(readFileSync(join(artifacts, checks[1]!.log), 'utf8')).toContain('2 failed');
    expect(checks[0]!.durationMs).toBeGreaterThanOrEqual(0);
    // Only the mandatory failure blocks.
    expect(mandatoryFailures(checks).map((c) => c.id)).toEqual(['verify:2']);
  });

  it('a command that cannot start is "could not run", and a slow one times out: neither is a pass', async () => {
    const bench = new HostBench(tempDir());
    const artifacts = tempDir();
    const checks = await runVerification(bench, profile({ commandTimeoutMinutes: 0.01, verification: ['definitely-not-a-command-xyz', 'sleep 30'] }), { artifacts, rel: 'r' });
    expect(checks.map((c) => c.status)).toEqual(['could_not_run', 'timed_out']);
    expect(checks[1]!.exitCode).toBeNull();
    expect(mandatoryFailures(checks).length).toBe(2);
  });

  it('a failed setup stops the setup list', async () => {
    const setup = await runSetup(new HostBench(tempDir()), profile({ setup: ['exit 4', 'echo never'] }), { artifacts: tempDir(), rel: 'r' });
    expect(setup.map((c) => c.status)).toEqual(['failed']);
  });

  it('runs commands without the orchestrator credentials, and redacts what a command prints', async () => {
    process.env.FACTORY_GITHUB_TOKEN = 'ghp_must_not_leak_0123456789abcdefghij';
    process.env.JIRA_API_TOKEN = 'jira_must_not_leak';
    process.env.ANTHROPIC_API_KEY_TEST_COPY = 'sk-ant-must-not-leak';
    try {
      const artifacts = tempDir();
      const [env, leak] = await runVerification(new HostBench(tempDir(), { NODE_ENV: 'test' }), profile({ verification: ['env', 'echo "password=hunter2hunter2"; exit 1'] }), { artifacts, rel: 'r' });
      const seen = readFileSync(join(artifacts, env!.log), 'utf8');
      expect(seen).not.toContain('must_not_leak');
      expect(seen).not.toContain('must-not-leak');
      expect(seen).toContain('NODE_ENV=test');
      expect(leak!.tail).toContain('password=[redacted]');
    } finally {
      delete process.env.FACTORY_GITHUB_TOKEN;
      delete process.env.JIRA_API_TOKEN;
      delete process.env.ANTHROPIC_API_KEY_TEST_COPY;
    }
  });

  it('keeps named artifacts and refuses a symbolic link among them', async () => {
    const dir = tempDir();
    const artifacts = tempDir();
    const p = profile({ verification: [{ run: 'mkdir -p out && echo report > out/report.txt', artifacts: ['out', 'missing'] }, { run: 'mkdir -p bad && ln -s /etc/passwd bad/link', artifacts: ['bad'] }] });
    const [good, bad] = await runVerification(new HostBench(dir), p, { artifacts, rel: 'r' });
    expect(good!.artifacts.length).toBe(1);
    expect(readFileSync(join(artifacts, good!.artifacts[0]!, 'report.txt'), 'utf8')).toBe('report\n');
    expect(bad!.artifacts).toEqual([]);
    expect(findUnsafeOutput(join(dir, 'bad'))).toMatch(/symbolic link/);
  });
});

describe('API verification against the sample application', () => {
  it('starts the application, waits for readiness, runs HTTP journeys and validates responses against OpenAPI', async () => {
    const { profile: p, bench, artifacts } = sampleApp(true);
    const app = await startApp(bench, p, artifacts, 'round-0');
    expect(app.ready).toBe(true);
    // The HTTP journey only, so this test needs no browser.
    const cases = join(tempDir(), 'cases');
    mkdirSync(cases);
    cpSync(join(REPO_ROOT, 'journeys/sample-app/001-health-and-checkout.json'), join(cases, '001-health-and-checkout.json'));
    const set = await runJourneySet(bench, p, app, cases, { artifacts, capturesRel: 'round-0/blackbox' });
    expect(set).toMatchObject({ status: 'passed', detail: '1 of 1 journeys passed' });
    expect(apiSummary(set.results)).toEqual({ httpJourneys: 1, browserJourneys: 0, contractChecked: 2 });
    expect(readFileSync(join(artifacts, 'round-0/blackbox/001-health-and-checkout.network.log'), 'utf8')).toContain('POST /checkout -> 200');
    expect(judgeBlackbox(p, app, set).status).toBe('passed');
  });

  it('a failing journey fails with its reason; a hidden set leaves nothing on disk', async () => {
    const { profile: p, bench, artifacts } = sampleApp(false);
    const app = await startApp(bench, p, artifacts, 'r');
    const hidden = join(tempDir(), 'hidden');
    expect(stageHiddenJourneys([join(REPO_ROOT, 'examples/acceptance/sample-app/_always')], hidden)).toBe(2);
    const set = await runJourneySet(bench, p, app, hidden, { artifacts });
    expect(set.status).toBe('failed');
    expect(set.results.map((r) => r.passed)).toEqual([false, false]);
    expect(set.evidenceDir).toBeUndefined();
    expect(readdirSync(artifacts)).toEqual(['r']);
    expect(readdirSync(join(artifacts, 'r'))).toEqual(['logs']);
  });

  it('supports sign-in with test credentials: a saved value is used by later steps', async () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'server.mjs'), `import http from 'node:http';
http.createServer((q, s) => {
  const j = (c, b) => s.writeHead(c, { 'content-type': 'application/json' }).end(JSON.stringify(b));
  if (q.url === '/login' && q.method === 'POST') return j(200, { session: { token: 'test-session-1' } });
  if (q.url === '/me/test-session-1') return q.headers.authorization === 'Bearer test-session-1' ? j(200, { user: 'test-user' }) : j(401, { error: 'no' });
  j(404, {});
}).listen(Number(process.env.PORT));`);
    const port = nextPort++;
    const p = profile({ start: 'node server.mjs', env: { PORT: String(port) }, readiness: { url: `http://localhost:${port}/`, timeoutSeconds: 20 } });
    const bench = new HostBench(dir, p.env);
    benches.push(bench);
    const cases = join(tempDir(), 'cases');
    mkdirSync(cases);
    writeFileSync(join(cases, '001.json'), JSON.stringify({ name: 'signed-in call', steps: [
      { method: 'POST', path: '/login', body: { user: 'test-user', password: 'test-password' }, save: { token: 'session.token' }, expect: { status: 200 } },
      { path: '/me/{{token}}', headers: { authorization: 'Bearer {{token}}' }, expect: { status: 200, json: { user: 'test-user' } } },
      { path: '/me/test-session-1', expect: { status: 401 } },
    ] }));
    const artifacts = tempDir();
    const set = await runJourneySet(bench, p, await startApp(bench, p, artifacts, 'r'), cases, { artifacts, capturesRel: 'r/bb' });
    expect(set.status).toBe('passed');
  });

  it('an application that never becomes ready, or exits, is "could not run": never a pass and never a failed journey', async () => {
    const dir = tempDir();
    const port = nextPort++;
    const p = profile({ start: 'echo boom; exit 1', readiness: { url: `http://localhost:${port}/`, timeoutSeconds: 5 } });
    const bench = new HostBench(dir);
    benches.push(bench);
    const artifacts = tempDir();
    const app = await startApp(bench, p, artifacts, 'r');
    expect(app).toMatchObject({ ready: false });
    expect(app.detail).toMatch(/exited before the application answered/);
    expect(readFileSync(join(artifacts, app.log), 'utf8')).toContain('boom');
    const set = await runJourneySet(bench, p, app, join(REPO_ROOT, 'journeys', 'sample-app'), { artifacts, capturesRel: 'r/bb' });
    expect(set.status).toBe('could_not_run');
    expect(judgeBlackbox(p, app, set)).toMatchObject({ status: 'could_not_run' });
  });

  it('a journey whose request cannot be sent errors the set instead of failing it', async () => {
    const p = profile({ start: 'true' });
    const bench = new HostBench(tempDir());
    const set = await runJourneySet(bench, p, { ready: true, detail: '', baseUrl: 'http://127.0.0.1:9', log: '', durationMs: 0 }, join(REPO_ROOT, 'journeys', 'sample-app'), { artifacts: tempDir(), capturesRel: 'bb' });
    expect(set.status).toBe('could_not_run');
    expect(set.detail).toMatch(/could not be sent/);
  });

  it('the black-box gate: not configured is allowed only when not required', () => {
    const none = { status: 'none' as const, results: [], detail: '' };
    expect(judgeBlackbox(profile(), undefined, none).status).toBe('not_configured');
    expect(judgeBlackbox(profile({ blackbox: { required: true } }), undefined, none).status).toBe('could_not_run');
    expect(judgeBlackbox(profile({ start: 'x', blackbox: { required: true } }), { ready: true, detail: 'ok', baseUrl: '', log: '', durationMs: 1 }, none).status).toBe('could_not_run');
    expect(judgeBlackbox(profile({ start: 'x' }), { ready: true, detail: 'ok', baseUrl: '', log: '', durationMs: 1 }, none).status).toBe('passed');
    // Journeys exist but nothing says how to start the application: that is a gap, not a pass.
    expect(judgeBlackbox(profile(), undefined, { status: 'could_not_run', results: [], detail: 'x' }).status).toBe('could_not_run');
  });

  it('validates responses against an OpenAPI document', () => {
    const spec = loadOpenapi(join(SAMPLE, 'openapi.json'));
    expect(validateResponse(spec, 'POST', '/checkout', 200, '{"totalCents":900}')).toEqual({ checked: true, errors: [] });
    expect(validateResponse(spec, 'POST', '/checkout', 200, '{"totalCents":"900"}').errors[0]).toMatch(/totalCents must be integer/);
    expect(validateResponse(spec, 'POST', '/checkout', 200, '{"totalCents":1,"extra":true}').errors[0]).toMatch(/additional properties/);
    // A reference is followed.
    expect(validateResponse(spec, 'POST', '/checkout', 400, '{"errors":[]}').errors[0]).toMatch(/must NOT have fewer than 1 items/);
    expect(validateResponse(spec, 'POST', '/checkout', 500, '{}').errors[0]).toMatch(/status 500 is not documented/);
    expect(validateResponse(spec, 'POST', '/checkout', 200, 'not json').errors[0]).toMatch(/not JSON/);
    expect(validateResponse(spec, 'GET', '/unknown', 200, '{}')).toEqual({ checked: false, errors: [] });
    const templated = { paths: { '/orders/{id}': { get: { responses: { '2XX': { content: { 'application/json': { schema: { type: 'object', properties: { note: { type: 'string', nullable: true }, self: { $ref: '#/paths/~1orders~1{id}' } } } } } } } } } } };
    expect(validateResponse(templated, 'get', '/orders/42?x=1', 200, '{"note":null}')).toEqual({ checked: true, errors: [] });
    expect(validateResponse(templated, 'get', '/orders/42', 200, '{"note":5}').checked).toBe(true);
    expect(validateResponse(templated, 'get', '/orders/42', 200, '{"note":5}').errors.length).toBeGreaterThan(0);
  });

  it('rejects journey files that are not data, or that assert nothing', () => {
    const dir = tempDir();
    writeFileSync(join(dir, '001.json'), JSON.stringify({ name: 'script', steps: [{ evaluate: 'fetch("https://example.invalid")' }] }));
    writeFileSync(join(dir, '002.json'), JSON.stringify({ name: 'no assertion', steps: [{ open: '/' }] }));
    writeFileSync(join(dir, '003.json'), '{ not json');
    writeFileSync(join(dir, '004.json'), JSON.stringify({ name: 'two locators', steps: [{ click: { role: 'button', css: '#x' }, expect: { visible: ['ok'] } }] }));
    writeFileSync(join(dir, '005.json'), JSON.stringify({ name: 'fine', steps: [{ open: '/', expect: { visible: ['Checkout'] } }] }));
    const problems = journeyProblems(dir);
    expect(problems.map((p) => p.slice(0, 8))).toEqual(['001.json', '002.json', '003.json', '004.json']);
    expect(problems[1]).toMatch(/asserts nothing/);
  });
});

// The headless Chromium build that the pinned playwright-core expects, as its own browsers.json names it.
const chromium = (() => {
  try {
    const browsers = JSON.parse(readFileSync(join(REPO_ROOT, 'node_modules/playwright-core/browsers.json'), 'utf8')) as { browsers: { name: string; revision: string }[] };
    const revision = browsers.browsers.find((b) => b.name === 'chromium-headless-shell')?.revision;
    const cache = process.env.PLAYWRIGHT_BROWSERS_PATH ?? join(process.env.HOME ?? '', process.platform === 'darwin' ? 'Library/Caches/ms-playwright' : '.cache/ms-playwright');
    return existsSync(join(cache, `chromium_headless_shell-${revision}`));
  } catch {
    return false;
  }
})();

describe('browser verification (needs Chromium: npx playwright-core install chromium-headless-shell)', () => {
  it.skipIf(!chromium)('drives a real browser and keeps screenshots, a video, a trace, console and network logs', async () => {
    const { profile: p, bench, artifacts } = sampleApp(true);
    const app = await startApp(bench, p, artifacts, 'r');
    const cases = join(tempDir(), 'cases');
    mkdirSync(cases);
    writeFileSync(join(cases, '001-pay.json'), JSON.stringify({ name: 'a visitor pays for one tea, then is refused for none', steps: [
      { open: '/', expect: { status: 200, visible: ['Checkout'] } },
      { click: { role: 'button', name: 'Pay' }, expect: { visible: ['Order placed: 450 cents'], notVisible: ['Cannot check out'] } },
      { fill: { label: 'Quantity', value: '0' } },
      { click: { css: '#pay' }, expect: { visible: ['Cannot check out: quantity must be a positive whole number'] } },
    ] }));
    const set = await runJourneySet(bench, p, app, cases, { artifacts, capturesRel: 'r/blackbox' });
    expect(set.results[0]?.failures).toEqual([]);
    expect(set.status).toBe('passed');
    expect(set.results[0]).toMatchObject({ browser: true, passed: true });
    const kept = readdirSync(join(artifacts, 'r/blackbox')).sort();
    expect(kept).toEqual(expect.arrayContaining(['001-pay-01.jpg', '001-pay-04.jpg', '001-pay.trace.zip', '001-pay.webm', '001-pay.network.log', '001-pay.console.log']));
    // The refused checkout is a 400 the browser saw: reported, not judged.
    expect(set.results[0]!.observed.join(' ')).toMatch(/HTTP 400 \/checkout/);
  }, 120_000);

  it.skipIf(!chromium)('a missing element fails the journey with a full-page screenshot', async () => {
    const { profile: p, bench, artifacts } = sampleApp(true);
    const app = await startApp(bench, p, artifacts, 'r');
    const cases = join(tempDir(), 'cases');
    mkdirSync(cases);
    writeFileSync(join(cases, '001.json'), JSON.stringify({ name: 'wrong text', steps: [{ open: '/', expect: { visible: ['This text is not on the page'] } }] }));
    const set = await runJourneySet(new HostBench(tempDir(), { STEP_TIMEOUT_MS: '1500' }), p, app, cases, { artifacts, capturesRel: 'r/bb' });
    expect(set.status).toBe('failed');
    expect(set.results[0]!.failures[0]).toMatch(/is not visible on the page/);
    expect(readdirSync(join(artifacts, 'r/bb'))).toContain('001-failed-full-page.jpg');
  }, 120_000);
});

describe('hidden acceptance', () => {
  it('finds standing and per-task cases outside the workspace, and refuses odd names', () => {
    const root = join(REPO_ROOT, 'examples', 'acceptance');
    const dirs = acceptanceDirs(root, 'sample-app', 'manual-x');
    expect(dirs.journeyDirs.length).toBe(1);
    expect(dirs.overlayDirs.length).toBe(1);
    expect(acceptanceDirs(root, 'other', 'T-1')).toEqual({ journeyDirs: [], overlayDirs: [] });
    expect(acceptanceDirs(root, '..', '../sample-app')).toEqual({ journeyDirs: [], overlayDirs: [] });
  });

  it('runs hidden test files by name on a fresh copy: they fail on the unfixed code and pass on the fixed code', async () => {
    const overlay = [join(REPO_ROOT, 'examples/acceptance/sample-app/_always/overlay')];
    const broken = sampleApp(false);
    expect(await runOverlay(broken.bench, broken.profile, overlay)).toMatchObject({ passed: false, isolated: false });
    const fixed = sampleApp(true);
    expect(await runOverlay(fixed.bench, fixed.profile, overlay)).toMatchObject({ passed: true, detail: 'passed' });
  });

  it('a run that exits 0 without running the hidden files does not pass', async () => {
    const { bench, profile: p } = sampleApp(true);
    const overlay = [join(REPO_ROOT, 'examples/acceptance/sample-app/_always/overlay')];
    // A candidate whose test command ignores the files it is given.
    const out = await runOverlay(bench, { ...p, testFiles: 'true' }, overlay);
    expect(out.passed).toBe(false);
    expect(out.detail).toMatch(/did not report running 1 of 1 hidden test file/);
    expect((await runOverlay(bench, { ...p, testFiles: undefined }, overlay)).passed).toBeNull();
    expect((await runOverlay(bench, { ...p, setup: ['exit 1'] }, overlay)).passed).toBeNull();
  });

  it('reads each test runner own report of what ran', () => {
    expect(detectRunner('npx vitest run')).toBe('vitest');
    expect(detectRunner('node --test')).toBe('node-test');
    // Seen on a real repository: the same runner, started through a TypeScript loader.
    expect(detectRunner('npx tsx --test')).toBe('node-test');
    expect(detectRunner('node --import tsx --test')).toBe('node-test');
    expect(detectRunner('PATH="$PWD/.venv/bin:$PATH" python -m pytest -q')).toBe('pytest');
    expect(detectRunner('sh run-tests.sh')).toBeNull();
    expect(reportedAsRun(' ✓ src/hidden.test.ts (3 tests) 4ms', 'src/hidden.test.ts', 'vitest')).toBe(true);
    expect(reportedAsRun(' ↓ src/hidden.test.ts (3 tests | 3 skipped)', 'src/hidden.test.ts', 'vitest')).toBe(false);
    expect(reportedAsRun('No test files found for src/hidden.test.ts', 'src/hidden.test.ts', 'vitest')).toBe(false);
    expect(reportedAsRun('PASS src/hidden.test.js\nTests:       2 passed, 2 total', 'src/hidden.test.js', 'jest')).toBe(true);
    expect(reportedAsRun('PASS src/other.test.js\nTests:       2 passed, 2 total', 'src/hidden.test.js', 'jest')).toBe(false);
    expect(reportedAsRun('tests/test_hidden.py::test_a PASSED\ntests/test_hidden.py::test_b SKIPPED', 'tests/test_hidden.py', 'pytest')).toBe(false);
    expect(reportedAsRun('ℹ tests 2\nℹ pass 2\nℹ fail 0\nℹ skipped 0\nℹ todo 0', 'test/h.test.js', 'node-test')).toBe(true);
    expect(reportedAsRun('ℹ tests 2\nℹ pass 1\nℹ fail 0\nℹ skipped 1', 'test/h.test.js', 'node-test')).toBe(false);
    expect(reportedAsRun('ℹ tests 0\nℹ pass 0\nℹ fail 0', 'test/h.test.js', 'node-test')).toBe(false);
  });

  it('reports counts and case numbers only, and never counts "did not run" as a pass', () => {
    const jr = (passed: boolean) => ({ file: '001.json', name: 'SECRET CASE NAME', passed, failures: passed ? [] : ['SECRET FAILURE TEXT'], browser: false, errored: false, evidence: [], observed: [], contractChecked: 0 });
    const failed = mergeSealed({ status: 'failed', results: [jr(true), jr(false)], detail: 'x' }, 2, { passed: false, detail: 'exit 1', isolated: true });
    expect(failed).toEqual({ status: 'failed', total: 3, passed: 1, failedCases: [2, 3] });
    const fb = sealedFeedback(failed);
    expect(fb).toMatch(/2 of 3 failed \(case 2, 3\)/);
    expect(JSON.stringify([failed, fb])).not.toMatch(/SECRET/);
    expect(mergeSealed({ status: 'passed', results: [jr(true)], detail: '' }, 1, { passed: null, detail: 'setup failed', isolated: false })).toMatchObject({ status: 'did_not_run', total: 2, passed: 1 });
    expect(mergeSealed({ status: 'could_not_run', results: [], detail: '2 case(s) could not run' }, 2, undefined)).toMatchObject({ status: 'did_not_run', total: 2, passed: 0 });
    expect(mergeSealed(undefined, 0, undefined).status).toBe('none');
    expect(mergeSealed({ status: 'passed', results: [jr(true)], detail: '' }, 1, { passed: true, detail: 'passed', isolated: true })).toEqual({ status: 'passed', total: 2, passed: 2, failedCases: [] });
  });
});

describe('independent review', () => {
  const passed = new Set(['verify:1', 'verify:2']);
  const base = { verdict: 'approve', summary: 'ok', reliedOn: ['verify:2'], findings: [], criteria: [] };

  it('accepts an approval that cites a passing check', () => {
    expect(checkReview(base, passed)).toMatchObject({ valid: true, passed: true });
  });

  it('discards a review with the wrong shape, no citation, or a citation of evidence that does not exist', () => {
    expect(checkReview({ verdict: 'lgtm' }, passed)).toMatchObject({ valid: false, passed: false });
    expect(checkReview('approve', passed).valid).toBe(false);
    expect(checkReview(undefined, passed).valid).toBe(false);
    expect(checkReview({ ...base, reliedOn: [] }, passed).problems[0]).toMatch(/must cite at least one passing check/);
    expect(checkReview({ ...base, reliedOn: ['verify:9'] }, passed).problems[0]).toMatch(/missing or did not pass: verify:9/);
  });

  it('does not pass on a request for changes, or on an approval that still lists a blocker', () => {
    const blocker = { severity: 'blocker', category: 'security', file: 'src/a.js', summary: 'SQL built by concatenation', fix: 'src/a.js: bind the id as a parameter' };
    expect(checkReview({ ...base, verdict: 'request_changes', findings: [blocker] }, passed)).toMatchObject({ valid: true, passed: false });
    expect(checkReview({ ...base, findings: [blocker] }, passed)).toMatchObject({ valid: true, passed: false });
    expect(checkReview({ ...base, findings: [{ severity: 'minor', category: 'other', summary: 'naming' }] }, passed).passed).toBe(true);
    const fb = reviewFeedback({ ...base, verdict: 'request_changes', findings: [blocker as never, { severity: 'info', category: 'other', summary: 'not sent back' }], criteria: [{ criterion: 'Empty carts are refused', verdict: 'not_met', evidence: '' }] } as never);
    expect(fb).toContain('src/a.js: bind the id as a parameter');
    expect(fb).toContain('Not met: Empty carts are refused');
    expect(fb).not.toContain('not sent back');
  });
});
