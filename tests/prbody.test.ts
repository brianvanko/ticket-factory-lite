import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Task } from '../src/config.js';
import { filesDiagram, safeDiagram, touchesUi } from '../src/diagram.js';
import { runFactory } from '../src/factory.js';
import { renderTicketComment, type RunReport } from '../src/report.js';
import type { Bench } from '../src/verification/bench.js';
import { APPROVE, cleanupTemps, FakeAgent, FakeHost, makeFactory, makeRemote, sh, tempDir } from './helpers.js';

afterEach(cleanupTemps);
const TASK: Task = { id: 'APP-7', source: 'jira', title: 'Show the order total', description: 'The page must show the total.', acceptanceCriteria: ['The total is visible'], comments: [], fields: {}, projectKey: 'APP', url: 'https://acme.atlassian.net/browse/APP-7' };
const GOOD = 'flowchart LR\n  page[Order page]:::changed --> api[GET /orders]\n  api --> db[(orders table)]\n  tests[page tests]:::added --> page';

describe('the diagram in a pull request', () => {
  it('accepts a plain flowchart, with or without a code fence', () => {
    expect(safeDiagram(GOOD)).toBe(GOOD);
    expect(safeDiagram('```mermaid\n' + GOOD + '\n```')).toBe(GOOD);
  });

  it('reads line breaks that arrive as the two characters backslash and n (seen from the real reviewer)', () => {
    expect(safeDiagram(GOOD.replace(/\n/g, '\\n'))).toBe(GOOD);
  });

  it('drops styling lines and refuses anything that is not an inert flowchart', () => {
    expect(safeDiagram(GOOD + '\n  classDef changed fill:#f00\n  style page fill:#000\n  %% a comment')).toBe(GOOD);
    for (const bad of [
      'sequenceDiagram\n  A->>B: hi',
      'flowchart LR\n  a --> b\n  click a "https://evil.example" "open"',
      'flowchart LR\n  a["<img src=x onerror=alert(1)>"] --> b',
      'flowchart LR\n  a[see https://evil.example/x] --> b',
      '%%{init: {"securityLevel": "loose"}}%%\nflowchart LR\n  a --> b',
      'flowchart LR\n  a --> b\n```\n\n# Injected heading\n```mermaid',
      'flowchart LR\n  a[x] --> b\n  click a callback "tip"',
      'flowchart LR\n' + Array.from({ length: 60 }, (_, i) => `  n${i} --> n${i + 1}`).join('\n'),
      'flowchart LR',
      '',
      42,
      undefined,
    ]) expect(safeDiagram(bad), String(bad).slice(0, 50)).toBeNull();
  });

  it('removes a credential or an email address that ends up in a label', () => {
    const out = safeDiagram('flowchart LR\n  a[token ghp_abcdefghijklmnopqrstuvwxyz0123456789] --> b[mail dana@example.com]')!;
    expect(out).not.toMatch(/ghp_abc|dana@/);
  });

  it('falls back to a picture of the changed files, grouped by folder', () => {
    const d = filesDiagram([{ status: 'M', path: 'src/orders/page.tsx' }, { status: 'A', path: 'src/orders/page.test.tsx' }, { status: 'M', path: 'README.md' }, { status: 'M', path: 'src/we"ird[name].ts' }]);
    expect(d).toContain('subgraph g0["src/orders"]');
    expect(d).toContain('["page.tsx"]:::changed');
    expect(d).toContain('["page.test.tsx"]:::added');
    expect(d).toContain('["(repository root)"]');
    // Whatever a file is called, the fallback is itself a diagram the cleaner accepts.
    expect(safeDiagram(d)).toBe(d);
  });

  it('knows which files make up a user interface', () => {
    expect(touchesUi([{ path: 'src/orders/page.tsx' }])).toBe(true);
    expect(touchesUi([{ path: 'app/styles/main.scss' }])).toBe(true);
    expect(touchesUi([{ path: 'templates/unsubscribe.html' }])).toBe(true);
    expect(touchesUi([{ path: 'src/components/Button.test.tsx' }, { path: 'api/orders.py' }, { path: 'README.md' }])).toBe(false);
    expect(touchesUi([{ path: 'scripts/report.py' }, { path: 'tests/test_report.py' }])).toBe(false);
  });
});

