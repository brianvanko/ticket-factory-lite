// Onboarding: looks at a repository and proposes a verification profile for a person to review. Adapted in spirit from
// ticket-factory src/onboard.ts (MIT). It reads files and runs nothing. It never registers a repository and never writes
// into `profiles/` or the registry: the proposal goes to stdout or to a file the person names.
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';

export interface Proposal {
  profile: Record<string, unknown>;
  /** What was found and what a person has to decide, in plain words. */
  notes: string[];
  suggestedBase: string;
}

const read = (file: string): string => {
  try {
    return readFileSync(file, 'utf8');
  } catch {
    return '';
  }
};
const has = (dir: string, ...names: string[]): boolean => names.some((n) => existsSync(join(dir, n)));
const firstOf = (dir: string, names: string[]): string | undefined => names.find((n) => existsSync(join(dir, n)));

function findFile(dir: string, re: RegExp, depth = 3): string | undefined {
  if (depth < 0) return undefined;
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return undefined;
  }
  for (const e of entries.sort()) {
    if (['node_modules', '.git', 'dist', 'build', '.next', 'coverage', 'vendor'].includes(e)) continue;
    const p = join(dir, e);
    const isDir = statSync(p, { throwIfNoEntry: false })?.isDirectory() ?? false;
    if (!isDir && re.test(e)) return e;
    if (isDir) {
      const inner = findFile(p, re, depth - 1);
      if (inner) return join(e, inner);
    }
  }
  return undefined;
}

