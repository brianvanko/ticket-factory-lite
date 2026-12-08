// Jira Cloud as a task source and a place to report to (REST API v3). Adapted from ticket-factory src/intake/jira.ts (MIT).
// The engine never imports this file: it turns an issue into the common Task and that is all the engine sees.
import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { ConfigError, type Registry, type Task } from '../config.js';
import { HttpError, JsonApi, type Fetch } from '../util/http.js';
import { redactEmails } from '../util/pii.js';
import { scrub } from '../util/scrub.js';
import { extractCriteria } from './manual.js';

export const JIRA_KEY = /^[A-Z][A-Z0-9_]{0,30}-\d{1,9}$/;

/** A node of Atlassian Document Format, the rich-text JSON Jira Cloud uses. */
interface Adf {
  type?: string;
  text?: string;
  content?: Adf[];
  marks?: { type?: string; attrs?: Record<string, unknown> }[];
  attrs?: Record<string, unknown>;
}

const cardUrl = (n: Adf): string => ((n.type === 'inlineCard' || n.type === 'blockCard' || n.type === 'embedCard') && typeof n.attrs?.url === 'string' ? n.attrs.url : '');
const linkHref = (n: Adf): string => {
  const m = (n.marks ?? []).find((x) => x.type === 'link');
  return typeof m?.attrs?.href === 'string' ? m.attrs.href : '';
};

/**
 * Flattens Atlassian Document Format to Markdown-like text. Headings, list items, task items, code blocks, table rows,
 * mentions, emoji, links and smart links all keep their meaning, so a list of acceptance criteria is still a list.
 */
export function adfToText(node: Adf | string | null | undefined): string {
  if (!node) return '';
  if (typeof node === 'string') return node;
  const inline = (n: Adf): string => {
    if (n.type === 'text') {
      const text = n.text ?? '';
      const href = linkHref(n);
      return href && href !== text.trim() ? `${text} (${href})` : text;
    }
    if (n.type === 'hardBreak') return '\n';
    if (n.type === 'mention') return String(n.attrs?.text ?? '@user');
    if (n.type === 'emoji') return String(n.attrs?.text ?? n.attrs?.shortName ?? '');
    if (n.type === 'status' || n.type === 'date') return String(n.attrs?.text ?? n.attrs?.timestamp ?? '');
    const card = cardUrl(n);
    if (card) return card;
    return (n.content ?? []).map(inline).join('');
  };
  const block = (n: Adf, depth: number, marker: string): string => {
    const kids = n.content ?? [];
    switch (n.type) {
      case 'paragraph': return `${inline(n)}\n`;
      case 'heading': return `${'#'.repeat(Number(n.attrs?.level ?? 2))} ${inline(n)}\n`;
      case 'bulletList': return kids.map((k) => block(k, depth, '-')).join('');
      case 'orderedList': return kids.map((k, i) => block(k, depth, `${i + Number(n.attrs?.order ?? 1)}.`)).join('');
      case 'taskList': return kids.map((k) => block(k, depth, '-')).join('');
      case 'listItem':
      case 'taskItem': {
        const text = kids.length > 0 && kids.every((k) => k.type === 'text' || !k.content || k.type === 'paragraph' || k.type?.endsWith('List'))
          ? kids.map((k) => (k.type?.endsWith('List') ? `\n${block(k, depth + 1, '-')}` : k.type === 'paragraph' ? inline(k) : inline(k))).join('')
          : kids.map((k) => block(k, depth + 1, '-')).join('');
        return `${'  '.repeat(depth)}${marker} ${text.replace(/\n+$/, '')}\n`;
      }
      case 'codeBlock': return `\`\`\`\n${inline(n)}\n\`\`\`\n`;
      case 'blockquote': return kids.map((k) => `> ${block(k, depth, marker)}`).join('');
      case 'rule': return '---\n';
      case 'tableRow': return `| ${kids.map((c) => (c.content ?? []).map((k) => block(k, depth, marker).trim()).join(' ')).join(' | ')} |\n`;
      case 'blockCard':
      case 'embedCard': return `${cardUrl(n)}\n`;
      case 'mediaSingle':
      case 'mediaGroup':
      case 'media': return '';
      default: return kids.length ? kids.map((k) => block(k, depth, marker)).join(n.type === 'doc' ? '\n' : '') : inline(n);
    }
  };
  return block(node, 0, '-').replace(/\n{3,}/g, '\n\n').trim();
}

