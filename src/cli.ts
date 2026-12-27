#!/usr/bin/env node
import { assetPath } from './util/assets.js';
import { appendFileSync, cpSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { HostClaude, type AgentRunner } from './claude.js';
import { ConfigError, loadConfig, loadProfile, remoteUrl, resolveRepository, type Task } from './config.js';
import { runFactory } from './factory.js';
import { actionsContext, admit } from './limits.js';
import { githubReporter, issueTask, reworkRequest, type Resume } from './triggers.js';
import { gitAuth, gitEnv, newRunId, type GitAuth } from './git.js';
import { GitHub, githubCredential, type GithubCredential } from './github.js';
import { agentProposal, inspectRepository, proveProposal, renderProof, renderCoverage, coverageMap, renderProposal, writeProposal, type Proof, type SurfaceItem } from './onboard.js';
import type { Journey } from './verification/journeys.js';
import { DockerClaude, dockerModelAccess } from './sandbox.js';
import { JIRA_KEY, jiraClientFromEnv, jiraReporter, mockIssue, normalizeIssue, type Reporter } from './sources/jira.js';
import { manualTask } from './sources/manual.js';
import { run } from './util/exec.js';
import { planeEnv } from './util/plane-env.js';
import { scrub } from './util/scrub.js';

const HELP = `ticket-factory-lite: one task, one ephemeral run, one verified draft PR.

  factory run --repo <key|owner/name> --task "<text>"      a task typed by hand
  factory run --repo <key|owner/name> --spec ./task.md     a Markdown specification
  factory run --jira PROJ-123 [--repo <key|owner/name>]    a Jira ticket, read from Jira
  factory run --repo <key> --issue <n>                     a labelled GitHub issue of that repository
  factory rework --repo <key> --pr <n> --comment <id>      act on a "/factory rework" comment (same run options)

  Options for run:
    --base <branch>              base branch override (must be authorized for the repository and exist)
    --dry-run                    resolve the task, repository and base branch, then stop; nothing is changed
    --local-only                 run everything, but push nothing, open no PR and write nothing to Jira
    --repairs <n>                repair attempts after the first implementation (default from the registry: 3)
    --timeout <minutes>          limit for the whole run
    --budget <usd>               stop when the agent runs have cost this much
    --model <name>               model for the coder (the reviewer uses agent.reviewModel when set)
    --agent-mode <host|docker>   where the agent runs (default from the registry)
    --verify-mode <host|docker>  where verification commands run (default from the registry)
    --jira-mock <file|dir>       read the issue from a JSON file instead of Jira; disables Jira writes
    --jira-report / --no-jira-report   post comments and transitions (default from the registry)
    --github-auth gh             use the local GitHub CLI login (disposable development repositories only)
    --allow-dependency-changes   let this run change dependency files
    --test-changes <allow|add-only|none>
    --allow-duplicate            open a PR even if this ticket already has an open factory PR
    --acceptance <dir>           root of hidden acceptance cases (default: ./acceptance or FACTORY_ACCEPTANCE_DIR)
    --artifacts <dir>            where to write the report and evidence (default: ./artifacts/<task>-<run>)
    --no-baseline                skip the check of the profile on the untouched base commit (limits.baseline)
    --no-plan                    skip the planning step (on by default: agent.plan in the registry)
    --no-acceptance-author       skip the agent that writes acceptance checks before the code (agent.acceptanceAuthor)
    --keep-workspace             do not delete the temporary run folder (debugging)
    --config <file>              registry file (default: ./repositories.yaml or FACTORY_CONFIG)

  factory onboard --path <checkout> | --repo <owner/name> [--out <file>] [--out-dir <dir>]
      Inspect a repository and print a PROPOSED verification profile. Registers nothing.
        (no option)   read the repository's files only; run nothing
        --prove       also run every proposed command on a clean copy, on this machine, and report what passes
        --agent       let an onboarding agent work out the commands and write browser and API journeys by trying them
                      in a throwaway copy; the factory then proves its answer on a clean copy (implies --prove)
        --out-dir     write profile.yaml, journeys/*.json and PROPOSAL.md for review

  factory check [--config <file>]
      Validate the registry and every profile it uses.

Exit codes: 0 success, 1 verification did not pass (or time or budget ran out), 2 rejected or infrastructure error, 3 security policy violation.
`;

const fail = (message: string): never => {
  console.error(`error: ${scrub(message)}`);
  process.exit(2);
};

const num = (v: string | undefined, name: string): number | undefined => {
  if (v === undefined) return undefined;
  const n = Number(v);
  if (!Number.isFinite(n) || n < 0) fail(`--${name} needs a number, got "${v}"`);
  return n;
};

async function ensureImage(tag: string, root: string, name: string, log: (m: string) => void): Promise<void> {
  if ((await run('docker', ['image', 'inspect', tag], { env: planeEnv() })).code === 0) return;
  log(`building the ${name} image (${tag}); this happens once per machine`);
  const built = await run('docker', ['build', '-q', '-t', tag, '-f', assetPath(root, `docker/${name}/Dockerfile`), assetPath(root, `docker/${name}`)], { env: planeEnv({ DOCKER_BUILDKIT: '1' }), timeoutMs: 30 * 60_000 });
  if (built.code !== 0) throw new Error(`could not build ${tag}: ${(built.stderr + built.stdout).trim().slice(-600)}`);
}

async function cmdRun(argv: string[], rework = false): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: {
      pr: { type: 'string' }, comment: { type: 'string' }, issue: { type: 'string' }, repo: { type: 'string' }, task: { type: 'string' }, spec: { type: 'string' }, jira: { type: 'string' }, 'jira-mock': { type: 'string' },
      base: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'local-only': { type: 'boolean' }, repairs: { type: 'string' }, timeout: { type: 'string' },
      budget: { type: 'string' }, model: { type: 'string' }, 'agent-mode': { type: 'string' }, 'verify-mode': { type: 'string' },
      'jira-report': { type: 'boolean' }, 'no-jira-report': { type: 'boolean' }, 'github-auth': { type: 'string' },
      'allow-dependency-changes': { type: 'boolean' }, 'test-changes': { type: 'string' }, 'allow-duplicate': { type: 'boolean' },
      acceptance: { type: 'string' }, artifacts: { type: 'string' }, 'keep-workspace': { type: 'boolean' }, config: { type: 'string' },
      'no-plan': { type: 'boolean' }, 'no-acceptance-author': { type: 'boolean' }, 'no-baseline': { type: 'boolean' },
    },
    strict: true,
  });
  const log = (m: string): void => console.error(`[factory] ${scrub(m)}`);
  const config = loadConfig(v.config);
  const { registry } = config;
  for (const [flag, key] of [['agent-mode', 'agent'], ['verify-mode', 'verification']] as const) {
    const mode = v[flag];
    if (mode === undefined) continue;
    if (mode !== 'host' && mode !== 'docker') fail(`--${flag} is host or docker`);
    registry[key].mode = mode as 'host' | 'docker';
  }
  const testChanges = v['test-changes'];
  if (testChanges !== undefined && !['allow', 'add-only', 'none'].includes(testChanges)) fail('--test-changes is allow, add-only or none');
  if (v['github-auth'] !== undefined && v['github-auth'] !== 'gh') fail('--github-auth only accepts "gh"');
  const sources = [v.task, v.spec, v.jira, v.issue].filter((x) => x !== undefined).length;
  const id = (value: string | undefined, name: string): number => (/^[1-9]\d{0,11}$/.test(value ?? '') ? Number(value) : fail(`--${name} needs a number`));
  if (rework) {
    if (sources !== 0 || !v.repo || v.base !== undefined) fail('rework takes --repo, --pr and --comment, and no task or base');
  } else if (sources !== 1) fail('give exactly one of --task, --spec or --jira, or --issue');
  const dryRun = v['dry-run'] === true;
  const localOnly = v['local-only'] === true;

  // Intake. Both sources end in the same Task, and the engine sees only that.
  // Work from GitHub is read after the credential exists: see below.
  let task: Task | null = null;
  let resume: Resume | undefined;
  let jiraWrites = false;
  const mock = v['jira-mock'] ?? process.env.FACTORY_JIRA_MOCK;
  if (v.jira !== undefined) {
    const key = v.jira.trim();
    if (!JIRA_KEY.test(key)) fail(`"${key}" is not a Jira issue key (like PROJ-123)`);
    if (mock) task = normalizeIssue(mockIssue(mock, key), registry.jira, registry.jira.baseUrl);
    else {
      const client = jiraClientFromEnv(registry.jira);
      task = normalizeIssue(await client.issue(key, registry.jira), registry.jira, client.baseUrl);
    }
    const wanted = v['no-jira-report'] ? false : v['jira-report'] === true || registry.jira.report.enabled;
    jiraWrites = wanted && !mock && !dryRun && !localOnly;
  } else if (v.issue !== undefined) {
    if (!v.repo) fail('--issue needs --repo');
  } else if (!rework) task = manualTask({ text: v.task, specFile: v.spec });

  // The repository is resolved here once, only to mint a credential scoped to it. The engine resolves and checks it again.
  const { repo } = resolveRepository(registry, task ?? { id: 'github' }, v.repo);
  let credential: GithubCredential | null = null;
  let auth: GitAuth | undefined;
  let agent: AgentRunner | null = null;
  let dockerAgent: DockerClaude | null = null;
  // What a CI system records as this run's cost, for the monthly limit. Unknown (nothing written) if the engine dies.
  let engineStarted = false;
  let spentUsd: number | null = null;
  try {
    // Read access to checks and job logs is asked for only for a repository that has the CI wait switched on.
    const extraPermissions: Record<string, 'read' | 'write'> = {
      ...(repo.ci.enabled ? { checks: 'read', statuses: 'read', actions: 'read' } : {}),
      // To read the issue and to say what became of it.
      ...(v.issue !== undefined ? { issues: 'write' } : {}),
    };
    const mint = (): Promise<GithubCredential | null> => githubCredential(registry, repo, { useGhCli: v['github-auth'] === 'gh', extraPermissions });
    credential = await mint();
    let mintedAt = Date.now();
    // The credential is sent only to the configured code host, never to another URL a registry entry may name.
    const hostPrefix = `${registry.github.gitUrl.replace(/\/$/, '')}/`;
    if (credential && remoteUrl(registry, repo).startsWith(hostPrefix)) auth = gitAuth(hostPrefix, credential.token);
    const runId = newRunId();
    if (!dryRun) {
      if (registry.verification.mode === 'docker') await ensureImage(loadProfile(config, repo).image ?? registry.verification.image, config.root, 'verify', log);
      if (registry.agent.mode === 'docker') {
        dockerAgent = new DockerClaude({ root: config.root, runId, image: registry.agent.image, memory: registry.agent.memory, model: dockerModelAccess() });
        agent = dockerAgent;
      } else agent = new HostClaude();
    }
    const codeHost = credential ? new GitHub({ apiUrl: registry.github.apiUrl, token: credential.token }) : null;
    // An installation token lasts an hour. A run that waits for CI can take longer.
    const refreshAuth = async (): Promise<void> => {
      if (credential?.kind !== 'github-app' || Date.now() - mintedAt < 45 * 60_000) return;
      const old = credential;
      credential = (await mint())!;
      mintedAt = Date.now();
      codeHost!.useToken(credential.token);
      if (auth) Object.assign(auth, gitAuth(hostPrefix, credential.token));
      await old.revoke().catch(() => undefined);
    };
    let reporter: Reporter | null = null;
    let baseBranch = v.base;
    const reads = (): GitHub => codeHost ?? fail('this needs a GitHub credential');
    if (rework) {
      const number = id(v.pr, 'pr');
      const got = await reworkRequest(reads(), repo, number, id(v.comment, 'comment'));
      if ('duplicate' in got) {
        log(got.duplicate);
        return 0;
      }
      ({ task, resume, baseBranch } = got);
      if (!dryRun && !localOnly) reporter = githubReporter(reads(), repo.repository, number, log);
    }
    if (v.issue !== undefined) {
      const number = id(v.issue, 'issue');
      task = await issueTask(reads(), repo, number);
      if (!dryRun && !localOnly) reporter = githubReporter(reads(), repo.repository, number, log);
    }
    if (!task) return fail('no task');
    log(`task ${task.id}: ${task.title}`);
    if (jiraWrites) reporter = jiraReporter(jiraClientFromEnv(registry.jira), task.id, runId, registry.jira, log);
    else if (task.source === 'jira') log('Jira writes are off for this run');

    let budgetUsd = num(v.budget, 'budget');
    const { maxConcurrentRuns, monthlyBudgetUsd } = registry.limits;
    if (!dryRun && (maxConcurrentRuns !== undefined || monthlyBudgetUsd !== undefined)) {
      if (process.env.GITHUB_ACTIONS !== 'true') log('the concurrency cap and the monthly limit are enforced in GitHub Actions only; this run is not counted');
      else {
        const admission = await admit(registry.limits, actionsContext(process.env), { budgetUsd, log });
        log(admission.reason);
        if (!admission.admitted) {
          await reporter?.finished(false, `Ticket Factory Lite did not start: ${admission.reason}`);
          if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, 'status=limit_reached\n');
          return 1;
        }
        budgetUsd = admission.budgetUsd;
      }
    }

    engineStarted = true;
    const result = await runFactory(
      {
        task,
        repo: v.repo,
        baseBranch,
        resume,
        dryRun,
        localOnly,
        repairAttempts: num(v.repairs, 'repairs'),
        timeoutMinutes: num(v.timeout, 'timeout'),
        budgetUsd,
        model: v.model,
        artifactsDir: v.artifacts,
        acceptanceRoot: v.acceptance,
        allowDependencyChanges: v['allow-dependency-changes'],
        testChanges: testChanges as 'allow' | 'add-only' | 'none' | undefined,
        allowDuplicate: v['allow-duplicate'],
        keepWorkspace: v['keep-workspace'],
        ...(v['no-plan'] ? { plan: false } : {}),
        ...(v['no-baseline'] ? { baseline: false } : {}),
        ...(v['no-acceptance-author'] ? { acceptanceAuthor: false } : {}),
      },
      {
        config,
        agent: agent ?? { run: async () => { throw new Error('no agent in a dry run'); } },
        codeHost,
        refreshAuth,
        gitAuth: auth,
        reporter,
        log,
        runId,
      },
    );
    const r = result.report;
    spentUsd = r.costUsd;
    console.log(readFileSync(join(result.artifactsDir, 'report.md'), 'utf8'));
    console.error(`[factory] report: ${join(result.artifactsDir, 'report.md')}`);
    // For a CI system: plain values, written to files it names. Nothing here is interpolated into a shell.
    if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `status=${r.status}\npr_url=${r.pullRequest?.url ?? ''}\nrun_id=${r.runId}\nartifacts_dir=${result.artifactsDir}\n`);
    if (process.env.GITHUB_STEP_SUMMARY) appendFileSync(process.env.GITHUB_STEP_SUMMARY, readFileSync(join(result.artifactsDir, 'report.md'), 'utf8'));
    return result.exitCode;
  } finally {
    const cost = engineStarted ? spentUsd : 0;
    if (cost !== null && process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `spend_cents=${Math.ceil(cost * 100)}\n`);
    await dockerAgent?.dispose().catch(() => undefined);
    await credential?.revoke().catch(() => undefined);
  }
}

