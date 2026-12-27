// Tests against a real Docker daemon. They build and pull images, so they run only when asked for:
//   TFL_DOCKER_TESTS=1 npx vitest run tests/docker.test.ts
import { execFileSync, spawnSync } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterAll, afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { CODER_DENIED, CODER_TOOLS } from '../src/claude.js';
import { parseProfile, type Profile } from '../src/config.js';
import { runMutation } from '../src/verification/mutation.js';
import { runFactory } from '../src/factory.js';
import { DockerClaude } from '../src/sandbox.js';
import { runOverlay } from '../src/verification/acceptance.js';
import { DockerBench } from '../src/verification/bench.js';
import { runJourneySet, startApp } from '../src/verification/browser.js';
import { runVerification } from '../src/verification/runner.js';
import { cleanupTemps, FakeAgent, FakeHost, makeFactory, makeRemote, REPO_ROOT, tempDir } from './helpers.js';

const enabled = process.env.TFL_DOCKER_TESTS === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const benches: DockerBench[] = [];
afterEach(async () => {
  for (const b of benches.splice(0)) await b.stop();
  cleanupTemps();
});

function sample(fixed: boolean): { dir: string; profile: Profile; bench: DockerBench; artifacts: string } {
  const dir = join(tempDir(), 'app');
  cpSync(join(REPO_ROOT, 'examples/sample-app'), dir, { recursive: true });
  if (fixed) cpSync(join(REPO_ROOT, 'examples/scenario/round-1/src/cart.js'), join(dir, 'src/cart.js'));
  const raw = parse(readFileSync(join(REPO_ROOT, 'profiles/sample-app.yaml'), 'utf8')) as Record<string, unknown>;
  const profile = { ...raw, blackbox: { required: false }, acceptance: { required: false }, review: { required: true }, commandTimeoutMinutes: 5, policy: {} } as unknown as Profile;
  const bench = new DockerBench('tfl-verify:1', dir, profile.env);
  benches.push(bench);
  return { dir, profile, bench, artifacts: tempDir() };
}

describe.skipIf(!enabled)('verification in a container (real Docker)', () => {
  it('runs the profile commands on a copy of the candidate, with no host mount and no orchestrator credentials', async () => {
    const { profile, bench, artifacts, dir } = sample(true);
    process.env.FACTORY_GITHUB_TOKEN = 'ghp_must_not_leak_0123456789abcdefghij';
    try {
      const checks = await runVerification(bench, { ...profile, verification: [...profile.verification, 'env', 'echo changed > src/in-container.txt'] }, { artifacts, rel: 'r' });
      expect(checks.map((c) => c.status)).toEqual(['passed', 'passed', 'passed', 'passed']);
      expect(readFileSync(join(artifacts, checks[2]!.log), 'utf8')).not.toContain('must_not_leak');
      // What a command writes stays in the container: the host checkout is a source, not a mount.
      expect(existsSync(join(dir, 'src/in-container.txt'))).toBe(false);
      const name = (bench as unknown as { name: string }).name;
      expect(JSON.parse(docker('inspect', '--format', '{{json .Mounts}}', name))).toEqual([]);
      expect(docker('inspect', '--format', '{{.HostConfig.Privileged}}', name)).toBe('false');
    } finally {
      delete process.env.FACTORY_GITHUB_TOKEN;
    }
  }, 300_000);

  it('starts the application and runs HTTP and browser journeys inside the container, keeping the evidence', async () => {
    const { profile, bench, artifacts } = sample(true);
    const app = await startApp(bench, profile, artifacts, 'r');
    expect(app.ready).toBe(true);
    const set = await runJourneySet(bench, profile, app, join(REPO_ROOT, 'journeys/sample-app'), { artifacts, capturesRel: 'r/blackbox' });
    expect(set.results.flatMap((r) => r.failures)).toEqual([]);
    expect(set.status).toBe('passed');
    expect(set.results.map((r) => r.browser)).toEqual([false, true]);
    expect(set.results[0]!.contractChecked).toBe(2);
    expect(readdirSync(join(artifacts, 'r/blackbox'))).toEqual(expect.arrayContaining(['002-pay-in-browser.webm', '002-pay-in-browser.trace.zip', '002-pay-in-browser-01.jpg']));
    await bench.appLog(join(artifacts, app.log));
    expect(existsSync(join(artifacts, app.log))).toBe(true);
  }, 300_000);

  it('runs hidden test files off the network, and the candidate cannot read the hidden journeys', async () => {
    const overlay = [join(REPO_ROOT, 'examples/acceptance/sample-app/_always/overlay')];
    const broken = sample(false);
    expect(await runOverlay(broken.bench, broken.profile, overlay)).toMatchObject({ passed: false, isolated: true });
    const fixed = sample(true);
    expect(await runOverlay(fixed.bench, fixed.profile, overlay)).toMatchObject({ passed: true, isolated: true });
    // After the cut, nothing in that container can reach the outside.
    expect((await fixed.bench.exec(`node -e "fetch('https://registry.npmjs.org').then(()=>process.exit(0),()=>process.exit(7))"`)).code).toBe(7);

    // Hidden journey cases are copied to a root-only folder: the candidate's user cannot list or read them.
    const withApp = sample(true);
    const app = await startApp(withApp.bench, withApp.profile, withApp.artifacts, 'r');
    const hidden = join(tempDir(), 'hidden');
    mkdirSync(hidden);
    writeFileSync(join(hidden, '001.json'), JSON.stringify({ name: 'while the cases are present, the candidate user cannot read them', steps: [{ path: '/health', expect: { status: 200 } }] }));
    const set = await runJourneySet(withApp.bench, withApp.profile, app, hidden, { artifacts: withApp.artifacts });
    expect(set.status).toBe('passed');
    expect((await withApp.bench.exec('ls -d /cases-* 2>/dev/null | wc -l')).stdout.trim()).toBe('0');
    expect((await withApp.bench.exec('id -u')).stdout.trim()).not.toBe('0');
  }, 300_000);
});

