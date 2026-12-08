# Notices

## Ticket Factory

Parts of this project are copied or adapted from Ticket Factory (https://github.com/brianvanko/ticket-factory), read at
commit `d8ea0a4`. MIT License, Copyright (c) 2026 the ticket-factory authors. The licence text is in `LICENSE`.

Copied (unchanged apart from a one-line origin comment):

| File here | File there |
|---|---|
| `src/util/http.ts` | `src/util/http.ts` |
| `src/util/glob.ts` | `src/util/glob.ts` |
| `src/util/pii.ts` | `src/util/pii.ts` |
| `src/util/scrub.ts` | `src/memory/scrub.ts` |
| `src/util/secret-screen.ts` | `src/sandbox/secret-screen.ts` |
| `src/util/dependency-files.ts` | `src/sandbox/dependency-files.ts` |
| `src/verification/test-match.ts` | `src/verify/test-match.ts` |
| `docker/egress/squid.conf` | `docker/egress/squid.conf` |
| `docker/proxy/sigv4.mjs`, `docker/proxy/sigv4.d.mts` | `docker/model-proxy/sigv4.mjs`, `docker/model-proxy/sigv4.d.mts` |

Adapted (the logic was carried into a smaller file):

| File here | From |
|---|---|
| `src/util/exec.ts` | `src/util/exec.ts` |
| `src/util/plane-env.ts` | `src/verify/env.ts` (stand-in values for secret-named variables are accepted) |
| `src/git.ts` | `src/util/git.ts`, `src/prset/push.ts`, `src/sandbox/capture.ts` |
| `src/patch.ts` | `src/sandbox/patch-validate.ts` |
| `src/claude.ts` | `src/agents/docker-runner.ts` |
| `src/sandbox.ts`, `docker/agent/Dockerfile`, `docker/proxy/proxy.mjs` | `src/sandbox/launcher.ts`, `docker/agent/Dockerfile`, `docker/model-proxy/proxy.mjs` |
| `src/verification/bench.ts`, `docker/verify/Dockerfile` | `src/verify/docker.ts`, `docker/verify/Dockerfile`, `docker/journey/Dockerfile` |
| `src/verification/journey-runner.mjs`, `src/verification/journeys.ts` | `verification/runner/journey.mjs`, `src/plan/schema.ts` |
| `src/verification/acceptance.ts` | `src/verify/overlay.ts`, `src/acceptance.ts`, `src/verify/evidence.ts` |
| `src/verification/reviewer.ts`, `agents/reviewer.md` | `src/review/reviewer.ts`, `src/review/repair.ts`, `src/agents/briefs/reviewer.md` |
| `agents/coder.md`, `agents/common.md` | `src/agents/briefs/coder.md`, `src/agents/briefs/common.md` |
| `src/skills.ts` | `src/agents/skills.ts` |
| `src/sources/jira.ts` | `src/intake/jira.ts` |
| `src/github.ts` | `src/prset/github.ts` |
| `src/onboard.ts` | `src/onboard.ts` |
| `.github/workflows/factory.yml` | `.github/workflows/factory-run.yml` |

## Vendored skills

`skills/vendor/pstack/*` are copied byte for byte from pstack (MIT, Copyright (c) 2026 Lauren Tan).
`create-verification-skill` among them was added in this project, at pstack commit `f9979ee91521`, for the onboarding agent.
`skills/vendor/mattpocock/*` are copied byte for byte from Matt Pocock's skills (MIT, Copyright (c) 2026 Matt Pocock).
Each folder's `SOURCE.md` has the source, the pinned commit and the licence text. The agent receives a sanitised copy
(`src/skills.ts`), never the file as it is here.

## Dependencies

`playwright-core` (Apache-2.0), `ajv` (MIT), `yaml` (ISC), `zod` (MIT), `tsx` (MIT). No code was copied from
`anthropics/claude-code-action`, `spietrza/taskcell`, `cbeeswax/software-factory`, `vercel-labs/agent-browser` or ProofShot.
