import { describe, expect, it } from 'vitest';
import type { Clock } from '../src/ci.js';
import type { Registry } from '../src/config.js';
import { actionsContext, admit, type ActionsContext } from '../src/limits.js';
import { fakeFetch } from './helpers.js';

const CTX: ActionsContext = { apiUrl: 'https://api.invalid', token: 't', repository: 'a/f', runId: 10, attempt: 1, workflow: 'factory.yml' };
const limits = (o: Partial<Registry['limits']>): Registry['limits'] => ({ repairAttempts: 3, timeoutMinutes: 90, baseline: true, queueMinutes: 2, ...o });
const run = (id: number, conclusion: string | null = null, run_attempt = 1) => ({ id, conclusion, run_attempt, event: 'workflow_dispatch', run_started_at: `2026-12-05T00:00:${String(id).padStart(2, '0')}Z` });
const own = (id: number) => ({ id, repository_id: 1, head_repository_id: 1 });
const clock = (): Clock => {
  let t = Date.parse('2026-12-26T00:00:00Z');
  return { now: () => t, sleep: async (ms) => void (t += ms) };
};

function api(o: { active?: ReturnType<typeof run>[]; month?: ReturnType<typeof run>[]; artifacts?: (string | { name: string; workflow_run: object })[] }) {
  const page = (workflow_runs: unknown[]) => ({ body: { total_count: workflow_runs.length, workflow_runs } });
  return fakeFetch({
    'GET /repos/a/f/actions/runs/10': { body: run(10) },
    'GET /repos/a/f/actions/workflows/factory.yml/runs?status=in_progress': page(o.active ?? []),
    'GET /repos/a/f/actions/workflows/factory.yml/runs?status=queued': page([]),
    'GET /repos/a/f/actions/workflows/factory.yml/runs?created=': page(o.month ?? []),
    'GET /repos/a/f/actions/artifacts': { body: { artifacts: (o.artifacts ?? []).map((a) => ({ created_at: '2026-12-05T00:00:00Z', ...(typeof a === 'string' ? { name: a, workflow_run: own(Number(a.split('-')[2])) } : a) })) } },
  }).fetch;
}

describe('limits across runs', () => {
  it('caps the runs at once, counting only those that started earlier', async () => {
    const ask = (active: ReturnType<typeof run>[]) => admit(limits({ maxConcurrentRuns: 2 }), CTX, { fetch: api({ active }), clock: clock() });
    expect((await ask([run(8), run(10), run(11), run(12)])).admitted).toBe(true);
    expect(await ask([run(8), run(9)])).toMatchObject({ admitted: false });
  });

  it('adds up the month from the records, and counts a run without one at its whole budget', async () => {
    const ask = (monthlyBudgetUsd: number) => admit(limits({ budgetUsd: 10, monthlyBudgetUsd }), CTX, {
      // 7 recorded; 8 died without a record; 9 is still running; 10 is this run; 11 started later; 12 never ran.
      fetch: api({ month: [run(7, 'success'), run(8, 'failure'), run(9), run(10), run(11), run(12, 'skipped')], artifacts: ['tfl-spend-7-1-250', 'factory-SPEND-1-99'] }),
      clock: clock(),
    });
    expect(await ask(100)).toMatchObject({ admitted: true, budgetUsd: 10, reason: expect.stringContaining('$22.50 of $100.00') });
    expect(await ask(25)).toMatchObject({ admitted: true, budgetUsd: 2.5 });
    expect((await ask(22)).admitted).toBe(false);
  });

  it('ignores what a fork can put there: its records, another run\'s name, and its runs', async () => {
    const forged = [
      { name: 'tfl-spend-8-1-0', workflow_run: { id: 99, repository_id: 1, head_repository_id: 2 } },
      { name: 'tfl-spend-99-1-999999', workflow_run: { id: 99, repository_id: 1, head_repository_id: 2 } },
      { name: 'tfl-spend-8-1-0', workflow_run: own(98) },
    ];
    const fork = { ...run(5, 'success'), event: 'pull_request' };
    const got = await admit(limits({ budgetUsd: 10, monthlyBudgetUsd: 100, maxConcurrentRuns: 1 }), CTX, { fetch: api({ active: [fork], month: [fork, run(8, 'failure')], artifacts: forged }), clock: clock() });
    expect(got).toMatchObject({ admitted: true, reason: expect.stringContaining('$10.00 of $100.00') });
  });

  it('fails closed: no per-run budget, no access, or no answer', async () => {
    await expect(admit(limits({ monthlyBudgetUsd: 5 }), CTX, { fetch: api({}) })).rejects.toThrow(/needs limits.budgetUsd/);
    expect(() => actionsContext({})).toThrow(/FACTORY_ACTIONS_TOKEN/);
    await expect(admit(limits({ maxConcurrentRuns: 1 }), CTX, { fetch: fakeFetch({}).fetch })).rejects.toThrow(/404/);
  });
});
