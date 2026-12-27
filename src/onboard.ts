// Onboarding: looks at a repository and proposes a verification profile for a person to review. Adapted in spirit from
// ticket-factory src/onboard.ts (MIT). It reads files and runs nothing. It never registers a repository and never writes
// into `profiles/` or the registry: the proposal goes to stdout or to a file the person names.
import { assetPath } from './util/assets.js';
import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { stringify } from 'yaml';
import { z } from 'zod';
import { CODER_DENIED, CODER_TOOLS, extractJson, type AgentRunner } from './claude.js';
import { parseProfile, type Profile } from './config.js';
import { slug } from './git.js';
import { installSkills } from './skills.js';
import { planeEnv } from './util/plane-env.js';
import { scrub } from './util/scrub.js';
import { HostBench } from './verification/bench.js';
import { runJourneySet, startApp, type AppState, type JourneySetResult } from './verification/browser.js';
import { JourneySchema, type Journey, type JourneyResult } from './verification/journeys.js';
import { runSetup, runVerification, type Check } from './verification/runner.js';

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

// ---- Agent-assisted onboarding, and proof on the base ----
// An agent may propose the profile and the journeys, using the method of pstack's create-verification-skill. Its answer is
// untrusted: it is checked against the profile and journey schemas, and then every command and every journey is run by the
// factory on a clean copy of the repository. What does not pass there is marked or left out, and the proposal says so.

const AgentProposalSchema = z.object({
  setup: z.array(z.string().min(1)).max(10).default([]),
  verification: z.array(z.object({ name: z.string().optional(), run: z.string().min(1) })).max(20).default([]),
  testFiles: z.string().optional(),
  start: z.string().optional(),
  readinessUrl: z.string().url().optional(),
  env: z.record(z.string(), z.string()).default({}),
  services: z.record(z.string(), z.object({ image: z.string(), port: z.number().int(), env: z.record(z.string(), z.string()).default({}), readyCommand: z.string().optional() })).default({}),
  openapi: z.string().optional(),
  journeys: z.array(z.unknown()).max(40).default([]),
  surface: z.array(z.object({ path: z.string().min(1).max(200), kind: z.enum(['page', 'api', 'other']).default('page'), reason: z.string().max(400).optional() })).max(400).default([]),
  notes: z.array(z.string()).max(30).default([]),
});

const ONBOARD_JSON_SCHEMA = {
  type: 'object',
  required: ['setup', 'verification', 'notes'],
  properties: {
    setup: { type: 'array', items: { type: 'string' } },
    verification: { type: 'array', items: { type: 'object', required: ['run'], properties: { name: { type: 'string' }, run: { type: 'string' } } } },
    testFiles: { type: 'string' },
    start: { type: 'string' },
    readinessUrl: { type: 'string' },
    env: { type: 'object', additionalProperties: { type: 'string' } },
    services: { type: 'object', additionalProperties: { type: 'object', required: ['image', 'port'], properties: { image: { type: 'string' }, port: { type: 'integer' }, env: { type: 'object', additionalProperties: { type: 'string' } }, readyCommand: { type: 'string' } } } },
    openapi: { type: 'string' },
    journeys: { type: 'array', items: { type: 'object' } },
    surface: { type: 'array', items: { type: 'object', required: ['path'], properties: { path: { type: 'string' }, kind: { type: 'string', enum: ['page', 'api', 'other'] }, reason: { type: 'string' } } } },
    notes: { type: 'array', items: { type: 'string' } },
  },
} as const;

/** One thing a user or a client can reach: a page, an endpoint, a command. Listed by the agent; never trusted as covered. */
export interface SurfaceItem {
  path: string;
  kind: 'page' | 'api' | 'other';
  /** The agent's own words for why no journey reaches it. */
  reason?: string;
}

export interface AgentProposal {
  profile: Record<string, unknown>;
  journeys: Journey[];
  surface: SurfaceItem[];
  notes: string[];
}

export interface CoverageRow extends SurfaceItem {
  /** covered: a journey that passes today reaches it. failing: one reaches it but does not pass today. proposed: one reaches it and nothing was run. */
  status: 'covered' | 'failing' | 'proposed' | 'not_covered';
  journeys: string[];
}

