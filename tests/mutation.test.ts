import { cpSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { Profile } from '../src/config.js';
import { parseProfile } from '../src/config.js';
import { runFactory } from '../src/factory.js';
import { HostBench, type Bench, type BenchExec } from '../src/verification/bench.js';
import { literalPattern, mutationTargets, STRYKER, summarize } from '../src/verification/mutation.js';
import { cleanupTemps, FakeAgent, FakeHost, makeFactory, makeRemote, tempDir } from './helpers.js';

afterEach(cleanupTemps);

const TASK = { id: 'manual-x', source: 'manual' as const, title: 'fix', description: 'fix', acceptanceCriteria: [], comments: [], fields: {} };
const ON = 'verification:\n  - grep -q fixed app.js\nmutation: { enabled: true, command: "node --test", timeoutMinutes: 1 }\n';
const REPORT = JSON.stringify({ files: { 'app.js': { mutants: [{ status: 'Killed' }, { status: 'Survived', mutatorName: 'ArithmeticOperator', location: { start: { line: 1 } } }] } } });

/** A host bench that says it is a container, with Stryker's command answered by the test. */
function fake(stryker: (opts: BenchExec) => { code: number; timedOut?: boolean }, seen: { commands: string[]; dirs: string[] }) {
  return (dir: string, profile: Profile): Bench => {
    const host = new HostBench(dir, profile.env);
    seen.dirs.push(dir);
    return new Proxy(host, {
      get(target, key) {
        if (key === 'kind') return 'docker';
        if (key === 'exec')
          return async (command: string, opts: BenchExec = {}) => {
            seen.commands.push(command);
            if (!command.includes(STRYKER)) return target.exec(command, opts);
            return { stdout: '', stderr: '', durationMs: 1, timedOut: false, ...stryker(opts) };
          };
        if (key === 'collect') return async (_rel: string, dest: string) => (cpSync(source, dest), true);
        const v = Reflect.get(target, key) as unknown;
        return typeof v === 'function' ? v.bind(target) : v;
      },
    }) as unknown as Bench;
  };
}
/** The file the fake container hands back as Stryker's report. */
let source = '';

async function go(profile: string, stryker: (opts: BenchExec) => { code: number; timedOut?: boolean } = () => ({ code: 0 }), o: { container?: boolean; report?: string } = {}) {
  const remote = makeRemote(['main'], { 'app.js': 'broken\n' });
  source = join(tempDir(), 'r.json');
  writeFileSync(source, o.report ?? REPORT);
  const seen = { commands: [] as string[], dirs: [] as string[] };
  const host = new FakeHost();
  const artifacts = join(tempDir(), 'a');
  const out = await runFactory(
    { task: TASK, repo: 'app', artifactsDir: artifacts },
    { config: makeFactory(remote.url, { profile }), agent: new FakeAgent((cwd) => writeFileSync(join(cwd, 'app.js'), 'export const fixed = 1;\n')), codeHost: host, ...(o.container === false ? {} : { makeBench: fake(stryker, seen) }) },
  );
  return { ...out, seen, host, artifacts, ran: seen.commands.filter((c) => c.includes(STRYKER)) };
}

const gates = (r: Awaited<ReturnType<typeof go>>) => r.report.rounds.map((x) => x.gates.map((g) => `${g.name}:${g.status}`));

describe('mutation testing of the changed files', () => {
  it('is off unless the profile switches it on', async () => {
    expect(parseProfile({}).mutation.enabled).toBe(false);
    const r = await go('verification:\n  - grep -q fixed app.js\n');
    expect(r.report.mutation).toBeUndefined();
    expect(r.ran).toEqual([]);
  });

  it('reports the score for the verified commit, on its own copy, with the factory\'s own configuration', async () => {
    const r = await go(ON);
    expect(r.report.status).toBe('succeeded');
    expect(r.report.mutation).toMatchObject({ status: 'completed', score: 50, files: ['app.js'], sha: r.report.rounds[0]!.candidateSha, survivors: [{ file: 'app.js', line: 1, mutator: 'ArithmeticOperator' }] });
    expect(r.ran).toHaveLength(1);
    // The configuration is named on the command line, so Stryker looks for none in the repository.
    expect(r.ran[0]).toContain(`${STRYKER} run .tfl-mutation/config.json`);
    expect(r.ran[0]).toContain('"mutate":["app.js"]');
    expect(r.seen.dirs.at(-1)).toMatch(/\/mutation$/);
    expect(r.host.opened[0]!.body).toContain('Mutation testing (report only)');
    expect(readFileSync(join(r.artifacts, 'report.md'), 'utf8')).toContain('score 50%');
  });

  it.each([
    ['a failing Stryker', () => ({ code: 1 }), 'could_not_run'],
    ['an image without Stryker', () => ({ code: 127 }), 'could_not_run'],
    ['a run over its time limit', () => ({ code: 137, timedOut: true }), 'timed_out'],
  ] as const)('%s changes no gate and not the result', async (_name, stryker, status) => {
    const off = await go('verification:\n  - grep -q fixed app.js\n');
    const r = await go(ON, stryker);
    expect(r.report.mutation!.status).toBe(status);
    expect(r.report.status).toBe('succeeded');
    expect(r.exitCode).toBe(0);
    expect(gates(r)).toEqual(gates(off));
    expect(r.host.opened).toHaveLength(1);
  });

  it('bounds the command by the profile\'s limit, inside and outside the container', async () => {
    let timeout = 0;
    const r = await go(ON, (opts) => ((timeout = opts.timeoutMs!), { code: 0 }));
    expect(timeout).toBeLessThanOrEqual(65_000);
    expect(r.ran[0]).toMatch(/timeout -s KILL ([1-5]?\d|60) /);
  });

  it('never runs outside a container', async () => {
    const r = await go(ON, undefined, { container: false });
    expect(r.report.mutation).toMatchObject({ status: 'not_run' });
    expect(r.report.status).toBe('succeeded');
  });

  it('does not trust the report it reads back', async () => {
    const r = await go(ON, () => ({ code: 0 }), { report: 'not json' });
    expect(r.report.mutation!.status).toBe('could_not_run');
    const forged = summarize(JSON.stringify({ files: { 'other.js': { mutants: [{ status: 'Killed' }] }, 'a.js': { mutants: [{ status: 'Nonsense' }, { status: 'Survived', mutatorName: '<img src=x>' }] } } }), ['a.js']);
    expect(forged).toMatchObject({ score: 0, survivors: [{ mutator: 'imgsrcx', line: 0 }] });
  });

  it('mutates changed source files only, and names each literally', () => {
    const f = (path: string, status = 'M') => ({ status, path });
    const got = mutationTargets([f('src/a.ts'), f('src/[id]/b.tsx', 'A'), f('src/gone.js', 'D'), f('src/a.test.ts'), f('test/x.js'), f('x.d.ts'), f('vite.config.ts'), f('stryker.config.mjs'), f('.eslintrc.cjs'), f('README.md'), f('src/{a,b}.js'), f('!x.js'), f('src/z.mjs')], ['**/*.test.*', 'test/**'], 2);
    expect(got.files).toEqual(['src/[id]/b.tsx', 'src/a.ts']);
    expect(got.skipped).toEqual(['!x.js', 'src/z.mjs', 'src/{a,b}.js']);
    expect(literalPattern('src/[id]/b.js')).toBe('src/[[]id[]]/b.js');
  });
});
