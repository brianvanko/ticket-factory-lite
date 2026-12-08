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

### Open questions (answer these first)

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