describe.skipIf(!enabled)('the agent sandbox (real Docker, a probe in place of Claude Code)', () => {
  const image = 'tfl-test-probe-agent:1';
  let sandbox: DockerClaude | null = null;
  afterAll(async () => {
    await sandbox?.dispose();
    spawnSync('docker', ['rmi', '-f', image], { stdio: 'ignore' });
  });

  it('gives the agent its workspace and the model proxy, and nothing else', async () => {
    // An image whose `claude` reports what it can see and reach, then answers like the real CLI.
    const ctx = tempDir();
    writeFileSync(join(ctx, 'claude'), `#!/usr/bin/env node
const fs = require('fs');
const reach = (url, opts) => fetch(url, { signal: AbortSignal.timeout(4000), ...opts }).then((r) => r.status, (e) => 'unreachable');
(async () => {
  const prompt = fs.readFileSync(0, 'utf8');
  const proxy = process.env.ANTHROPIC_BASE_URL;
  const facts = {
    prompt,
    args: process.argv.slice(2),
    uid: process.getuid(),
    envNames: Object.keys(process.env).sort(),
    key: process.env.ANTHROPIC_API_KEY,
    dockerSocket: fs.existsSync('/var/run/docker.sock'),
    rootWritable: (() => { try { fs.writeFileSync('/usr/x', 'x'); return true; } catch { return false; } })(),
    proxyHealth: await reach(proxy + '/healthz'),
    proxyWrongToken: await reach(proxy + '/v1/messages', { method: 'POST', headers: { 'x-api-key': 'wrong' }, body: '{}' }),
    proxyOtherApi: await reach(proxy + '/v1/files', { method: 'POST', headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY }, body: '{}' }),
    internetDirect: await reach('https://example.com'),
    hostGateway: await reach('http://host.docker.internal:22'),
  };
  fs.writeFileSync('/workspace/app.txt', 'fixed in the sandbox\\n');
  console.log(JSON.stringify({ type: 'result', subtype: 'success', is_error: false, num_turns: 1, total_cost_usd: 0, result: JSON.stringify(facts) }));
})();
`, { mode: 0o755 });
    writeFileSync(join(ctx, 'Dockerfile'), 'FROM node:22-alpine\nCOPY claude /usr/local/bin/claude\nRUN chmod +x /usr/local/bin/claude && mkdir -p /workspace /home/agent\n');
    docker('build', '-q', '-t', image, ctx);

    const workspace = join(tempDir(), 'workspace');
    mkdirSync(workspace);
    writeFileSync(join(workspace, 'app.txt'), 'broken\n');
    const logFile = join(tempDir(), 'agent.jsonl');
    sandbox = new DockerClaude({ root: REPO_ROOT, runId: 'test1', image, memory: '512m', model: { kind: 'anthropic', apiKey: 'sk-ant-real-key-that-must-stay-in-the-proxy' } });
    process.env.FACTORY_GITHUB_TOKEN = 'ghp_must_not_leak_0123456789abcdefghij';
    process.env.JIRA_API_TOKEN = 'jira_must_not_leak';
    let r;
    try {
      r = await sandbox.run({ prompt: 'the prompt arrives on stdin', cwd: workspace, model: 'sonnet', maxTurns: 5, timeoutMs: 120_000, allowedTools: CODER_TOOLS, disallowedTools: CODER_DENIED, permissionMode: 'acceptEdits', logFile });
    } finally {
      delete process.env.FACTORY_GITHUB_TOKEN;
      delete process.env.JIRA_API_TOKEN;
    }
    expect(r.error).toBeUndefined();
    expect(r.ok).toBe(true);
    const facts = JSON.parse(r.resultText) as Record<string, unknown> & { envNames: string[]; args: string[] };
    expect(facts.prompt).toBe('the prompt arrives on stdin');
    expect(facts.args).toEqual(expect.arrayContaining(['-p', '--permission-mode', 'acceptEdits']));
    expect(facts.uid).toBe(process.getuid!());
    // The key the agent holds is this run's proxy token, not the real key.
    expect(facts.key).toMatch(/^[0-9a-f]{48}$/);
    expect(JSON.stringify(facts)).not.toMatch(/sk-ant-real-key|must_not_leak/);
    expect(facts.envNames.filter((n) => /GITHUB|JIRA|GH_|AWS|DOCKER/.test(n))).toEqual([]);
    expect(facts.dockerSocket).toBe(false);
    expect(facts.rootWritable).toBe(false);
    // The proxy is reachable and enforces its rules; nothing else is reachable.
    expect(facts.proxyHealth).toBe(200);
    expect(facts.proxyWrongToken).toBe(401);
    expect(facts.proxyOtherApi).toBe(403);
    expect(facts.internetDirect).toBe('unreachable');
    expect(facts.hostGateway).toBe('unreachable');
    // The workspace is the one thing shared with the host, and the file belongs to the host user.
    expect(readFileSync(join(workspace, 'app.txt'), 'utf8')).toBe('fixed in the sandbox\n');

    // A read-only run (the reviewer) cannot write to the workspace.
    const ro = await sandbox.run({ prompt: 'x', cwd: workspace, model: 'sonnet', maxTurns: 5, timeoutMs: 120_000, allowedTools: ['Read'], permissionMode: 'dontAsk', readOnly: true, logFile });
    expect(ro.ok).toBe(false);

    // Everything the run started is gone afterwards.
    const id = (sandbox as unknown as { id: string }).id;
    await sandbox.dispose();
    sandbox = null;
    expect(docker('ps', '-a', '--filter', `name=${id}`, '--format', '{{.Names}}')).toBe('');
    expect(docker('network', 'ls', '--filter', `name=${id}`, '--format', '{{.Name}}')).toBe('');
  }, 600_000);
});

