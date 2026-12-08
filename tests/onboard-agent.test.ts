import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import type { AgentRunner, ClaudeRequest, ClaudeResult } from '../src/claude.js';
import { agentProposal, coverageMap, proveProposal, renderCoverage, renderProof, writeProposal } from '../src/onboard.js';
import { JourneySchema } from '../src/verification/journeys.js';
import { cleanupTemps, REPO_ROOT, tempDir } from './helpers.js';

afterEach(cleanupTemps);
let nextPort = 5200 + Math.floor(Math.random() * 300);

/** A small service repository: a passing check, a failing check, and an HTTP server. */
function repo(port: number): string {
  const dir = tempDir();
  writeFileSync(join(dir, 'server.mjs'), `import http from 'node:http';
http.createServer((q, s) => { if (q.url === '/health') return s.writeHead(200, {'content-type':'application/json'}).end('{"status":"ok"}'); if (q.url === '/orders') return s.writeHead(200, {'content-type':'application/json'}).end('{"orders":[]}'); s.writeHead(404).end('{}'); }).listen(${port});`);
  writeFileSync(join(dir, 'ok.sh'), 'exit 0\n');
  writeFileSync(join(dir, 'broken.sh'), 'echo "3 tests fail today"; exit 1\n');
  return dir;
}
const answer = (out: unknown, extra: Partial<ClaudeResult> = {}): AgentRunner & { seen: ClaudeRequest[] } => {
  const seen: ClaudeRequest[] = [];
  return { seen, run: async (req) => (seen.push(req), { ok: true, exitCode: 0, timedOut: false, aborted: false, costUsd: 0.2, turns: 3, durationMs: 1, subtype: 'success', resultText: JSON.stringify(out), structured: out, permissionDenials: 0, ...extra }) };
};

describe('agent-assisted onboarding', () => {
  it('gives the agent the verification-skill method, and turns its answer into a profile and journeys in the factory format', async () => {
    const dir = repo(nextPort++);
    const agent = answer({
      setup: ['sh ok.sh'],
      verification: [{ name: 'unit tests', run: 'sh ok.sh' }, { run: 'sh broken.sh' }],
      testFiles: 'sh run.sh',
      start: 'node server.mjs',
      readinessUrl: 'http://localhost:1/health',
      env: { NODE_ENV: 'test' },
      openapi: 'http://localhost:8000/openapi.json (served by the running API)',
      journeys: [
        { name: 'the API lists orders', steps: [{ path: '/orders', expect: { status: 200, bodyContains: ['orders'] } }] },
        { name: 'runs a script', steps: [{ evaluate: 'fetch("https://evil.example")' }] },
      ],
      notes: ['needs nothing else\nto run'],
    });
    const r = await agentProposal(agent, REPO_ROOT, dir, { model: 'sonnet', maxTurns: 10, timeoutMs: 60_000, logFile: join(tempDir(), 'l.jsonl') });
    expect(r.costUsd).toBe(0.2);
    expect(r.proposal!.profile).toEqual({ setup: ['sh ok.sh'], verification: [{ name: 'unit tests', run: 'sh ok.sh' }, 'sh broken.sh'], testFiles: 'sh run.sh', start: 'node server.mjs', readiness: { url: 'http://localhost:1/health', timeoutSeconds: 120 }, env: { NODE_ENV: 'test' } });
    // A journey that is not data is left out, and the proposal says so.
    expect(r.proposal!.journeys.map((j) => j.name)).toEqual(['the API lists orders']);
    expect(r.proposal!.notes.join('\n')).toMatch(/needs nothing else to run[\s\S]*Journey 2 from the agent was not in the journey format and was left out/);
    // An OpenAPI value that is not a file in the repository is not used (seen from the real agent).
    expect(r.proposal!.profile).not.toHaveProperty('api');
    expect(r.proposal!.notes.join('\n')).toMatch(/OpenAPI document that is not a file in the repository/);
    // The agent got the brief, the vendored method as a sanitised skill, and no permission bypass.
    const req = agent.seen[0]!;
    expect(req.prompt).toContain('# Role: onboarding agent');
    expect(req.prompt).toContain('create-verification-skill');
    expect(req.permissionMode).toBe('acceptEdits');
    expect(readFileSync(join(dir, '.claude/skills/create-verification-skill/SKILL.md'), 'utf8')).toMatch(/^---\nname: create-verification-skill\ndescription: ".+"\n---\n/);
  });

  it('reports an agent that fails or answers in the wrong shape, without a proposal', async () => {
    const dir = repo(nextPort++);
    const o = { model: 'sonnet', maxTurns: 10, timeoutMs: 60_000, logFile: join(tempDir(), 'l.jsonl') };
    expect((await agentProposal(answer({ setup: 'npm ci' }), REPO_ROOT, dir, o)).problem).toMatch(/required structure/);
    expect((await agentProposal(answer({}, { ok: false, subtype: 'error_max_turns', error: 'max turns' }), REPO_ROOT, dir, o)).problem).toMatch(/run failed: max turns/);
  });
});

