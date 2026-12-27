// The evidence of one run: a JSON manifest, a readable report, the pull request body and the ticket comment.
// Only what the factory itself ran or observed is stated as fact. The agent's own account is labelled as such.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { DIAGRAM_CLASSES, filesDiagram, safeDiagram } from './diagram.js';
import type { Plan } from './plan.js';
import type { SealedResult } from './verification/acceptance.js';
import { apiSummary } from './verification/api.js';
import type { BlackboxResult } from './verification/browser.js';
import type { Finding, Review } from './verification/reviewer.js';
import type { Check } from './verification/runner.js';
import type { KnownSecrets } from './util/known-secrets.js';
import type { MutationResult } from './verification/mutation.js';
import { redactEmails } from './util/pii.js';
import { scrub } from './util/scrub.js';

export type RunStatus =
  | 'succeeded' // every mandatory gate passed and a draft PR is open
  | 'verified_local' // every mandatory gate passed; local-only, so nothing was pushed
  | 'dry_run'
  | 'duplicate' // an open factory PR for this ticket already exists
  | 'verification_failed'
  | 'ci_failed' // the draft PR is open, and its own pipeline is red
  | 'ci_unverified' // the draft PR is open, and its pipeline gave no verdict
  | 'policy_violation'
  | 'timeout'
  | 'budget_exceeded'
  | 'rejected' // the request itself is not allowed or not resolvable
  | 'infra_error';

export const isSuccess = (s: RunStatus): boolean => s === 'succeeded' || s === 'verified_local' || s === 'dry_run' || s === 'duplicate';

export interface GateSummary {
  name: 'policy' | 'scan' | 'setup' | 'deterministic' | 'blackbox' | 'acceptance' | 'review';
  status: 'passed' | 'failed' | 'could_not_run' | 'not_run' | 'not_configured';
  detail: string;
}

export interface RoundRecord {
  /** 0 is the first implementation; 1 and up are repair attempts. */
  n: number;
  agent: { ok: boolean; costUsd: number | null; turns: number; durationMs: number; subtype: string; error?: string; summary: string };
  files: { status: string; path: string }[];
  policyProblems: string[];
  candidateSha?: string;
  setup: Check[];
  checks: Check[];
  blackbox?: BlackboxResult;
  acceptance?: SealedResult;
  /** False when hidden test files ran with the network attached (host verification). */
  acceptanceIsolated?: boolean;
  /** Result of each agent-written acceptance check in this round, by its plain-word title. */
  generatedResults?: { title: string; passed: boolean | null; detail?: string }[];
  review?: { valid: boolean; passed: boolean; review: Review | null; problems: string[]; attempts: number };
  gates: GateSummary[];
  passed: boolean;
}

export interface RunReport {
  runId: string;
  status: RunStatus;
  reason: string;
  task: { id: string; source: string; title: string; url?: string; description: string; acceptanceCriteria: string[] };
  repository?: { key: string; slug: string; resolvedVia: string; profile: string };
  base?: { branch: string; sha: string; selectedBecause: string; advancedTo?: string };
  branch?: string;
  pullRequest?: { url: string; number: number; base: string; draft: boolean };
  /** What the pull request's own checks said about each commit the factory pushed. */
  ci?: { sha: string; result: string; detail: string }[];
  rounds: RoundRecord[];
  repairAttempts: number;
  repairLimit: number;
  costUsd: number;
  durationMs: number;
  modes: { agent: string; verification: string; modelAccess: string; localOnly: boolean; dryRun: boolean };
  notes: string[];
  /** What the profile did on the untouched base commit, before any agent ran. */
  baseline?: { setup: Check[]; checks: Check[]; blackbox?: { status: string; detail: string } };
  /** The plan written before the code, when the planning step ran. */
  plan?: Plan;
  /** Acceptance checks an agent wrote from the task before the code existed, and what became of each file. */
  generatedAcceptance?: { checks: { path: string; titles: string[]; kept: boolean; reason: string }[]; note?: string };
  /** Set when the change touches user interface files: the pictures shown in the pull request, or why there are none. */
  ui?: { changed: boolean; screenshots: { caption: string; src: string }[]; note?: string };
  /** Mutation testing of the changed files, when the profile asks for it. Report only. */
  mutation?: MutationResult;
  startedAt: string;
  finishedAt: string;
  /** Where the run's artifacts can be opened: a link to the Actions run, or a local folder. */
  artifacts: string;
}

