// The journey format, adapted from ticket-factory src/plan/schema.ts (MIT). A journey is data, not code. There is one
// application per run, so steps have no `target`; probe steps (a database) are not carried over.
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { z } from 'zod';

export const HttpStepSchema = z.object({
  /** Defaults to GET. Request bodies are JSON. */
  method: z.enum(['GET', 'POST', 'PUT', 'PATCH', 'DELETE']).optional(),
  path: z.string().startsWith('/'),
  /** Test credentials only. `{{name}}` is replaced by a value an earlier step saved. */
  headers: z.record(z.string(), z.string()).optional(),
  body: z.unknown().optional(),
  /** Saves values from the JSON response for later steps: a name mapped to a dotted path. */
  save: z.record(z.string().regex(/^[A-Za-z_][A-Za-z0-9_]*$/), z.string()).optional(),
  expect: z.object({
    status: z.number().int().optional(),
    bodyContains: z.array(z.string()).optional(),
    bodyNotContains: z.array(z.string()).optional(),
    /** Dotted path into the JSON body mapped to the exact expected value. */
    json: z.record(z.string(), z.unknown()).optional(),
    /** Dotted paths that must not be present in the JSON body. */
    jsonAbsent: z.array(z.string()).optional(),
    /** true: the response must be described by the OpenAPI document and match it. false: skip the contract check for this step. */
    openapi: z.boolean().optional(),
  }).strict(),
}).strict();

const by = { role: z.string().optional(), name: z.string().optional(), label: z.string().optional(), testId: z.string().optional(), text: z.string().optional(), css: z.string().optional() };
const oneWay = (l: { role?: string; name?: string; label?: string; testId?: string; text?: string; css?: string }): boolean =>
  [l.role, l.label, l.testId, l.text, l.css].filter((v) => v !== undefined).length === 1 && (l.name === undefined || l.role !== undefined);
const LocatorSchema = z.object(by).strict().refine(oneWay, 'a locator needs exactly one of role, label, testId, text, css');
const BrowserExpectSchema = z.object({ urlPath: z.string().startsWith('/').optional(), visible: z.array(z.string()).optional(), notVisible: z.array(z.string()).optional() }).strict();

export const BrowserStepSchema = z.union([
  z.object({ open: z.string().startsWith('/'), expect: BrowserExpectSchema.extend({ status: z.number().int().optional() }).strict().optional() }).strict(),
  z.object({ click: LocatorSchema, expect: BrowserExpectSchema.optional() }).strict(),
  z.object({ fill: z.object({ ...by, value: z.string(), press: z.string().optional() }).strict().refine(oneWay, 'a locator needs exactly one of role, label, testId, text, css'), expect: BrowserExpectSchema.optional() }).strict(),
]);

export const JourneySchema = z.object({ name: z.string().min(1), steps: z.array(z.union([HttpStepSchema, BrowserStepSchema])).min(1).max(30) }).strict();
export type Journey = z.infer<typeof JourneySchema>;

export interface JourneyResult {
  file: string;
  name: string;
  passed: boolean;
  failures: string[];
  /** True when the journey drove a real browser. */
  browser: boolean;
  /** True when the journey could not run. That is not a failed journey. */
  errored: boolean;
  /** Screenshots, video, trace and logs, relative to the captures folder. */
  evidence: string[];
  /** Console errors and failed requests seen during the journey. Reported, not judged. */
  observed: string[];
  /** HTTP responses that were validated against the OpenAPI document. */
  contractChecked: number;
}

export const journeyFiles = (dir: string | undefined): string[] => (dir && existsSync(dir) ? readdirSync(dir).filter((f) => f.endsWith('.json')).sort() : []);

/** Problems that stop a set of journey files from being used, by file. Checked before anything is started. */
export function journeyProblems(dir: string): string[] {
  const problems: string[] = [];
  for (const f of journeyFiles(dir)) {
    let raw: unknown;
    try {
      raw = JSON.parse(readFileSync(join(dir, f), 'utf8'));
    } catch {
      problems.push(`${f}: not valid JSON`);
      continue;
    }
    const parsed = JourneySchema.safeParse(raw);
    if (!parsed.success) {
      const first = parsed.error.issues[0];
      problems.push(`${f}: ${first ? `${first.path.join('.') || 'journey'}: ${first.message}` : 'invalid'}`);
      continue;
    }
    const asserts = parsed.data.steps.some((s) => s.expect !== undefined && Object.keys(s.expect).length > 0);
    if (!asserts) problems.push(`${f}: asserts nothing, so it can never fail`);
  }
  return problems;
}

/** The runner's one result line, or null when it produced none (the runner itself failed). */
export function parseJourneyOutput(stdout: string): JourneyResult[] | null {
  const line = stdout.split('\n').find((l) => l.startsWith('{"journeyResults"'));
  if (!line) return null;
  try {
    return (JSON.parse(line) as { journeyResults: JourneyResult[] }).journeyResults;
  } catch {
    return null;
  }
}
