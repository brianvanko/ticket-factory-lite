import { existsSync, readFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { parse } from 'yaml';
import { z } from 'zod';
import { matchesAny } from './util/glob.js';

/** The common task model. Manual tasks and Jira tickets both become one of these, and the engine sees nothing else. */
export interface Task {
  /** `PROJ-123` for Jira, `manual-<slug>` otherwise. Safe for branch names and folder names. */
  id: string;
  source: 'manual' | 'jira' | 'github-issue' | 'github-pr';
  title: string;
  description: string;
  acceptanceCriteria: string[];
  /** Untrusted context: recent comments on the ticket. */
  comments: { author: string; created: string; text: string }[];
  /** Configured custom fields, by display name. */
  fields: Record<string, string>;
  url?: string;
  /** Jira project key, for the project-to-repository mapping. */
  projectKey?: string;
  /** Value of the configured Jira repository field, if any. */
  repositoryHint?: string;
  /** Repositories named by the ticket's labels (`factory-<registry key>`), without the prefix. */
  labelHints?: string[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ConfigError';
  }
}

const CommandSchema = z.union([
  z.string().min(1),
  z.object({
    name: z.string().optional(),
    run: z.string().min(1),
    /** A failed optional command is reported and does not block the PR. Default: mandatory. */
    mandatory: z.boolean().default(true),
    timeoutMinutes: z.number().positive().optional(),
    /** Folders or files (relative to the repository) to keep as evidence, for example `playwright-report`. */
    artifacts: z.array(z.string()).default([]),
  }).strict(),
]);

const ProfileSchema = z.object({
  /** Docker image for verification in `docker` mode. Default: the factory's own image (Node and Chromium). */
  image: z.string().optional(),
  setup: z.array(z.string()).default([]),
  verification: z.array(CommandSchema).default([]),
  /** Runs named test files, for hidden acceptance tests: the file list is appended. */
  testFiles: z.string().optional(),
  start: z.string().optional(),
  readiness: z.object({ url: z.string().url(), timeoutSeconds: z.number().positive().default(120) }).strict().optional(),
  /** Where journeys send requests. Default: the origin of `readiness.url`. */
  baseUrl: z.string().url().optional(),
  /** Synthetic values only. A name or value that looks like a real credential is refused. */
  env: z.record(z.string(), z.string()).default({}),
  api: z.object({ openapi: z.string() }).strict().optional(),
  /**
   * Databases, caches and the like that the commands and the application need. Each is started as a throwaway container
   * for one verification run. A command finds it through NAME_HOST and NAME_PORT; an `env` value may hold ${NAME_HOST}.
   */
  services: z.record(z.string().regex(/^[a-z][a-z0-9-]*$/, 'service names are lower-case letters, digits and dashes'), z.object({
    image: z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/, 'not an image name'),
    port: z.number().int().min(1).max(65535),
    env: z.record(z.string(), z.string()).default({}),
    command: z.string().optional(),
    ready: z.object({ command: z.string().optional(), timeoutSeconds: z.number().positive().default(90) }).strict().prefault({}),
    memory: z.string().default('1g'),
  }).strict()).default({}),
  /** Scans of the change. Only findings the base commit did not have fail the run. Needs Docker. Off by default. */
  scanners: z.object({ gitleaks: z.boolean().default(false), osv: z.boolean().default(false) }).strict().prefault({}),
  /**
   * StrykerJS on the changed JavaScript and TypeScript files of a change that passed. Report only. Runs only in docker
   * verification mode. Off by default.
   */
  mutation: z.object({
    enabled: z.boolean().default(false),
    /** The test command each mutant is judged by. */
    command: z.string().min(1).default('npm test'),
    timeoutMinutes: z.number().positive().max(30).default(10),
    maxFiles: z.number().int().positive().max(100).default(20),
  }).strict().prefault({}),
  blackbox: z.object({ required: z.boolean().default(false) }).strict().prefault({}),
  acceptance: z.object({ required: z.boolean().default(false) }).strict().prefault({}),
  review: z.object({ required: z.boolean().default(true) }).strict().prefault({}),
  commandTimeoutMinutes: z.number().positive().default(20),
  policy: z.object({
    /** Extra protected paths, added to the built-in list. */
    protectedPaths: z.array(z.string()).default([]),
    /** Removes entries from the built-in protected list, for a repository where the task may touch them. */
    unprotectedPaths: z.array(z.string()).default([]),
    allowedPaths: z.array(z.string()).default(['**']),
    testPaths: z.array(z.string()).optional(),
    /** `allow`: add and change tests, never delete. `add-only`: new test files only. `none`: no test file may change. */
    testChanges: z.enum(['allow', 'add-only', 'none']).default('allow'),
    allowDependencyChanges: z.boolean().default(false),
    maxPatchBytes: z.number().positive().default(1_000_000),
    maxFiles: z.number().positive().default(60),
  }).strict().prefault({}),
}).strict();
export type Profile = z.infer<typeof ProfileSchema>;
export type ProfileCommand = { name: string; run: string; mandatory: boolean; timeoutMinutes?: number; artifacts: string[] };