/** The paths a journey opens or requests, without query strings. Clicks are not followed: only what is written counts. */
const journeyPaths = (j: Journey): string[] => j.steps.flatMap((s) => ('open' in s ? [s.open] : 'path' in s ? [s.path] : [])).map((p) => p.split(/[?#]/)[0]!.replace(/(.)\/+$/, '$1'));

/** A route as written in code (`/goals/[id]`, `/users/:id`, `/files/{name}`, `/docs/[...slug]`) as a pattern for real paths. */
function routePattern(route: string): RegExp {
  const clean = route.split(/[?#]/)[0]!.replace(/(.)\/+$/, '$1');
  const body = clean.split('/').map((seg) => (/^\[\[?\.\.\..+\]$/.test(seg) || seg === '*' ? '.+' : /^(\[.+\]|:.+|\{.+\})$/.test(seg) ? '[^/]+' : seg.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))).join('/');
  return new RegExp(`^${body}$`);
}

/**
 * What the journeys reach, worked out by the factory from the journeys themselves. The agent supplies the list of
 * places; whether one is covered is decided here, by which journeys name it and whether they passed on the base commit.
 */
export function coverageMap(surface: SurfaceItem[], kept: Journey[], dropped: { journey: Journey; why: string }[], proved: boolean): CoverageRow[] {
  const seen = new Set<string>();
  const rows: CoverageRow[] = [];
  for (const item of surface) {
    const key = `${item.kind} ${item.path}`;
    if (seen.has(key)) continue;
    seen.add(key);
    const pattern = routePattern(item.path);
    const reaches = (j: Journey): boolean => journeyPaths(j).some((p) => pattern.test(p));
    const passing = kept.filter(reaches);
    const failing = dropped.filter((d) => reaches(d.journey));
    if (passing.length) rows.push({ ...item, reason: undefined, status: proved ? 'covered' : 'proposed', journeys: passing.map((j) => j.name) });
    else if (failing.length) rows.push({ ...item, status: 'failing', journeys: failing.map((d) => d.journey.name), reason: failing[0]!.why });
    else rows.push({ ...item, status: 'not_covered', journeys: [], reason: item.reason ?? 'the agent gave no reason' });
  }
  return rows;
}

/** The coverage map as a section a person can read: the count first, then what is not covered and why. */
export function renderCoverage(rows: CoverageRow[]): string {
  if (rows.length === 0) return ['## Coverage', '', 'The agent did not list what the application exposes, so what the journeys leave out is not known.', ''].join('\n');
  const count = (s: CoverageRow['status']): number => rows.filter((r) => r.status === s).length;
  const cell = (t: string): string => t.replace(/\|/g, '\\|').replace(/\s+/g, ' ').slice(0, 220);
  const word: Record<CoverageRow['status'], string> = { covered: 'covered', failing: 'journey does not pass today', proposed: 'journey proposed, not run', not_covered: 'NOT covered' };
  const order: CoverageRow['status'][] = ['not_covered', 'failing', 'proposed', 'covered'];
  const sorted = [...rows].sort((a, b) => order.indexOf(a.status) - order.indexOf(b.status));
  const done = count('covered');
  return [
    '## Coverage',
    '',
    `**${done} of ${rows.length} places are covered by a journey that passes today.** ${count('failing')} have a journey that does not pass today, ${count('proposed')} have a journey that was not run, and ${count('not_covered')} have none.`,
    '',
    'The agent listed the places; the factory decided which are covered, from the paths each journey opens or requests. A place reached only by clicking is not counted. A journey that opens a protected page and is sent to sign-in covers the guard, not the page: read the journey before relying on it.',
    '',
    '| Place | Kind | Status | Journey or reason |',
    '|---|---|---|---|',
    ...sorted.map((r) => `| \`${cell(r.path)}\` | ${r.kind} | ${word[r.status]} | ${cell(r.status === 'covered' || r.status === 'proposed' ? r.journeys.join('; ') : `${r.journeys.length ? `${r.journeys.join('; ')}: ` : ''}${r.reason ?? ''}`)} |`),
    '',
  ].join('\n');
}

/** Runs the onboarding agent in a throwaway copy and returns its proposal in the factory's own shapes, or why there is none. */
export async function agentProposal(agent: AgentRunner, root: string, dir: string, o: { model: string; maxTurns: number; timeoutMs: number; logFile: string; signal?: AbortSignal }): Promise<{ proposal: AgentProposal | null; costUsd: number; problem?: string }> {
  const skills = installSkills(root, ['create-verification-skill', 'principle-prove-it-works'], dir);
  const prompt = [readFileSync(assetPath(root, 'agents/common.md'), 'utf8'), readFileSync(assetPath(root, 'agents/onboarder.md'), 'utf8'), skills.installed.length ? `Skills available in .claude/skills: ${skills.installed.join(', ')}.` : ''].join('\n');
  const res = await agent.run({ prompt, cwd: dir, model: o.model, maxTurns: o.maxTurns, timeoutMs: o.timeoutMs, allowedTools: CODER_TOOLS, disallowedTools: CODER_DENIED, permissionMode: 'acceptEdits', jsonSchema: ONBOARD_JSON_SCHEMA, logFile: o.logFile, signal: o.signal });
  const costUsd = res.costUsd ?? 0;
  if (!res.ok) return { proposal: null, costUsd, problem: `the onboarding agent run failed: ${scrub(res.error ?? res.subtype).slice(0, 200)}` };
  const parsed = AgentProposalSchema.safeParse(res.structured ?? extractJson(res.resultText));
  if (!parsed.success) return { proposal: null, costUsd, problem: 'the onboarding agent did not answer in the required structure' };
  const a = parsed.data;
  const notes = a.notes.map((n) => scrub(n.replace(/\s+/g, ' ').trim()).slice(0, 500));
  const journeys: Journey[] = [];
  for (const [i, raw] of a.journeys.entries()) {
    const j = JourneySchema.safeParse(raw);
    if (j.success) journeys.push(j.data);
    else notes.push(`Journey ${i + 1} from the agent was not in the journey format and was left out (${j.error.issues[0]?.path.join('.') ?? ''}: ${j.error.issues[0]?.message ?? 'invalid'}).`);
  }
  const profile: Record<string, unknown> = { setup: a.setup, verification: a.verification.map((v) => (v.name ? { name: v.name, run: v.run } : v.run)) };
  if (a.testFiles) profile.testFiles = a.testFiles;
  if (a.start && a.readinessUrl) {
    profile.start = a.start;
    profile.readiness = { url: a.readinessUrl, timeoutSeconds: 120 };
  } else if (a.start || a.readinessUrl) notes.push('The agent gave a start command or a readiness URL but not both, so neither was used.');
  // Each value is screened on its own, so one refused entry costs that entry and a note, not the whole proposal.
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(a.env)) {
    try {
      planeEnv({ [k]: v }, {});
      env[k] = v;
    } catch {
      notes.push(`The agent proposed a value for ${k} that could be a real credential, so it was left out. If the application needs ${k}, give it a value that is plainly a stand-in (for example one containing "test").`);
    }
  }
  if (Object.keys(env).length) profile.env = env;
  // Services are screened the same way. One the factory would refuse is left out with a note; the proof then shows what
  // no longer works without it.
  const services: Record<string, unknown> = {};
  for (const [name, sv] of Object.entries(a.services)) {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || !/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(sv.image)) {
      notes.push(`The agent proposed a service "${name}" (${sv.image.slice(0, 80)}) whose name or image the factory does not accept, so it was left out.`);
      continue;
    }
    // A refused value costs that variable, not the service, and the note says which one.
    const kept: Record<string, string> = {};
    for (const [k, v] of Object.entries(sv.env)) {
      try {
        planeEnv({ [k]: v }, {});
        kept[k] = v;
      } catch {
        notes.push(`Service "${name}": the value proposed for ${k} could be a real credential, so that variable was left out. Give it a plain stand-in (for example \`test-password\`), or the service may not start.`);
      }
    }
    services[name] = { image: sv.image, port: sv.port, env: kept, ...(sv.readyCommand ? { ready: { command: sv.readyCommand } } : {}) };
  }
  if (Object.keys(services).length) profile.services = services;
  // An OpenAPI document is a file in the repository. Anything else (a URL, a remark) is not used.
  if (a.openapi) {
    const rel = a.openapi.trim();
    if (/^[A-Za-z0-9._\/-]+$/.test(rel) && !rel.startsWith('/') && !rel.split('/').includes('..') && existsSync(join(dir, rel))) profile.api = { openapi: rel };
    else notes.push('The agent named an OpenAPI document that is not a file in the repository, so responses are not validated against one.');
  }
  const surface: SurfaceItem[] = a.surface.map((s) => ({ path: scrub(s.path.trim()), kind: s.kind, ...(s.reason ? { reason: scrub(s.reason.replace(/\s+/g, ' ').trim()) } : {}) }));
  return { proposal: { profile, journeys, surface, notes }, costUsd };
}

export interface Proof {
  profile: Profile;
  setup: Check[];
  checks: Check[];
  app?: AppState;
  journeys?: JourneySetResult;
  /** The proposal after proof: failing commands marked optional, failing journeys left out. */
  proved: { profile: Record<string, unknown>; journeys: Journey[] };
  /** Journeys that were proposed and are not kept, with the reason. Kept on record, never run by the factory. */
  dropped: { journey: Journey; why: string }[];
  notes: string[];
}

/**
 * Runs a proposed profile, and its journeys, on a clean copy of the repository at its current commit. This executes the
 * repository's own commands on this machine, so it happens only when a person asks for it.
 */
export async function proveProposal(rawProfile: Record<string, unknown>, journeys: Journey[], cleanDir: string, artifacts: string, signal?: AbortSignal): Promise<Proof> {
  const profile = parseProfile(rawProfile, 'the proposed profile');
  const bench = new HostBench(cleanDir, profile.env, profile.services);
  const ctx = { artifacts, rel: 'proof', signal };
  const notes: string[] = [];
  const proved: Record<string, unknown> = structuredClone(rawProfile);
  let app: AppState | undefined;
  let set: JourneySetResult | undefined;
  let keptJourneys: Journey[] = [];
  let dropped: { journey: Journey; why: string }[] = [];
  const dropAll = (why: string): void => void (dropped = journeys.map((journey) => ({ journey, why })));
  let checks: Check[] = [];
  const setup = await runSetup(bench, profile, ctx);
  try {
    if (setup.some((c) => c.status !== 'passed')) {
      const first = setup.find((c) => c.status !== 'passed');
      notes.push(`Setup does not pass on the base commit, so nothing after it could be tried. Fix the setup commands first.${first ? ` \`${first.command.slice(0, 80)}\`: ${first.status.replace(/_/g, ' ')}${first.note ? ` (${first.note})` : ''}${first.tail ? `. Last output: ${scrub(first.tail.trim().split('\n').slice(-2).join(' ')).slice(0, 300)}` : ''}` : ''}`);
      dropAll('setup does not pass on the base commit');
      return { profile, setup, checks, proved: { profile: proved, journeys: [] }, dropped, notes };
    }
    checks = await runVerification(bench, profile, ctx);
    const raw = (rawProfile.verification as unknown[] | undefined) ?? [];
    proved.verification = raw.map((v, i) => {
      if (checks[i]?.status === 'passed') return v;
      const run = typeof v === 'string' ? v : (v as { run: string }).run;
      notes.push(`\`${run}\` does not pass on the base commit (${checks[i]?.status.replace(/_/g, ' ')}). It is kept as an optional check; make it pass, then make it mandatory.`);
      return { ...(typeof v === 'string' ? {} : (v as object)), run, mandatory: false };
    });
    if (profile.start) {
      app = await startApp(bench, profile, artifacts, 'proof', signal);
      if (!app.ready) {
        notes.push(`The application did not become ready on the base commit (${app.detail}). The start command and the journeys are left out.`);
        delete proved.start;
        delete proved.readiness;
        dropAll('the application did not start on the base commit');
      } else if (journeys.length > 0) {
        const cases = join(artifacts, 'proof', 'journeys-tried');
        mkdirSync(cases, { recursive: true });
        journeys.forEach((j, i) => writeFileSync(join(cases, journeyFileName(j, i)), `${JSON.stringify(j, null, 2)}\n`));
        set = await runJourneySet(bench, profile, app, cases, { artifacts, capturesRel: 'proof/blackbox', signal });
        if (set.status === 'could_not_run') {
          notes.push(`The journeys could not run (${set.detail}), so none is proposed.`);
          dropAll(`the journeys could not run (${set.detail})`);
        } else {
          const resultOf = (i: number): JourneyResult | undefined => set!.results.find((r) => r.file === journeyFileName(journeys[i]!, i));
          keptJourneys = journeys.filter((_j, i) => resultOf(i)?.passed);
          dropped = journeys.flatMap((journey, i) => (resultOf(i)?.passed ? [] : [{ journey, why: `does not pass on the base commit: ${scrub((resultOf(i)?.failures ?? ['no result']).slice(0, 2).join('; ')).slice(0, 300)}` }]));
          for (const r of set.results.filter((x) => !x.passed)) notes.push(`Journey "${r.name}" does not pass on the base commit (${r.failures.slice(0, 2).join('; ')}), so it is left out. A standing journey must pass on today's code.`);
        }
      }
    } else if (journeys.length > 0) {
      notes.push('Journeys were proposed without a start command, so they could not be tried and are left out.');
      dropAll('there is no start command, so it could not be tried');
    }
  } finally {
    await bench.stop();
  }
  return { profile, setup, checks, app, journeys: set, proved: { profile: proved, journeys: keptJourneys }, dropped, notes };
}

export const journeyFileName = (j: Journey, i: number): string => `${String(i + 1).padStart(3, '0')}-${slug(j.name, 40)}.json`;

/** What was tried on the base commit and what came of it, for the person who decides. */
export function renderProof(p: Proof): string {
  const row = (c: Check): string => `| \`${c.command.replace(/\|/g, '\\|').slice(0, 110)}\` | ${c.status.replace(/_/g, ' ')} | ${c.exitCode ?? ''} | ${(c.durationMs / 1000).toFixed(1)} s |`;
  return [
    '## Proof on the base commit',
    '',
    'The factory ran these itself on a clean copy of the repository. Only what passed here is proposed as mandatory.',
    '',
    '| Command | Result | Exit | Time |',
    '|---|---|---|---|',
    ...[...p.setup, ...p.checks].map(row),
    '',
    ...(p.app ? [`Application start: ${p.app.ready ? 'ready' : 'NOT ready'} (${p.app.detail}).`, ''] : []),
    ...(p.journeys ? [`Journeys: ${p.journeys.detail}`, ...p.journeys.results.map((r) => `- ${r.passed ? 'passed' : 'FAILED'}${r.browser ? ' (browser)' : ' (HTTP)'}: ${r.name}`), ''] : []),
    ...(p.notes.length ? ['### What a person has to look at', '', ...p.notes.map((n) => `- ${n}`), ''] : []),
  ].join('\n');
}

/** Writes a proposal as files a person can review and copy into `profiles/` and `journeys/<key>/`. */
export function writeProposal(outDir: string, repository: string, profile: Record<string, unknown>, journeys: Journey[], notes: string[], proof?: Proof, surface?: SurfaceItem[]): string[] {
  mkdirSync(join(outDir, 'journeys'), { recursive: true });
  const files = ['PROPOSAL.md', 'profile.yaml'];
  writeFileSync(join(outDir, 'profile.yaml'), `# PROPOSED verification profile for ${repository}. Review before use.\n${stringify(profile)}`);
  journeys.forEach((j, i) => {
    writeFileSync(join(outDir, 'journeys', journeyFileName(j, i)), `${JSON.stringify(j, null, 2)}\n`);
    files.push(join('journeys', journeyFileName(j, i)));
  });
  // Journeys that do not pass today stay on record beside the proposal, in a folder the factory never runs, so a known
  // gap is not lost: when the environment can support one (a database, a test user), a person moves it across.
  const dropped = proof?.dropped ?? [];
  if (dropped.length) mkdirSync(join(outDir, 'journeys-not-passing'), { recursive: true });
  dropped.forEach((d, i) => {
    writeFileSync(join(outDir, 'journeys-not-passing', journeyFileName(d.journey, i)), `${JSON.stringify(d.journey, null, 2)}\n`);
    files.push(join('journeys-not-passing', journeyFileName(d.journey, i)));
  });
  const rows = surface ? coverageMap(surface, journeys, dropped, proof !== undefined) : null;
  if (rows) {
    writeFileSync(join(outDir, 'coverage.json'), `${JSON.stringify(rows, null, 2)}\n`);
    files.push('coverage.json');
  }
  writeFileSync(
    join(outDir, 'PROPOSAL.md'),
    [
      `# Proposed verification for ${repository}`,
      '',
      'This is a proposal. Nothing was registered and no access was granted. To use it: review every command, copy `profile.yaml` to `profiles/<name>.yaml` and the journeys to `journeys/<registry key>/`, add the repository to `repositories.yaml`, and commit that as a reviewed change.',
      '',
      '## Notes',
      '',
      ...notes.map((n) => `- ${n}`),
      '',
      ...(rows ? [renderCoverage(rows)] : []),
      ...(dropped.length ? ['Journeys that do not pass today are kept in `journeys-not-passing/` for a person to switch on later. The factory does not run them.', ''] : []),
      ...(proof ? [renderProof(proof)] : ['Nothing was run. Use `--prove` to have the factory try every command on the base commit.', '']),
    ].join('\n'),
  );
  return files;
}