/** A bench that passes every command and "drives a browser": it writes one picture per journey, as the real runner does. */
class UiBench implements Bench {
  readonly kind = 'host' as const;
  constructor(private readonly withPicture: boolean) {}
  async exec(): Promise<{ code: number; stdout: string; stderr: string; durationMs: number; timedOut: boolean }> {
    return { code: 0, stdout: '', stderr: '', durationMs: 1, timedOut: false };
  }
  async startApp(): Promise<void> {}
  async probe(): Promise<{ status: number | null; exited: boolean }> {
    return { status: 200, exited: false };
  }
  async appLog(): Promise<void> {}
  async runJourneys(o: { capturesDir?: string }): Promise<{ code: number; stdout: string; stderr: string; durationMs: number; timedOut: boolean }> {
    const evidence: string[] = [];
    if (o.capturesDir && this.withPicture) {
      mkdirSync(o.capturesDir, { recursive: true });
      for (const n of ['001-order-page-01.jpg', '001-order-page-02.jpg']) writeFileSync(join(o.capturesDir, n), Buffer.from([0xff, 0xd8, 0xff, 0xd9]));
      evidence.push('001-order-page-01.jpg', '001-order-page-02.jpg', '001-order-page.webm');
    }
    const results = [{ file: '001-order-page.json', name: 'a visitor sees the order total', passed: true, failures: [], browser: true, errored: false, evidence, observed: [], contractChecked: 0 }];
    return { code: 0, stdout: `${JSON.stringify({ journeyResults: results })}\n`, stderr: '', durationMs: 1, timedOut: false };
  }
  async copyIn(): Promise<void> {}
  async collect(): Promise<boolean> {
    return false;
  }
  async cutNetwork(): Promise<boolean> {
    return false;
  }
  async stop(): Promise<void> {}
}