async function cmdOnboard(argv: string[]): Promise<number> {
  const { values: v } = parseArgs({
    args: argv,
    options: { path: { type: 'string' }, repo: { type: 'string' }, out: { type: 'string' }, 'out-dir': { type: 'string' }, agent: { type: 'boolean' }, prove: { type: 'boolean' }, model: { type: 'string' }, config: { type: 'string' }, 'github-auth': { type: 'string' } },
    strict: true,
  });
  if ((v.path === undefined) === (v.repo === undefined)) fail('give --path <checkout> or --repo <owner/name>');
  const log = (m: string): void => console.error(`[factory] ${scrub(m)}`);
  const temp = mkdtempSync(join(tmpdir(), 'tfl-onboard-'));
  const name = v.repo ?? `<owner>/${basename(resolve(v.path!))}`;
  try {
    // A read-only look: a shallow clone, or a copy of the checkout, in a temporary folder that is deleted afterwards.
    // This does not add the repository to the allowlist.
    const work = join(temp, 'work');
    if (v.repo) {
      if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(v.repo)) fail('--repo is owner/name');
      const gitUrl = existsSync(resolve(v.config ?? 'repositories.yaml')) ? loadConfig(v.config).registry.github.gitUrl : 'https://github.com';
      const token = process.env.FACTORY_GITHUB_TOKEN ?? (v['github-auth'] === 'gh' ? (await run('gh', ['auth', 'token'])).stdout.trim() : '');
      const r = await run('git', ['clone', '-q', '--depth', '1', `${gitUrl.replace(/\/$/, '')}/${v.repo}.git`, work], { env: gitEnv(token ? gitAuth(`${gitUrl.replace(/\/$/, '')}/`, token) : {}), timeoutMs: 300_000 });
      if (r.code !== 0) fail(`could not clone ${v.repo}: ${r.stderr.trim().slice(-300)}`);
    } else {
      const src = resolve(v.path!);
      if (!existsSync(src)) fail(`${src} does not exist`);
      const skip = new Set(['node_modules', '.git', '.venv', 'dist', 'build', '.next', 'coverage', 'artifacts']);
      cpSync(src, work, { recursive: true, filter: (p) => !skip.has(basename(p)) });
    }
    // A second, untouched copy: whatever the agent did to its own copy cannot colour the proof.
    const clean = join(temp, 'clean');
    cpSync(work, clean, { recursive: true });

    const found = inspectRepository(work);
    let profile = found.profile;
    let journeys: Journey[] = [];
    let surface: SurfaceItem[] | undefined;
    const notes = [...found.notes];
    if (v.agent) {
      // The agent starts the repository's own commands on this machine. Only on request, and with model access only.
      const config = loadConfig(v.config);
      log('onboarding agent: working out how the repository is verified (this runs its commands here)');
      const a = await agentProposal(new HostClaude(), config.root, work, { model: v.model ?? config.registry.agent.model, maxTurns: config.registry.agent.maxTurns, timeoutMs: config.registry.agent.timeoutMinutes * 60_000, logFile: join(v['out-dir'] ? resolve(v['out-dir']) : temp, 'onboarder.jsonl') });
      log(`onboarding agent finished ($${a.costUsd.toFixed(2)} by the CLI's estimate)`);
      if (a.proposal) {
        profile = a.proposal.profile;
        journeys = a.proposal.journeys;
        surface = a.proposal.surface;
        // The agent's findings replace the guesses made from file names alone; what the files show about CI, Docker
        // and agent instructions is still worth a person's eye.
        const keep = notes.filter((n) => /^(Existing CI workflows|CI configuration found|No CI configuration|Found |There is an example env file|Agent instructions found)/.test(n));
        notes.length = 0;
        notes.push('The commands and journeys below were proposed by an agent that tried them in a throwaway copy.', ...a.proposal.notes, ...keep, 'This is a proposal. Nothing was registered and no access was granted.');
      } else notes.unshift(`The onboarding agent gave no usable proposal (${a.problem}). What follows is read from the repository's files only.`);
    }
    let proof: Proof | undefined;
    const outDir = v['out-dir'] ? resolve(v['out-dir']) : undefined;
    if (v.agent || v.prove) {
      log('proving the proposal on a clean copy of the base commit');
      proof = await proveProposal(profile, journeys, clean, outDir ?? join(temp, 'proof-artifacts'));
      profile = proof.proved.profile;
      journeys = proof.proved.journeys;
    }
    if (outDir) {
      if (existsSync(join(outDir, 'profile.yaml'))) fail(`${outDir} already holds a proposal; nothing was written`);
      const files = writeProposal(outDir, name, profile, journeys, notes, proof, surface);
      console.error(`[factory] proposal written to ${outDir}: ${files.join(', ')}. Review it before use.`);
      console.log(readFileSync(join(outDir, 'PROPOSAL.md'), 'utf8'));
      return 0;
    }
    const text = [renderProposal({ profile, notes, suggestedBase: found.suggestedBase }, name), ...(proof ? [renderProof(proof).replace(/^/gm, '# ')] : []), ...(surface ? [renderCoverage(coverageMap(surface, journeys, proof?.dropped ?? [], proof !== undefined)).replace(/^/gm, '# ')] : []), ...(journeys.length ? ['# Proposed journeys (use --out-dir to get them as files):', ...journeys.map((j) => `#   ${j.name}`)] : [])].join('\n');
    if (v.out) {
      if (existsSync(v.out)) fail(`${v.out} exists; nothing was written`);
      writeFileSync(v.out, text);
      console.error(`[factory] proposal written to ${v.out}. Review it before use.`);
    } else console.log(text);
    return 0;
  } finally {
    rmSync(temp, { recursive: true, force: true });
  }
}

