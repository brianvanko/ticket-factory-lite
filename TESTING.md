# What was tested

Results of the last run, on 2026-12-07, macOS (arm64), Node 22.19.0, git, Docker 20.10.11, Claude Code 2.1.330.

## Commands

```sh
npm run typecheck                                   # clean
npm test                                            # 157 passed, 4 skipped (the Docker tests)
TFL_DOCKER_TESTS=1 npx vitest run                   # 161 passed, 0 skipped (last full run with Docker: 160, before one Jira test was added)
npm run demo                                        # scripted agent: fail, repair, pass. Exit 0
bash examples/demo.sh --verify-mode docker          # the same, with verification in containers. Exit 0
bash examples/demo.sh --real                        # the real Claude Code CLI. Exit 0
```

The two browser tests in `tests/verification.test.ts` and the lifecycle test in `tests/cli.test.ts` need a headless
Chromium (`npx playwright-core install chromium-headless-shell`). It was installed for this run, so they ran.

## Automated tests (161)

| File | Tests | Covers |
|---|---|---|
| `tests/intake.test.ts` | 21 | Manual tasks and Markdown specs; Jira normalization; Atlassian Document Format; custom fields; comments; mocked issues; Jira 401, 403, 404 and 503; a moved issue; reporting with a marker; transitions by configured name; a failing Jira never fails a run |
| `tests/config.test.ts` | 10 | Repository resolution order; authorization; ambiguous and missing mappings; profile overrides; authorized base branches; malformed registry; credential-shaped profile values; the shipped registry and profiles |
| `tests/git.test.ts` | 22 | Every base-branch case (main and develop, main only, develop only, neither, authorized override, unauthorized override, missing override, invalid name); an unreachable remote and an HTTP 401 are errors, not "missing"; failure classification; branch naming and sanitizing; uniqueness; no push to a base branch; no reuse of a branch; six concurrent pushes; a moved base; capture ignores hooks, filters and a moved HEAD in the workspace |
| `tests/patch.test.ts` | 13 | Protected files (seven kinds); profile overrides of the protected list; test deletion and the three test policies; script, install-hook and dependency changes; symlinks, credentials and control characters as security violations; binaries, executables, size and scope |
| `tests/claude.test.ts` | 20 | The exact CLI arguments; permission checks never off; the agent environment holds no GitHub, Jira or other secret (also checked from inside a child process); container arguments; result parsing; turn-limit and budget results; a crash; a missing binary; timeout with process-group kill; cancellation; the model proxy against a fake upstream; Amazon Bedrock for a container-mode agent (which access is chosen, no AWS credential in the agent container, signing against AWS test vectors, the proxy against a stand-in endpoint) |
| `tests/verification.test.ts` | 23 | Exit codes, logs, durations; commands that cannot start or time out; no orchestrator credential in a command's environment; artifacts; application start and readiness; HTTP journeys; OpenAPI validation; sign-in with test credentials; an application that does not start; **a real browser** with screenshots, video, trace, console and network logs; hidden test files that fail on broken code and pass on fixed code; a test command that runs nothing does not pass; sealed results carry counts only; review validation |
| `tests/factory.test.ts` | 27 | The whole engine on disposable repositories with a scripted agent: success with a real push and a draft PR on the selected base; develop and override; rejection before any work; repair after a failed command; retry exhaustion; reviewer-requested changes; an unusable review; a protected file; a security violation; optional commands; run timeout; a command that outlives the run; budget; an agent that cannot run; setup failing on base; local-only; dry run; duplicate PR; tracker reporting; a base that moved; four concurrent runs; two runs of one ticket; files outside the change cannot affect verification; hidden acceptance failing, never passing, and required but missing |
| `tests/github.test.ts` | 8 | GitHub App JWT (signature verified); an installation token for one repository with two permissions, revoked; credential order, and that the ambient `GITHUB_TOKEN` is never used; a draft PR with redaction; a PR on the wrong base is refused; no second PR after a lost answer; pagination of the duplicate check |
| `tests/misc.test.ts` | 13 | Redaction of text and of the artifacts folder; workspace creation and safe deletion; skill sanitizing and refusal; onboarding proposals; the workflow file: no expression inside a script, triggers, concurrency, permissions, artifact upload on failure, and its input check run against injection strings |
| `tests/cli.test.ts` | 5 | The real CLI as a child process: help and bad input; `check`; a mocked Jira ticket in a dry run; docker mode without a key is refused first; the full lifecycle through the real Claude wrapper with the scripted binary (fail, repair, pass, one HTTP and one browser journey, artifacts) |
| `tests/docker.test.ts` | 4 | Against real Docker: verification in a container with no mount and no credentials; application start with HTTP and browser journeys in the container; hidden tests off the network, and hidden journeys unreadable by the candidate's user; the agent sandbox with a probe in place of Claude Code (no route to the internet or the host, proxy accepts only its token and only the Messages API, no Docker socket, read-only root, read-only reviewer mount, everything removed afterwards) |