function uiSetup(o: { withPicture?: boolean; start?: boolean } = {}): { remote: ReturnType<typeof makeRemote>; host: FakeHost; go: (extra?: object) => ReturnType<typeof runFactory> } {
  const remote = makeRemote(['main'], { 'web/page.html': '<h1>Order</h1>\n', 'api/orders.py': 'x = 1\n' });
  const profile = o.start === false ? 'verification:\n  - "true"\n' : 'verification:\n  - "true"\nstart: serve\nreadiness: { url: "http://localhost:3999/" }\n';
  const config = makeFactory(remote.url, { profile });
  mkdirSync(join(config.root, 'journeys', 'app'), { recursive: true });
  if (o.start !== false) writeFileSync(join(config.root, 'journeys', 'app', '001-order-page.json'), JSON.stringify({ name: 'a visitor sees the order total', steps: [{ open: '/', expect: { visible: ['Total'] } }] }));
  const host = new FakeHost();
  const agent = new FakeAgent(
    (cwd) => writeFileSync(join(cwd, 'web/page.html'), '<h1>Order</h1>\n<p>Total: 9.00</p>\n'),
    () => ({ ...APPROVE(['verify:1']), diagram: GOOD, criteria: [{ criterion: 'The total is visible', verdict: 'met', evidence: 'web/page.html' }] }),
  );
  return { remote, host, go: (extra = {}) => runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a'), ...extra }, { config, agent, codeHost: host, makeBench: () => new UiBench(o.withPicture !== false) }) };
}

describe('the pull request body', () => {
  it('leads with the result and the diagram, and folds the long text away', async () => {
    const { go, host } = uiSetup();
    const { report } = await go();
    expect(report.status).toBe('succeeded');
    const body = host.opened[0]!.body;
    const at = (s: string): number => {
      const i = body.indexOf(s);
      expect(i, s).toBeGreaterThanOrEqual(0);
      return i;
    };
    // The order a reader meets things in.
    const order = ['**[APP-7](https://acme.atlassian.net/browse/APP-7)**', '### At a glance', '### How the change fits', '### Screenshots', '### What changed', '### Acceptance criteria', '### Independent review', '### Known limitations', '### Details', '<summary>Original task</summary>'].map(at);
    expect(order).toEqual([...order].sort((a, b) => a - b));
    // The reviewer's diagram, with the factory's own styling and a statement of what it is.
    expect(body).toContain('```mermaid\n' + GOOD + '\n  classDef changed stroke:#d97706');
    expect(body).toMatch(/Drawn by the reviewing agent from the diff; an illustration, not evidence/);
    expect(body).toContain('| ✅ | Browser and API | 1 of 1 journeys passed (1 in a browser, 0 over HTTP) |');
    expect(body).toContain('| The total is visible | ✅ met | web/page.html |');
    // The original task is there, but inside a fold, not at the top.
    expect(body.indexOf('The page must show the total.')).toBeGreaterThan(body.indexOf('<details>'));
  });

  it('a UI change shows the screenshot the factory took, published on a branch of its own', async () => {
    const { go, host, remote } = uiSetup();
    const { report } = await go();
    const evidenceBranch = report.branch!.replace('factory/', 'factory/evidence/');
    const evidenceSha = remote.branchSha(evidenceBranch)!;
    expect(evidenceSha).toMatch(/^[0-9a-f]{40}$/);
    // The last step of the journey, pinned to the evidence commit.
    expect(host.opened[0]!.body).toContain(`<img src="https://github.com/acme/app/blob/${evidenceSha}/001-order-page-02.jpg?raw=true" alt="a visitor sees the order total (step 2 of the journey)" width="720">`);
    expect(sh(remote.url, 'git', ['ls-tree', '--name-only', evidenceSha])).toBe('001-order-page-02.jpg');
    // The evidence commit has no parent and is not part of the pull request: its head is still the verified commit.
    expect(sh(remote.url, 'git', ['rev-list', '--count', evidenceSha])).toBe('1');
    expect(remote.branchSha(report.branch!)).toBe(report.rounds[0]!.candidateSha);
    expect(remote.branchSha('main')).toBe(remote.sha);
    expect(host.opened).toHaveLength(1);
  });

  it('a UI change with no picture says so instead of saying nothing', async () => {
    const noStart = uiSetup({ start: false });
    await noStart.go();
    expect(noStart.host.opened[0]!.body).toMatch(/This change touches user interface files, but there is no screenshot: the profile defines no application to start\./);
    const noPicture = uiSetup({ withPicture: false });
    await noPicture.go();
    expect(noPicture.host.opened[0]!.body).toMatch(/there is no screenshot: no browser journey covers this repository/);
    expect(noPicture.remote.branches().filter((b) => b.includes('evidence'))).toEqual([]);
  });

  it('a change with no UI file has no screenshot section and publishes no evidence branch', async () => {
    const remote = makeRemote(['main']);
    const host = new FakeHost();
    const agent = new FakeAgent((cwd) => writeFileSync(join(cwd, 'app.txt'), 'fixed\n'));
    await runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a') }, { config: makeFactory(remote.url), agent, codeHost: host });
    const body = host.opened[0]!.body;
    expect(body).not.toContain('### Screenshots');
    // No diagram from this reviewer: the fallback lists the changed file and says what it is.
    expect(body).toContain('["app.txt"]:::changed');
    expect(body).toMatch(/The reviewer drew no diagram, so this one only lists the changed files/);
    expect(remote.branches().filter((b) => b.includes('evidence'))).toEqual([]);
  });

  it('local-only: the picture is referenced from the artifacts folder and nothing is pushed', async () => {
    const { go, remote } = uiSetup();
    const { report } = await go({ localOnly: true });
    expect(report.ui).toEqual({ changed: true, screenshots: [{ caption: 'a visitor sees the order total (step 2 of the journey)', src: 'round-0/blackbox/001-order-page-02.jpg' }] });
    expect(remote.branches()).toEqual(['main']);
  });

  it('a diagram that is not inert never reaches the pull request', async () => {
    const remote = makeRemote(['main']);
    const host = new FakeHost();
    const agent = new FakeAgent((cwd) => writeFileSync(join(cwd, 'app.txt'), 'fixed\n'), () => ({ ...APPROVE(['verify:1']), diagram: 'flowchart LR\n  a --> b\n  click a "https://evil.example"' }));
    await runFactory({ task: TASK, artifactsDir: join(tempDir(), 'a') }, { config: makeFactory(remote.url), agent, codeHost: host });
    expect(host.opened[0]!.body).not.toContain('evil.example');
    expect(host.opened[0]!.body).toContain('["app.txt"]:::changed');
  });

  it('text that leaves the machine names the artifacts folder, never the path to it', async () => {
    const { go, host } = uiSetup();
    const { report, artifactsDir } = await go();
    expect(report.artifacts).toBe(artifactsDir);
    expect(host.opened[0]!.body).not.toContain(artifactsDir);
    expect(host.opened[0]!.body).toMatch(/Artifacts \(logs, evidence, full report\): kept on the machine that ran the factory, in the folder `a`/);
    expect(renderTicketComment(report)).not.toContain(artifactsDir);
    // A link to a CI run is shown as it is.
    expect(renderTicketComment({ ...report, artifacts: 'https://example.invalid/run/1' })).toContain('Artifacts: https://example.invalid/run/1');
  });

  it('a ticket comment about an infrastructure error is one short line without local paths', () => {
    const r = { runId: 'ab12c', status: 'infra_error', reason: 'git --git-dir /private/var/folders/_4/x/T/tfl-run-ab12c/base.git add -A exited 1: The following paths are ignored\n.claude\nhint: Use -f', rounds: [], repairAttempts: 0, repairLimit: 3, artifacts: 'https://example.invalid/run/1' } as unknown as RunReport;
    const c = renderTicketComment(r);
    expect(c).not.toMatch(/\/private\/var|hint:/);
    expect(c).toContain('git --git-dir <temporary folder> add -A exited 1: The following paths are ignored (details are in the run\'s artifacts)');
  });
});
