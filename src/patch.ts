// Adapted from ticket-factory src/sandbox/patch-validate.ts (MIT). The component-library rules are gone; a test-change
// policy and a split between security violations and repairable policy errors are new.
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { profileCommands, type Profile } from './config.js';
import { applyPatch, cloneAt, git } from './git.js';
import { DEFAULT_DEPENDENCY_PATHS } from './util/dependency-files.js';
import { matchesAny } from './util/glob.js';
import { screenAddedLines, secretRejection } from './util/secret-screen.js';

/**
 * Files that decide how the code is built, tested and shipped. The agent's success is judged by commands that read these
 * files, so the agent may not change them. A repository can add to the list or take entries off it in its profile.
 */
export const DEFAULT_PROTECTED_PATHS: string[] = [
  '.github/**', '.gitlab-ci.yml', '.gitlab/**', '.circleci/**', '.harness/**', '**/Jenkinsfile', 'azure-pipelines.yml', 'bitbucket-pipelines.yml',
  '**/Dockerfile', '**/Dockerfile.*', '**/*.Dockerfile', '**/docker-compose*.yml', '**/docker-compose*.yaml', '**/compose.yml', '**/compose.yaml',
  'AGENTS.md', '.husky/**', '.git*', '**/.gitattributes', 'CODEOWNERS', '.github/CODEOWNERS',
  '**/.eslintrc*', '**/eslint.config.*', '**/.prettierrc*', '**/biome.json', '**/tsconfig*.json',
  '**/vitest.config.*', '**/vitest.workspace.*', '**/vite.config.*', '**/jest.config.*', '**/playwright.config.*', '**/cypress.config.*', '**/.mocharc*', '**/karma.conf.*',
  '**/pytest.ini', '**/tox.ini', '**/conftest.py', '**/.nycrc*', '**/.c8rc*', '**/codecov.yml', '**/sonar-project.properties',
  '**/.env', '**/.env.*', '**/osv-scanner.toml', '**/.npmrc', '**/Makefile',
];

/**
 * Files Claude Code takes instructions, settings or servers from. The reviewer reads the candidate, so a coder that could
 * write one would be instructing its own judge. A profile cannot take these off the protected list, and their names are
 * matched whatever their letter case, as a case-insensitive filesystem would read them.
 */
const AGENT_PATHS = ['**/CLAUDE.md', '**/CLAUDE.local.md', '**/.claude', '**/.claude/**', '**/.mcp.json'];
const isAgentPath = (path: string): boolean => matchesAny(path.toLowerCase(), AGENT_PATHS.map((g) => g.toLowerCase()));

export const DEFAULT_TEST_PATHS: string[] = ['**/*.test.*', '**/*.spec.*', '**/__tests__/**', 'test/**', 'tests/**', 'e2e/**', '**/test_*.py', '**/*_test.go', '**/*_test.py'];

export interface PatchRules {
  maxBytes: number;
  maxFiles: number;
  protectedPaths: string[];
  allowedPaths: string[];
  dependencyPaths: string[];
  allowDependencyChanges: boolean;
  testPaths: string[];
  testChanges: 'allow' | 'add-only' | 'none';
  /** `package.json` scripts the profile runs, whose `pre` and `post` hooks may not be added. */
  runScripts?: string[];
}

/** The script names in commands such as `npm test` or `pnpm run build`. */
function scriptNames(commands: string[]): string[] {
  return commands.flatMap((c) => [...c.matchAll(/\b(?:npm|pnpm|yarn|bun)\s+(?:-\S+\s+)*(?:(?:run|run-script)\s+(?:-\S+\s+)*)?([\w:.-]+)/g)].map((m) => m[1]!));
}

/** Names npm runs without the manifest naming them, so their hooks run too. */
const BUILTIN_SCRIPTS = ['test', 'start', 'stop', 'restart', 'version'];

export function rulesFor(profile: Profile, over: { allowDependencyChanges?: boolean; testChanges?: PatchRules['testChanges'] } = {}): PatchRules {
  const p = profile.policy;
  return {
    maxBytes: p.maxPatchBytes,
    maxFiles: p.maxFiles,
    protectedPaths: [...DEFAULT_PROTECTED_PATHS.filter((g) => !p.unprotectedPaths.includes(g)), ...p.protectedPaths, ...AGENT_PATHS],
    runScripts: scriptNames([...profile.setup, ...profileCommands(profile).map((c) => c.run), profile.start ?? '', profile.testFiles ?? '']),
    allowedPaths: p.allowedPaths,
    dependencyPaths: DEFAULT_DEPENDENCY_PATHS,
    allowDependencyChanges: over.allowDependencyChanges ?? p.allowDependencyChanges,
    testPaths: p.testPaths ?? DEFAULT_TEST_PATHS,
    testChanges: over.testChanges ?? p.testChanges,
  };
}