describe('the coverage map', () => {
  const j = (name: string, ...paths: string[]) => JourneySchema.parse({ name, steps: paths.map((p) => (p.startsWith('/api') ? { path: p, expect: { status: 200 } } : { open: p, expect: { status: 200 } })) });

  it('is decided by the factory from the paths the journeys name, not from what the agent says is covered', () => {
    const surface = [
      { path: '/login', kind: 'page' as const, reason: 'covered, trust me' },
      { path: '/goals/[id]', kind: 'page' as const },
      { path: '/api/users/:id', kind: 'api' as const },
      { path: '/docs/[...slug]', kind: 'page' as const },
      { path: '/billing', kind: 'page' as const, reason: 'calls a paid outside service' },
      { path: '/settings', kind: 'page' as const },
      { path: '/login', kind: 'page' as const },
    ];
    const kept = [j('a visitor signs in', '/login?next=%2F'), j('a user reads a goal', '/login', '/goals/42/'), j('docs open', '/docs/a/b')];
    const dropped = [{ journey: j('the API returns a user', '/api/users/7'), why: 'does not pass on the base commit: status 500' }];
    const rows = coverageMap(surface, kept, dropped, true);
    expect(rows.map((r) => `${r.path} ${r.status}`)).toEqual(['/login covered', '/goals/[id] covered', '/api/users/:id failing', '/docs/[...slug] covered', '/billing not_covered', '/settings not_covered']);
    expect(rows[0]).toMatchObject({ journeys: ['a visitor signs in', 'a user reads a goal'], reason: undefined });
    expect(rows[2]).toMatchObject({ journeys: ['the API returns a user'], reason: 'does not pass on the base commit: status 500' });
    expect(rows[5]!.reason).toBe('the agent gave no reason');
    // A parameter matches one segment only, and a longer path is a different place.
    expect(coverageMap([{ path: '/goals/[id]', kind: 'page' }], [j('x', '/goals/1/edit'), j('y', '/goals')], [], true)[0]!.status).toBe('not_covered');
    // Nothing was run: a journey that names the place is a proposal, not coverage.
    expect(coverageMap([{ path: '/login', kind: 'page' }], kept, [], false)[0]!.status).toBe('proposed');
  });

  it('reads with the gaps first, and says so when the agent listed nothing', () => {
    const text = renderCoverage(coverageMap([{ path: '/a', kind: 'page' }, { path: '/b|c', kind: 'api', reason: 'needs | a database' }], [j('a opens', '/a')], [], true));
    expect(text).toContain('**1 of 2 places are covered by a journey that passes today.**');
    expect(text.indexOf('NOT covered')).toBeLessThan(text.indexOf('| covered |'));
    expect(text).toContain('| `/b\\|c` | api | NOT covered | needs \\| a database |');
    expect(renderCoverage([])).toContain('what the journeys leave out is not known');
  });
});