/** Plain text to Atlassian Document Format: one paragraph per line. */
export function textToAdf(text: string): Adf & { version: number } {
  return { type: 'doc', version: 1, content: text.split('\n').map((line) => ({ type: 'paragraph', content: line ? [{ type: 'text', text: line }] : [] })) };
}

/** A custom field of any common Jira shape as text: a string, a number, rich text, an option, a user, or a list of those. */
export function fieldText(value: unknown): string {
  if (value === null || value === undefined) return '';
  if (typeof value === 'string') return value.trim();
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  if (Array.isArray(value)) return value.map(fieldText).filter(Boolean).join(', ');
  const v = value as Record<string, unknown>;
  if (v.type === 'doc') return adfToText(v as Adf);
  for (const key of ['value', 'name', 'displayName', 'key']) if (typeof v[key] === 'string') return (v[key] as string).trim();
  return '';
}

interface RawComment {
  body?: Adf | string;
  created?: string;
  author?: { displayName?: string; accountId?: string };
}
export interface RawIssue {
  key: string;
  fields: Record<string, unknown> & { summary?: string; description?: Adf | string | null; project?: { key?: string }; comment?: { comments?: RawComment[]; total?: number } };
}

export class JiraError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'JiraError';
  }
}

type JiraConfig = Registry['jira'];

/** The fields the factory asks Jira for: the standard ones plus whatever the registry configures. */
export function issueFields(cfg: JiraConfig): string[] {
  return [...new Set(['summary', 'description', 'issuetype', 'labels', 'project', 'comment', ...(cfg.repositoryField ? [cfg.repositoryField] : []), ...(cfg.acceptanceCriteriaField ? [cfg.acceptanceCriteriaField] : []), ...Object.keys(cfg.customFields)])];
}

/** A Jira issue as the common task. Pure: the same raw issue always gives the same task. */
export function normalizeIssue(raw: RawIssue, cfg: JiraConfig, baseUrl?: string): Task {
  if (!raw || typeof raw.key !== 'string' || !JIRA_KEY.test(raw.key) || typeof raw.fields !== 'object' || raw.fields === null) throw new JiraError('the Jira response is not an issue');
  const f = raw.fields;
  const title = (f.summary ?? '').trim();
  const description = adfToText(f.description) || title;
  const criteriaField = cfg.acceptanceCriteriaField ? fieldText(f[cfg.acceptanceCriteriaField]) : '';
  const fromField = criteriaField ? (extractCriteria(`Acceptance criteria\n${criteriaField}`).length ? extractCriteria(`Acceptance criteria\n${criteriaField}`) : criteriaField.split('\n').map((l) => l.trim()).filter(Boolean)) : [];
  const fields: Record<string, string> = {};
  for (const [id, name] of Object.entries(cfg.customFields)) {
    const text = fieldText(f[id]);
    if (text) fields[name] = text;
  }
  const comments = (cfg.maxComments === 0 ? [] : (f.comment?.comments ?? []).slice(-cfg.maxComments))
    .map((c) => ({ author: c.author?.displayName ?? 'unknown', created: c.created ?? '', text: adfToText(c.body) }))
    .filter((c) => c.text && !c.text.includes('[factory:'));
  const hint = cfg.repositoryField ? fieldText(f[cfg.repositoryField]) : '';
  const prefix = cfg.repositoryLabelPrefix;
  const labelHints = prefix ? (Array.isArray(f.labels) ? f.labels : []).filter((l): l is string => typeof l === 'string' && l.startsWith(prefix) && l.length > prefix.length).map((l) => l.slice(prefix.length)) : [];
  return {
    id: raw.key,
    source: 'jira',
    title,
    description,
    acceptanceCriteria: fromField.length ? fromField : extractCriteria(description),
    comments,
    fields,
    projectKey: f.project?.key ?? raw.key.split('-')[0],
    ...(hint ? { repositoryHint: hint } : {}),
    ...(labelHints.length ? { labelHints } : {}),
    ...(baseUrl ? { url: `${baseUrl.replace(/\/$/, '')}/browse/${raw.key}` } : {}),
  };
}

