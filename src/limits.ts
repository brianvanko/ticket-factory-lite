// Limits across runs without a database: what GitHub Actions already remembers is the only state. Both checks fail
// closed, and neither is a hard guarantee (see README, "Limits across runs").
import type { Clock } from './ci.js';
import { realClock } from './ci.js';
import { ConfigError, type Registry } from './config.js';
import { JsonApi, type Fetch } from './util/http.js';

export const SPEND_RECORD = /^tfl-spend-(\d+)-(\d+)-(\d+)$/;

export interface Admission {
  admitted: boolean;
  reason: string;
  /** The budget this run may have. */
  budgetUsd?: number;
}

export interface ActionsContext {
  apiUrl: string;
  token: string;
  repository: string;
  runId: number;
  attempt: number;
  /** The workflow file's name, for example `factory.yml`. */
  workflow: string;
}

export function actionsContext(env: NodeJS.ProcessEnv): ActionsContext {
  const workflow = /\.github\/workflows\/([A-Za-z0-9._-]+)@/.exec(env.GITHUB_WORKFLOW_REF ?? '')?.[1];
  const { FACTORY_ACTIONS_TOKEN: token, GITHUB_REPOSITORY: repository, GITHUB_RUN_ID: runId } = env;
  if (!token || !repository || !runId || !workflow) throw new ConfigError('a limit across runs is set, but this run cannot read the factory\'s own workflow runs (FACTORY_ACTIONS_TOKEN with actions: read)');
  return { apiUrl: env.GITHUB_API_URL ?? 'https://api.github.com', token, repository, runId: Number(runId), attempt: Number(env.GITHUB_RUN_ATTEMPT ?? 1), workflow };
}

interface WorkflowRun {
  id: number;
  run_attempt: number;
  conclusion: string | null;
  run_started_at: string;
  event: string;
}

// The factory's two ways in. A fork's pull request can add a trigger to its own copy of the workflow; its runs never count.
const FACTORY_EVENTS = new Set(['workflow_dispatch', 'repository_dispatch']);

const MAX_PAGES = 10;

export async function admit(limits: Registry['limits'], ctx: ActionsContext, o: { budgetUsd?: number; fetch?: Fetch; clock?: Clock; log?: (m: string) => void } = {}): Promise<Admission> {
  const { maxConcurrentRuns: cap, monthlyBudgetUsd: monthly, queueMinutes } = limits;
  const perRun = o.budgetUsd ?? limits.budgetUsd;
  if (monthly !== undefined && perRun === undefined) throw new ConfigError('limits.monthlyBudgetUsd needs limits.budgetUsd: a run with no budget of its own cannot be counted before it ends');
  const clock = o.clock ?? realClock;
  const api = new JsonApi('GitHub', `${ctx.apiUrl.replace(/\/$/, '')}/repos/${ctx.repository}/actions`, { accept: 'application/vnd.github+json', authorization: `Bearer ${ctx.token}`, 'user-agent': 'ticket-factory-lite' }, o.fetch);

  const runs = async (query: string): Promise<WorkflowRun[]> => {
    const out: WorkflowRun[] = [];
    for (let page = 1; page <= MAX_PAGES; page++) {
      const got = await api.request<{ total_count: number; workflow_runs: WorkflowRun[] }>('GET', `/workflows/${ctx.workflow}/runs?${query}&per_page=100&page=${page}`);
      // A filtered list stops at 1000 results. A partial count would admit what should be refused.
      if (got.total_count > MAX_PAGES * 100) throw new Error('too many workflow runs to count in full');
      out.push(...got.workflow_runs.filter((r) => FACTORY_EVENTS.has(r.event)));
      if (got.workflow_runs.length < 100) return out;
    }
    return out;
  };

  const me = await api.request<WorkflowRun>('GET', `/runs/${ctx.runId}`);
  const ahead = (r: WorkflowRun): boolean => r.id !== ctx.runId && (r.run_started_at < me.run_started_at || (r.run_started_at === me.run_started_at && r.id < ctx.runId));

  if (cap !== undefined) {
    const until = clock.now() + queueMinutes * 60_000;
    for (;;) {
      // First come, first served: only runs that started before this one count against it, so two can never block each other.
      const active = new Set([...(await runs('status=in_progress')), ...(await runs('status=queued'))].filter(ahead).map((r) => r.id));
      if (active.size < cap) break;
      if (clock.now() >= until) return { admitted: false, reason: `${active.size} earlier run(s) are still active and the cap is ${cap}. Nothing was run; start it again later.` };
      o.log?.(`waiting for a place: ${active.size} earlier run(s), cap ${cap}`);
      await clock.sleep(60_000);
    }
  }

  if (monthly === undefined) return { admitted: true, reason: 'within the cap', budgetUsd: perRun };

  const month = `${new Date(clock.now()).toISOString().slice(0, 7)}-01`;
  const since = limits.monthlySince && limits.monthlySince > month ? limits.monthlySince : month;
  const records = new Map<string, number>();
  for (let page = 1; ; page++) {
    if (page > 100) throw new Error('too many artifacts to read the month\'s spend in full');
    const got = await api.request<{ artifacts: { name: string; created_at: string; workflow_run?: { id: number; repository_id: number; head_repository_id: number } }[] }>('GET', `/artifacts?per_page=100&page=${page}`);
    for (const a of got.artifacts) {
      const m = SPEND_RECORD.exec(a.name);
      // A fork's pull request can upload an artifact of any name here. Only a run of this repository may record, and only
      // for itself.
      const from = a.workflow_run;
      if (m && from && from.id === Number(m[1]) && from.head_repository_id === from.repository_id && a.created_at.slice(0, 10) >= since) records.set(`${m[1]}-${m[2]}`, Number(m[3]) / 100);
    }
    if (got.artifacts.length < 100) break;
  }
  let spent = [...records.values()].reduce((a, b) => a + b, 0);
  let unrecorded = 0;
  for (const r of await runs(`created=${encodeURIComponent(`>=${since}`)}`)) {
    for (let attempt = 1; attempt <= r.run_attempt; attempt++) {
      if (records.has(`${r.id}-${attempt}`)) continue;
      const current = attempt === r.run_attempt;
      if (r.id === ctx.runId && current) continue;
      if (current && r.conclusion === 'skipped') continue;
      // A run that is still going, or died without a record, is counted at all it may spend. One that started after this
      // one counts this one instead.
      if (current && r.conclusion === null && !ahead(r)) continue;
      unrecorded++;
    }
  }
  spent += unrecorded * perRun!;
  const left = monthly - spent;
  const summary = `$${spent.toFixed(2)} of $${monthly.toFixed(2)} used since ${since}${unrecorded ? ` (${unrecorded} run(s) with no record counted at $${perRun!.toFixed(2)})` : ''}`;
  if (left < 0.5) return { admitted: false, reason: `The monthly limit is reached: ${summary}. Nothing was run.` };
  return { admitted: true, reason: summary, budgetUsd: Math.min(perRun!, left) };
}
