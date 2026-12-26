// The command line and the workflow wiring of the GitHub triggers, against a local stand-in for the API.
import { execFile, execFileSync } from 'node:child_process';
import { readFileSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import { join } from 'node:path';
import { parse } from 'yaml';
import { afterEach, describe, expect, it } from 'vitest';
import { cleanupTemps, makeFactory, makeRemote, REPO_ROOT, tempDir } from './helpers.js';

let server: Server | undefined;
afterEach(() => {
  server?.close();
  cleanupTemps();
});

async function api(): Promise<string> {
  const answers: Record<string, unknown> = {
    '/repos/acme/app/pulls': [],
    '/repos/acme/app/issues/3': { number: 3, state: 'open', title: 'Say fixed', body: 'x', html_url: 'https://x.invalid/3', labels: [{ name: 'factory' }] },
    '/repos/acme/app/issues/3/events': [{ event: 'labeled', created_at: '2026-01-02T00:00:00Z', actor: { login: 'dev' }, label: { name: 'factory' } }],
    '/repos/acme/app/collaborators/dev/permission': { permission: 'write' },
    '/graphql': { data: { repository: { issue: { lastEditedAt: null } } } },
    '/repos/acme/app/issues/comments/9': { body: '/factory rework more', user: { login: 'eve' }, issue_url: 'x/repos/acme/app/issues/4' },
    '/repos/acme/app/collaborators/eve/permission': { permission: 'read' },
  };
  server = createServer((req, res) => {
    const body = answers[new URL(req.url!, 'http://x').pathname];
    res.writeHead(body ? 200 : 404).end(JSON.stringify(body ?? {}));
  });
  await new Promise<void>((r) => server!.listen(0, '127.0.0.1', r));
  return `http://127.0.0.1:${(server.address() as { port: number }).port}`;
}

const cli = (args: string[], env: Record<string, string> = {}): Promise<{ code: number; out: string }> =>
  new Promise((resolve) => {
    execFile(process.execPath, ['--import', 'tsx', 'src/cli.ts', ...args], { cwd: REPO_ROOT, env: { PATH: process.env.PATH, HOME: process.env.HOME, FACTORY_GITHUB_TOKEN: 'stand-in', ...env } }, (err, stdout, stderr) => resolve({ code: err ? Number(err.code) : 0, out: stdout + stderr }));
  });

describe('factory run --issue and factory rework', () => {
  it('read the issue, refuse a reader\'s comment, and record that nothing was spent', async () => {
    const url = await api();
    const config = makeFactory(makeRemote(['main']).url, { registryExtra: `github: { apiUrl: "${url}" }`, repoExtra: '    issues: { enabled: true }\n    rework: { enabled: true }\n' });
    const file = join(config.root, 'repositories.yaml');
    const output = join(tempDir(), 'out');
    writeFileSync(output, '');
    const common = ['--repo', 'app', '--config', file, '--artifacts', join(tempDir(), 'a')];

    const issue = await cli(['run', '--issue', '3', '--dry-run', ...common], { GITHUB_OUTPUT: output });
    expect(issue.out).toContain('task GH-3: Say fixed');
    expect(issue.code, issue.out).toBe(0);
    expect(readFileSync(output, 'utf8')).toContain('spend_cents=0');

    writeFileSync(output, '');
    const rework = await cli(['rework', '--pr', '4', '--comment', '9', ...common], { GITHUB_OUTPUT: output });
    expect(rework.out).toContain('does not have write access');
    expect(rework.code).toBe(2);
    expect(readFileSync(output, 'utf8')).toBe('spend_cents=0\n');
  }, 60_000);

  it('the workflow input check takes numbers only', () => {
    const wf = parse(readFileSync(join(REPO_ROOT, '.github/workflows/factory.yml'), 'utf8')) as { jobs: { run: { steps: { name?: string; run?: string }[] } } };
    const script = wf.jobs.run.steps.find((s) => s.name === 'Check the inputs')!.run!;
    const run = (env: Record<string, string>): number => {
      try {
        execFileSync('bash', ['-c', script], { env: { PATH: process.env.PATH, GITHUB_OUTPUT: '/dev/null', IN_JIRA: '', IN_REPO: 'acme/app', IN_BASE: '', IN_TASK: '', ...env }, stdio: 'pipe' });
        return 0;
      } catch (e) {
        return (e as { status: number }).status;
      }
    };
    expect(run({ IN_ISSUE: '3' })).toBe(0);
    expect(run({ IN_PR: '4', IN_COMMENT: '9' })).toBe(0);
    const bads: Record<string, string>[] = [{ IN_ISSUE: '3; id' }, { IN_PR: '4' }, { IN_PR: '$(id)', IN_COMMENT: '9' }, { IN_ISSUE: '3', IN_REPO: '' }];
    for (const bad of bads) expect(run(bad)).toBe(2);
  });
});
