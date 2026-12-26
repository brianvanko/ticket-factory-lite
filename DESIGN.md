# Ticket Factory Lite: design

One task → one ephemeral execution → one verified draft PR → terminate.

This document is the Phase 1 source audit and extraction plan. It was written before the implementation and
updated where the implementation forced a change (those places say so).

## 1. What the reference is

The reference is Ticket Factory (`brianvanko/ticket-factory`, MIT). It was read at commit `d8ea0a4`: about 44,000
lines under `src/`, `docker/`, `verification/`, `stack/`, `skills/` and `playbooks/`.

Its shape is an orchestrator on one machine with persistent state:

| Part of the reference | What it does | Persistent state it needs |
|---|---|---|
| `src/orchestrator.ts`, `src/log/eventlog.ts` | Every step is keyed in an append-only SQLite log so a crash resumes | `events.db` (better-sqlite3) |
| `src/service/*` (queue, serve, webhook, triggers, lock) | Long-running service, queue, Jira polling, webhook listener | `queue.db`, lease files, a host |
| `src/workspace.ts`, `src/init.ts`, `src/projects.ts` | A workspace folder per project: service map, sealed cases, run history | `~/.factory/workspaces/*` |
| `src/memory/*` | Trajectories, retro, learned knowledge | files in the state folder |
| `src/sandbox/launcher.ts`, `docker/model-proxy/proxy.mjs` | Agent container, model proxy with a spend ledger, egress proxy | proxy ledger, signing secret, long-lived proxy containers |
| `src/verify/*`, `stack/`, `verification/` | L0 to L4 ladder in containers, compose stack, journeys, sealed cases | image cache, shared package volume |
| `src/campaign/*`, `src/security/*`, `src/backtest/*`, `src/design/*`, `src/mcp/*`, `src/explore/*` | Migrations, vulnerability remediation, backtests, Figma, MCP broker, exploration | various |

## 2. What is reused, file by file

"Copied" means the file was copied and is byte-identical or trimmed. "Adapted" means the logic was carried over
into a smaller function. Every copied or adapted file is listed in `NOTICE.md` too.