const esc = (s: string): string => s.replace(/\|/g, '\\|').replace(/\n/g, ' ');
const mark = (status: string): string => (status === 'passed' ? 'passed' : status === 'not_configured' ? 'not configured' : status.replace(/_/g, ' '));
const secs = (ms: number): string => (ms < 1000 ? `${ms} ms` : `${(ms / 1000).toFixed(1)} s`);
const short = (sha?: string): string => (sha ? sha.slice(0, 12) : '');

function checksTable(checks: Check[]): string[] {
  if (checks.length === 0) return ['No commands are configured.'];
  return ['| Check | Command | Result | Exit | Time |', '|---|---|---|---|---|', ...checks.map((c) => `| ${c.id}${c.mandatory ? '' : ' (optional)'} | \`${esc(c.command).slice(0, 100)}\` | ${mark(c.status)} | ${c.exitCode ?? ''} | ${secs(c.durationMs)} |`)];
}

function findingsList(findings: Finding[]): string[] {
  return findings.map((f) => `- **${f.severity}** (${f.category.replace(/_/g, ' ')})${f.file ? ` \`${f.file}\`` : ''}: ${f.summary}`);
}

function blackboxLines(b: BlackboxResult | undefined): string[] {
  if (!b) return ['Not run.'];
  const out = [`Result: **${mark(b.status)}**. ${b.detail}`];
  if (b.app) out.push(`- Application start: ${b.app.ready ? 'ready' : 'not ready'} (${b.app.detail}); log: \`${b.app.log}\``);
  const j = b.journeys;
  if (j && j.results.length > 0) {
    const s = apiSummary(j.results);
    out.push(`- Journeys: ${s.browserJourneys} in a real browser (Playwright, Chromium), ${s.httpJourneys} over HTTP; ${s.contractChecked} response(s) validated against the OpenAPI document.`);
    for (const r of j.results) {
      out.push(`  - ${r.passed ? 'passed' : r.errored ? 'could not run' : 'FAILED'}: ${r.name}${r.failures.length ? ` (${r.failures.slice(0, 2).join('; ')})` : ''}`);
      if (r.observed.length) out.push(`    - seen, not judged: ${r.observed.slice(0, 5).join('; ')}`);
    }
    if (j.evidenceDir) out.push(`- Evidence (screenshots, video, Playwright trace, console and network logs): \`${j.evidenceDir}/\``);
  }
  return out;
}

function sealedLine(s: SealedResult | undefined, isolated?: boolean): string {
  if (!s || s.status === 'none') return 'No hidden acceptance cases exist for this task.';
  const base = s.status === 'passed' ? `**passed**: ${s.passed} of ${s.total} cases` : s.status === 'failed' ? `**failed**: ${s.failedCases.length} of ${s.total} cases (case ${s.failedCases.join(', ')})` : `**did not run**: ${s.reason ?? 'unknown reason'}`;
  return `Hidden acceptance cases ${base}. The cases are kept outside the agent's workspace; only counts are reported.${isolated === false ? ' The hidden test files ran with the network attached (host verification).' : ''}`;
}

function mutationLines(m: MutationResult): string[] {
  const c = m.counts;
  return [
    `Report only: no gate reads this. ${mark(m.status)}: ${m.detail}. Commit \`${short(m.sha)}\`.`,
    ...(c ? [`- Killed ${c.killed}, timed out ${c.timeout}, survived ${c.survived}, not covered ${c.noCoverage}, errors ${c.errors}`] : []),
    ...(m.files.length ? [`- Files: ${m.files.map((f) => `\`${f}\``).join(', ')}`] : []),
    ...(m.skipped.length ? [`- Not mutated (file limit or unusable name): ${m.skipped.map((f) => `\`${f}\``).join(', ')}`] : []),
    ...(m.survivors?.length ? ['- Survivors:', ...m.survivors.map((s) => `  - \`${s.file}\` line ${s.line}: ${s.mutator}`)] : []),
    ...(m.status === 'completed' ? ['', '_Produced inside the sandbox where the change\'s own tests run._'] : []),
  ];
}