const RepoSchema = z.object({
  repository: z.string().regex(/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/, 'expected owner/name'),
  /** Any git URL or local path, for disposable test repositories and GitHub Enterprise. Default: github.com. */
  url: z.string().optional(),
  jiraProjects: z.array(z.string()).default([]),
  profile: z.string(),
  /** The branch runs start from. Default: main, then develop. Naming it here authorizes it. */
  baseBranch: z.string().optional(),
  /** Branches an explicit `--base` may name. Globs. */
  allowedBaseBranches: z.array(z.string()).default(['main', 'develop']),
  /**
   * Wait for the draft pull request's checks and repair from failures. Read only: the factory starts, stops and changes
   * nothing in the CI system. Off by default.
   */
  ci: z.object({
    enabled: z.boolean().default(false),
    timeoutMinutes: z.number().positive().max(180).default(30),
    /** How long to wait for a first check to appear before saying there are none. */
    appearMinutes: z.number().positive().max(60).default(5),
    pollSeconds: z.number().min(15).max(600).default(30),
    /** Check names that must all have passed. Empty: every check that reports on the commit. */
    required: z.array(z.string()).default([]),
  }).strict().prefault({}),
  /** Rework an open factory pull request when a user with write access comments `/factory rework`. Off by default. */
  rework: z.object({ enabled: z.boolean().default(false), maxPerPr: z.number().int().min(1).max(20).default(3) }).strict().prefault({}),
  /** Take GitHub issues of this repository that carry the label, put there by a user with write access. Off by default. */
  issues: z.object({ enabled: z.boolean().default(false), label: z.string().min(1).default('factory') }).strict().prefault({}),
  /** Changes to the shared profile for this repository only. */
  overrides: z.record(z.string(), z.unknown()).default({}),
}).strict();
export type RepoEntry = z.infer<typeof RepoSchema> & { key: string };

