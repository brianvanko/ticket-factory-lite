import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { adfToText, fieldText, JiraClient, JiraError, jiraReporter, mockIssue, normalizeIssue, type RawIssue } from '../src/sources/jira.js';
import { extractCriteria, manualTask } from '../src/sources/manual.js';
import { cleanupTemps, fakeFetch, REPO_ROOT, tempDir } from './helpers.js';

afterEach(cleanupTemps);
const cfg = { repositoryField: 'customfield_10050', acceptanceCriteriaField: 'customfield_10040', customFields: { customfield_10060: 'Environment' }, repositoryLabelPrefix: 'factory-', maxComments: 2, report: { enabled: false, transitions: {} } };
const p = (text: string): object => ({ type: 'paragraph', content: [{ type: 'text', text }] });

describe('manual task intake', () => {
  it('turns a typed task into the common model', () => {
    const t = manualTask({ text: 'Implement checkout validation' });
    expect(t).toMatchObject({ id: 'manual-implement-checkout-validation', source: 'manual', title: 'Implement checkout validation', acceptanceCriteria: [] });
  });

  it('reads a Markdown specification: title from the heading, criteria from their section', () => {
    const file = join(tempDir(), 'task.md');
    writeFileSync(file, '# Add CSV export\n\nUsers need it.\n\n## Acceptance criteria\n\n- [ ] A button labelled Export\n1. The file has a header row\n   that names every column\n\n## Notes\n- not a criterion\n');
    const t = manualTask({ specFile: file });
    expect(t.title).toBe('Add CSV export');
    expect(t.acceptanceCriteria).toEqual(['A button labelled Export', 'The file has a header row that names every column']);
    expect(t.description).toContain('Users need it.');
  });

  it('refuses an empty task and a missing file', () => {
    expect(() => manualTask({ text: '   ' })).toThrow(/empty/);
    expect(() => manualTask({ specFile: '/nonexistent/task.md' })).toThrow(/cannot read/);
  });

  it('makes a task id that is safe in a branch name whatever the title holds', () => {
    expect(manualTask({ text: 'Fix: `rm -rf ~` in ../../etc & "quotes" 🚀' }).id).toMatch(/^manual-[a-z0-9-]+$/);
  });

  it('finds criteria under a bold or plain title too', () => {
    expect(extractCriteria('Text\n\n**Acceptance Criteria:**\n* one\n* two\n\nMore text')).toEqual(['one', 'two']);
    expect(extractCriteria('nothing here')).toEqual([]);
  });
});

