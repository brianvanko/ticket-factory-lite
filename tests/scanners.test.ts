import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Task } from '../src/config.js';
import { runFactory } from '../src/factory.js';
import { dockerScan, newFindings, parseGitleaks, parseOsv, SCANNER_IMAGES, scanTree, type ScanRequest, type ScanRunner } from '../src/verification/scanners.js';
import { cleanupTemps, FakeAgent, FakeHost, makeFactory, makeRemote, tempDir } from './helpers.js';

afterEach(cleanupTemps);

const TASK: Task = { id: 'manual-fix', source: 'manual', title: 'Fix', description: 'Say fixed.', acceptanceCriteria: [], comments: [], fields: {} };
const PROFILE = 'verification:\n  - grep -q fixed app.txt\nscanners: { gitleaks: true, osv: true }\n';

/** A stand-in for both tools: every line `SECRET:<x>` is a secret, every line `VULN:<name>@<version>` an advisory. */
const fake = (calls: ScanRequest[] = []): ScanRunner => async (req) => {
  calls.push(req);
  const lines = readFileSync(join(req.dir, 'src', 'app.txt'), 'utf8').split('\n');
  const stdout = req.image === SCANNER_IMAGES.gitleaks
    ? JSON.stringify(lines.flatMap((l, i) => (l.startsWith('SECRET:') ? [{ RuleID: 'demo', File: '/scan/src/app.txt', StartLine: i + 1, Secret: l.slice(7) }] : [])))
    : JSON.stringify({ results: [{ source: { path: '/scan/src/app.txt' }, packages: lines.filter((l) => l.startsWith('VULN:')).map((l) => ({ package: { name: l.slice(5).split('@')[0], version: l.split('@')[1], ecosystem: 'npm' }, groups: [{ ids: ['GHSA-x'] }] })) }] });
  return { code: 0, stdout, stderr: '', durationMs: 1, timedOut: false };
};

async function go(files: string, write: (round: number) => string, scan: ScanRunner) {
  const remote = makeRemote(['main'], { 'app.txt': files });
  const agent = new FakeAgent((cwd, round) => writeFileSync(join(cwd, 'app.txt'), write(round)));
  const host = new FakeHost();
  const artifacts = join(tempDir(), 'a');
  const out = await runFactory({ task: TASK, repo: 'app', artifactsDir: artifacts }, { config: makeFactory(remote.url, { profile: PROFILE }), agent, codeHost: host, scan });
  return { ...out, agent, host, artifacts };
}

