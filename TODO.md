# To do

## Use the team's CI pipeline as a gate, and gather browser evidence against a real build

**Why.** Stand-in environment values are enough to build an application, start it and load its public pages. They are
not enough to prove that sign-in, registration, content loading or calls between microservices work. The team's CI
pipeline already has the real values (from its configuration store) and working services, and it already runs on every
pull request.
The factory should use that result, not rebuild that environment.

**What works today.** A draft pull request opened by the factory triggers the CI pipeline like any other pull
request. The factory does not wait for the result, does not repair from it, and reports "succeeded" as soon as the pull
request is open.

### Rule for all of this work: the factory must not be able to harm the organization's pipelines

The factory is a guest in the organization's CI. Everything below is built inside these limits:

- **Read only.** The factory's CI credential can view executions and their logs. It cannot create, edit, delete, start,
  stop or approve a pipeline, and it has no access to the pipeline's secrets, connectors or environments.
- **It starts nothing itself.** A pipeline runs because a pull request was opened or a commit was pushed, through the
  trigger the organization already has. The factory adds no trigger and no pipeline.
- **No change to pipeline configuration, ever.** A patch that touches CI or deployment files is refused before
  anything is pushed (`.harness/**`, `.github/**`, Jenkins, GitLab and the others in `src/patch.ts`). Keep that list
  complete for the organization's CI, and do not add a flag that relaxes it.
- **Bounded load.** One pull request per ticket, one ticket at a time per ticket key, and at most three repair pushes.
  Add a limit on how many runs may be in flight across the organization, so a batch of labelled tickets cannot fill
  the pipeline queue.
- **Nothing that deploys.** Draft pull requests only; the factory never merges and never pushes to a branch that
  deploys. If the pipeline deploys pull requests to a shared environment, find out what a bad build could damage
  there (shared data, other teams' testing) before turning this on for that repository.
- **Journeys read and click as a test user.** Against a shared environment they use a dedicated test account and do
  not run steps that delete or bulk-change data.
- **First use is observed.** Start with one repository and its owners' agreement, and watch the first runs' effect on
  queue time and cost before adding more.

### First: can the repository build inside the factory's containers at all?

This comes before everything below. The factory's containers were proved on repositories that build entirely from
public sources with stand-in values. A repository that depends on internal systems cannot be built or tested there yet:

| Need | Today |
|---|---|
| Real environment values | Refused on purpose. Only stand-in values are accepted. |
| The team's own services running beside the application | Not supported. `services` starts public images only. |
| Packages from a private registry | Not supported. The containers reach public registries only and hold no registry credential. |
| Base images from a private container registry | Not supported. |
| A service reachable by the agent while it codes, in container mode | Not supported. Only verification can reach services. |

The same limits apply to an agent in a vendor-hosted sandbox, and are harder to lift there, because that sandbox sits
outside the organization's network. The factory's containers run on the organization's own CI runner, so each limit can
be lifted with configuration and code on this side.

Two ways through, per repository:

- [ ] **A. Lean on the CI pipeline (start here).** The factory runs only what needs no internal access (patch policy,
      lint, type check, review), opens the draft pull request, and the team's pipeline does the real build and tests.
      Repairs are driven by the pipeline's failures (sections 1 and 2 below).
      Cost: each repair takes a full pipeline run, and the agent codes without being able to run the tests.
- [ ] **B. Make the containers able to build it.** Do this for repositories where slow repairs become a nuisance.
  - [ ] Allow named internal registry hosts in the egress allowlist, per repository.
  - [ ] A read-only registry credential for the setup step only. It must not reach the agent or the candidate's tests;
        setup runs before either, and its output (installed packages) is what they get.
  - [ ] Pull base and service images from a private container registry.
  - [ ] Settings from a test environment of the configuration store (see "Possible later").
  - [ ] Let a container-mode agent reach the profile's services.

A profile needs a way to say "build and tests run in the pipeline, not here", so that a repository on path A does not
fail the base check for lack of local commands.

### Open questions (answer these first)

- [ ] For a first work repository: does it install only from public registries, or from an internal one? Does it need
      other services running in order to build or to pass its unit tests?

- [ ] After the tests pass and the image is built, what happens to the image before merge?
  - deployed to a preview or shared dev environment with a URL, or
  - only pushed to a registry, with nothing running it until merge.
- [ ] Which repository has such a pipeline that can be used to test this?
- [ ] Does the pipeline's trigger run on draft pull requests and on branches named `factory/...`?

### 1. Wait for the pull request's checks

- [ ] After the draft pull request opens, wait for its checks to finish, up to a per-repository time limit.
- [ ] Read the result through GitHub's checks on the pull request, so it works for any CI system that reports on a
      pull request, with no extra credential.
- [ ] Report the pipeline's result in the pull request, the run report and the Jira comment. A run is "succeeded" only
      when the pipeline is green.
- [ ] Setting per repository in the registry; off by default.

### 2. Repair from a pipeline failure

- [ ] On a red pipeline (a failed test means no image is built), fetch the failed step's log from the CI system with a
      view-only token held by the orchestrator. The agent never reaches the CI system; it is given the text.
- [ ] Feed the failure to the coder, rerun every local gate, and push the fix as a new commit on the same `factory/`
      branch. No force-push.
- [ ] Count these against the same repair limit (default 3). When it is used up, leave the draft pull request marked
      "pipeline failing" and say so on the ticket.

### 3. Browser evidence against the real build

- [ ] Once the pipeline is green, run the journeys (headless Chromium through Playwright) against the application
      the pipeline built, where the real values and services are present.
  - If the pipeline deploys a preview: read its URL from the pipeline's outputs.
  - If it does not: add a pipeline stage that starts a short-lived preview, or a Playwright stage in the pipeline whose
    results the factory collects.
- [ ] A test user's sign-in for the journeys, held with the orchestrator's secrets and used only by the journey runner
      (the factory's own code). It never reaches the agent or the candidate's code.
- [ ] Attach screenshots, video and trace to the pull request, and mark each acceptance criterion as shown or not shown.
- [ ] A failed journey goes back to the coder as repair feedback.

### Journeys that reach pages behind sign-in

Onboarding now reports what the journeys leave out (the coverage map). On an application with a login, most of the
map reads "NOT covered: needs a signed-in user". Closing that gap:

- [ ] Sign-in as a shared first step, so each journey does not repeat it: a profile names one sign-in journey, and the
      runner starts the others from its saved session.
- [ ] The test user's name and stand-in password in one place in the profile, referred to by journeys, not written
      into each file.
- [ ] A standing way to switch on a journey from `journeys-not-passing/` once the environment supports it.
- [ ] Follow clicks when working out coverage, so a page reached through a link counts.
- [ ] In a run's report, show the coverage of the files the change touched ("this change is in a page no journey
      reaches").

### 4. The agent writes the journey for each ticket

- [ ] For a ticket that changes what a person sees, the acceptance author writes a journey that walks the ticket's
      acceptance criteria, kept only if it fails on the base commit. Today it writes test files only, so a repository
      without a test runner gets no ticket-specific check.

### Not planned

- An MCP server that gives the agent access to the CI system. Reading a pipeline's result is a fixed sequence of API
  calls that belongs in the orchestrator, and the agent holds no credentials.
- Passing real values from the configuration store into the agent's container.

### Possible later

- Read non-secret settings from a dedicated environment of the configuration store that holds only test values
  (`envFrom` in a profile), screened like any other profile value.
- Pull a team's own service images from a private registry for the profile's `services`.
