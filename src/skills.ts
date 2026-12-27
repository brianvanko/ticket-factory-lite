// Centrally maintained skills, delivered to the coder as sanitised copies. Adapted from ticket-factory src/agents/skills.ts
// (MIT). Claude Code gives a local skill real powers (an `allowed-tools` grant, hooks, a model override, and `!` commands
// that run when the skill loads), so a skill with such a command is refused and the copy keeps only name and description.
import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { PACKAGE_ROOT } from './util/assets.js';

/** `!` followed by a backtick command, or a fenced block opened with three backticks and `!`. */
export const INJECTION = /(^|[\s(>])!`[^`\n]+`|^\s*```!/m;

export function sanitizeSkill(text: string, name: string): { ok: true; text: string } | { ok: false; reason: string } {
  const m = /^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/.exec(text);
  if (!m) return { ok: false, reason: 'SKILL.md does not open with a frontmatter block' };
  const body = m[2]!;
  if (INJECTION.test(body)) return { ok: false, reason: 'the skill contains a command that would run when it loads' };
  const field = (key: string): string | undefined => new RegExp(`^${key}:\\s*(.+(?:\\n[ \\t]+.+)*)$`, 'm').exec(m[1]!)?.[1]?.replace(/\n\s+/g, ' ').trim();
  const description = field('description');
  if (!field('name') || !description) return { ok: false, reason: 'the frontmatter needs a name and a description' };
  return { ok: true, text: `---\nname: ${name}\ndescription: ${JSON.stringify(description.replace(/^["']|["']$/g, ''))}\n---\n${body}` };
}

/** Where a skill lives in the factory repository: `skills/<name>/` or `skills/vendor/<source>/<name>/`. */
export function findSkill(root: string, name: string): string | null {
  if (!/^[a-z0-9][a-z0-9-]*$/.test(name)) return null;
  return skillIn(root, name) ?? skillIn(PACKAGE_ROOT, name);
}

function skillIn(root: string, name: string): string | null {
  const own = join(root, 'skills', name, 'SKILL.md');
  if (existsSync(own)) return own;
  const vendor = join(root, 'skills', 'vendor');
  for (const source of existsSync(vendor) ? readdirSync(vendor) : []) {
    const file = join(vendor, source, name, 'SKILL.md');
    if (existsSync(file)) return file;
  }
  return null;
}

/**
 * Writes the chosen skills where Claude Code looks for project skills. Returns the paths it created, relative to the
 * workspace, so they are left out of the captured change. A skill the repository already has by that name is left alone.
 */
export function installSkills(root: string, names: string[], workspace: string): { installed: string[]; excluded: string[]; problems: string[] } {
  const installed: string[] = [];
  const excluded: string[] = [];
  const problems: string[] = [];
  for (const name of names) {
    const file = findSkill(root, name);
    if (!file) {
      problems.push(`skill "${name}" was not found under skills/`);
      continue;
    }
    const clean = sanitizeSkill(readFileSync(file, 'utf8'), name);
    if (!clean.ok) {
      problems.push(`skill "${name}" was refused: ${clean.reason}`);
      continue;
    }
    const rel = join('.claude', 'skills', name);
    if (existsSync(join(workspace, rel))) continue;
    mkdirSync(join(workspace, rel), { recursive: true });
    writeFileSync(join(workspace, rel, 'SKILL.md'), clean.text);
    installed.push(name);
    excluded.push(rel);
  }
  return { installed, excluded, problems };
}