export interface JiraOptions {
  baseUrl: string;
  email: string;
  token: string;
  fetch?: Fetch;
  retryDelayMs?: number;
}

export class JiraClient {
  private readonly api: JsonApi;
  readonly baseUrl: string;

  constructor(opts: JiraOptions) {
    this.baseUrl = opts.baseUrl.replace(/\/$/, '');
    this.api = new JsonApi('Jira', this.baseUrl, { authorization: `Basic ${Buffer.from(`${opts.email}:${opts.token}`).toString('base64')}` }, opts.fetch, opts.retryDelayMs);
  }

  private explain(err: unknown, key: string): never {
    if (err instanceof HttpError) {
      if (err.status === 401) throw new JiraError(`Jira rejected the credentials (401). Check JIRA_EMAIL and JIRA_API_TOKEN.`);
      if (err.status === 403) throw new JiraError(`the Jira account may not read ${key} (403)`);
      if (err.status === 404) throw new JiraError(`Jira issue ${key} was not found, or the account cannot see it (404)`);
      throw new JiraError(`Jira could not be read for ${key}: ${scrub(err.message).slice(0, 300)}`);
    }
    throw err;
  }

  /** The authoritative issue, read from Jira itself. Whatever started the run only named the key. */
  async issue(key: string, cfg: JiraConfig): Promise<RawIssue> {
    if (!JIRA_KEY.test(key)) throw new JiraError(`"${key}" is not a Jira issue key`);
    let raw: RawIssue;
    try {
      raw = await this.api.request<RawIssue>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}?fields=${issueFields(cfg).map(encodeURIComponent).join(',')}`);
      const c = raw.fields.comment;
      // The issue carries the first page of comments. The factory wants the latest ones.
      if (c && cfg.maxComments > 0 && (c.total ?? 0) > (c.comments?.length ?? 0)) {
        const startAt = Math.max(0, (c.total ?? 0) - cfg.maxComments);
        const page = await this.api.request<{ comments: RawComment[] }>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/comment?startAt=${startAt}&maxResults=${cfg.maxComments}`);
        c.comments = page.comments;
      }
    } catch (err) {
      // Jira Cloud answers 404, not 401, for an issue when the credentials are wrong: it treats the caller as anonymous.
      // So before saying "not found", ask who we are. Only a real answer there means the credentials are good.
      if (err instanceof HttpError && err.status === 404 && !(await this.authenticated())) {
        throw new JiraError('Jira rejected the credentials (it answered as if nobody were signed in). Check JIRA_EMAIL and JIRA_API_TOKEN.');
      }
      this.explain(err, key);
    }
    if (raw.key !== key) throw new JiraError(`Jira returned ${raw.key} for ${key}; the issue was probably moved`);
    return raw;
  }

  private async authenticated(): Promise<boolean> {
    try {
      const me = await this.api.request<{ accountId?: string }>('GET', '/rest/api/3/myself');
      return Boolean(me?.accountId);
    } catch (err) {
      // Only a clear "no" counts. If Jira cannot be asked at all, the original error stands.
      return !(err instanceof HttpError && (err.status === 401 || err.status === 403));
    }
  }

  /** The marker is the last line, so a person (or a later run) can tell the factory's comments apart. */
  async comment(key: string, marker: string, body: string): Promise<void> {
    await this.api.request('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/comment`, { body: textToAdf(`${scrub(redactEmails(body))}\n\n[factory:${marker}]`) }, { retry: 'safe-only' });
  }

  /** Moves the issue with the transition of this name. Names are looked up on the issue; no id or status is built in. */
  async transition(key: string, name: string): Promise<{ done: boolean; available: string[] }> {
    const list = await this.api.request<{ transitions: { id: string; name: string }[] }>('GET', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`);
    const hit = list.transitions.find((t) => t.name.toLowerCase() === name.toLowerCase());
    const available = list.transitions.map((t) => t.name);
    if (!hit) return { done: false, available };
    await this.api.request('POST', `/rest/api/3/issue/${encodeURIComponent(key)}/transitions`, { transition: { id: hit.id } }, { retry: 'safe-only' });
    return { done: true, available };
  }
}

/** A raw issue from a file, for local development and tests: a JSON file, or a folder holding `<KEY>.json`. */
export function mockIssue(path: string, key: string): RawIssue {
  const file = existsSync(path) && statSync(path).isDirectory() ? join(path, `${key}.json`) : path;
  if (!existsSync(file)) throw new JiraError(`no mocked Jira issue at ${file}`);
  let raw: RawIssue;
  try {
    raw = JSON.parse(readFileSync(file, 'utf8')) as RawIssue;
  } catch {
    throw new JiraError(`${file} is not valid JSON`);
  }
  if (raw.key !== key) throw new JiraError(`${file} holds ${raw.key}, not ${key}`);
  return raw;
}

export function jiraClientFromEnv(cfg: JiraConfig, env: NodeJS.ProcessEnv = process.env, fetchImpl?: Fetch): JiraClient {
  const baseUrl = env.JIRA_BASE_URL ?? cfg.baseUrl;
  if (!baseUrl) throw new ConfigError('Jira is not configured: set jira.baseUrl in the registry or JIRA_BASE_URL');
  if (!env.JIRA_EMAIL || !env.JIRA_API_TOKEN) throw new ConfigError('Jira credentials are missing: set JIRA_EMAIL and JIRA_API_TOKEN (or use --jira-mock for local work)');
  return new JiraClient({ baseUrl, email: env.JIRA_EMAIL, token: env.JIRA_API_TOKEN, fetch: fetchImpl });
}

/** Where the engine reports to. The engine knows this interface and nothing about Jira. */
export interface Reporter {
  started(text: string): Promise<void>;
  finished(ok: boolean, text: string): Promise<void>;
}

export function jiraReporter(client: JiraClient, key: string, runId: string, cfg: JiraConfig, warn: (m: string) => void): Reporter {
  const move = async (name: string | undefined): Promise<void> => {
    if (!name) return;
    const r = await client.transition(key, name);
    if (!r.done) warn(`Jira: ${key} has no transition named "${name}" from its current status (available: ${r.available.join(', ') || 'none'}); the status was left as it is`);
  };
  // Reporting never fails a run: the work is done, or not, whatever Jira says.
  const safe = async (what: string, fn: () => Promise<void>): Promise<void> => {
    try {
      await fn();
    } catch (err) {
      warn(`Jira: could not ${what}: ${scrub(err instanceof Error ? err.message : String(err)).slice(0, 200)}`);
    }
  };
  return {
    started: async (text) => {
      await safe('post the start comment', () => client.comment(key, `${runId}:started`, text));
      await safe('move the issue', () => move(cfg.report.transitions.started));
    },
    finished: async (ok, text) => {
      await safe('post the result comment', () => client.comment(key, `${runId}:${ok ? 'succeeded' : 'failed'}`, text));
      await safe('move the issue', () => move(ok ? cfg.report.transitions.succeeded : cfg.report.transitions.failed));
    },
  };
}