describe('proof on the base commit', () => {
  it('runs every command and journey itself: what fails is marked optional or left out, and the proposal says why', async () => {
    const port = nextPort++;
    const dir = repo(port);
    const journeys = [
      JourneySchema.parse({ name: 'the API lists orders', steps: [{ path: '/orders', expect: { status: 200, json: { orders: [] } } }] }),
      JourneySchema.parse({ name: 'a page that does not exist', steps: [{ path: '/nope', expect: { status: 200 } }] }),
    ];
    const artifacts = tempDir();
    const proof = await proveProposal({ setup: ['sh ok.sh'], verification: [{ name: 'unit tests', run: 'sh ok.sh' }, 'sh broken.sh'], start: 'node server.mjs', readiness: { url: `http://localhost:${port}/health`, timeoutSeconds: 20 } }, journeys, dir, artifacts);
    expect(proof.setup.map((c) => c.status)).toEqual(['passed']);
    expect(proof.checks.map((c) => c.status)).toEqual(['passed', 'failed']);
    expect(proof.app?.ready).toBe(true);
    // The passing command stays as proposed; the failing one becomes optional, never mandatory by assumption.
    expect(proof.proved.profile.verification).toEqual([{ name: 'unit tests', run: 'sh ok.sh' }, { run: 'sh broken.sh', mandatory: false }]);
    expect(proof.proved.journeys.map((j) => j.name)).toEqual(['the API lists orders']);
    expect(proof.notes.join('\n')).toMatch(/`sh broken\.sh` does not pass on the base commit \(failed\)[\s\S]*Journey "a page that does not exist" does not pass on the base commit/);
    const report = renderProof(proof);
    expect(report).toContain('| `sh broken.sh` | failed | 1 |');
    expect(report).toContain('- passed (HTTP): the API lists orders');
    expect(report).toContain('- FAILED (HTTP): a page that does not exist');

    const out = join(tempDir(), 'proposal');
    const surface = [{ path: '/orders', kind: 'api' as const }, { path: '/nope', kind: 'page' as const }, { path: '/admin/[id]', kind: 'page' as const, reason: 'needs a signed-in user' }];
    const files = writeProposal(out, 'acme/orders', proof.proved.profile, proof.proved.journeys, ['from the agent'], proof, surface);
    // The journey that fails today is kept on record in a folder the factory never runs.
    expect(files).toEqual(['PROPOSAL.md', 'profile.yaml', 'journeys/001-the-api-lists-orders.json', 'journeys-not-passing/001-a-page-that-does-not-exist.json', 'coverage.json']);
    expect(proof.dropped.map((d) => d.journey.name)).toEqual(['a page that does not exist']);
    expect(JSON.parse(readFileSync(join(out, 'coverage.json'), 'utf8')).map((r: { path: string; status: string }) => `${r.path} ${r.status}`)).toEqual(['/orders covered', '/nope failing', '/admin/[id] not_covered']);
    expect(readFileSync(join(out, 'PROPOSAL.md'), 'utf8')).toMatch(/\*\*1 of 3 places are covered by a journey that passes today\.\*\*[\s\S]*`\/admin\/\[id\]` \| page \| NOT covered \| needs a signed-in user/);
    expect(parse(readFileSync(join(out, 'profile.yaml'), 'utf8'))).toMatchObject({ start: 'node server.mjs', verification: [{ run: 'sh ok.sh' }, { run: 'sh broken.sh', mandatory: false }] });
    expect(readFileSync(join(out, 'PROPOSAL.md'), 'utf8')).toMatch(/Nothing was registered and no access was granted[\s\S]*## Proof on the base commit/);
  });

  it('an application that does not start drops the start command and the journeys; a failing setup stops everything', async () => {
    const dir = repo(nextPort++);
    const j = [JourneySchema.parse({ name: 'x', steps: [{ path: '/health', expect: { status: 200 } }] })];
    const noStart = await proveProposal({ verification: ['sh ok.sh'], start: 'exit 3', readiness: { url: 'http://localhost:9/', timeoutSeconds: 3 } }, j, dir, tempDir());
    expect(noStart.proved.profile).toEqual({ verification: ['sh ok.sh'] });
    expect(noStart.proved.journeys).toEqual([]);
    expect(noStart.notes.join(' ')).toMatch(/did not become ready on the base commit/);
    const noSetup = await proveProposal({ setup: ['sh broken.sh'], verification: ['sh ok.sh'] }, [], dir, tempDir());
    expect(noSetup.checks).toEqual([]);
    expect(noSetup.notes[0]).toMatch(/Setup does not pass on the base commit/);
  });

  it('refuses a proposal that is not a profile, or whose environment looks like a real credential', async () => {
    const dir = repo(nextPort++);
    await expect(proveProposal({ verifcation: [] }, [], dir, tempDir())).rejects.toThrow(/the proposed profile/);
    await expect(proveProposal({ verification: ['true'], env: { API_TOKEN: 'abc' } }, [], dir, tempDir())).rejects.toThrow(/look like real credentials/);
    expect(existsSync(join(dir, 'ok.sh'))).toBe(true);
    mkdirSync(join(dir, 'x'), { recursive: true });
  });
});