const RegistrySchema = z.object({
  organization: z.string(),
  github: z.object({ apiUrl: z.string().url().default('https://api.github.com'), gitUrl: z.string().url().default('https://github.com') }).strict().prefault({}),
  agent: z.object({
    mode: z.enum(['host', 'docker']).default('host'),
    model: z.string().default('sonnet'),
    reviewModel: z.string().optional(),
    /** A read-only planning run before the coder starts. Its plan guides the coder and is shown in the pull request. */
    plan: z.boolean().default(true),
    /**
     * A separate agent writes acceptance tests from the task alone, before the coder starts. The factory keeps the ones that
     * fail on the base commit, never shows them to the coder, and runs them on every candidate.
     */
    acceptanceAuthor: z.boolean().default(true),
    maxTurns: z.number().int().positive().default(80),
    timeoutMinutes: z.number().positive().default(30),
    /** Skills from `skills/` offered to the coder, by folder name. The reviewer never gets any. */
    skills: z.array(z.string()).default([]),
    image: z.string().default('tfl-agent:1'),
    /** Registries the agent container may reach in `docker` mode are listed in docker/egress/squid.conf. */
    memory: z.string().default('4g'),
  }).strict().prefault({}),
  verification: z.object({ mode: z.enum(['host', 'docker']).default('host'), image: z.string().default('tfl-verify:1'), memory: z.string().default('4g') }).strict().prefault({}),
  limits: z.object({
    repairAttempts: z.number().int().min(0).default(3),
    timeoutMinutes: z.number().positive().default(90),
    budgetUsd: z.number().positive().optional(),
    /** Runs of the factory workflow at one time. Enforced in GitHub Actions only. Unset: no cap. */
    maxConcurrentRuns: z.number().int().positive().optional(),
    /** How long a run over the cap waits for a place before it is refused. */
    queueMinutes: z.number().min(0).max(60).default(15),
    /** Estimated model cost per calendar month (UTC), in GitHub Actions only. Needs budgetUsd. Unset: no limit. */
    monthlyBudgetUsd: z.number().positive().optional(),
    /** Ignore runs before this date (YYYY-MM-DD): for the month in which the limit is switched on. */
    monthlySince: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'YYYY-MM-DD').optional(),
    /**
     * Before any agent runs, run the profile on the untouched base commit. If setup, a mandatory command, the application
     * start or a standing journey fails there, the run stops: no change could pass, so nothing is spent finding that out.
     */
    baseline: z.boolean().default(true),
  }).strict().prefault({}),
  jira: z.object({
    baseUrl: z.string().url().optional(),
    /** Custom field id that names the repository (a registry key or `owner/name`). */
    repositoryField: z.string().optional(),
    /** A ticket label that starts with this names a repository: `factory-backend` means the registry entry `backend`. Empty turns it off. */
    repositoryLabelPrefix: z.string().default('factory-'),
    acceptanceCriteriaField: z.string().optional(),
    /** Other custom fields to read: field id to the name shown to the agent. */
    customFields: z.record(z.string(), z.string()).default({}),
    maxComments: z.number().int().min(0).default(10),
    report: z.object({
      enabled: z.boolean().default(false),
      /** Transition names, looked up on the issue at run time. Leave one out to keep the status as it is. */
      transitions: z.object({ started: z.string().optional(), succeeded: z.string().optional(), failed: z.string().optional() }).strict().prefault({}),
    }).strict().prefault({}),
  }).strict().prefault({}),
  repositories: z.record(z.string().regex(/^[a-z0-9][a-z0-9._-]*$/, 'repository keys are lower-case letters, digits, dot, dash, underscore'), RepoSchema),
}).strict();
export type Registry = z.infer<typeof RegistrySchema>;

export interface FactoryConfig {
  /** The central factory repository: where profiles, skills, agents, journeys and acceptance cases live. */
  root: string;
  registry: Registry;
}

// A refused record key carries its own explanation one level down.
const describe = (err: z.ZodError): string => err.issues.map((i) => `${i.path.join('.') || '(root)'}: ${i.code === 'invalid_key' ? i.issues.map((k) => k.message).join(', ') : i.message}`).join('; ');

export function loadConfig(file?: string): FactoryConfig {
  const path = resolve(file ?? process.env.FACTORY_CONFIG ?? 'repositories.yaml');
  if (!existsSync(path)) throw new ConfigError(`no repository registry at ${path} (pass --config or set FACTORY_CONFIG)`);
  const parsed = RegistrySchema.safeParse(parse(readFileSync(path, 'utf8')));
  if (!parsed.success) throw new ConfigError(`${path}: ${describe(parsed.error)}`);
  return { root: dirname(path), registry: parsed.data };
}

const isObject = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** Objects merge key by key. Anything else in the override, lists included, replaces the shared value. */
export function deepMerge(base: unknown, over: unknown): unknown {
  if (!isObject(base) || !isObject(over)) return over === undefined ? base : over;
  const out: Record<string, unknown> = { ...base };
  for (const [k, v] of Object.entries(over)) out[k] = deepMerge(base[k], v);
  return out;
}

/** The shared profile with the repository's overrides applied. */
export function loadProfile(config: FactoryConfig, repo: RepoEntry): Profile {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(repo.profile)) throw new ConfigError(`${repo.key}: "${repo.profile}" is not a profile name`);
  const file = join(config.root, 'profiles', `${repo.profile}.yaml`);
  if (!existsSync(file)) throw new ConfigError(`${repo.key}: profile "${repo.profile}" not found at ${file}`);
  const parsed = ProfileSchema.safeParse(deepMerge(parse(readFileSync(file, 'utf8')) ?? {}, repo.overrides));
  if (!parsed.success) throw new ConfigError(`profile ${repo.profile} for ${repo.key}: ${describe(parsed.error)}`);
  return parsed.data;
}