const lastRound = (r: RunReport): RoundRecord | undefined => r.rounds[r.rounds.length - 1];

/**
 * Where the artifacts are, for text that leaves this machine. A link is shown as it is. A local folder is shown by its
 * name only: the full path names the user's home folder, and a pull request or a ticket may be public.
 */
export const artifactsForOthers = (r: RunReport): string => (r.artifacts.startsWith('/') ? `kept on the machine that ran the factory, in the folder \`${r.artifacts.split('/').filter(Boolean).pop()}\`` : r.artifacts);

const fold = (summary: string, body: string[]): string[] => ['<details>', `<summary>${summary}</summary>`, '', ...body, '', '</details>', ''];

/** The agent's own summary, made to sit inside a section: its headings become bold lines, and it is cut at a paragraph. */
function tidySummary(text: string, max = 1600): string {
  const flat = text.trim().replace(/^\s{0,3}#{1,6}\s+(.*?)\s*#*\s*$/gm, '**$1**');
  if (flat.length <= max) return flat;
  const cut = flat.lastIndexOf('\n\n', max);
  return `${flat.slice(0, cut > max / 2 ? cut : max).trimEnd()}\n\n_(shortened; the full text is in the run's artifacts)_`;
}

function glance(round: RoundRecord): string[] {
  const all = [...round.setup, ...round.checks];
  const row = (name: GateSummary['name']): GateSummary | undefined => round.gates.find((g) => g.name === name);
  const icon = (s: string | undefined): string => (s === 'passed' ? '✅' : s === 'not_configured' ? '➖' : '❌');
  const bb = round.blackbox;
  const api = bb?.journeys ? apiSummary(bb.journeys.results) : undefined;
  const acc = round.acceptance;
  const rv = round.review?.review;
  const gen = round.generatedResults?.length ?? 0;
  return [
    '| | Check | Result |',
    '|---|---|---|',
    `| ${icon(row('policy')?.status)} | Change policy | ${round.files.length} file(s); no protected file, dependency or test rule broken |`,
    `| ${icon(row('deterministic')?.status)} | Commands the factory ran | ${all.filter((c) => c.status === 'passed').length} of ${all.length} passed |`,
    `| ${icon(row('blackbox')?.status)} | Browser and API | ${!bb || bb.status === 'not_configured' ? 'not configured for this repository' : api && bb.journeys?.results.length ? `${bb.journeys.results.filter((j) => j.passed).length} of ${bb.journeys.results.length} journeys passed (${api.browserJourneys} in a browser, ${api.httpJourneys} over HTTP)` : esc(bb.detail)} |`,
    `| ${icon(row('acceptance')?.status)} | Acceptance checks hidden from the coder | ${!acc || acc.status === 'none' ? 'none exist for this task' : `${acc.passed} of ${acc.total} passed${gen ? ` (${gen} written from the ticket by a separate agent before the code${acc.total > gen ? `, ${acc.total - gen} by a person` : ''})` : ''}`} |`,
    `| ${icon(row('review')?.status)} | Independent review | ${rv ? `${rv.verdict.replace(/_/g, ' ')}${rv.findings.length ? `, ${rv.findings.length} finding(s) below` : ', no findings'}` : 'not required by the profile'} |`,
  ];
}

/**
 * The body of the draft pull request: the result and the shape of the change first, the long text folded away.
 * Everything in it is redacted again by the code host adapter before it is posted.
 */
export function renderPrBody(r: RunReport): string {
  const round = lastRound(r)!;
  const review = round.review?.review;
  const optionalFailed = round.checks.filter((c) => !c.mandatory && c.status !== 'passed');
  const drawn = safeDiagram(review?.diagram);
  const gen = round.generatedResults?.length ?? 0;
  const limitations = [
    ...r.notes,
    ...optionalFailed.map((c) => `Optional check \`${c.command}\` did not pass (${mark(c.status)}).`),
    ...(round.acceptance?.status === 'none' ? [`No acceptance checks hidden from the coder exist for this task${r.generatedAcceptance?.note ? ` (${r.generatedAcceptance.note})` : ''}, so acceptance rests on the commands and the review.`] : []),
    ...(gen > 0 && (round.acceptance?.total ?? 0) === gen ? ['The acceptance checks were written by an agent from the ticket. They are independent of the coder, but they are an agent\'s reading of the ticket, not a person\'s.'] : []),
    ...(round.blackbox?.status === 'not_configured' ? ['The repository profile defines no application to start, so no browser or API verification ran.'] : []),
    ...(round.acceptanceIsolated === false ? ['The hidden test files ran with the network attached (host verification).'] : []),
  ];
  const ui = r.ui;
  return [
    r.task.url ? `**[${r.task.id}](${r.task.url})** · ${r.task.title}` : `**${r.task.id}** · ${r.task.title}`,
    '',
    ...(r.task.source === 'github-issue' ? [`Closes #${r.task.id.replace(/^GH-/, '')}`, ''] : []),
    '> Written by an AI agent and verified by Ticket Factory Lite. This is a draft: a person reviews and merges it, and the repository\'s own CI still decides.',
    '',
    '### At a glance',
    '',
    ...glance(round),
    '',
    `${round.files.length} file(s) changed: ${round.files.slice(0, 12).map((f) => `\`${f.path}\``).join(', ')}${round.files.length > 12 ? ', …' : ''}. Repair attempts: ${r.repairAttempts} of ${r.repairLimit}.`,
    ...(r.base?.advancedTo ? ['', `**The base branch moved during the run** to \`${short(r.base.advancedTo)}\`. Nothing was rebased or merged.`] : []),
    '',
    '### How the change fits',
    '',
    '```mermaid',
    drawn ?? filesDiagram(round.files),
    ...DIAGRAM_CLASSES.map((c) => `  ${c}`),
    '```',
    '',
    drawn
      ? '_Solid orange outline: changed. Dashed green outline: new. Drawn by the reviewing agent from the diff; an illustration, not evidence._'
      : '_Solid orange outline: changed. Dashed green outline: new. The reviewer drew no diagram, so this one only lists the changed files._',
    '',
    ...(ui?.changed
      ? [
          '### Screenshots',
          '',
          ...(ui.screenshots.length
            ? ui.screenshots.flatMap((s) => [`<img src="${s.src}" alt="${s.caption.replace(/"/g, "'")}" width="720">`, '', `_${s.caption}_`, ''])
            : [`This change touches user interface files, but there is no screenshot: ${ui.note ?? 'no browser journey ran'}.`, '']),
          ...(ui.screenshots.length ? ['_Taken by the factory in a real browser, on the verified commit._', ''] : []),
        ]
      : []),
    '### What changed',
    '',
    '_The agent\'s own account. Not evidence._',
    '',
    tidySummary(round.agent.summary) || '(the agent left no summary)',
    '',
    ...(r.task.acceptanceCriteria.length
      ? [
          '### Acceptance criteria',
          '',
          ...(review && review.criteria.length > 0
            ? ['| Criterion | Reviewer\'s verdict | Looked at |', '|---|---|---|', ...review.criteria.map((c) => `| ${esc(c.criterion).slice(0, 200)} | ${c.verdict === 'met' ? '✅ met' : c.verdict === 'not_met' ? '❌ not met' : '❔ cannot tell'} | ${esc(c.evidence).slice(0, 160)} |`)]
            : r.task.acceptanceCriteria.map((c) => `- ${c}`)),
          '',
        ]
      : []),
    '### Independent review',
    '',
    ...(review
      ? [`**${review.verdict === 'approve' ? 'Approved' : 'Changes requested'}.** ${review.summary}`, ...(review.findings.length ? ['', ...findingsList(review.findings)] : []), '', `_Rests on: ${review.reliedOn.map((id) => `\`${id}\``).join(', ') || 'nothing cited'}._`]
      : [round.review ? `The review could not be used: ${round.review.problems.join('; ')}` : 'The profile does not require a review, so none ran.']),
    '',
    '### Known limitations',
    '',
    ...(limitations.length ? limitations.map((l) => `- ${l}`) : ['- None recorded.']),
    '',
    '### Details',
    '',
    ...fold('Commands the factory ran on the verified commit', checksTable([...round.setup, ...round.checks])),
    ...fold('Browser and API verification', blackboxLines(round.blackbox)),
    ...(r.mutation ? fold('Mutation testing (report only)', mutationLines(r.mutation)) : []),
    ...(r.generatedAcceptance
      ? fold('Acceptance checks written before the code', [
          '_A separate agent wrote these from the ticket and the base commit alone. The coder never saw them. The factory kept only files that fail on the base commit, and ran the kept ones on the verified commit. The files are in the run\'s artifacts under `acceptance-generated/`._',
          '',
          ...(r.generatedAcceptance.checks.length
            ? r.generatedAcceptance.checks.flatMap((c) => {
                const result = round.generatedResults?.find((g) => g.title.startsWith(`${c.path}`));
                return [`- ${!c.kept ? '➖' : result?.passed ? '✅' : result?.passed === false ? '❌' : '❔'} \`${c.path}\`: ${c.kept ? (result?.passed ? 'passed on the verified commit' : result?.passed === false ? 'FAILED on the verified commit' : 'did not run') : `not used: ${c.reason}`}`, ...c.titles.slice(0, 20).map((t) => `  - ${t}`)];
              })
            : [`None: ${r.generatedAcceptance.note ?? 'the author left no usable file'}.`]),
        ])
      : []),
    ...(r.plan
      ? fold('Plan written before the code', [r.plan.summary, '', ...r.plan.steps.map((st, i) => `${i + 1}. ${st}`), ...(r.plan.doneMeans.length ? ['', '**Done means**', ...r.plan.doneMeans.map((d) => `- ${d}`)] : []), ...(r.plan.risks.length ? ['', '**Risks noted**', ...r.plan.risks.map((d) => `- ${d}`)] : [])])
      : []),
    ...fold('Original task', [r.task.description.slice(0, 6000)]),
    ...fold('Branches and run', [
      `- Base branch: \`${r.base?.branch}\` (${r.base?.selectedBecause}), at \`${r.base?.sha}\``,
      `- Verified commit: \`${round.candidateSha}\` on \`${r.branch}\``,
      `- Agent: ${r.modes.agent} mode; verification: ${r.modes.verification} mode; model access: ${r.modes.modelAccess}`,
      `- Hidden acceptance: ${sealedLine(round.acceptance, round.acceptanceIsolated)}`,
      `- Artifacts (logs, evidence, full report): ${artifactsForOthers(r)}`,
      `- Run id: \`${r.runId}\``,
    ]),
    `<!-- ticket-factory-lite task=${r.task.id} run=${r.runId} base=${r.base?.branch}@${r.base?.sha} -->`,
  ].join('\n');
}