| Capability | Reference file | Lite file | How |
|---|---|---|---|
| Process execution, capture limit, timeout kill | `src/util/exec.ts` | `src/util/exec.ts` | Copied, minus the Docker hang tracker; adds abort and process-group kill |
| JSON API client with safe retry rules and `paginate` | `src/util/http.ts` | `src/util/http.ts` | Copied |
| Glob matcher | `src/util/glob.ts` | `src/util/glob.ts` | Copied |
| Credential redaction of stored and posted text | `src/memory/scrub.ts`, `src/util/pii.ts` | `src/util/scrub.ts`, `src/util/pii.ts` | Copied |
| Secret screen of added lines | `src/sandbox/secret-screen.ts` | `src/util/secret-screen.ts` | Copied |
| Dependency file list | `src/sandbox/dependency-files.ts` | `src/util/dependency-files.ts` | Copied |
| Environment allowlist for untrusted commands | `src/verify/env.ts` (`planeEnv`) | `src/util/plane-env.ts` | Copied |
| Patch validation (untrusted patch judged by git, protected paths, symlinks, scripts, secrets) | `src/sandbox/patch-validate.ts` | `src/patch.ts` | Adapted: UI-library rules removed, test-change policy added |
| Patch capture with hooks and filters off | `src/sandbox/capture.ts` | `src/git.ts` (`capturePatch`) | Adapted |
| Git with env-only credentials, `cloneAt`, deterministic commit | `src/util/git.ts`, `src/prset/push.ts` | `src/git.ts` | Adapted: the force-with-lease push is removed |
| Claude Code stream parsing and live cost | `src/agents/docker-runner.ts` (`parseStream`, `LiveUsage`) | `src/claude.ts` | Adapted |
| Agent container hardening (read-only root, no caps, no socket, internal network, model proxy, egress allowlist) | `src/sandbox/launcher.ts`, `docker/agent/Dockerfile`, `docker/egress/squid.conf`, `docker/model-proxy/proxy.mjs` | `src/sandbox.ts`, `docker/agent/Dockerfile`, `docker/egress/squid.conf`, `docker/proxy/proxy.mjs` | Adapted: proxies live for one run only; the proxy is a 100-line key-swapper without the ledger |
| Throwaway verification container | `src/verify/docker.ts` (`Workbench`) | `src/verification/bench.ts` | Adapted, plus a host bench with the same interface |
| Journey runner (HTTP and Playwright steps as data) | `verification/runner/journey.mjs`, `src/plan/schema.ts` | `src/verification/journey-runner.mjs`, `src/verification/journeys.ts` | Adapted: one app instead of a compose stack; probes (database) removed; console log, capture variables and OpenAPI validation added |
| Hidden acceptance: overlay tests, "runner really ran the file" check | `src/verify/overlay.ts`, `src/verify/test-match.ts`, `src/acceptance.ts` | `src/verification/acceptance.ts`, `src/verification/test-match.ts` | Adapted and copied |
| Sealed results as counts and case numbers only | `src/verify/evidence.ts` (`SealedResult`) | `src/verification/acceptance.ts` | Adapted |
| Review that must cite passing checks | `src/review/reviewer.ts`, `src/review/repair.ts`, `src/agents/briefs/reviewer.md` | `src/verification/reviewer.ts`, `agents/reviewer.md` | Adapted |
| Coder brief and ground rules | `src/agents/briefs/coder.md`, `common.md` | `agents/coder.md`, `agents/common.md` | Adapted |
| Skills: sanitised copies (name and description only, no `!` commands) | `src/agents/skills.ts`, `skills/vendor/*` | `src/skills.ts`, `skills/vendor/*` | Adapted; six vendored skills copied byte for byte with their `SOURCE.md` |
| Jira REST v3, ADF to text, marker comments | `src/intake/jira.ts` | `src/sources/jira.ts` | Adapted: label ownership, snapshots and attachments removed; custom fields, comments and transitions added |
| GitHub draft PR with check-before-create | `src/prset/github.ts` | `src/github.ts` | Adapted: merge, integrate, revert and approval code removed |
| Repo inspection for onboarding | `src/onboard.ts` | `src/onboard.ts` | Adapted, Node-first |
| Workflow input hygiene (pattern check, env not interpolation, concurrency group) | `.github/workflows/factory-run.yml` | `.github/workflows/factory.yml` | Adapted for a GitHub-hosted runner |

## 3. What is left out

| Left out | Why |
|---|---|
| SQLite event log, `resume`, leases | An interrupted run restarts from the beginning. Nothing is kept between runs. |
| Queue, service, webhook listener, Jira polling, alerts, halt file | Jira Automation sends `repository_dispatch`; GitHub Actions is the queue and the history. |
| Persistent workspaces, memory, retro, knowledge | Each run uses one temporary folder that is deleted. |
| Model proxy ledger, run tokens, long-lived proxies | The proxy lives for one run. Spend is capped by `--max-budget-usd` and the run's own total. |
| Campaigns, migration and security playbooks, `scan`, bump, OSV, SAST | Out of scope. Ordinary security checks run as profile commands and as part of the review. |
| Backtest, selftest scenarios, fixtures variants | Out of scope. Lite has unit and integration tests and one sample app. |
| Multi-repo plans, service map, compose stack, contracts level, investigator agent | One repository per task. |
| Figma, design comparison, MCP broker, exploration, components | Out of scope. |
| Autonomous integration merge, restore tags, revert PRs | Lite never merges. |

## 4. Licensing

- Ticket Factory is MIT, "Copyright (c) 2026 the ticket-factory authors". Lite is MIT and keeps that notice in
  `LICENSE`. `NOTICE.md` lists the files that came from it.