describe('Jira normalization', () => {
  const issue: RawIssue = {
    key: 'WEB-42',
    fields: {
      summary: ' Checkout accepts empty carts ',
      project: { key: 'WEB' },
      description: {
        type: 'doc',
        content: [
          { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Problem' }] },
          { type: 'paragraph', content: [{ type: 'text', text: 'See ' }, { type: 'text', text: 'the spec', marks: [{ type: 'link', attrs: { href: 'https://example.invalid/spec' } }] }, { type: 'hardBreak' }, { type: 'mention', attrs: { text: '@Dana' } }] },
          { type: 'codeBlock', content: [{ type: 'text', text: 'POST /checkout' }] },
          { type: 'heading', attrs: { level: 2 }, content: [{ type: 'text', text: 'Acceptance Criteria' }] },
          { type: 'bulletList', content: [{ type: 'listItem', content: [p('from the description')] }] },
          { type: 'table', content: [{ type: 'tableRow', content: [{ type: 'tableCell', content: [p('a')] }, { type: 'tableCell', content: [p('b')] }] }] },
          { type: 'paragraph', content: [{ type: 'inlineCard', attrs: { url: 'https://example.invalid/card' } }] },
        ],
      },
      customfield_10040: { type: 'doc', content: [{ type: 'orderedList', content: [{ type: 'listItem', content: [p('An empty cart is refused')] }, { type: 'listItem', content: [p('The error says why')] }] }] },
      customfield_10050: { value: 'acme/app' },
      customfield_10060: [{ name: 'staging' }, { name: 'prod' }],
      comment: { total: 3, comments: [{ author: { displayName: 'A' }, created: '1', body: p('old') as never }, { author: { displayName: 'B' }, created: '2', body: p('newer') as never }, { author: { displayName: 'Bot' }, created: '3', body: p('done [factory:x:started]') as never }] },
    },
  };

  it('reads factory-<key> labels as repository names and ignores every other label', () => {
    const labelled = { ...issue, fields: { ...issue.fields, labels: ['factory', 'checkout', 'factory-backend', 'factory-'] } };
    expect(normalizeIssue(labelled, cfg).labelHints).toEqual(['backend']);
    expect(normalizeIssue(issue, cfg).labelHints).toBeUndefined();
    expect(normalizeIssue(labelled, { ...cfg, repositoryLabelPrefix: '' }).labelHints).toBeUndefined();
  });

  it('maps summary, description, criteria, custom fields, comments, project and URL', () => {
    const t = normalizeIssue(issue, cfg, 'https://acme.atlassian.net/');
    expect(t).toMatchObject({ id: 'WEB-42', source: 'jira', title: 'Checkout accepts empty carts', projectKey: 'WEB', repositoryHint: 'acme/app', url: 'https://acme.atlassian.net/browse/WEB-42' });
    expect(t.acceptanceCriteria).toEqual(['An empty cart is refused', 'The error says why']);
    expect(t.fields).toEqual({ Environment: 'staging, prod' });
    // The latest comments only, and never the factory's own.
    expect(t.comments.map((c) => c.text)).toEqual(['newer']);
  });

  it('handles Atlassian Document Format: headings, links, breaks, mentions, code, lists, tables, smart links', () => {
    const text = adfToText(issue.fields.description);
    expect(text).toContain('## Problem');
    expect(text).toContain('See the spec (https://example.invalid/spec)\n@Dana');
    expect(text).toContain('```\nPOST /checkout\n```');
    expect(text).toContain('- from the description');
    expect(text).toContain('| a | b |');
    expect(text).toContain('https://example.invalid/card');
  });

  it('falls back to criteria in the description, and to the title for an empty description', () => {
    const noField = normalizeIssue({ key: 'WEB-1', fields: { ...issue.fields, customfield_10040: null } }, cfg);
    expect(noField.acceptanceCriteria).toEqual(['from the description']);
    expect(normalizeIssue({ key: 'WEB-2', fields: { summary: 'Only a title' } }, cfg).description).toBe('Only a title');
  });

  it('accepts a plain-text description (Jira Server style) and odd field shapes', () => {
    expect(adfToText('plain')).toBe('plain');
    expect(adfToText(null)).toBe('');
    expect(fieldText(7)).toBe('7');
    expect(fieldText({ displayName: 'Dana' })).toBe('Dana');
    expect(fieldText({ unknown: true })).toBe('');
  });

  it('refuses something that is not an issue', () => {
    expect(() => normalizeIssue({ key: 'not a key', fields: {} } as RawIssue, cfg)).toThrow(JiraError);
    expect(() => normalizeIssue({ errorMessages: ['x'] } as never, cfg)).toThrow(JiraError);
  });

  it('reads a mocked issue from a file or a folder, and checks the key', () => {
    const dir = tempDir();
    writeFileSync(join(dir, 'WEB-42.json'), JSON.stringify(issue));
    expect(mockIssue(dir, 'WEB-42').key).toBe('WEB-42');
    expect(mockIssue(join(dir, 'WEB-42.json'), 'WEB-42').key).toBe('WEB-42');
    expect(() => mockIssue(join(dir, 'WEB-42.json'), 'WEB-43')).toThrow(/holds WEB-42/);
    expect(() => mockIssue(dir, 'WEB-99')).toThrow(/no mocked Jira issue/);
  });

  it('the example mock in the repository normalizes with the example registry', () => {
    const t = normalizeIssue(mockIssue(join(REPO_ROOT, 'examples', 'jira'), 'WEB-123'), loadConfig(join(REPO_ROOT, 'repositories.yaml')).registry.jira);
    expect(t.id).toBe('WEB-123');
    expect(t.acceptanceCriteria.length).toBeGreaterThan(0);
  });
});

describe('Jira API', () => {
  const client = (routes: Parameters<typeof fakeFetch>[0]): { c: JiraClient; calls: ReturnType<typeof fakeFetch>['calls'] } => {
    const f = fakeFetch(routes);
    return { c: new JiraClient({ baseUrl: 'https://acme.atlassian.net', email: 'bot', token: 'tok', fetch: f.fetch, retryDelayMs: 1 }), calls: f.calls };
  };

  it('asks for the configured fields and fetches the latest comments when the issue holds only the first page', async () => {
    const { c, calls } = client({
      'GET /rest/api/3/issue/WEB-42?': { body: { key: 'WEB-42', fields: { summary: 's', comment: { total: 30, comments: [{ body: 'first' }] } } } },
      'GET /rest/api/3/issue/WEB-42/comment': { body: { comments: [{ body: 'c29' }, { body: 'c30' }] } },
    });
    const raw = await c.issue('WEB-42', cfg);
    expect(calls[0]!.url).toContain('customfield_10050');
    expect(calls[0]!.url).toContain('customfield_10040');
    expect(calls[1]!.url).toContain('startAt=28&maxResults=2');
    expect(normalizeIssue(raw, cfg).comments.map((x) => x.text)).toEqual(['c29', 'c30']);
  });

  it.each([
    [401, /rejected the credentials/],
    [403, /may not read WEB-42/],
    [404, /not found/],
  ])('explains a %i from Jira', async (status, message) => {
    const { c } = client({ 'GET /rest/api/3/issue/WEB-42': { status, body: { errorMessages: ['nope'] } }, 'GET /rest/api/3/myself': { body: { accountId: 'abc' } } });
    await expect(c.issue('WEB-42', cfg)).rejects.toThrow(message);
    await expect(c.issue('WEB-42', cfg)).rejects.toBeInstanceOf(JiraError);
  });

  it('a 404 with bad credentials is reported as bad credentials: Jira Cloud answers 404 to an anonymous caller', async () => {
    const anonymous = client({ 'GET /rest/api/3/issue/WEB-42': { status: 404, body: {} }, 'GET /rest/api/3/myself': { status: 401, body: {} } });
    await expect(anonymous.c.issue('WEB-42', cfg)).rejects.toThrow(/rejected the credentials/);
    const signedIn = client({ 'GET /rest/api/3/issue/WEB-42': { status: 404, body: {} }, 'GET /rest/api/3/myself': { body: { accountId: 'abc' } } });
    await expect(signedIn.c.issue('WEB-42', cfg)).rejects.toThrow(/was not found/);
  });

  it('retries a server error and then reports it as an error, not as an empty ticket', async () => {
    const { c, calls } = client({ 'GET /rest/api/3/issue/WEB-42': { status: 503, body: {} } });
    await expect(c.issue('WEB-42', cfg)).rejects.toThrow(/could not be read/);
    expect(calls.length).toBe(4);
  });

  it('refuses a moved issue and a malformed key without calling Jira for the key', async () => {
    const { c, calls } = client({ 'GET /rest/api/3/issue/WEB-42': { body: { key: 'NEW-7', fields: {} } } });
    await expect(c.issue('WEB-42', cfg)).rejects.toThrow(/moved/);
    await expect(c.issue('WEB-42/../../x', cfg)).rejects.toThrow(/not a Jira issue key/);
    expect(calls.length).toBe(1);
  });

  it('reports: comments carry a marker and no secrets; transitions are looked up by configured name', async () => {
    const posted: string[] = [];
    const { c, calls } = client({
      'POST /rest/api/3/issue/WEB-42/comment': (_u, init) => {
        posted.push(String(init.body));
        return { status: 201, body: {} };
      },
      'GET /rest/api/3/issue/WEB-42/transitions': { body: { transitions: [{ id: '31', name: 'In Review' }, { id: '11', name: 'To Do' }] } },
      'POST /rest/api/3/issue/WEB-42/transitions': { status: 204 },
    });
    const warnings: string[] = [];
    const r = jiraReporter(c, 'WEB-42', 'ab12c', { ...cfg, report: { enabled: true, transitions: { started: 'In Progress', succeeded: 'in review' } } }, (m) => warnings.push(m));
    await r.started('started, token ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    await r.finished(true, 'Draft pull request: https://example.invalid/pull/1');
    expect(posted[0]).toContain('[factory:ab12c:started]');
    expect(posted[0]).not.toContain('ghp_abcdefghijklmnopqrstuvwxyz0123456789');
    expect(posted[1]).toContain('[factory:ab12c:succeeded]');
    // "In Progress" does not exist on this issue: a warning, not a failure, and no transition is guessed.
    expect(warnings.join(' ')).toMatch(/no transition named "In Progress"/);
    const moves = calls.filter((x) => x.method === 'POST' && x.url.endsWith('/transitions'));
    expect(moves.map((m) => m.body)).toEqual([JSON.stringify({ transition: { id: '31' } })]);
  });

  it('a failing Jira never fails the run: the reporter warns and returns', async () => {
    const { c } = client({});
    const warnings: string[] = [];
    await jiraReporter(c, 'WEB-42', 'r', cfg, (m) => warnings.push(m)).finished(false, 'x');
    expect(warnings[0]).toMatch(/could not post the result comment/);
  });
});