export interface PatchProblem {
  /** `security` ends the run. `policy` goes back to the agent as something to undo. */
  kind: 'security' | 'policy';
  message: string;
}

export interface PatchVerdict {
  ok: boolean;
  problems: PatchProblem[];
  files: { status: string; path: string }[];
  /** The patch as git re-emits it after applying. This, not the agent's text, is what gets committed. */
  canonicalPatch: string;
}

const DEPENDENCY_FIELDS = new Set(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies', 'overrides', 'resolutions', 'version']);

/** Scripts npm runs by itself when something is installed, packed or published. An agent never adds or changes these. */
const LIFECYCLE_SCRIPTS = new Set([
  'preinstall', 'install', 'postinstall', 'preuninstall', 'uninstall', 'postuninstall',
  'prepare', 'preprepare', 'postprepare', 'prepublish', 'prepublishOnly', 'publish', 'prepack', 'postpack',
  'dependencies', 'preshrinkwrap', 'shrinkwrap', 'postshrinkwrap',
]);

/** A script body that fetches from the network, pipes into a shell, or runs a package nobody pinned. */
const RISKY_SCRIPT = /\b(curl|wget|nc|ncat|ssh|scp|ftp|telnet)\b|https?:\/\/|\|\s*(ba|z|da)?sh\b|\b(ba|z|da)?sh\s+-c\b|\beval\b|\b(npx|bunx)\b|\b(pnpm|yarn)\s+dlx\b|\bnpm\s+(exec|x)\b|base64\s+(-d|--decode)/i;

/**
 * The scripts that differ between two manifests, and why each change is refused. Verification runs these scripts, so a changed
 * script is a changed gate: only an added script that is plain is accepted, and an existing one may not be edited or removed.
 * A new `pre` or `post` hook of a script that exists or is run changes that gate without touching it, and is refused too.
 */
export function scriptDiffProblems(before: Record<string, unknown>, after: Record<string, unknown>, runScripts: string[] = []): string[] {
  const b = (before.scripts && typeof before.scripts === 'object' ? before.scripts : {}) as Record<string, unknown>;
  const a = (after.scripts && typeof after.scripts === 'object' ? after.scripts : {}) as Record<string, unknown>;
  const problems: string[] = [];
  const run = new Set([...BUILTIN_SCRIPTS, ...runScripts, ...Object.keys(b), ...Object.keys(a)]);
  for (const name of new Set([...Object.keys(b), ...Object.keys(a)])) {
    if (JSON.stringify(b[name]) === JSON.stringify(a[name])) continue;
    if (LIFECYCLE_SCRIPTS.has(name)) problems.push(`the ${name} script runs by itself at install or publish time`);
    else if (name in b) problems.push(`the existing ${name} script was ${name in a ? 'changed' : 'removed'}; verification may run it, so only a person changes it`);
    else if (/^(pre|post)/.test(name) && run.has(name.replace(/^(pre|post)/, ''))) problems.push(`the new ${name} script runs by itself around ${name.replace(/^(pre|post)/, '')}, which verification may run`);
    else if (typeof a[name] !== 'string' || RISKY_SCRIPT.test(a[name] as string)) problems.push(`the new ${name} script fetches from the network, pipes into a shell or runs an unpinned package`);
  }
  return problems;
}

async function manifestProblems(work: string, baseSha: string, path: string, allowDependencies: boolean, runScripts?: string[]): Promise<string[]> {
  const read = async (ref: string): Promise<Record<string, unknown> | null> => {
    try {
      return JSON.parse(await git(work, ['show', ref])) as Record<string, unknown>;
    } catch {
      return null;
    }
  };
  const before = await read(`${baseSha}:${path}`);
  const after = await read(`:${path}`);
  if (!after) return ['the file is not valid JSON'];
  if (!before) return allowDependencies ? scriptDiffProblems({}, after, runScripts) : ['a new package.json is a dependency change'];
  const keys = new Set([...Object.keys(before), ...Object.keys(after)]);
  const other = [...keys].filter((k) => k !== 'scripts' && JSON.stringify(before[k]) !== JSON.stringify(after[k]));
  const blocked = allowDependencies ? other.filter((k) => !DEPENDENCY_FIELDS.has(k)) : other;
  const problems = scriptDiffProblems(before, after, runScripts);
  if (blocked.length > 0) problems.unshift(`it changes ${blocked.join(', ')}${allowDependencies ? ', which is not a dependency field' : '; dependency changes are not allowed for this run'}`);
  return problems;
}

/**
 * A patch from an agent is untrusted data. It is applied in a scratch clone and judged by what git says actually changed,
 * never by parsing its text. Nothing else in the factory reads a patch before this has accepted it.
 */
export async function validatePatch(source: string, baseSha: string, patch: string, rules: PatchRules): Promise<PatchVerdict> {
  const fail = (kind: PatchProblem['kind'], message: string): PatchVerdict => ({ ok: false, problems: [{ kind, message }], files: [], canonicalPatch: '' });
  if (patch.trim() === '') return fail('policy', 'the change is empty: no file in the repository was modified');
  const bytes = Buffer.byteLength(patch);
  if (bytes > rules.maxBytes) return fail('policy', `the change is ${bytes} bytes; the limit is ${rules.maxBytes}`);

  const work = mkdtempSync(join(tmpdir(), 'tfl-validate-'));
  try {
    await cloneAt(source, baseSha, work);
    const applied = await applyPatch(work, patch);
    if (!applied.ok) return fail('policy', `the change does not apply to ${baseSha.slice(0, 8)}: ${applied.error.slice(0, 500)}`);

    // --raw gives the real modes and paths: ":oldmode newmode oldsha newsha status\0path\0"
    const raw = await git(work, ['diff', '--cached', '--raw', '--no-renames', '-z', baseSha]);
    const parts = raw.split('\0').filter(Boolean);
    const problems: PatchProblem[] = [];
    const sec = (message: string): void => void problems.push({ kind: 'security', message });
    const pol = (message: string): void => void problems.push({ kind: 'policy', message });
    const files: { status: string; path: string }[] = [];
    for (let i = 0; i + 1 < parts.length; i += 2) {
      const meta = parts[i]!.split(' ');
      const path = parts[i + 1]!;
      const oldMode = (meta[0] ?? '').replace(/^:/, '');
      const newMode = meta[1] ?? '';
      const status = (meta[4] ?? '').charAt(0);
      files.push({ status, path });
      if (path === '.git' || path.startsWith('.git/') || path.split('/').includes('..')) sec(`illegal path: ${path}`);
      // A newline, tab or other control character in a name has no honest use in a repo and is how a path slips past a pattern.
      if ([...path].some((ch) => ch.charCodeAt(0) < 32 || ch.charCodeAt(0) === 127)) sec(`path contains a control character: ${JSON.stringify(path)}`);
      if (newMode === '120000') sec(`symlinks are not allowed: ${path}`);
      if (newMode === '160000') sec(`submodules are not allowed: ${path}`);
      if (newMode === '100755' && oldMode !== '100755' && !/(^|\/)(scripts|bin)\//.test(path)) pol(`the change makes a file executable outside scripts/ and bin/: ${path}`);
      if (matchesAny(path, rules.protectedPaths) || isAgentPath(path)) pol(`protected path (CI, build, test, quality or agent configuration): ${path}. Undo this change.`);
      if (!matchesAny(path, rules.allowedPaths)) pol(`path is outside the allowed scope: ${path}`);

      const isManifest = path === 'package.json' || path.endsWith('/package.json');
      if (isManifest && status !== 'D') {
        const why = await manifestProblems(work, baseSha, path, rules.allowDependencyChanges, rules.runScripts);
        if (why.length > 0) pol(`${path}: ${why.join('; ')}`);
      } else if (!rules.allowDependencyChanges && matchesAny(path, rules.dependencyPaths)) {
        pol(`dependency or lock file (dependency changes are not allowed for this run): ${path}`);
      }

      if (matchesAny(path, rules.testPaths)) {
        if (status === 'D') pol(`a test file was deleted: ${path}. Existing tests may not be removed.`);
        else if (rules.testChanges === 'none') pol(`test files may not change in this run: ${path}`);
        else if (rules.testChanges === 'add-only' && status !== 'A') pol(`existing test files may not change in this run (new test files are fine): ${path}`);
      }
    }
    if (files.length === 0) pol('the change modifies nothing');
    if (files.length > rules.maxFiles) pol(`the change touches ${files.length} files; the limit is ${rules.maxFiles}`);

    const numstat = await git(work, ['diff', '--cached', '--numstat', '--no-renames', baseSha]);
    for (const line of numstat.split('\n').filter(Boolean)) {
      const [added, removed, path] = line.split('\t');
      if (added === '-' && removed === '-') pol(`binary files are not allowed: ${path}`);
    }

    // A credential-shaped string in an added line is rejected by kind and file; the text itself is never repeated.
    const added = await git(work, ['diff', '--cached', '--no-color', '--no-renames', '-U0', baseSha]);
    for (const hit of screenAddedLines(added)) sec(secretRejection(hit));

    if (problems.length > 0) return { ok: false, problems, files, canonicalPatch: '' };
    const canonicalPatch = await git(work, ['diff', '--cached', '--binary', '--no-color', baseSha]);
    return { ok: true, problems: [], files, canonicalPatch };
  } catch (err) {
    if (/refusing to use a partial result/.test(String(err))) return fail('policy', 'the change is too large to read in full, so it cannot be checked');
    throw err;
  } finally {
    rmSync(work, { recursive: true, force: true });
  }
}
