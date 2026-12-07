// The evidence of one run: a JSON manifest, a readable report, the pull request body and the ticket comment.
// Only what the factory itself ran or observed is stated as fact. The agent's own account is labelled as such.
import { existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import type { SealedResult } from './verification/acceptance.js';
import { apiSummary } from './verification/api.js';
import type { BlackboxResult } from './verification/browser.js';
import type { Finding, Review } from './verification/reviewer.js';
import type { Check } from './verification/runner.js';
import { redactEmails } from './util/pii.js';
import { scrub } from './util/scrub.js';

export type RunStatus =
  | 'succeeded' // every mandatory gate passed and a draft PR is open
  | 'verified_local' // every mandatory gate passed; local-only, so nothing was pushed
  | 'dry_run'
  | 'duplicate' // an open factory PR for this ticket already exists
  | 'verification_failed'
  | 'policy_violation'
  | 'timeout'
  | 'budget_exceeded'
  | 'rejected' // the request itself is not allowed or not resolvable
  | 'infra_error';

export const isSuccess = (s: RunStatus): boolean => s === 'succeeded' || s === 'verified_local' || s === 'dry_run' || s === 'duplicate';

export interface GateSummary {
  name: 'policy' | 'setup' | 'deterministic' | 'blackbox' | 'acceptance' | 'review';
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
  rounds: RoundRecord[];
  repairAttempts: number;
  repairLimit: number;
  costUsd: number;
  durationMs: number;
  modes: { agent: string; verification: string; modelAccess: string; localOnly: boolean; dryRun: boolean };
  notes: string[];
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

const lastRound = (r: RunReport): RoundRecord | undefined => r.rounds[r.rounds.length - 1];

/** The body of the draft pull request. Everything in it is redacted again by the code host adapter before it is posted. */
export function renderPrBody(r: RunReport): string {
  const round = lastRound(r)!;
  const review = round.review?.review;
  const optionalFailed = round.checks.filter((c) => !c.mandatory && c.status !== 'passed');
  const minor = (review?.findings ?? []).filter((f) => f.severity === 'minor' || f.severity === 'info');
  const limitations = [
    ...r.notes,
    ...optionalFailed.map((c) => `Optional check \`${c.command}\` did not pass (${mark(c.status)}).`),
    ...(round.acceptance?.status === 'none' ? ['No hidden acceptance cases exist for this task, so acceptance rests on the checks and the review below.'] : []),
    ...(round.blackbox?.status === 'not_configured' ? ['The repository profile defines no application to start, so no browser or API verification ran.'] : []),
  ];
  return [
    `## ${r.task.title}`,
    '',
    r.task.url ? `Ticket: [${r.task.id}](${r.task.url})` : `Task: ${r.task.id} (submitted by hand)`,
    '',
    '> This pull request was written by an AI agent and verified by Ticket Factory Lite. It is a draft: a person reviews and merges it. The repository\'s own CI still decides.',
    '',
    '### Original task',
    '',
    r.task.description.slice(0, 6000),
    '',
    '### What changed (the agent\'s own account, not evidence)',
    '',
    round.agent.summary.slice(0, 3000) || '(the agent left no summary)',
    '',
    `Files: ${round.files.map((f) => `\`${f.path}\``).join(', ')}`,
    '',
    '### Acceptance criteria',
    '',
    ...(r.task.acceptanceCriteria.length === 0
      ? ['None were given with the task.']
      : review && review.criteria.length > 0
        ? ['| Criterion | Reviewer\'s verdict | Looked at |', '|---|---|---|', ...review.criteria.map((c) => `| ${esc(c.criterion).slice(0, 200)} | ${c.verdict.replace(/_/g, ' ')} | ${esc(c.evidence).slice(0, 160)} |`)]
        : r.task.acceptanceCriteria.map((c) => `- ${c}`)),
    '',
    sealedLine(round.acceptance, round.acceptanceIsolated),
    '',
    '### Branches',
    '',
    `- Base branch: \`${r.base?.branch}\` (${r.base?.selectedBecause})`,
    `- Base commit: \`${r.base?.sha}\``,
    `- Verified commit: \`${round.candidateSha}\` on \`${r.branch}\``,
    ...(r.base?.advancedTo ? [`- **The base branch moved during the run** to \`${short(r.base.advancedTo)}\`. Nothing was rebased or merged; CI and the reviewer decide whether an update is needed.`] : []),
    '',
    '### Verification the factory ran itself on the verified commit',
    '',
    ...checksTable([...round.setup, ...round.checks]),
    '',
    '### Browser and API verification',
    '',
    ...blackboxLines(round.blackbox),
    '',
    '### Independent review',
    '',
    ...(review
      ? [`Verdict: **${review.verdict.replace(/_/g, ' ')}**. ${review.summary}`, `Rests on: ${review.reliedOn.map((id) => `\`${id}\``).join(', ') || 'nothing cited'}`, ...(review.findings.length ? ['', ...findingsList(review.findings)] : ['', 'No findings.'])]
      : [round.review ? `The review could not be used: ${round.review.problems.join('; ')}` : 'The profile does not require a review, so none ran.']),
    '',
    '### Run',
    '',
    `- Repair attempts: ${r.repairAttempts} of ${r.repairLimit} allowed`,
    `- Agent: ${r.modes.agent} mode; verification: ${r.modes.verification} mode; model access: ${r.modes.modelAccess}`,
    `- Artifacts (logs, evidence, full report): ${r.artifacts}`,
    `- Run id: \`${r.runId}\``,
    '',
    '### Known limitations',
    '',
    ...(limitations.length || minor.length ? [...limitations.map((l) => `- ${l}`), ...(minor.length ? [`- ${minor.length} minor or informational review finding(s) above were not sent back for repair.`] : [])] : ['- None recorded.']),
    '',
    `<!-- ticket-factory-lite task=${r.task.id} run=${r.runId} base=${r.base?.branch}@${r.base?.sha} -->`,
  ].join('\n');
}

