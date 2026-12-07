import { readFileSync } from 'node:fs';
import { ConfigError, type Task } from '../config.js';
import { slug } from '../git.js';

const HEADING = /^\s{0,3}(#{1,6})\s+(.*?)\s*#*\s*$/;
const ITEM = /^\s*(?:[-*+]|\d+[.)]|\[[ xX]\])\s+(?:\[[ xX]\]\s+)?(.*\S)\s*$/;

/**
 * The acceptance criteria in a piece of text: the list items under a heading (or a bold or plain line ending in a colon)
 * that says "Acceptance criteria". Empty when the text has no such section.
 */
export function extractCriteria(text: string): string[] {
  const lines = text.split('\n');
  const isTitle = (l: string): boolean => /^\W*acceptance\s+criteria\W*$/i.test(l.replace(HEADING, '$2'));
  const start = lines.findIndex(isTitle);
  if (start < 0) return [];
  const out: string[] = [];
  for (const line of lines.slice(start + 1)) {
    if (HEADING.test(line)) break;
    const m = ITEM.exec(line);
    if (m) out.push(m[1]!);
    else if (line.trim() && out.length > 0 && /^\s+\S/.test(line)) out[out.length - 1] += ` ${line.trim()}`;
    else if (line.trim() && out.length > 0) break;
  }
  return out;
}

/** A task typed on the command line or written as a Markdown file. */
export function manualTask(input: { text?: string; specFile?: string }): Task {
  let body: string;
  if (input.specFile !== undefined) {
    try {
      body = readFileSync(input.specFile, 'utf8');
    } catch {
      throw new ConfigError(`cannot read the spec file ${input.specFile}`);
    }
  } else body = input.text ?? '';
  body = body.trim();
  if (!body) throw new ConfigError('the task is empty: pass --task "..." or --spec <file.md>');
  const lines = body.split('\n');
  const heading = lines.map((l) => HEADING.exec(l)).find(Boolean);
  const title = (heading?.[2] ?? lines.find((l) => l.trim()) ?? '').trim().slice(0, 120);
  return { id: `manual-${slug(title, 40)}`, source: 'manual', title, description: body, acceptanceCriteria: extractCriteria(body), comments: [], fields: {} };
}