describe.skipIf(!enabled)('mutation testing in a container (real Docker, real StrykerJS)', () => {
  const image = process.env.TFL_VERIFY_IMAGE ?? 'tfl-verify:1';
  const project = (test: string): string => {
    const dir = tempDir();
    mkdirSync(join(dir, 'src/[id]'), { recursive: true });
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'm', type: 'module', scripts: { test } }));
    writeFileSync(join(dir, 'tsconfig.json'), '{ "compilerOptions": { "strict": true } }');
    writeFileSync(join(dir, 'src/a.ts'), 'export const add = (a: number, b: number): number => a + b;\nexport const big = (a: number): boolean => a > 10;\n');
    writeFileSync(join(dir, 'src/[id]/b.js'), 'export const sub = (a, b) => a - b;\n');
    writeFileSync(join(dir, 'a.test.mjs'), "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { add, big } from './src/a.ts';\ntest('a', () => { assert.equal(add(1, 2), 3); assert.equal(big(20), true); });\n");
    // Were any of these loaded, the run would mutate nothing or fail.
    writeFileSync(join(dir, 'stryker.config.json'), '{ "mutate": ["nothing"], "commandRunner": { "command": "false" } }');
    writeFileSync(join(dir, 'stryker.conf.mjs'), 'throw new Error("loaded");\n');
    return dir;
  };
  const mutate = async (dir: string, minutes: number) => {
    const profile = parseProfile({ mutation: { enabled: true, timeoutMinutes: minutes } });
    const bench = new DockerBench(image, dir, {});
    benches.push(bench);
    const artifacts = tempDir();
    return { artifacts, result: await runMutation(bench, profile, { sha: 'abc', targets: { files: ['src/[id]/b.js', 'src/a.ts'], skipped: [] }, artifacts }) };
  };

  it('mutates the named files with the factory\'s configuration and reports what survived', async () => {
    const { result, artifacts } = await mutate(project('node --experimental-strip-types --test a.test.mjs'), 3);
    expect(result.status, `${result.detail}\n${existsSync(join(artifacts, 'mutation/logs/stryker.log')) ? readFileSync(join(artifacts, 'mutation/logs/stryker.log'), 'utf8').slice(-3000) : ''}`).toBe('completed');
    expect(result.counts!.killed).toBeGreaterThan(0);
    expect(new Set(result.survivors!.map((s) => s.file))).toEqual(new Set(['src/[id]/b.js', 'src/a.ts']));
    expect(result.score).toBeGreaterThan(0);
  }, 600_000);

  it('stops at the time limit', async () => {
    const started = Date.now();
    const { result } = await mutate(project('sleep 20 && node --experimental-strip-types --test a.test.mjs'), 0.5);
    expect(result.status).toBe('timed_out');
    expect(Date.now() - started).toBeLessThan(120_000);
  }, 600_000);
});