const HEADLINE: Record<RunStatus, string> = {
  succeeded: 'Succeeded: every mandatory gate passed and a draft pull request is open',
  verified_local: 'Verified locally: every mandatory gate passed; nothing was pushed (local-only)',
  dry_run: 'Dry run: nothing was changed anywhere',
  duplicate: 'Stopped: an open factory pull request for this ticket already exists',
  verification_failed: 'Failed: mandatory verification did not pass, so no pull request was opened',
  policy_violation: 'Stopped: the change broke a security policy, so no pull request was opened',
  timeout: 'Stopped: the run reached its time limit, so no pull request was opened',
  budget_exceeded: 'Stopped: the run reached its budget, so no pull request was opened',
  rejected: 'Rejected: the request could not be accepted',
  infra_error: 'Failed: an infrastructure error stopped the run',
};

/** The full report of a run, success or failure. */
export function renderReport(r: RunReport): string {
  const out = [
    `# Run ${r.runId}: ${r.task.id}`,
    '',
    `**${HEADLINE[r.status]}.**`,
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
  if (r.notes.length) out.push('## Notes', '', ...r.notes.map((n) => `- ${n}`), '');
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
    if (round.review) {
      const rv = round.review.review;
      out.push(rv ? `Independent review: **${rv.verdict.replace(/_/g, ' ')}**. ${rv.summary}` : `Independent review could not be used: ${round.review.problems.join('; ')}`, '');
      if (rv?.findings.length) out.push(...findingsList(rv.findings), '');
    }
  }
  out.push(`Artifacts: ${r.artifacts}`, '');
  return out.join('\n');
}

/** A short comment for the ticket. No agent output in it: counts, links and the factory's own words. */
export function renderTicketComment(r: RunReport): string {
  const round = lastRound(r);
  const lines = [`Ticket Factory Lite, run ${r.runId}: ${HEADLINE[r.status]}.`];
  if (r.pullRequest) lines.push(`Draft pull request: ${r.pullRequest.url} (into ${r.pullRequest.base})`);
  if (r.reason) lines.push(r.reason);
  if (round) {
    lines.push(`Gates in the last round: ${round.gates.map((g) => `${g.name} ${mark(g.status)}`).join(', ')}.`);
    const all = [...round.setup, ...round.checks];
    if (all.length) lines.push(`Commands: ${all.filter((c) => c.status === 'passed').length} of ${all.length} passed.`);
  }
  lines.push(`Repair attempts: ${r.repairAttempts} of ${r.repairLimit}.`, `Artifacts: ${r.artifacts}`);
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

export function writeReport(dir: string, r: RunReport, extra: { patch?: string; prBody?: string } = {}): void {
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'report.json'), `${JSON.stringify(r, null, 2)}\n`);
  writeFileSync(join(dir, 'report.md'), renderReport(r));
  if (extra.patch !== undefined) writeFileSync(join(dir, 'change.diff'), extra.patch);
  if (extra.prBody !== undefined) writeFileSync(join(dir, 'pr-body.md'), extra.prBody);
  sanitizeTree(dir);
}