/** A profile from plain data, for a proposal that is not yet a file. Throws ConfigError with a readable reason. */
export function parseProfile(raw: unknown, what = 'profile'): Profile {
  const parsed = ProfileSchema.safeParse(raw);
  if (!parsed.success) throw new ConfigError(`${what}: ${describe(parsed.error)}`);
  return parsed.data;
}

export function profileCommands(profile: Profile): ProfileCommand[] {
  return profile.verification.map((c, i) => (typeof c === 'string' ? { name: c, run: c, mandatory: true, artifacts: [] } : { ...c, name: c.name ?? c.run ?? `command ${i + 1}`, mandatory: c.mandatory ?? true, artifacts: c.artifacts ?? [] }));
}

export type RepoSource = 'explicit' | 'jira-field' | 'jira-label' | 'jira-project';

/**
 * Picks the repository for a task: the caller's choice, then the ticket's repository field, then the project mapping.
 * Whatever names it, the result is always an entry of the registry. Nothing outside the allowlist can come back.
 */
export function resolveRepository(registry: Registry, task: Pick<Task, 'id' | 'projectKey' | 'repositoryHint' | 'labelHints'>, explicit?: string): { repo: RepoEntry; via: RepoSource } {
  const entries: RepoEntry[] = Object.entries(registry.repositories).map(([key, r]) => ({ ...r, key }));
  const byName = (name: string, what: string): RepoEntry => {
    const n = name.trim();
    const hits = entries.filter((e) => e.key === n || e.repository.toLowerCase() === n.toLowerCase());
    if (hits.length === 1) return hits[0]!;
    if (hits.length > 1) throw new ConfigError(`${what} "${n}" matches more than one registry entry (${hits.map((h) => h.key).join(', ')})`);
    throw new ConfigError(`${what} "${n}" is not an authorized repository. Authorized: ${entries.map((e) => `${e.key} (${e.repository})`).join(', ') || 'none'}`);
  };
  if (explicit) return { repo: byName(explicit, 'repository'), via: 'explicit' };
  // A ticket that names a repository must name an authorized one. It never falls through to the project mapping.
  if (task.repositoryHint) return { repo: byName(task.repositoryHint, `the ticket's repository field value`), via: 'jira-field' };
  // A label that names a repository works the same way: an unknown name is refused, and two names are not a choice the factory makes.
  const labels = [...new Set(task.labelHints ?? [])];
  if (labels.length > 1) throw new ConfigError(`the ticket's labels name more than one repository (${labels.join(', ')}). One run works on one repository: keep one label.`);
  if (labels.length === 1) {
    // People type labels by hand: web_app and Web-App both mean the entry web-app.
    const plain = (s: string): string => s.toLowerCase().replace(/_/g, '-');
    const close = entries.filter((e) => plain(e.key) === plain(labels[0]!));
    return { repo: close.length === 1 ? close[0]! : byName(labels[0]!, `the ticket's label`), via: 'jira-label' };
  }
  if (task.projectKey) {
    const hits = entries.filter((e) => e.jiraProjects.includes(task.projectKey!));
    if (hits.length === 1) return { repo: hits[0]!, via: 'jira-project' };
    if (hits.length > 1) throw new ConfigError(`Jira project ${task.projectKey} maps to more than one repository (${hits.map((h) => h.key).join(', ')}). Pass --repo, set the ticket's repository field, or add the label ${registry.jira.repositoryLabelPrefix}<registry key> to the ticket.`);
    throw new ConfigError(`Jira project ${task.projectKey} is not mapped to a repository. Pass --repo, or add it to jiraProjects in the registry.`);
  }
  throw new ConfigError('no repository given: pass --repo <key or owner/name>');
}

export const baseBranchAllowed = (repo: RepoEntry, branch: string): boolean => branch === repo.baseBranch || matchesAny(branch, repo.allowedBaseBranches);

export function remoteUrl(registry: Registry, repo: RepoEntry): string {
  return repo.url ?? `${registry.github.gitUrl.replace(/\/$/, '')}/${repo.repository}.git`;
}
