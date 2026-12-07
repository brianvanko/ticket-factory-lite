// API verification. HTTP steps of a journey (status, body, JSON fields, saved values for authenticated calls with test
// credentials) run in journey-runner.mjs, and every response to a path the OpenAPI document describes is validated against
// it. This file is the typed door to that validator and the summary of what was checked.
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { JourneyResult } from './journeys.js';
// @ts-expect-error plain JavaScript module shared with the container runner
import { findOperation as findOperationJs, validateResponse as validateResponseJs } from './openapi.mjs';

export interface ContractVerdict {
  /** False when the document says nothing about this request. That is neither a pass nor a failure. */
  checked: boolean;
  errors: string[];
}

export const validateResponse = validateResponseJs as (spec: unknown, method: string, path: string, status: number, bodyText: string) => ContractVerdict;
export const findOperation = findOperationJs as (spec: unknown, method: string, path: string) => { template: string } | null;

export function loadOpenapi(file: string): unknown {
  const text = readFileSync(file, 'utf8');
  return /\.ya?ml$/.test(file) ? parse(text) : JSON.parse(text);
}

/** What the API part of a journey set proved, for the report. */
export function apiSummary(results: JourneyResult[]): { httpJourneys: number; browserJourneys: number; contractChecked: number } {
  return {
    httpJourneys: results.filter((r) => !r.browser).length,
    browserJourneys: results.filter((r) => r.browser).length,
    contractChecked: results.reduce((n, r) => n + (r.contractChecked ?? 0), 0),
  };
}
