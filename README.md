# Ticket Factory Lite

One task → one ephemeral execution → one verified draft PR → terminate.

A task comes in as text, a Markdown file or a Jira key. The factory clones the target repository into a temporary
folder, has Claude Code write the change, checks the change itself, and opens a draft pull request only if every
mandatory check passed. A person reviews and merges. Nothing is kept between runs: no database, no server, no queue.

It is a small, stateless relative of [Ticket Factory](https://github.com/brianvanko/ticket-factory). What was reused,
what was left out and why is in [DESIGN.md](DESIGN.md).

## Quick start

You need Node 22.12 or later, git, and the [Claude Code CLI](https://code.claude.com/docs) signed in or with an API key.

```sh
npm ci
npm test                 # the factory's own tests
npm run demo             # the whole lifecycle on a disposable repository, with a scripted agent: costs nothing
```

`npm run demo` shows a change that fails a hidden acceptance check, an automatic repair, a second full verification
that passes, and the final report in `artifacts/demo/report.md`. `bash examples/demo.sh --real` does the same with the
real Claude Code CLI and your own model access. The demo's browser check needs a headless Chromium once:
`npx playwright-core install chromium-headless-shell`.

## Run a task

```sh
# A task typed by hand
npm run factory -- run --repo organization/frontend --task "Implement checkout validation"

# A Markdown specification (an "Acceptance criteria" section becomes the criteria)
npm run factory -- run --repo organization/frontend --spec ./task.md

# A Jira ticket: the repository comes from the ticket's repository field or the project mapping
npm run factory -- run --jira PROJ-123

# A Jira ticket with the repository named
npm run factory -- run --jira PROJ-123 --repo organization/frontend
```

Useful options (all of them: `npm run factory -- help`):

| Option | What it does |
|---|---|
| `--dry-run` | Resolves the task, the repository and the base branch, prints the plan, changes nothing anywhere |
| `--local-only` | Runs everything, but pushes nothing, opens no PR and writes nothing to Jira. The change is left in `change.diff` |
| `--base <branch>` | Base branch override. It must be in the repository's `allowedBaseBranches` and exist on the remote |
| `--repairs <n>` | Repair attempts after the first implementation (default 3) |
| `--timeout <minutes>` | Limit for the whole run (default 90) |
| `--budget <usd>` | Stops when the agent runs have cost this much, by the CLI's own estimate |
| `--jira-mock <file or folder>` | Reads the issue from a JSON file instead of Jira, and turns Jira writes off |
| `--agent-mode`, `--verify-mode` | `host` or `docker` (see Security) |
| `--no-baseline` | Skips the check of the profile on the untouched base commit (on by default) |

Exit codes: `0` success, `1` verification did not pass (or time or budget ran out), `2` the request was rejected or the
infrastructure failed, `3` the change broke a security policy.

## What a run does

1. Normalises the task. Manual tasks and Jira tickets become the same `Task`; the engine sees nothing else.
2. Resolves the repository against the allowlist, then the base branch (below).
3. Creates a temporary folder, fetches the base branch once, and makes the agent's workspace on a new branch.
4. Installs dependencies and copies the chosen skills in.
5. **Checks the base first**: runs the profile's setup, commands, application start and standing journeys on the
   untouched base commit. If a mandatory one fails there, no change could pass, so the run stops before any agent is
   paid for and says which command is broken.
6. **Plans** (a read-only agent run): which files, which steps, what "done" means. The plan guides the coder and is shown in the PR.
7. **Writes the acceptance checks before the code** (a separate agent run, in its own copy): tests taken from the task
   alone. The factory keeps the files that fail on the base commit and never shows them to the coder.
8. Runs Claude Code headless as the coder, with explicit tool permissions and no GitHub or Jira credential.
9. Turns the agent's work into a patch and validates it: protected files, test policy, dependencies, symlinks, secrets.
   Nested `.git` folders are deleted from the workspace first, submodule folders included.
10. Builds a clean candidate (base commit + validated patch) and runs on it, itself:
   - **Deterministic verification**: every command of the repository's profile; the result is the exit code.
   - **Black-box verification**: starts the application, waits for readiness, runs journeys in a real browser
     (Playwright) and over HTTP, validates API responses against the OpenAPI document.
   - **Hidden acceptance**: the checks written before the code, plus any cases a person wrote. The coder never sees either.
   - **Independent review**: a second Claude Code run with read-only tools, a reviewer brief and a structured verdict.
11. If any mandatory gate failed, sends the failures back to the agent and repeats **every** gate. At most three repairs.
12. Pushes the verified commit to `factory/<task>-<run id>` and opens a **draft** PR against the selected base.
13. Comments on the Jira ticket if that is switched on, writes the report and evidence, deletes the temporary folder.

A gate that cannot run (the application does not start, the browser is missing, the reviewer returns nothing usable) is
reported as a failure of that gate. It is never skipped in silence and never counted as passed.

## Who decides what "done" means

The agent that writes the code never sets the bar it is judged by. Four separate agent runs take part, and the factory,
not any agent, decides pass or fail from exit codes:

| Run | Sees | Produces | Can it change the code? |
|---|---|---|---|
| Planner | The task, the base commit | A plan | No (read-only tools) |
| Acceptance author | The task, the base commit. Not the plan, not the change | New test files, in its own copy | Its copy is thrown away |
| Coder | The task, the plan. Never the acceptance checks | The change, with its own tests | Yes: that is its job |
| Reviewer | The task, the diff, the factory's evidence | A verdict, findings, the diagram | No (read-only tools) |

What the factory does with the acceptance author's files:

- Only **new** files under the repository's test paths count. Anything else it did in its copy is ignored.
- Each file is run on a clean copy of the **base commit**. It is kept only if the runner's output shows a test that ran
  and failed there. One that passes proves nothing; a helper, or a file that cannot be loaded, would block every attempt.
- The kept files are run on every candidate, each as its own hidden case. When one fails, the coder is told its
  plain-word title (which restates the task), never its code.
- They are not committed anywhere. After the run they are in the artifacts under `acceptance-generated/`, and the PR
  lists what each one checked, so the reviewer sees the bar that was applied.

This is fully automatic, and it is an agent's reading of the ticket: independent of the coder, weaker than a person's
own cases. For tickets that matter, add your own under `acceptance/` (below); both kinds run together. Switch the two
steps off per run with `--no-plan` and `--no-acceptance-author`, or in the registry with `agent.plan` and
`agent.acceptanceAuthor`. The acceptance author needs the profile's `testFiles` command. If it is on and cannot finish
(timeout, API or setup failure), the run stops as `infra_error` rather than going on without that gate.

## The registry

`repositories.yaml` lists every repository the factory may touch. A caller, a ticket or an agent cannot choose a
repository that is not in it.

```yaml
organization: example-company

repositories:
  frontend:
    repository: example-company/frontend
    jiraProjects: [WEB]
    profile: nextjs
  backend:
    repository: example-company/backend
    jiraProjects: [API]
    profile: nestjs
    overrides:                       # changes to the shared profile for this repository only
      readiness: { url: http://localhost:8080/health }
  payments:
    repository: example-company/payments
    jiraProjects: [PAY]
    profile: node
    allowedBaseBranches: [main, develop, "release/*"]
```

The repository is resolved in this order, and the result is always checked against the allowlist:

1. `--repo`, as a registry key or `owner/name`.
2. The Jira repository field (`jira.repositoryField`). A ticket that names an unauthorized repository is refused; it
   does not fall through to the next step.
3. A label on the ticket, `factory-<registry key>`, on a ticket of any Jira project. Case does not matter and `_` may
   stand for `-`. An unknown name, or two such labels, is refused.
4. The Jira project mapping (`jiraProjects`). A project mapped to two repositories is refused as ambiguous unless the
   ticket names one of them by field or label.

The base branch is `--base` if given (it must be in `allowedBaseBranches`), else the entry's `baseBranch`, else `main`,
else `develop`. A repository whose branch is `master` or anything else sets `baseBranch: master` on its entry.

`npm run factory -- check` validates the registry and every profile it uses.

### Verification profiles

Shared profiles live in `profiles/` (`nextjs`, `react`, `nestjs`, `fastify`, `node`). They are examples, not
assumptions: a repository changes what differs under `overrides`.

```yaml
setup:
  - npm ci
verification:
  - npm run lint                      # a plain command is mandatory
  - npm run typecheck
  - npm run build
  - npm test
  - name: end-to-end tests
    run: npx playwright test
    timeoutMinutes: 30
    artifacts: [playwright-report, test-results]    # kept as evidence
  - { run: npm audit --audit-level=high, mandatory: false }   # reported, does not block
testFiles: npx vitest run             # runs named test files; needed for hidden test files
start: npm run start
readiness: { url: http://localhost:3000, timeoutSeconds: 180 }
env: { NODE_ENV: test }               # synthetic values only; credential-shaped values are refused
api: { openapi: openapi.json }        # HTTP journey responses are validated against it
blackbox: { required: true }          # no journeys, or an app that cannot start, then fails the run
acceptance: { required: true }        # no hidden cases for the task then fails the run
policy:
  testChanges: allow                  # allow | add-only | none. Deleting a test is always refused
  allowDependencyChanges: false
  protectedPaths: ["db/migrations/**"]
```

Profiles are read from the factory repository, never from the target repository, so the agent cannot edit them.
`policy.unprotectedPaths` takes entries off the built-in protected list. It cannot unprotect `CLAUDE.md`,
`CLAUDE.local.md`, `.claude/**` or `.mcp.json`: the reviewer would read what the coder wrote there.

### Secret and dependency scans

```yaml
scanners: { gitleaks: true, osv: true }   # off by default; needs Docker in both verification modes
```

[Gitleaks](https://github.com/gitleaks/gitleaks) 8.30.1 and [OSV-Scanner](https://github.com/google/osv-scanner) 2.8.1
run from images pinned by digest (`src/verification/scanners.ts`), on a copy of the base commit and of each candidate.
Only what the change adds fails the gate; a finding goes back to the coder as a repair. A scanner that cannot run fails
the run.

- The repository cannot silence them: `.gitleaks.toml`, `.gitleaksignore`, `osv-scanner.toml` and `gitleaks:allow`
  comments are ignored. A false positive therefore needs a person to make that change.
- Gitleaks has no network. OSV-Scanner sends package names and versions from the repository to `api.osv.dev`. It reads
  lock files and manifests as written; transitive dependencies of a manifest without a lock file are not resolved. A
  file it cannot parse counts as a finding when the change made it so.
- A new advisory against a package the base already has is not "new". This gate is not an audit of the repository.

**A secret the scanner finds** is also in places the change never reaches, such as the agent's log. From the moment it is
found, its exact value is replaced with `[redacted:scanned-secret]` in every file under the artifacts folder (whatever
the file is called), in the report, the pull request, the ticket comment and the factory's own log lines. A binary file
that holds it is removed. This covers the value as written, inside JSON strings, URL-encoded and base64 on its own, each
line of a multi-line key, and a copy cut off at the start or end of a text. Values of findings the base commit already had
are redacted too. It does **not** cover:

- a value inside a compressed file (a Playwright trace, an archive a command keeps) or shown in a screenshot or video;
- a value split, re-encoded or partly quoted by whatever wrote it;
- a secret the scanner never saw: the scan did not complete, or the round was refused by the change policy (before the
  scan) and no later round or the base held the same value;
- a run killed between an agent's log being written and the scan of that round.

Treat a leaked secret as leaked: rotate it. Without `gitleaks: true`, only the pattern-based redaction applies.

### Mutation testing (report only)

```yaml
mutation:
  enabled: true           # off by default
  command: npm test       # the test command each mutant is judged by
  timeoutMinutes: 10      # for setup and all mutants together; at most 30
  maxFiles: 20
```

When a change has passed every gate, [StrykerJS](https://stryker-mutator.io) 10.2.0 mutates the JavaScript and TypeScript
files the change added or modified (whole files; not tests, declarations or tool configuration) and the report and pull
request list the score and up to 30 surviving mutants. **No gate reads it**: a low score, a failure or a timeout changes
neither the result nor the exit code.

- It runs only with `verification.mode: docker`, in its own container on its own copy of the verified commit, after the
  gates. In host mode the report says it did not run.
- The factory writes the Stryker configuration and names it on the command line, so no `stryker.config.*` of the
  repository is loaded. The test command and the dependencies are still the candidate's code, running in the same
  container, so **the numbers can be forged by a hostile change**.
- StrykerJS comes with the verification image. **Rebuild an existing one** (`docker rmi tfl-verify:1`; the next run
  builds it). A profile with its own `image` needs `@stryker-mutator/core` under `/opt/stryker`, and `ps`.
- Every mutant runs the whole `command`, two at a time, so a slow suite hits the limit; a run stopped at the limit has no
  partial score. Starting the container and copying the files in are not interrupted by the limit.
- The run's own `--timeout` clock stands still meanwhile, so the wall-clock time of a run can exceed it by this much.
  Keep the sum under the workflow job's limit (120 minutes).
- It runs once per run, on the first commit that passes: repairs for a red pipeline are not mutated again.

### Services: databases, caches and the like

An application that needs a database to be tested says so in its profile. The factory starts each service as a
throwaway container, empty, for one verification run, and removes it afterwards. Nothing is shared between runs.

```yaml
services:
  postgres:
    image: postgres:16
    port: 5432
    env: { POSTGRES_USER: test, POSTGRES_PASSWORD: test-password, POSTGRES_DB: app_test }
    ready: { command: "pg_isready -U test", timeoutSeconds: 60 }
  redis:
    image: redis:7
    port: 6379
env:
  DATABASE_URL: postgresql://test:test-password@${POSTGRES_HOST}:${POSTGRES_PORT}/app_test
  REDIS_URL: redis://${REDIS_HOST}:${REDIS_PORT}
setup:
  - npm ci
  - npm run db:migrate          # the database starts empty every time
```

- Every service gives two variables, named after it in upper case: `POSTGRES_HOST` and `POSTGRES_PORT`. Commands see them
  in their environment; an `env` value may hold them as `${POSTGRES_HOST}`. **Do not assume the usual port**: on the host
  the factory publishes each service on a free port of `127.0.0.1`, so parallel runs and whatever already runs on your
  machine never collide.
- A service is ready when its port accepts a connection and, if you give one, `ready.command` exits 0 inside the
  service's own container. Both are required: database images run a temporary server while they initialise, which
  answers a ping but is not the real one.
- Credentials are stand-ins by rule. A variable with a secret-looking name is accepted when its value plainly is one
  (it contains `test`, `dummy`, `fake`, `synthetic`, or is a localhost URL); anything shaped like a real key is refused.
- A service that does not come up makes the checks that need it "could not run", with the service's own last output.
  That fails the run. It is never skipped.
- In `docker` verification mode the services sit on a network with no route out, and stay reachable when the test
  container is taken off the internet for hidden tests. In `host` mode the agent gets the same services for its own
  test runs. `factory onboard --agent` proposes services itself when it finds a repository needs them.

What this does not cover: a dependency with no public image, such as a sibling service from another repository or a
paid outside API. Those still need a mock that the repository's own start command brings up.

The registry can live in any folder: pass it with `--config`. Its `profiles/`, `journeys/` and `acceptance/` sit beside
it. Agent prompts, skills and Docker files are the factory's own unless the same file exists beside the registry.

### Onboarding a repository

```sh
npm run factory -- onboard --path ../some-checkout            # or --repo owner/name
```

It reads `package.json`, lockfiles, CI workflows, Dockerfiles, Compose files, the README, test configuration, Playwright
configuration and OpenAPI documents, and prints a **proposed** profile with notes on what it guessed. It runs nothing,
registers nothing and grants nothing. A person reviews the proposal, saves it under `profiles/` and adds the repository
to the registry in a reviewed commit.

Two options do more of the work, on request, because they run the repository's own commands on this machine:

```sh
npm run factory -- onboard --repo owner/name --prove --out-dir proposals/name     # try every proposed command
npm run factory -- onboard --repo owner/name --agent --out-dir proposals/name     # let an agent work it out
```

- `--prove` runs every proposed command, and starts the application if the profile says how, on a clean copy of the
  base commit. A command that does not pass there is kept as optional, never as mandatory by assumption.
- `--agent` gives the job to an onboarding agent. It follows the method of pstack's `create-verification-skill` (find
  out how the application is launched, driven and observed; map the top features; prove it by running it), tries
  commands in a throwaway copy, and answers with a profile **and browser and API journeys**. The factory then proves
  that answer on a second, clean copy. Journeys that do not pass on today's code are left out. Unlike the pstack skill
  as written, nothing is added to the target repository: the result is `profile.yaml`, `journeys/*.json` and a
  `PROPOSAL.md` with the proof, for a person to review and copy into this repository.

**Coverage.** A handful of passing journeys says nothing about what they leave out, so the agent also lists every place
the application exposes (each page route, API endpoint or command, read from the code), and the proposal carries a
coverage map: how many places a passing journey reaches, and for each of the others, why not.

- The agent supplies the list. The factory decides what is covered, from the paths each journey opens or requests and
  whether that journey passed on the base commit. The agent's own claim of coverage is not used.
- A place is `covered`, `journey does not pass today`, or `NOT covered` with the reason (for example "needs a signed-in
  user; there is no database to hold one"). The gaps are listed first. `coverage.json` holds the same rows.
- A journey that does not pass today is not thrown away. It is written to `journeys-not-passing/`, which the factory
  never runs, so a known gap stays on record until the environment can support it.
- Limits: a place reached only by clicking is not counted, and the list is as complete as the agent's reading of the
  code. A journey that opens a protected page and is sent to sign-in covers the guard, not the page.

## Branching

The orchestrator decides the branches. Claude Code has no say and no credential to push.

| Remote has | Selected base | PR target |
|---|---|---|
| `main` and `develop` | `main` | `main` |
| `main` only | `main` | `main` |
| `develop` only | `develop` | `develop` |
| neither | the run fails | none |
| an authorized `--base` that exists | the override | the override |

- There is no fallback to `master` or to the repository's default branch.
- Branch existence is read with `git ls-remote`. An authentication failure, a network error or a repository that cannot
  be seen stops the run with that reason. It is never read as "the branch does not exist".
- The exact base commit is recorded. The feature branch is `factory/PROJ-123-a8f21` or
  `factory/manual-checkout-validation-a8f21`; the last part is a random run id, so concurrent runs never collide.
- A push is refused unless the branch starts with `factory/`. An existing branch is never reused or overwritten.
  Nothing is force-pushed, deleted, rebased or merged.
- If the base branch moves during the run, the report and the PR say so. CI and the reviewer decide what to do.

## Black-box journeys and hidden acceptance

A journey is a JSON file: data, not code. The same format serves visible journeys and hidden acceptance cases.

```json
{
  "name": "a signed-in user sees their order",
  "steps": [
    { "method": "POST", "path": "/login", "body": { "user": "test-user", "password": "test-password" },
      "save": { "token": "session.token" }, "expect": { "status": 200 } },
    { "path": "/orders/1", "headers": { "authorization": "Bearer {{token}}" },
      "expect": { "status": 200, "json": { "total.currency": "USD" }, "openapi": true } },
    { "open": "/orders/1", "expect": { "visible": ["Order 1"] } },
    { "click": { "role": "button", "name": "Download invoice" }, "expect": { "visible": ["Invoice ready"] } }
  ]
}
```

| Where | What | Who sees failures |
|---|---|---|
| `journeys/<repo key>/*.json` | Standing black-box regression journeys | The agent gets the failure text; evidence is kept |
| `<acceptance root>/<repo key>/_always/` | Hidden cases for every task on the repository | Counts and case numbers only |
| `<acceptance root>/<repo key>/<TASK-ID>/` | Hidden cases for one task | Counts and case numbers only |

A hidden folder holds journeys (`*.json`) and, under `overlay/`, test files in the repository's own layout. Overlay
files are copied onto a fresh copy of the candidate after setup has run, and run by name with the profile's `testFiles`
command; the run counts only if the test runner's own output shows the files ran. Data files and fixture folders
(`fixtures/`, `testdata/` and the like) are copied but not named to the command; so is a helper beside files that follow
the runner's naming convention. The acceptance root defaults to
`./acceptance`; point `--acceptance` or `FACTORY_ACCEPTANCE_DIR` at a private checkout to keep the cases out of this
repository.

For a browser journey the evidence folder holds a screenshot per step, a video, a Playwright trace, the browser console
and the network errors. Nothing is written for hidden cases. Existing end-to-end suites run as profile commands
(`npx playwright test`), with their reports kept through `artifacts:`.

## Jira

Reading needs `JIRA_BASE_URL` (or `jira.baseUrl`), `JIRA_EMAIL` and `JIRA_API_TOKEN`. The factory reads the summary, the
description, the configured acceptance-criteria and custom fields, and the latest comments from the REST API, and
converts Atlassian Document Format to text. Whatever triggered the run only named the key.

```yaml
jira:
  baseUrl: https://example-company.atlassian.net
  repositoryField: customfield_10050
  acceptanceCriteriaField: customfield_10040
  customFields: { customfield_10060: Environment }
  maxComments: 10
  report:
    enabled: true
    transitions: { started: In Progress, succeeded: In Review }   # your board's names; nothing is built in
```

With `report.enabled`, the factory comments when a run starts and when it ends (the draft PR link, a verification
summary, the artifacts link, or the failure) and applies the configured transitions. A transition name that does not
exist on the issue is a warning. Jira writes are off in a dry run, in a local-only run and with a mocked issue.

For local work without Jira: `npm run factory -- run --jira WEB-123 --jira-mock examples/jira --dry-run`.

## The pull request's own CI

```yaml
repositories:
  frontend:
    ci: { enabled: true, timeoutMinutes: 30, appearMinutes: 5, required: [build, test] }   # off by default
```

After opening the draft, the factory reads the checks and commit statuses on the pushed commit until they finish. It
succeeds only on green. On red it gives the coder the end of the failed logs, reruns every local gate and pushes the fix
as a new commit (never a force-push; if anyone else pushed to the branch, it stops). These count against the same repair
limit; when it is used up the draft is left open with a "pipeline failing" comment. No check at all, a cancelled check or
a timeout ends as `ci_unverified`, not success.

- Read only: the factory starts, re-runs and changes nothing in CI. The App needs `Checks`, `Commit statuses` and
  `Actions` **read** permission in addition; they are requested only for repositories with `ci.enabled`.
- Logs can be read for GitHub Actions jobs only. For other CI systems the coder gets the check's own summary.
- Set `required` if checks can register more than a poll apart: otherwise an early green can be judged complete.
- The wait counts against the run's `--timeout` (90 minutes by default) and holds a runner.
- A log is untrusted text, written partly by the change itself. It is bounded, redacted and labelled for the coder,
  which holds no credential.

## Limits across runs

```yaml
limits:
  budgetUsd: 15            # per run; required by the monthly limit
  maxConcurrentRuns: 3     # unset by default
  queueMinutes: 15         # wait this long for a place, then refuse
  monthlyBudgetUsd: 300    # unset by default; calendar month, UTC
  # monthlySince: 2026-12-27   # the month you switch it on: earlier runs have no record and would count in full
```

There is no database, so the only memory is GitHub Actions: the factory counts its own workflow runs, and each run
leaves a `tfl-spend-<run>-<attempt>-<cents>` artifact. A run with no record counts at its whole budget. If the history
cannot be read, nothing starts.

**These are guard rails, not guarantees.**

- Runs and records from a fork's pull request are ignored. A public factory repository still lets a fork upload
  artifacts; enough of them to overflow the history stops new runs.
- Only runs of this workflow are counted. Runs from a laptop or another CI system are not limited and not counted, and
  neither is `onboard --agent`.
- The money is Claude Code's own estimate, not your bill, and a run can overshoot its budget by one response.
- The API is not transactional: runs that start at the same moment may not see each other yet, and a run that waited in
  its per-ticket concurrency group can join a full house.
- Anyone who can delete runs or artifacts, or edit the workflow or registry, can reset the count. Artifact retention
  shorter than a month makes old runs count in full.
- A run cancelled before it started a job is also counted in full. A re-run of a run from an earlier month is not.

The only hard limit is at the provider: an Anthropic workspace spend limit, or AWS budgets and quotas. Set one.

## GitHub Issues intake

Label an issue `factory` and the factory turns its title and body into a draft PR that says `Closes #<n>`. Comments are
not read, and HTML comments in the body are dropped. The label must have been added by a user with **write access**, and an issue whose title or body changed after
that is refused until it is labelled again.

Off until: the registry has `issues: { enabled: true, label: factory }` on the repository, the factory repository has the
variable `FACTORY_ENABLE_ISSUES=1`, and the target repository has the forwarder
([`examples/triggers/forward-to-factory.yml`](examples/triggers/forward-to-factory.yml), same token rules as below). The
GitHub App also needs `Issues: read and write`, requested only for these runs. By hand:
`factory run --repo <key> --issue <n>`.

## Rework from a pull request comment

A user with **write access** comments on an open factory pull request:

```
/factory rework also reject an empty basket
```

The factory reads that one comment (no others), checks the author's permission itself, reruns every gate on the whole
change and adds a commit to the branch. It refuses forks, branches holding commits it did not make (including an "Update
branch" merge), a comment it has already acted on, and more than `maxPerPr` reworks.

Off until all three are done:

1. In the registry: `rework: { enabled: true, maxPerPr: 3 }` on the repository.
2. In the factory repository: the variable `FACTORY_ENABLE_REWORK=1`.
3. In the target repository: copy [`examples/triggers/forward-to-factory.yml`](examples/triggers/forward-to-factory.yml)
   and set up its token as the file describes. (Or run `factory rework --repo <key> --pr <n> --comment <id>` by hand.)

The forwarder's token can start factory runs, and `Actions: write` also lets it cancel runs and delete artifacts in the
factory repository. Keep it in a protected environment.

### Triggering from Jira Automation

No webhook server is needed, and the factory does not watch Jira. A Jira Automation rule starts a run by sending one
web request to GitHub. What fires the rule is your choice in Jira:

| To start a run when... | Rule trigger | Condition |
|---|---|---|
| a label is added | Field value changed: `Labels` | Labels contains `factory` (one repository per project), or a label that starts with `factory-` (see below) |
| a ticket reaches a status | Issue transitioned to "Ready for factory" | none |
| someone clicks a button on the ticket | Manual trigger | none |

To set one up: Project settings → Automation → Create rule, pick the trigger and condition from the table, then add a
**Send web request** action:

- URL: `https://api.github.com/repos/<org>/<factory-repo>/dispatches`
- Method: `POST`. Headers: `Accept: application/vnd.github+json`, `Authorization: Bearer <token>`
- Body: `{"event_type": "factory-run", "client_payload": {"issue_key": "{{issue.key}}"}}`

When a Jira project covers several repositories, the label says which one: `factory-<registry key>`, for example
`factory-backend`. The factory reads the ticket's labels itself, so the rule's body stays the same for every repository
and a new repository needs no change in Jira. The name must be a registry entry; an unknown name, or two such labels on
one ticket, stops the run. `jira.repositoryLabelPrefix` changes the prefix, and an empty value turns this off.

The body can also carry `"repository"` and `"base"` in `client_payload`. Both are checked against the registry like
`--repo` and `--base`. They are rarely needed: the label names the repository, and the registry names the branch.

The token is a fine-grained token or App token limited to the factory repository, with `Contents: read and write` (the
permission `repository_dispatch` needs). Only the key travels; the ticket's text is read from Jira by the factory.
The workflow's concurrency group allows one active run per ticket, and a run that finds an open `factory/<KEY>-*` pull
request stops as a duplicate (`--allow-duplicate` overrides).

Two things to know before relying on it:

- **Whoever can fire the rule can start a run.** With a label trigger that is anyone who can edit the ticket. The factory
  does not check who added the label. Limit the rule in Jira (for example a condition on the user who triggered it, or a
  status only some people can set), or use the manual trigger, which Jira can restrict to a group.
- The workflow needs the variables and secrets listed under "GitHub Actions" below, and the registry must list the
  repository the ticket's project maps to. The registry is in this repository, so keep this repository private if the
  names of your repositories are.

## GitHub Actions

`.github/workflows/factory.yml` is the one central workflow. Target repositories install nothing.

- `workflow_dispatch`: a person submits a Jira key or a task from the Actions tab, or
  `gh workflow run factory.yml -f repo=frontend -f task="Implement checkout validation"`.
- `repository_dispatch` (`factory-run`): Jira Automation, as above.
- One task is one workflow run on a fresh `ubuntu-latest` runner. Runs for different tickets go in parallel.
- Run history is the Actions log. Evidence is the uploaded artifact (redacted, kept 14 days, uploaded on failure too).

Set up once, in the factory repository:

| Kind | Name | Value |
|---|---|---|
| Variable | `FACTORY_GH_APP_ID` | The GitHub App's id |
| Secret | `FACTORY_GH_APP_PRIVATE_KEY` | The App's private key (PEM) |
| Secret | `ANTHROPIC_API_KEY` | A key from a workspace with a spend limit (or use Amazon Bedrock, below) |
| Variable | `JIRA_BASE_URL` | `https://<site>.atlassian.net` |
| Secrets | `JIRA_EMAIL`, `JIRA_API_TOKEN` | The factory's Jira account |
| Variable (optional) | `FACTORY_AGENT_MODE`, `FACTORY_VERIFY_MODE` | `docker` by default in the workflow |

**The GitHub App.** Create an organization-owned App with repository permissions `Contents: Read and write` and
`Pull requests: Read and write` (plus `Checks`, `Commit statuses` and `Actions`: read, if you use `ci`; `Issues`: read and write, for issue intake), nothing else, no webhook. Install it on the repositories in the registry only. For each
run the factory signs a short-lived app token, asks for an installation token limited to the **one** target repository
with those two permissions, uses it for the fetch, the push and the PR, and revokes it at the end. Add a ruleset on each
target repository that lets the App create only `factory/**` branches, and keep branch protection and required checks
on `main` and `develop`: the factory enforces the same rule, but the server is the one that counts.

**Model access.** `ANTHROPIC_API_KEY` works in both modes, and so does Amazon Bedrock (below). Use only model access
your organization has approved for proprietary code.

**Amazon Bedrock.** Set the variables `FACTORY_USE_BEDROCK=1` and `AWS_REGION`, then give the run AWS credentials in
one of two ways:

- **OIDC, no stored key (preferred).** Set the variable `FACTORY_BEDROCK_OIDC=1` and the secret
  `FACTORY_BEDROCK_ROLE_ARN` (a secret only so the account id stays out of the log). In AWS, add
  `token.actions.githubusercontent.com` as an identity provider and create a role whose trust policy names this
  repository and branch exactly, whose only permissions are `bedrock:InvokeModel` and
  `bedrock:InvokeModelWithResponseStream` on the models in use, and whose maximum session is at least two hours.
  The subject GitHub presents is `repo:<owner>/<factory-repo>:ref:refs/heads/main`, or a newer form that also carries
  permanent ids: `repo:<owner>@<owner id>/<factory-repo>@<repository id>:ref:refs/heads/main`. If AWS answers "Not
  authorized to perform sts:AssumeRoleWithWebIdentity", read the subject it was given from the CloudTrail event of
  that name and put that exact value in the trust policy. The workflow exchanges GitHub's identity token for temporary credentials and gives them to the
  factory step only.
- **A Bedrock API key.** Set the secret `AWS_BEARER_TOKEN_BEDROCK`.

| Variable (optional) | What it does |
|---|---|
| `FACTORY_BEDROCK_SONNET_MODEL`, `FACTORY_BEDROCK_OPUS_MODEL`, `FACTORY_BEDROCK_HAIKU_MODEL` | The Bedrock model id or inference profile that `sonnet`, `opus` and `haiku` mean (for example an `us.anthropic...` profile id or an application inference profile ARN). Without them Claude Code uses its own defaults, which your account may not have access to. |
| `FACTORY_BEDROCK_MODELS` | A comma-separated list. When set, the proxy forwards requests for these ids only. List every id the three variables above name. |

In `docker` agent mode the AWS credentials are given to the run's model proxy and to nothing else. The agent's
container holds only a random token that this one proxy accepts; the proxy signs each request (AWS Signature Version 4,
or the API key), forwards only model invocations to `bedrock-runtime.<region>.amazonaws.com`, and is removed when the
run ends. An AWS profile or a single sign-on session cannot be used in this mode, because the proxy is a container:
export values first (`aws configure export-credentials --format env`), or use `host` mode. Temporary credentials are
not refreshed during a run, so they must outlast it.

**Harness CI or another runner.** The CLI is the whole interface: a pipeline step that has Node 22, git, Docker and the
Claude Code CLI runs `npm ci && npm run factory -- run --jira "$ISSUE_KEY"` with the same environment variables. It
writes `status`, `pr_url` and `artifacts_dir` to `$GITHUB_OUTPUT` when that is set, and always writes
`<artifacts>/report.json`; a Harness step reads that file. Nothing in `src/` knows about GitHub Actions except those two
optional output files. Pass untrusted values as environment variables, as the workflow does.

## Local use and authentication

| Model access | How |
|---|---|
| A signed-in Claude Code session | Nothing to set. The CLI uses its own login. The factory never reads or stores that login. Check that your plan's terms and your organization allow it for this code. |
| Anthropic API key | `ANTHROPIC_API_KEY` |
| Claude Code OAuth token for CI | `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`) |
| Amazon Bedrock | `CLAUDE_CODE_USE_BEDROCK=1`, `AWS_REGION`, and AWS credentials or `AWS_BEARER_TOKEN_BEDROCK`. In `host` mode a profile or single sign-on session works too. Pin models with `ANTHROPIC_DEFAULT_SONNET_MODEL` and its siblings. |

| GitHub access | How |
|---|---|
| Organization GitHub App | `GH_APP_ID`, `GH_APP_PRIVATE_KEY` |
| A token | `FACTORY_GITHUB_TOKEN` |
| Your own `gh` login, for disposable development repositories | `--github-auth gh` |
| None | Enough for `--dry-run` on public repositories and for `--local-only` |

The ambient `GITHUB_TOKEN` is never used.

## Security

Everything that comes from outside is treated as untrusted: task text, Jira comments, repository instructions,
dependency install scripts, test output, application responses, and the agent's own output.

| Control | How it is done |
|---|---|
| Repository allowlist | `repositories.yaml`; every resolution path ends in an allowlist lookup |
| Least-privilege GitHub access | A GitHub App token for one repository, `contents` and `pull_requests` only, revoked at the end |
| Least-privilege Jira access | A Jira account with browse, comment and transition permission on the mapped projects |
| Credential separation | The agent's environment is an allowlist: model access and nothing else. Git credentials travel only in the environment of the orchestrator's own git calls. Verification commands get an allowlisted environment plus the profile's synthetic values, and a profile value that looks like a real credential is refused. |
| Protected verification policy | Profiles, journeys and hidden cases live outside the workspace. A change to CI, build, lint, type-check or test-runner configuration, to an existing `package.json` script, a new `pre` or `post` hook of a script, to dependencies, or a deleted test is refused before anything runs. So is a change to `CLAUDE.md`, `CLAUDE.local.md`, `.claude/**` or `.mcp.json` at any depth, which no profile can unprotect. |
| The patch is data | The agent's work is captured without reading its `.git` folder (no hooks, no filters), after every nested `.git` is deleted (git would otherwise obey one inside a submodule folder), validated, and re-applied to a clean clone. The verified commit object is what gets pushed. |
| Secret redaction | Added lines are screened for credentials (a hit ends the run). Logs, the report, the PR body and Jira comments are redacted, and the artifacts folder is redacted again before upload. Values the secret scanner finds are removed exactly (see Secret and dependency scans, and its limits). |
| Hidden acceptance | Counts and case numbers only reach logs, reports, the PR and the agent |
| Limits | A turn limit and timeout per agent run, a timeout per command, a deadline for the whole run, an optional budget |
| Concurrency | One temporary folder and one branch per run; one active run per Jira ticket in Actions |
| Cleanup | The run folder is deleted on every path out; containers, networks and the App token are removed in `finally` |
| Artifact retention | 14 days in the workflow; change `retention-days` to match your policy |

### The boundary you need before unattended runs on proprietary code

A temporary folder is not a sandbox, and a GitHub Actions runner does not separate the agent from secrets in its own
job. There are two modes:

**`host`** (the default in `repositories.yaml`, for local development). Claude Code and the verification commands run as
child processes with a reduced environment. Permission checks stay on: the agent gets an explicit tool list, and
anything else is denied. But it can run shell commands as you, so it can read what you can read, including files
outside the workspace, the hidden acceptance cases if they are on the same disk, and the model credential it runs with.
Use it on your own machine, on repositories and tickets you trust. In this mode Claude Code also loads your own
`~/.claude` settings and the target repository's `.claude/settings.json`, including any hooks they define.

**`docker`** (what the workflow uses). Required before unattended runs:

- The agent runs in a container with a read-only root, all capabilities dropped, no new privileges, no Docker socket,
  and one mount: its workspace. The reviewer's copy is mounted read-only.
- Its only network is internal. Two sidecars that live for the run are reachable: a model proxy, which holds the API
  key and accepts only this run's random token for the Messages API, and a registry allowlist (`docker/egress/squid.conf`).
  The container never holds the model key, a GitHub token or a Jira token.
- Verification commands, the application and the journey runner run in a second throwaway container that holds a copy
  of the candidate and no mount. It has no capabilities and no route out; the registry allowlist is attached only while a
  `setup` command runs, so verification, the application and the journeys are offline. A setup step that downloads from
  anywhere but the npm and Python registries (browser binaries, native engines, a git dependency) therefore fails, as
  does a verification command that needs the network. Hidden test files are copied in only after setup.
- The model proxy refuses server-side tools, `mcp_servers` and URL sources, forwards only the beta values the pinned
  Claude Code needs, and stops after `MAX_REQUESTS` (2000) requests. It does not count tokens or money.
- The allowlist sees host names only, not what travels inside TLS: code holding its own registry credential can upload
  through it (`npm publish`). See `docker/egress/squid.conf`.
- The orchestrator, which holds the GitHub and Jira credentials, runs outside both containers.

Also do the following, which no code here can do for you: restrict the GitHub App with a ruleset to `factory/**`; keep
required reviews and required CI on base branches; give the factory's Jira account no admin rights; use a model key
with a spend limit; never put production credentials in a profile's `env` or in a target repository's test setup.

## Limitations

- `docker` agent mode supports an Anthropic API key and Amazon Bedrock. Vertex and a signed-in session work in `host`
  mode only.
- Amazon Bedrock in `docker` agent mode has run for real end to end, locally and in GitHub Actions through OIDC
  (`us-east-1`, pinned inference profiles). A Bedrock API key has not been run against AWS. The proxy does not cap
  Bedrock spend: use the run's budget and an AWS budget.
- In `host` verification mode hidden test files run with the network attached (the report says so), and the hidden
  cases are on the same disk as the agent.
- One repository per task. No multi-repository coordination.
- The acceptance author writes test files only, not browser journeys. A bad generated check (one that fails for a
  reason the task does not justify) can block a correct change; the PR shows every check so this can be seen, and
  `--no-acceptance-author` reruns without them.
- Planning and acceptance authoring add two agent runs and, in host mode, two more dependency installs per run.
- Black-box verification starts one application with one command. Databases and caches come from the profile's
  `services`; a dependency with no public image (another team's service, a paid API) still needs a mock.
- An agent running in a container (`agent.mode: docker`) cannot reach the profile's services yet. Verification can.
- The budget uses the CLI's own cost estimate, which can overshoot by one response. A run that ends without reporting a
  cost is counted at the most it was allowed to spend. The planner may use at most a quarter of the budget.
- The onboarding command understands Node.js projects best; for others it says so and leaves the commands to you.
- In Actions, the two images are built on each fresh runner (a few minutes). Publish them to your registry and set
  `agent.image` and `verification.image` to avoid that.
- Duplicate detection (Jira tickets and GitHub issues) looks at open pull requests whose branch starts with `factory/<KEY>-`. A run that failed left no
  pull request, so the same ticket can be run again.

## Layout

```
src/cli.ts                    command line
src/factory.ts                the engine: lifecycle and repair loop
src/config.ts                 registry, profiles, repository resolution
src/git.ts                    branch selection, capture, candidate, create-only push
src/patch.ts                  validation of the agent's change
src/claude.ts                 Claude Code wrapper (host)
src/sandbox.ts                Claude Code in a container, with the per-run proxies
src/github.ts                 GitHub App token, draft PR
src/sources/                  manual.ts, jira.ts
src/triggers.ts               labelled issues and rework comments: what was asked, and whether they may
src/ci.ts                     waiting for the pull request's checks
src/limits.ts                 concurrency cap and monthly limit
src/verification/             runner, mutation, bench, services, journeys, browser, api, acceptance, author, reviewer
src/plan.ts                   the planning step
src/diagram.ts                the diagram in the pull request
src/report.ts                 report, PR body, ticket comment, redaction of artifacts
agents/                       planner, acceptance author, coder, reviewer and onboarding briefs
skills/                       centrally maintained skills
profiles/                     shared verification profiles
journeys/, acceptance/        black-box journeys and hidden cases, per repository
docker/                       agent image, verification image, model proxy, egress allowlist
examples/                     sample application, scripted agent, demo, mocked Jira issue
tests/                        the factory's own tests
```

## What was tested

The commands, the actual results of the last run, and what was not tested are in [TESTING.md](TESTING.md).