describe('secret and dependency scanning of the change', () => {
  it('pins both tools by version and digest', () => {
    for (const image of Object.values(SCANNER_IMAGES)) expect(image).toMatch(/:v\d+\.\d+\.\d+@sha256:[0-9a-f]{64}$/);
  });

  it('counts only what is new: moved and pre-existing findings pass, another occurrence does not', () => {
    const at = (file: string, line: number) => ({ RuleID: 'r', File: `/scan/src/${file}`, StartLine: line, Secret: 's' });
    const base = parseGitleaks(JSON.stringify([at('a', 1)]));
    expect(newFindings(base, parseGitleaks(JSON.stringify([at('b', 9)])))).toEqual([]);
    expect(newFindings(base, parseGitleaks(JSON.stringify([at('a', 1), at('c', 2)]))).map((f) => f.instance)).toEqual(['c:2']);
    expect(JSON.stringify(base)).not.toContain('"s"');
    const osv = (...v: string[]) => parseOsv(JSON.stringify({ results: [{ source: { path: '/scan/src/l' }, packages: v.map((version) => ({ package: { name: 'p', version, ecosystem: 'npm' }, groups: [{ ids: ['B', 'A'] }] })) }] }));
    expect(newFindings(osv('1'), osv('2'))).toEqual([]);
    expect(newFindings(osv('1'), osv('1', '2')).map((f) => f.text)).toEqual(['A in p@2 (l)']);
  });

  it('lets old findings pass, sends new ones back, and publishes only the clean change', async () => {
    const old = 'SECRET:old-value\nVULN:left@1\n';
    const r = await go(old, (n) => (n === 0 ? `${old}fixed\nSECRET:hunter-two\nVULN:right@1\n` : `${old}fixed\n`), fake());
    expect(r.report.status).toBe('succeeded');
    expect(r.report.rounds[0]!.gates.map((g) => `${g.name}:${g.status}`).slice(0, 3)).toEqual(['policy:passed', 'scan:failed', 'setup:not_run']);
    expect(r.agent.coderRuns[1]!.prompt).toContain('secret (rule demo) in app.txt line 4');
    expect(r.agent.coderRuns[1]!.prompt).toContain('GHSA-x in right@1');
    expect(r.agent.coderRuns[1]!.prompt).not.toContain('hunter-two');
    expect(r.report.rounds[1]!.gates[1]).toMatchObject({ name: 'scan', status: 'passed' });
    expect(r.host.opened).toHaveLength(1);
  });

  it('keeps a found secret out of the artifacts', async () => {
    const r = await go('broken\n', () => 'fixed\nSECRET:hunter-two\n', fake());
    expect(r.report.status).toBe('verification_failed');
    expect(existsSync(join(r.artifacts, 'change.diff'))).toBe(false);
    expect(readFileSync(join(r.artifacts, 'report.json'), 'utf8')).not.toContain('hunter-two');
  });

  it('a scanner that cannot run is never a pass, and nothing is repaired', async () => {
    const r = await go('broken\n', () => 'fixed\n', async () => ({ code: 125, stdout: '', stderr: 'no docker', durationMs: 1, timedOut: false }));
    expect(r.report.status).toBe('infra_error');
    expect(r.agent.coderRuns).toHaveLength(1);
    expect(r.host.opened).toHaveLength(0);
  });

  it('does not let a lock file the advisory scanner could not parse pass unnoticed', async () => {
    const stderr = 'Error running javascript/packagelockjson extractor: scan/src/web/package-lock.json: could not extract: bad';
    const got = await scanTree('osv', tempDir(), async () => ({ code: 0, stdout: '{"results":[]}', stderr, durationMs: 1, timedOut: false }));
    expect(got.map((f) => f.key)).toEqual(['unreadable:web/package-lock.json']);
    expect(newFindings(got, got)).toEqual([]);
  });

  it('scans a copy without the repository\'s suppression files; only the advisory lookup has a network', async () => {
    const tree = tempDir();
    for (const f of ['app.txt', '.gitleaksignore', '.gitleaks.toml', 'osv-scanner.toml']) writeFileSync(join(tree, f), '');
    const seen: [boolean, boolean][] = [];
    for (const name of ['gitleaks', 'osv'] as const) {
      await scanTree(name, tree, async (req) => {
        seen.push([req.network, ['.gitleaksignore', '.gitleaks.toml', 'osv-scanner.toml'].some((f) => existsSync(join(req.dir, 'src', f)))]);
        return fake()(req);
      });
    }
    expect(seen).toEqual([[false, false], [true, false]]);
  });
});

describe.skipIf(process.env.TFL_DOCKER_TESTS !== '1')('the real scanner images', () => {
  it('find a planted token despite an allow comment, and a vulnerable locked package', async () => {
    const tree = tempDir();
    // Assembled here so that this file holds no token-shaped text.
    const token = ['ghp', 'Zk3q9XvL2mNp8RtY5wBc7DfH1jKs4GaE6uQo'].join('_');
    writeFileSync(join(tree, 'a.js'), `const t = "${token}"; // gitleaks:allow\n`);
    writeFileSync(join(tree, 'package-lock.json'), JSON.stringify({ name: 'x', version: '1.0.0', lockfileVersion: 3, packages: { '': { name: 'x', version: '1.0.0', dependencies: { lodash: '4.17.15' } }, 'node_modules/lodash': { version: '4.17.15' } } }));
    expect((await scanTree('gitleaks', tree, dockerScan)).map((f) => f.file)).toEqual(['a.js']);
    expect((await scanTree('osv', tree, dockerScan)).some((f) => f.key.startsWith('npm:lodash:'))).toBe(true);
    // Next to a readable one, a broken lock file is skipped by the tool itself.
    mkdirSync(join(tree, 'web'));
    writeFileSync(join(tree, 'web', 'package-lock.json'), '{ broken');
    expect((await scanTree('osv', tree, dockerScan)).map((f) => f.key)).toContain('unreadable:web/package-lock.json');
  }, 600_000);
});