function cmdCheck(argv: string[]): number {
  const { values: v } = parseArgs({ args: argv, options: { config: { type: 'string' } }, strict: true });
  const config = loadConfig(v.config);
  const problems: string[] = [];
  for (const [key, r] of Object.entries(config.registry.repositories)) {
    try {
      const p = loadProfile(config, { ...r, key });
      planeEnv(p.env);
      console.log(`ok  ${key}: ${r.repository} -> ${remoteUrl(config.registry, { ...r, key })} (profile ${r.profile}, Jira projects: ${r.jiraProjects.join(', ') || 'none'})`);
    } catch (err) {
      problems.push(`${key}: ${err instanceof Error ? err.message : String(err)}`);
    }
  }
  const seen = new Map<string, string>();
  for (const [key, r] of Object.entries(config.registry.repositories)) {
    for (const p of r.jiraProjects) {
      if (seen.has(p)) console.log(`note: Jira project ${p} maps to both ${seen.get(p)} and ${key}; tickets in it need --repo or the repository field`);
      seen.set(p, key);
    }
  }
  for (const p of problems) console.error(`error: ${p}`);
  return problems.length ? 2 : 0;
}

async function main(): Promise<void> {
  const [command, ...rest] = process.argv.slice(2);
  try {
    if (command === 'run') process.exitCode = await cmdRun(rest);
    else if (command === 'rework') process.exitCode = await cmdRun(rest, true);
    else if (command === 'onboard') process.exitCode = await cmdOnboard(rest);
    else if (command === 'check') process.exitCode = cmdCheck(rest);
    else {
      console.log(HELP);
      process.exitCode = command === undefined || command === 'help' || command === '--help' ? 0 : 2;
    }
  } catch (err) {
    console.error(`error: ${scrub(err instanceof Error ? err.message : String(err))}`);
    process.exitCode = 2;
  }
}

void main();
