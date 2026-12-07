// The diagram in a pull request: a Mermaid flowchart of the parts the change touches and how they connect.
// The reviewing agent draws it from the diff. That is model output on its way to a place people read, so only a small,
// inert subset of Mermaid gets through; when there is none, the factory draws a plain one from the list of changed files.
import { redactEmails } from './util/pii.js';
import { scrub } from './util/scrub.js';

const MAX_LINES = 40;
const MAX_CHARS = 3000;
/** Stroke only, no fill, so the marks read the same in light and dark themes. */
export const DIAGRAM_CLASSES = ['classDef changed stroke:#d97706,stroke-width:3px;', 'classDef added stroke:#16a34a,stroke-width:3px,stroke-dasharray:6 3;'];

/**
 * The agent's diagram, cleaned, or null when it cannot be used. Refused outright: anything that is not a flowchart, a code
 * fence, HTML, a link, a click handler or an init directive. Styling lines are dropped, because the factory adds its own.
 */
export function safeDiagram(raw: unknown): string | null {
  if (typeof raw !== 'string') return null;
  // A model sometimes writes the line breaks as the two characters backslash and n. With no real line break, read them as breaks.
  const unescaped = raw.includes('\n') ? raw : raw.replace(/\\n/g, '\n');
  const text = unescaped.replace(/\r/g, '').replace(/^\s*```(?:mermaid)?\s*\n?/, '').replace(/\n?```\s*$/, '').trim();
  if (!text || text.length > MAX_CHARS) return null;
  const lines = text.split('\n');
  if (lines.length > MAX_LINES || !/^(flowchart|graph)\s+(LR|RL|TD|TB|BT)\s*$/.test(lines[0]!.trim())) return null;
  if (/```|<\s*\/?[a-zA-Z!]|https?:|javascript:|%%\{|\bclick\b|\bhref\b|\bcallback\b/i.test(text)) return null;
  const kept = lines.filter((l) => !/^\s*(classDef|style|linkStyle|%%)/.test(l));
  if (kept.length < 2) return null;
  return scrub(redactEmails(kept.join('\n')));
}

const label = (s: string): string => s.replace(/["`<>\[\]{}|]/g, "'").slice(0, 80);

/** A plain picture of what changed, grouped by folder. Used when the reviewer drew nothing usable. */
export function filesDiagram(files: { status: string; path: string }[]): string {
  const groups = new Map<string, { status: string; name: string }[]>();
  for (const f of files.slice(0, 24)) {
    const cut = f.path.lastIndexOf('/');
    const dir = cut < 0 ? '(repository root)' : f.path.slice(0, cut);
    groups.set(dir, [...(groups.get(dir) ?? []), { status: f.status, name: f.path.slice(cut + 1) }]);
  }
  const out = ['flowchart LR'];
  let n = 0;
  [...groups.entries()].forEach(([dir, items], g) => {
    out.push(`  subgraph g${g}["${label(dir)}"]`);
    for (const item of items) out.push(`    f${n++}["${label(item.name)}"]:::${item.status === 'A' ? 'added' : 'changed'}`);
    out.push('  end');
  });
  if (files.length > 24) out.push(`  more["and ${files.length - 24} more file(s)"]`);
  return out.join('\n');
}

/** Files that make up what a user sees. A change that touches one is treated as a UI change. */
const UI_FILE = /\.(tsx|jsx|vue|svelte|astro|css|scss|sass|less|html|htm|hbs|ejs|erb|njk)$|(^|\/)(components|pages|views|templates|layouts|styles|public)\//i;
export const touchesUi = (files: { path: string }[]): boolean => files.some((f) => UI_FILE.test(f.path) && !/\.(test|spec|stories)\./.test(f.path));