Claude Code, GitHub and Jira are replaced by fakes in these tests. Git is real: every branching test uses disposable
repositories.

## Runs with the real Claude Code CLI

One run, `bash examples/demo.sh --real`, host mode, a signed-in local session, model `sonnet`, local-only:

- The agent finished in 4 turns and 16.7 s. It changed `src/cart.js` and `test/cart.test.js`.
- Every gate passed in round 0: 2 commands, 2 journeys (one in a browser), 3 of 3 hidden cases, and a review.
- The reviewer was a real second run with `--json-schema`; it approved, cited `verify:1` and `verify:2`, and added one
  informational finding. Total cost by the CLI's estimate: $0.31. Total time: 30.7 s.

This confirms the flags the wrapper passes (`-p`, `--output-format stream-json`, `--permission-mode`,
`--permission-prompts none`, `--allowedTools`, `--disallowedTools`, `--max-turns`, `--json-schema`,
`--no-session-persistence`) against CLI 2.1.330.

## Read-only run against a real Jira Cloud site

A dry run read a real ticket from a scratch project: the title, description, URL and project mapping came through, an
old factory comment was left out, and a missing key and an unmapped project gave clear errors. It found one bug, now
fixed and covered by a test: with a wrong token Jira Cloud answers 404, not 401, and the factory said "not found".

## Not tested

- **No real pull request and no Jira write.** The GitHub adapter is tested with a fake HTTP layer only; the push itself
  is tested against local bare repositories. Jira comments, transitions, custom fields and rich text (lists, tables)
  are tested with fakes only.
- **The GitHub Actions workflow has never run on GitHub.** Its YAML is parsed and its input check is executed in tests.
- **Real Claude Code inside the agent container.** That needs an `ANTHROPIC_API_KEY`, and this machine had none. The
  container, its networks and the proxy were tested with a probe; the image was built and reports Claude Code 2.1.330.
- **A real repair driven by the real model.** The one real run passed first time. The repair loop is tested with the
  scripted agent.
- Amazon Bedrock, the `CLAUDE_CODE_OAUTH_TOKEN` path, GitHub Enterprise, and a Linux host. The squid registry
  allowlist was started but no package install was made through it.
- The shared profiles (`nextjs`, `react`, `nestjs`, `fastify`, `node`) are validated as configuration; no real
  application of those kinds was run through them.

## Later additions (same day)

`npm test` now: 187 passed, 4 skipped (the Docker tests, last run at 4 of 4 before these additions).

| File | Tests | Covers |
|---|---|---|
| `tests/prbody.test.ts` | 13 | The diagram cleaner (inert flowcharts only), the fallback diagram, UI detection, the new PR layout, screenshots on a separate evidence branch pushed to a real local repository, the no-screenshot notice, local-only |
| `tests/author.test.ts` | 10 | The planner (read-only, guides round 0, shown in the PR, failure costs a note); the acceptance author (kept only if it fails on the base, test configuration and non-test files ignored, pytest load errors dropped, credentials dropped, never visible to the coder, titles but not code in repair feedback, blocks the PR when never satisfied, switch-off) |
| `tests/onboard-agent.test.ts` | 7 | The onboarding agent's answer turned into a profile and journeys; proof on the base (failing command made optional, failing journey left out and kept on record, application that does not start); the coverage map (decided from journey paths, route parameters, gaps first) |