describe.skipIf(!enabled)('a whole run with the real scanner and mutation testing (real Docker)', () => {
  it('takes a found secret out of the artifacts, and reports mutants for the change that passed', async () => {
    // A shape the real Gitleaks knows and neither `scrub` nor the factory's own screen does. Assembled so this file holds none.
    const token = ['glpat', 'Zk3q9XvL2mNp8RtY5wBc'].join('-');
    const remote = makeRemote(['main'], { 'app.js': 'export const add = (a, b) => 0;\n', 'app.test.mjs': "import { test } from 'node:test';\nimport assert from 'node:assert';\nimport { add } from './app.js';\ntest('add', () => assert.equal(add(1, 2), 3));\n", 'package.json': '{ "type": "module" }\n' });
    const agent = new FakeAgent((cwd, round, req) => {
      writeFileSync(join(cwd, 'app.js'), `export const add = (a, b) => a + b;\n${round === 0 ? `export const t = '${token}';\n` : ''}`);
      mkdirSync(dirname(req.logFile), { recursive: true });
      writeFileSync(req.logFile, `${JSON.stringify({ wrote: token })}\n`);
      return { resultText: `used ${token}` };
    });
    const artifacts = join(tempDir(), 'a');
    const host = new FakeHost();
    const config = makeFactory(remote.url, {
      profile: 'verification:\n  - node --test\nscanners: { gitleaks: true }\nmutation: { enabled: true, command: "node --test", timeoutMinutes: 3 }\n',
      registryExtra: `limits: { baseline: false }\nverification: { mode: docker, image: "${process.env.TFL_VERIFY_IMAGE ?? 'tfl-verify:1'}" }\n`,
    });
    const task = { id: 'manual-x', source: 'manual' as const, title: 'add', description: 'add', acceptanceCriteria: [], comments: [], fields: {} };
    const out = await runFactory({ task, repo: 'app', artifactsDir: artifacts }, { config, agent, codeHost: host });
    expect(out.report.status, out.report.reason).toBe('succeeded');
    expect(out.report.rounds[0]!.gates.find((g) => g.name === 'scan')!.status).toBe('failed');
    expect(out.report.mutation, out.report.mutation?.detail).toMatchObject({ status: 'completed', files: ['app.js'] });
    expect(out.report.mutation!.counts!.killed).toBeGreaterThan(0);
    for (const f of readdirSync(artifacts, { recursive: true }) as string[]) if (statSync(join(artifacts, f)).isFile()) expect(readFileSync(join(artifacts, f), 'utf8'), f).not.toContain(token);
    expect(host.opened[0]!.body).not.toContain(token);
    expect(readFileSync(join(artifacts, 'round-0/logs/agent.jsonl'), 'utf8')).toContain('[redacted:scanned-secret]');
  }, 600_000);
});
