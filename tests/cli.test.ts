import { spawnSync } from 'node:child_process';
import { chmodSync, cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemps, makeRemote, REPO_ROOT, sh, tempDir } from './helpers.js';

afterEach(cleanupTemps);

/** The real CLI as a child process, with a scripted Claude binary and no credentials in its environment. */
function cli(args: string[], env: Record<string, string> = {}): { code: number; out: string; err: string } {
  const r = spawnSync(join(REPO_ROOT, 'node_modules/.bin/tsx'), [join(REPO_ROOT, 'src/cli.ts'), ...args], { cwd: REPO_ROOT, env: { PATH: process.env.PATH!, HOME: process.env.HOME!, ...env }, encoding: 'utf8', timeout: 120_000 });
  return { code: r.status ?? -1, out: r.stdout, err: r.stderr };
}

/** A registry in the factory root (profiles, agents and journeys resolve from there) that authorizes one disposable repository. */
function demoRegistry(extra = ''): { config: string; remote: ReturnType<typeof makeRemote>; claude: string } {
  const dir = tempDir();
  const src = join(dir, 'src');
  cpSync(join(REPO_ROOT, 'examples/sample-app'), src, { recursive: true });
  const files: Record<string, string> = {};
  for (const f of ['package.json', 'openapi.json', 'README.md', '.gitignore', 'src/cart.js', 'src/server.js', 'test/cart.test.js']) files[f] = readFileSync(join(src, f), 'utf8');
  const remote = makeRemote(['main', 'develop'], files);
  const config = join(REPO_ROOT, `repositories.test-${process.pid}-${Math.random().toString(36).slice(2, 8)}.yaml`);
  const port = 4800 + Math.floor(Math.random() * 150);
  writeFileSync(config, `organization: demo\nagent: { mode: host }\n${extra}repositories:\n  sample-app:\n    repository: demo/sample-app\n    url: ${remote.url}\n    jiraProjects: [WEB]\n    profile: sample-app\n    overrides: { env: { PORT: "${port}" }, readiness: { url: "http://localhost:${port}/health" } }\n`);
  toRemove.push(config);
  const scenario = join(dir, 'scenario');
  cpSync(join(REPO_ROOT, 'examples/scenario'), scenario, { recursive: true });
  const claude = join(dir, 'claude');
  writeFileSync(claude, `#!/bin/sh\nexec node "${join(REPO_ROOT, 'examples/fake-claude.mjs')}" --scenario "${scenario}" "$@"\n`);
  chmodSync(claude, 0o755);
  return { config, remote, claude };
}
const toRemove: string[] = [];
afterEach(() => {
  for (const f of toRemove.splice(0)) sh(REPO_ROOT, 'rm', ['-f', f]);
});

describe('the command line', () => {
  it('prints help and rejects bad input with exit code 2', () => {
    expect(cli(['help']).out).toContain('one task, one ephemeral run, one verified draft PR');
    const { config } = demoRegistry();
    expect(cli(['run', '--config', config, '--repo', 'sample-app']).err).toMatch(/exactly one of --task, --spec or --jira/);
    expect(cli(['run', '--config', config, '--jira', 'not-a-key']).code).toBe(2);
    expect(cli(['run', '--config', config, '--task', 'x', '--repo', 'evil/repo']).err).toMatch(/not an authorized repository/);
    expect(cli(['run', '--config', config, '--task', 'x', '--repo', 'sample-app', '--agent-mode', 'vm']).err).toMatch(/host or docker/);
    expect(cli(['run', '--config', config, '--task', 'x', '--repo', 'sample-app', '--bogus']).code).toBe(2);
  });

  it('check validates the shipped registry', () => {
    const r = cli(['check']);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/ok {2}frontend: example-company\/frontend -> https:\/\/github\.com\/example-company\/frontend\.git/);
  });

  it('a Jira ticket from a mocked response resolves its repository by project and stops in a dry run', () => {
    const { config, remote } = demoRegistry();
    const artifacts = join(tempDir(), 'a');
    const r = cli(['run', '--config', config, '--jira', 'WEB-123', '--jira-mock', 'examples/jira', '--dry-run', '--artifacts', artifacts]);
    expect(r.code).toBe(0);
    expect(r.out).toMatch(/Dry run: nothing was changed anywhere/);
    expect(r.out).toMatch(/resolved by jira-project/);
    expect(r.out).toMatch(/`main` at `[0-9a-f]{40}` \(main exists\)/);
    expect(r.err).toMatch(/Jira writes are off for this run/);
    const report = JSON.parse(readFileSync(join(artifacts, 'report.json'), 'utf8')) as { task: { acceptanceCriteria: string[] }; rounds: unknown[] };
    expect(report.task.acceptanceCriteria).toHaveLength(2);
    expect(report.rounds).toEqual([]);
    expect(remote.branches().sort()).toEqual(['develop', 'main']);
  });

  it('refuses to start a real run without model access configured for docker mode, before doing anything', () => {
    const { config } = demoRegistry();
    const r = cli(['run', '--config', config, '--repo', 'sample-app', '--task', 'x', '--local-only', '--agent-mode', 'docker']);
    expect(r.code).toBe(2);
    expect(r.err).toMatch(/agent\.mode docker needs ANTHROPIC_API_KEY/);
  });

  it('runs the whole lifecycle through the real CLI and the Claude wrapper: a failed gate, a repair, a pass, a report', () => {
    const { config, remote, claude } = demoRegistry();
    const artifacts = join(tempDir(), 'a');
    const r = cli(['run', '--config', config, '--repo', 'sample-app', '--spec', 'examples/task.md', '--acceptance', 'examples/acceptance', '--artifacts', artifacts, '--local-only', '--base', 'develop'], { FACTORY_CLAUDE_BIN: claude });
    expect(r.err + r.out).toMatch(/verified_local/);
    expect(r.code).toBe(0);
    const report = JSON.parse(readFileSync(join(artifacts, 'report.json'), 'utf8')) as { status: string; repairAttempts: number; base: { branch: string; selectedBecause: string }; rounds: { passed: boolean; gates: { name: string; status: string }[]; blackbox?: { journeys?: { results: { browser: boolean; passed: boolean }[] } } }[] };
    expect(report).toMatchObject({ status: 'verified_local', repairAttempts: 1, base: { branch: 'develop', selectedBecause: 'explicit override' } });
    expect(report.rounds.map((x) => x.passed)).toEqual([false, true]);
    expect(report.rounds[0]!.gates.find((g) => g.name === 'acceptance')!.status).toBe('failed');
    expect(report.rounds[1]!.gates.map((g) => g.status)).toEqual(['passed', 'passed', 'passed', 'passed', 'passed', 'passed']);
    // One journey over HTTP and one in a real browser.
    expect(report.rounds[1]!.blackbox!.journeys!.results.map((j) => [j.browser, j.passed])).toEqual([[false, true], [true, true]]);
    for (const f of ['report.md', 'change.diff', 'pr-body.md', 'round-0/logs/agent.jsonl', 'round-1/logs/reviewer.jsonl', 'round-1/logs/application.log', 'round-1/blackbox/002-pay-in-browser.webm', 'round-1/blackbox/002-pay-in-browser.trace.zip']) expect(existsSync(join(artifacts, f)), f).toBe(true);
    expect(readFileSync(join(artifacts, 'change.diff'), 'utf8')).toContain('quantity must be a positive whole number');
    expect(remote.branches().sort()).toEqual(['develop', 'main']);
  }, 180_000);
});
