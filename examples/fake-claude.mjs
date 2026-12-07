#!/usr/bin/env node
// A scripted stand-in for the Claude Code CLI, for the demo and the tests. It speaks the same stream-json protocol and makes
// no model call. Coder runs copy `<scenario>/round-<n>/` over the working directory; reviewer runs (those given a JSON
// schema) answer from `<scenario>/review-<n>.json`, or approve citing the first passing check. The planner answers from
// `<scenario>/plan.json`, and the acceptance author copies `<scenario>/author/` into its own copy of the repository.
//
//   fake-claude.mjs --scenario <dir> [the flags the factory passes to claude]
import { cpSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

const args = process.argv.slice(2);
const flag = (name) => (args.includes(name) ? args[args.indexOf(name) + 1] : undefined);
const scenario = flag('--scenario');
const prompt = readFileSync(0, 'utf8');
const emit = (o) => console.log(JSON.stringify(o));
const result = (extra) => emit({ type: 'result', subtype: 'success', is_error: false, num_turns: 3, duration_ms: 1200, total_cost_usd: 0.01, usage: { input_tokens: 10, output_tokens: 10 }, permission_denials: [], ...extra });

emit({ type: 'system', subtype: 'init', model: flag('--model'), cwd: process.cwd(), permissionMode: flag('--permission-mode') });
// Each call is counted in a file beside the scenario, so the fake knows which review this is.
const counter = join(scenario ?? '.', '.calls.json');
const calls = existsSync(counter) ? JSON.parse(readFileSync(counter, 'utf8')) : { review: 0 };

if (prompt.startsWith('# Role: planner')) {
  // The planning step: a scripted plan, or a small default one.
  const scripted = scenario && existsSync(join(scenario, 'plan.json')) ? JSON.parse(readFileSync(join(scenario, 'plan.json'), 'utf8')) : null;
  const plan = scripted ?? { summary: 'Scripted plan: make the change the task describes and cover it with tests.', files: [], steps: ['Find the code the task names', 'Write a failing test', 'Make the change', 'Run the checks'], doneMeans: [...prompt.matchAll(/^\d+\. (.+)$/gm)].slice(0, 8).map((m) => m[1]), risks: [] };
  result({ result: JSON.stringify(plan), structured_output: plan });
} else if (prompt.includes('# Role: acceptance author')) {
  // The acceptance author: copies `<scenario>/author/` into its own copy of the repository.
  const from = scenario ? join(scenario, 'author') : '';
  if (from && existsSync(from)) cpSync(from, process.cwd(), { recursive: true });
  result({ result: from && existsSync(from) ? 'Scripted acceptance checks written.' : 'Nothing scripted for the acceptance author.' });
} else if (flag('--json-schema')) {
  const n = calls.review++;
  writeFileSync(counter, JSON.stringify(calls));
  const scripted = scenario && existsSync(join(scenario, `review-${n}.json`)) ? JSON.parse(readFileSync(join(scenario, `review-${n}.json`), 'utf8')) : null;
  const passed = [...prompt.matchAll(/^\| (\S+:\d+) \|.*\| passed \|/gm)].map((m) => m[1]);
  const review = scripted ?? {
    verdict: 'approve',
    summary: 'The change does what the task asks and the checks that ran cover it.',
    reliedOn: passed.slice(-1),
    findings: [],
    criteria: [...prompt.matchAll(/^\d+\. (.+)$/gm)].slice(0, 8).map((m) => ({ criterion: m[1], verdict: 'met', evidence: passed.slice(-1)[0] ?? '' })),
    diagram: 'flowchart LR\n  page[Checkout page] --> route[POST /checkout]\n  route --> validate[validateCheckout]:::changed\n  validate -->|ok| total[total]\n  validate -->|refused| errors[400 with errors]\n  tests[validation tests]:::added --> validate',
  };
  emit({ type: 'assistant', message: { id: 'msg_review', content: [{ type: 'text', text: 'Reviewing the diff.' }], usage: { input_tokens: 10, output_tokens: 10 } } });
  result({ result: JSON.stringify(review), structured_output: review });
} else {
  const round = Number(/## Repair attempt (\d+)/.exec(prompt)?.[1] ?? 0);
  const from = scenario ? join(scenario, `round-${round}`) : '';
  if (from && existsSync(from)) cpSync(from, process.cwd(), { recursive: true });
  emit({ type: 'assistant', message: { id: `msg_${round}`, content: [{ type: 'text', text: `Working on round ${round}.` }], usage: { input_tokens: 10, output_tokens: 10 } } });
  result({ result: from && existsSync(from) ? `Scripted change for round ${round}: copied ${from.split('/').slice(-2).join('/')} over the working tree. Ran npm test; it passed.` : `Nothing scripted for round ${round}; no files were changed.` });
}