- Vendored skills keep their own `SOURCE.md` with the MIT licence text (pstack, Copyright (c) 2026 Lauren Tan;
  Matt Pocock's skills, Copyright (c) 2026 Matt Pocock).
- Nothing was copied from the four other projects below. Ideas only.

## 5. The other projects

| Project | Licence | What was taken |
|---|---|---|
| `anthropics/claude-code-action` | MIT | Ideas: pin the Claude Code version in the workflow and install with retries; success means a `result` message with `subtype: success` and `is_error: false`; the auth variable names. It drives the Agent SDK, not `claude -p`, and its GitHub token exchange only works for Anthropic's own app. |
| `spietrza/taskcell` | MIT | Ideas: a non-zero exit is a crash only when no `result` event arrived (the CLI also exits non-zero on a turn or budget stop); a dependency-free GitHub App token mint with `node:crypto`. It is a large self-hosted factory, not a simpler one. |
| `cbeeswax/software-factory` | Unlicense | Nothing. It is a Claude Code plugin whose state lives on disk in the project. |
| `vercel-labs/agent-browser`, ProofShot | Apache-2.0, MIT | Not used. Both are for an agent exploring a page. A fixed, data-driven check is simpler and deterministic with Playwright directly. From ProofShot: the evidence folder layout (server log, console log, screenshots, one summary). |
| `microsoft/playwright` | Apache-2.0 | `playwright-core` is a dependency. The journey runner uses it, as the reference does. |

## 6. Architecture

```
            manual task / spec file / Jira key
                         |
                  normalise (Task)
                         |
        resolve repository (allowlist)  ->  resolve base branch (main, then develop)
                         |
     temp run folder:  base.git (pristine mirror)   workspace/ (agent)   candidate-N/ (verification)
                         |
   +---------------------v----------------------+
   |  round 0..N (N = repair limit, default 3)  |
   |  1. agent edits workspace/                 |   Claude Code, no GitHub or Jira credential
   |  2. capture patch against the base commit  |   git on the host, hooks and filters off
   |  3. validate patch (untrusted data)        |   protected paths, tests policy, secrets
   |  4. candidate = base commit + patch        |   fresh clone of base.git, bot commit
   |  5. setup + every verification command     |   exit codes only
   |  6. hidden acceptance                      |   counts and case numbers only
   |  7. black box: start, readiness, journeys  |   Playwright + HTTP, evidence captured
   |  8. independent review                     |   separate Claude run, read-only tools
   |  all mandatory gates passed? else feedback |
   +---------------------+----------------------+
                         |
   pass: push the verified commit to factory/<task>-<run>, open a draft PR on the selected base
   fail: failure report, no PR
                         |
        Jira comment (optional)  ->  export sanitised artifacts  ->  delete the run folder
```

Three planes, as in the reference, with three sets of credentials:

| Plane | Code | Holds |
|---|---|---|
| Orchestrator | `src/factory.ts`, `src/git.ts`, `src/github.ts`, `src/sources/jira.ts` | GitHub token (short-lived, one repository), Jira token, model credential |
| Agent | `src/claude.ts`, `src/sandbox.ts` | Model access only. In `docker` mode not even the key: a per-run proxy swaps it in (an Anthropic API key, or AWS credentials for Amazon Bedrock). |
| Verification | `src/verification/*` | Nothing real. An allowlisted environment plus the profile's synthetic values (`planeEnv`). |

Decisions that differ from the task description, and why:

- **Review runs after black-box verification, not before.** The reviewer must be given application behaviour
  evidence, which exists only after the black-box step.
- **Stages stop at the first failed stage in a round.** Every deterministic command still runs (so one repair round
  sees every failing command), but the paid review does not run on a candidate that already failed. A later stage is
  recorded as "not run this round", never as passed. Every round runs every stage from the start.
- **What gets pushed is the verified commit object**, built by the orchestrator from the validated patch. The
  agent's working tree is never pushed, and nothing the reviewer or the tests left behind can reach the branch.
- **Create-only push without a force flag.** The orchestrator checks that the branch does not exist, then pushes
  normally. Git refuses a non-fast-forward by itself, so another run's branch cannot be overwritten.

## 7. Branching rules (in `src/git.ts`, tested with real repositories)

1. Explicit override: must match the repository's `allowedBaseBranches` and exist on the remote.
2. Else the repository's `baseBranch` in the registry, when one is set. It must exist on the remote. Naming it there
   authorizes it.
3. Else `main` if it exists, else `develop`, else fail. Never `master`, never the default branch, unless the registry
   names it.
4. Branch existence is read with `git ls-remote`. A non-zero exit is classified as authentication, not found or
   inaccessible, or network, and is an error. Only an empty, successful answer means "missing".
5. The base commit SHA is recorded from the fetch. The feature branch is `factory/<task-id>-<5 hex>`.
6. A push is refused unless the branch starts with `factory/` and is not the base, `main`, `develop` or `master`.
7. Before the PR opens, the base is read again. If it moved, the report and the PR say so. Nothing is rebased.

## 8. Security boundary

The details are in `README.md` under "Security". In short:

- `agent.mode: host` (the default for local use) runs Claude Code as a child process with a reduced environment,
  explicit allowed tools and no permission bypass. It is **not** a sandbox: the agent can read what the user can
  read. Use it on your own machine with repositories you trust.
- `agent.mode: docker` runs the agent in a container with a read-only root, no capabilities, no Docker socket and
  no credentials, on an internal network that reaches only a model proxy and a registry allowlist. Verification
  commands run in a second container. **This is the mode required before unattended runs on proprietary code.**
- A GitHub Actions job separates runs from each other. It does not separate the agent from secrets in its own
  job, which is why the workflow uses `docker` mode.

Capturing the agent's work uses the trusted git directory, but git still enters a submodule folder of the work tree and
obeys a repository it finds there. Every `.git` below the top of the workspace is therefore deleted before the first git
command on it.

## 9. Phases

1. This document.
2. Manual intake, registry, branching, Claude wrapper, deterministic verification, repair loop, reports, cleanup.
3. Review, hidden acceptance, browser and API verification, evidence, draft PR.
4. Jira intake and reporting with mocked responses.
5. GitHub Actions workflow, GitHub App token, deployment notes.

Actual test results are recorded in `README.md` under "What was tested".

## 10. What changed during implementation

- **Files that setup writes are not the agent's change.** The first demo run failed because `npm install` created a
  lock file the repository does not commit, and it was captured as a dependency change. The engine now records what
  setup changed before the agent starts and leaves those paths out of the captured change, with a note in the report.
- **No root step in the verification container.** `docker cp` followed by a root `chown` (as the reference does) is
  refused when the container runs with `no-new-privileges`. Files are streamed in as a tar archive and unpacked by the
  container's own user.
- **The reviewer's read-only tools are enforced twice**: by the tool list, and in docker mode by a read-only mount.

## 11. Added after the first real runs

- **Planning and acceptance authoring.** The first real ticket showed the weak spot: with no hidden cases, the only tests
  were the coder's own. Two agent runs now come before the coder: a read-only planner, and an acceptance author that
  writes tests from the task alone in its own copy. The rule that holds it together: the agent that writes the code
  never sets the bar. The factory keeps only author files that fail on the base commit, runs them as hidden cases, and
  publishes them when the run is over. The reference has a similar pair (investigator, sealed drafter) but keeps drafts
  in quarantine until a person approves them; here it is automatic by request, and the PR says who wrote the bar.
- **Agent-assisted onboarding with proof.** `onboard --agent` uses the method of pstack's `create-verification-skill`,
  with its output redirected into this repository (a profile and journeys), and `--prove` runs every proposed command and
  journey on a clean copy of the base commit.
- **Pull request body.** Result first, a Mermaid diagram drawn by the reviewer (cleaned to an inert subset), screenshots
  for UI changes on a separate evidence branch, long text folded.
- **Services.** A profile can name databases and caches. Each is a throwaway container per bench, found through
  `NAME_HOST` and `NAME_PORT`, on a free host port in host mode and on a network with no route out in container mode.
  The reference does this with a Compose stack per workspace; here it is a list of images, to keep one start command.