Real runs:

- **A real Jira ticket on a real private repository**: read from Jira, implemented, verified by the repository's full
  test suite (1,109 tests), reviewed, pushed, opened as a draft PR, with start and result comments on the ticket. The first
  attempt failed on a factory bug (an ignored path in an exclusion); it is fixed and has a test.
- **Jira writes and a status transition** on a real ticket.
- **The planner and the acceptance author with the real CLI** on the sample application: the author wrote one file with
  seven checks, all failing on the base; the coder passed them first time without seeing them. Whole run: 67 s, $0.60.
- **The reviewer's diagram** with the real CLI, which showed escaped line breaks that the cleaner now accepts.

Not exercised for real: the onboarding agent (`onboard --agent`), a screenshot rendered on GitHub, and a repair round
driven by a failing generated check with the real model.

## Services, and more real runs (same day)

`TFL_DOCKER_TESTS=1 npx vitest run`: 199 passed, 0 skipped. `npm test` without Docker skips 7.

- `tests/services.test.ts` (7): the profile schema, the two variables per service, container arguments (no mount, port
  published on this machine only), and against real Docker: host mode with two benches on separate ports, container mode
  reached by name and still reachable after the internet is cut, a service that dies reported as "could not run".
- **Real MySQL** (`mysql:8.4`) for an open-source Fastify application: started by the factory on a free port, and the
  application's own create, migrate and seed commands passed against it in every round.
- **Onboarding agent, real**, on six repositories (Python with a Next.js dashboard, Node.js, NestJS, Next.js, React,
  Fastify): each proposal was proved on a clean copy of the base. It left out what it could not get working and said why.
- **Real tasks, real draft pull requests** on four of the owner's repositories, including one with screenshots taken in a
  real browser and served from a separate evidence branch.
- **The base-branch rule on real repositories** whose main branch is `master`: refused until authorised and named.

Found by these runs and fixed, each with a test: a readiness command that passes against a database image's temporary
server; a credential screen that refused plain stand-ins such as `root_password`; an onboarding agent that stopped its
own processes with `pkill` and took another run down with it (agents are now denied `pkill` and `killall`); local folder
paths in text that leaves the machine.

## The base check (same day)

`npm test`: 200 passed, 7 skipped (the Docker tests; 199 of 199 at their last full run, before the tests below were added).

- `tests/baseline.test.ts` (7): a base that passes; a mandatory command, a setup step or an application start that fails
  on the base stops the run before any agent runs, at no cost; an optional check does not; the switch.
- Real: a profile whose install skipped the development tools was stopped in 27 seconds at $0, naming the three
  commands. With the profile corrected, the same task on the Fastify application passed every gate against a real
  MySQL, first time.
- Found and fixed on the way: tests run with `tsx --test` were not recognised as Node's test runner, so a passing
  agent-written acceptance check was reported as failed.

## Redaction of scanned secrets and mutation testing

Run on macOS with Docker 29.2.0.

- `npm run verify`: see the run in the commit that added this section (scripted agent, fake scanner and fake container).
- `TFL_DOCKER_TESTS=1 npx vitest run tests/docker.test.ts tests/docker-network.test.ts tests/scanners.test.ts tests/services.test.ts`
  with `tfl-verify:1` built from this Dockerfile: 29 passed, including a whole run with the real Gitleaks image and real
  StrykerJS, a TypeScript and a `[id]` path, candidate Stryker files that are not loaded, and the time limit.
- Not tested: a real model, a GitHub Actions run, a mutation run on a large real repository or one with services or pnpm.