export function inspectRepository(dir: string): Proposal {
  const notes: string[] = [];
  const profile: Record<string, unknown> = {};
  const pkgText = read(join(dir, 'package.json'));
  let pkg: { scripts?: Record<string, string>; dependencies?: Record<string, string>; devDependencies?: Record<string, string>; packageManager?: string } = {};
  if (pkgText) {
    try {
      pkg = JSON.parse(pkgText) as typeof pkg;
    } catch {
      notes.push('package.json is not valid JSON, so its scripts were not read.');
    }
  } else notes.push('No package.json: this does not look like a Node.js repository. Write the commands by hand.');
  const scripts = pkg.scripts ?? {};
  const deps = { ...pkg.dependencies, ...pkg.devDependencies };

  const pm = has(dir, 'pnpm-lock.yaml') ? 'pnpm' : has(dir, 'yarn.lock') ? 'yarn' : has(dir, 'bun.lock', 'bun.lockb') ? 'bun' : 'npm';
  const lock = firstOf(dir, ['pnpm-lock.yaml', 'yarn.lock', 'package-lock.json', 'bun.lock', 'bun.lockb']);
  if (pkgText && !lock) notes.push('No lockfile: installs are not reproducible. `npm install` is proposed; commit a lockfile and switch to `npm ci`.');
  const runScript = (s: string): string => (pm === 'npm' ? `npm run ${s}` : `${pm} run ${s}`);
  if (pkgText) profile.setup = [pm === 'pnpm' ? 'pnpm install --frozen-lockfile' : pm === 'yarn' ? 'yarn install --frozen-lockfile' : pm === 'bun' ? 'bun install --frozen-lockfile' : lock ? 'npm ci' : 'npm install'];

  const kind = 'next' in deps ? 'nextjs' : '@nestjs/core' in deps ? 'nestjs' : 'fastify' in deps ? 'fastify' : 'react' in deps ? 'react' : pkgText ? 'node' : 'unknown';
  notes.push(`Application type: ${kind}${kind !== 'unknown' ? ` (closest shared profile: profiles/${kind}.yaml)` : ''}.`);

  const verification: string[] = [];
  for (const s of ['lint', 'typecheck', 'type-check', 'tsc', 'build']) if (scripts[s]) verification.push(runScript(s));
  if (!scripts.typecheck && !scripts['type-check'] && !scripts.tsc && has(dir, 'tsconfig.json')) notes.push('There is a tsconfig.json but no typecheck script. Consider adding `npx tsc --noEmit`.');
  const test = scripts.test && !/no test specified/.test(scripts.test) ? scripts.test : '';
  if (test) verification.push(pm === 'npm' ? 'npm test' : `${pm} test`);
  else notes.push('No test script: nothing proves behaviour until the repository has tests.');
  for (const s of ['test:integration', 'test:e2e', 'e2e', 'test:contract', 'test:api']) if (scripts[s]) verification.push(runScript(s));
  const playwright = firstOf(dir, ['playwright.config.ts', 'playwright.config.js', 'playwright.config.mjs']);
  if (playwright && !verification.some((v) => /e2e|playwright/.test(v))) verification.push('npx playwright test');
  if (playwright) notes.push(`Playwright configuration found (${playwright}). End-to-end tests need browsers on the runner: \`npx playwright install --with-deps chromium\`.`);
  if ('cypress' in deps) notes.push('Cypress is a dependency; add its run command if the suite is meant to gate changes.');
  profile.verification = verification;

  const runner = /vitest/.test(test) || 'vitest' in deps ? 'npx vitest run' : /jest/.test(test) || 'jest' in deps ? 'npx jest' : /node\s+(\S+\s+)*--test/.test(test) ? 'node --test' : /pytest/.test(test) ? 'pytest' : '';
  if (runner) profile.testFiles = runner;
  else if (test) notes.push('The test runner was not recognised, so `testFiles` (needed for hidden acceptance test files) is not set.');

  const start = scripts.start ? (pm === 'npm' ? 'npm start' : `${pm} start`) : scripts.dev ? runScript('dev') : '';
  if (start) {
    const port = /(?:-p|--port)[ =](\d{2,5})/.exec(`${scripts.start ?? ''} ${scripts.dev ?? ''}`)?.[1] ?? /PORT[=:]\s*(\d{2,5})/.exec(read(join(dir, '.env.example')))?.[1] ?? '3000';
    profile.start = start;
    profile.readiness = { url: `http://localhost:${port}`, timeoutSeconds: 120 };
    notes.push(`Start command and port ${port} are guesses from package.json. Confirm them, and prefer a health endpoint for readiness.`);
  } else notes.push('No start or dev script: browser and API verification cannot run until the profile says how to start the application.');

  const openapi = findFile(dir, /^(openapi|swagger)\.(json|ya?ml)$/i);
  if (openapi) {
    profile.api = { openapi };
    notes.push(`OpenAPI document found (${openapi}): HTTP journey responses will be validated against it.`);
  }

  const workflows = join(dir, '.github', 'workflows');
  if (existsSync(workflows)) {
    const ci = readdirSync(workflows).filter((f) => /\.ya?ml$/.test(f));
    const ran = [...new Set(ci.flatMap((f) => [...read(join(workflows, f)).matchAll(/^\s*-?\s*run:\s*(.+)$/gm)].map((m) => m[1]!.trim())))].filter((c) => /\b(npm|pnpm|yarn|bun|npx|make|pytest|go |cargo )\b/.test(c)).slice(0, 12);
    notes.push(`Existing CI workflows: ${ci.join(', ')}. Commands they run: ${ran.map((c) => `\`${c}\``).join(', ') || 'none recognised'}. Compare them with the proposed list; CI stays the final check.`);
  } else if (has(dir, '.harness', '.gitlab-ci.yml', 'Jenkinsfile', '.circleci')) notes.push('CI configuration found outside GitHub Actions. Compare its commands with the proposed list by hand.');
  else notes.push('No CI configuration found.');

  const docker = [firstOf(dir, ['Dockerfile']), firstOf(dir, ['docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'])].filter(Boolean);
  if (docker.length) notes.push(`Found ${docker.join(' and ')}. If the application needs a database or other services to start, the profile's start command must bring them up with test data only.`);
  if (has(dir, '.env.example', '.env.sample')) notes.push('There is an example env file. Put only synthetic values in the profile\'s `env`; the factory refuses values that look like real credentials.');
  const readme = read(join(dir, firstOf(dir, ['README.md', 'readme.md', 'README']) ?? 'README.md'));
  const documented = [...new Set([...readme.matchAll(/^\s*(?:\$ )?((?:npm|pnpm|yarn|npx|make)\s[^\n`]{2,60})$/gm)].map((m) => m[1]!.trim()))].slice(0, 8);
  if (documented.length) notes.push(`Commands the README documents: ${documented.map((c) => `\`${c}\``).join(', ')}.`);
  if (has(dir, 'CLAUDE.md', 'AGENTS.md')) notes.push(`Agent instructions found (${['CLAUDE.md', 'AGENTS.md'].filter((f) => has(dir, f)).join(', ')}); the coder follows them, within the factory's limits.`);

  notes.push('This is a proposal. Nothing was run, nothing was registered, and no access was granted. Review every command, save the profile under profiles/, then add the repository to repositories.yaml in a reviewed commit.');
  return { profile, notes, suggestedBase: kind };
}

export function renderProposal(p: Proposal, repository: string): string {
  return [
    `# PROPOSED verification profile for ${repository}. Review before use.`,
    ...p.notes.map((n) => `# - ${n}`),
    '',
    stringify(p.profile).trimEnd(),
    '',
    '# To use it after review, in repositories.yaml:',
    '#   repositories:',
    `#     ${repository.split('/').pop()?.toLowerCase().replace(/[^a-z0-9._-]/g, '-')}:`,
    `#       repository: ${repository}`,
    '#       jiraProjects: []',
    '#       profile: <the file name you saved this as, without .yaml>',
    '',
  ].join('\n');
}