const HEADLINE: Record<RunStatus, string> = {
  succeeded: 'Succeeded: every mandatory gate passed and a draft pull request is open',
  verified_local: 'Verified locally: every mandatory gate passed; nothing was pushed (local-only)',
  dry_run: 'Dry run: nothing was changed anywhere',
  duplicate: 'Stopped: an open factory pull request for this ticket already exists',
  verification_failed: 'Failed: mandatory verification did not pass, so no pull request was opened',
  ci_failed: 'Failed: the pull request is open and its CI pipeline is failing',
  ci_unverified: 'Unverified: the pull request is open and its CI pipeline gave no verdict',
  policy_violation: 'Stopped: the change broke a security policy, so no pull request was opened',
  timeout: 'Stopped: the run reached its time limit, so no pull request was opened',
  budget_exceeded: 'Stopped: the run reached its budget, so no pull request was opened',
  rejected: 'Rejected: the request could not be accepted',
  infra_error: 'Failed: an infrastructure error stopped the run',
};

/** A rework, or a red pipeline, can end with a pull request already open: the headline must not deny it. */
const headline = (r: RunReport): string => (r.pullRequest ? HEADLINE[r.status].replace('so no pull request was opened', 'so nothing more was pushed') : HEADLINE[r.status]);

/** The full report of a run, success or failure. */
export function renderReport(r: RunReport): string {
  const out = [
    `# Run ${r.runId}: ${r.task.id}`,
    '',
    `**${headline(r)}.**`,
    '',
    r.reason,
    '',
    '| | |',
    '|---|---|',
    `| Task | ${esc(r.task.title)} (${r.task.source}${r.task.url ? `, ${r.task.url}` : ''}) |`,
    `| Repository | ${r.repository ? `${r.repository.slug} (registry key \`${r.repository.key}\`, resolved by ${r.repository.resolvedVia}, profile \`${r.repository.profile}\`)` : 'not resolved'} |`,
    `| Base branch | ${r.base ? `\`${r.base.branch}\` at \`${r.base.sha}\` (${r.base.selectedBecause})${r.base.advancedTo ? `; moved to \`${short(r.base.advancedTo)}\` during the run` : ''}` : 'not resolved'} |`,
    `| Feature branch | ${r.branch ? `\`${r.branch}\`` : ''} |`,
    `| Pull request | ${r.pullRequest ? `${r.pullRequest.url} (draft, into \`${r.pullRequest.base}\`)` : 'none'} |`,
    `| Repair attempts | ${r.repairAttempts} of ${r.repairLimit} allowed |`,
    `| Cost (the CLI's own estimate) | $${r.costUsd.toFixed(2)} |`,
    `| Duration | ${secs(r.durationMs)} |`,
    `| Modes | agent: ${r.modes.agent}; verification: ${r.modes.verification}; model access: ${r.modes.modelAccess}${r.modes.localOnly ? '; local-only' : ''}${r.modes.dryRun ? '; dry run' : ''} |`,
    '',
  ];
  if (r.ci?.length) out.push('## The pull request\'s CI', '', ...r.ci.map((c) => `- \`${short(c.sha)}\`: ${mark(c.result)}. ${esc(c.detail).slice(0, 300)}`), '');
  if (r.notes.length) out.push('## Notes', '', ...r.notes.map((n) => `- ${n}`), '');
  if (r.baseline && r.baseline.setup.length + r.baseline.checks.length > 0) {
    out.push('## The profile on the untouched base commit', '', ...checksTable([...r.baseline.setup, ...r.baseline.checks]), '');
    if (r.baseline.blackbox) out.push(`Browser and API verification on the base: ${mark(r.baseline.blackbox.status)}. ${r.baseline.blackbox.detail}`, '');
    for (const c of [...r.baseline.setup, ...r.baseline.checks].filter((c) => c.status !== 'passed')) out.push(`<details><summary>${c.id} output on the base (end)</summary>`, '', '```', c.tail.slice(-3000), '```', '</details>', '');
  }
  if (r.plan) out.push('## Plan written before the code', '', r.plan.summary, '', ...r.plan.steps.map((st, i) => `${i + 1}. ${st}`), '');
  if (r.generatedAcceptance) {
    out.push('## Acceptance checks written before the code', '', 'By a separate agent, from the ticket and the base commit alone. The coder never saw them.', '');
    out.push(...(r.generatedAcceptance.checks.length ? r.generatedAcceptance.checks.flatMap((c) => [`- \`${c.path}\`: ${c.kept ? 'kept' : 'not used'} (${c.reason})`, ...c.titles.slice(0, 20).map((t) => `  - ${t}`)]) : [`None: ${r.generatedAcceptance.note ?? ''}`]), '');
  }
  for (const round of r.rounds) {
    out.push(`## ${round.n === 0 ? 'Round 0: implementation' : `Round ${round.n}: repair attempt ${round.n}`} (${round.passed ? 'all mandatory gates passed' : 'not passed'})`, '');
    out.push('| Gate | Result | Detail |', '|---|---|---|', ...round.gates.map((g) => `| ${g.name} | ${mark(g.status)} | ${esc(g.detail).slice(0, 300)} |`), '');
    out.push(`Agent: ${round.agent.ok ? 'finished' : `ended with ${round.agent.subtype}${round.agent.error ? ` (${round.agent.error.slice(0, 200)})` : ''}`}, ${round.agent.turns} turns, ${secs(round.agent.durationMs)}, $${(round.agent.costUsd ?? 0).toFixed(2)}.`, '');
    if (round.files.length) out.push(`Files changed: ${round.files.map((f) => `\`${f.path}\` (${f.status})`).join(', ')}`, '');
    if (round.policyProblems.length) out.push('Policy problems:', ...round.policyProblems.map((p) => `- ${p}`), '');
    if (round.setup.length + round.checks.length) out.push(...checksTable([...round.setup, ...round.checks]), '');
    for (const c of [...round.setup, ...round.checks].filter((c) => c.status !== 'passed')) out.push(`<details><summary>${c.id} output (end)</summary>`, '', '```', c.tail.slice(-3000), '```', '</details>', '');
    if (round.blackbox) out.push('Browser and API verification:', '', ...blackboxLines(round.blackbox), '');
    if (round.acceptance) out.push(sealedLine(round.acceptance, round.acceptanceIsolated), '');
    // For checks an agent wrote from the task, the factory's own reason is shown: it is how a fault in the check, or in
    // the factory's reading of the test runner, is told apart from a fault in the change.
    const notPassed = (round.generatedResults ?? []).filter((g) => g.passed !== true);
    if (notPassed.length) out.push('Agent-written acceptance checks that did not pass in this round:', ...notPassed.map((g) => `- ${g.title.slice(0, 200)}: ${g.passed === false ? 'failed' : 'did not run'} (${g.detail ?? 'no detail'})`), '');
    if (round.review) {
      const rv = round.review.review;
      out.push(rv ? `Independent review: **${rv.verdict.replace(/_/g, ' ')}**. ${rv.summary}` : `Independent review could not be used: ${round.review.problems.join('; ')}`, '');
      if (rv?.findings.length) out.push(...findingsList(rv.findings), '');
    }
  }
  if (r.mutation) out.push('## Mutation testing (report only)', '', ...mutationLines(r.mutation), '');
  out.push(`Artifacts: ${r.artifacts}`, '');
  return out.join('\n');
}

/** A short comment for the ticket. No agent output in it: counts, links and the factory's own words. */
export function renderTicketComment(r: RunReport): string {
  const round = lastRound(r);
  const lines = [`Ticket Factory Lite, run ${r.runId}: ${headline(r)}.`];
  if (r.pullRequest) lines.push(`Draft pull request: ${r.pullRequest.url} (into ${r.pullRequest.base})`);
  // One line of the reason: an infrastructure error can be a long command line with local paths in it.
  if (r.reason) lines.push(r.status === 'infra_error' ? `${r.reason.split('\n')[0]!.replace(/\/(?:private\/)?(?:var|tmp)\/\S+/g, '<temporary folder>').slice(0, 300)} (details are in the run's artifacts)` : r.reason);
  if (round) {
    lines.push(`Gates in the last round: ${round.gates.map((g) => `${g.name} ${mark(g.status)}`).join(', ')}.`);
    const all = [...round.setup, ...round.checks];
    if (all.length) lines.push(`Commands: ${all.filter((c) => c.status === 'passed').length} of ${all.length} passed.`);
  }
  const ci = r.ci?.[r.ci.length - 1];
  if (ci) lines.push(`Pipeline: ${mark(ci.result)}.`);
  lines.push(`Repair attempts: ${r.repairAttempts} of ${r.repairLimit}.`, `Artifacts: ${artifactsForOthers(r)}`);
  return lines.join('\n');
}

const TEXT = /\.(log|md|json|jsonl|txt|diff|patch|ya?ml|html|xml)$/i;

/** Redacts every text file under the artifacts folder, in place. Runs before anything is uploaded or linked. */
export function sanitizeTree(dir: string): void {
  if (!existsSync(dir)) return;
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    const st = lstatSync(p);
    if (st.isSymbolicLink()) continue;
    if (st.isDirectory()) sanitizeTree(p);
    else if (st.isFile() && TEXT.test(name) && st.size < 50 * 1024 * 1024) {
      const text = readFileSync(p, 'utf8');
      const clean = scrub(redactEmails(text));
      if (clean !== text) writeFileSync(p, clean);
    }
  }
}

export function writeReport(dir: string, r: RunReport, extra: { patch?: string; prBody?: string; secrets?: KnownSecrets } = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), `${JSON.stringify(r, null, 2)}\n`);
  writeFileSync(join(dir, 'report.md'), renderReport(r));
  if (extra.patch !== undefined) writeFileSync(join(dir, 'change.diff'), extra.patch);
  if (extra.prBody !== undefined) writeFileSync(join(dir, 'pr-body.md'), extra.prBody);
  // Exact values first: a pattern that matched only part of one would leave the rest unrecognisable.
  extra.secrets?.tree(dir);
  sanitizeTree(dir);
}
