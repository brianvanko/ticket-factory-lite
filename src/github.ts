// GitHub as the code host: a short-lived token for one repository, and a draft pull request. Adapted from ticket-factory
// src/prset/github.ts (MIT). Merge, approve, integrate and revert are not here: the factory never merges.
import { createSign } from 'node:crypto';
import type { Registry, RepoEntry } from './config.js';
import { run } from './util/exec.js';
import { HttpError, JsonApi, type Fetch } from './util/http.js';
import { redactEmails } from './util/pii.js';
import { scrub } from './util/scrub.js';

/** Text a ticket or an agent wrote that is about to be posted: no email address and nothing shaped like a credential. */
export const outbound = (text: string): string => scrub(redactEmails(text));

const HEADERS = { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28', 'user-agent': 'ticket-factory-lite' };
const b64url = (b: Buffer | string): string => Buffer.from(b).toString('base64url');

/** A GitHub App JWT (RS256), valid for nine minutes. No dependency: node:crypto signs it. */
export function appJwt(appId: string, privateKeyPem: string, now = Date.now()): string {
  const iat = Math.floor(now / 1000) - 30;
  const body = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat, exp: iat + 9 * 60, iss: appId }))}`;
  return `${body}.${b64url(createSign('RSA-SHA256').update(body).sign(privateKeyPem))}`;
}

export interface GithubCredential {
  token: string;
  kind: 'github-app' | 'token' | 'gh-cli';
  /** Ends the token early. Only an App installation token can be revoked. */
  revoke(): Promise<void>;
}

/**
 * An installation token of the organization's GitHub App that works for exactly one repository, with write access to
 * contents and pull requests and nothing else. It expires by itself after an hour and is revoked when the run ends.
 */
export async function mintInstallationToken(o: { apiUrl: string; appId: string; privateKey: string; slug: string; fetch?: Fetch; retryDelayMs?: number }): Promise<GithubCredential> {
  const app = new JsonApi('GitHub', o.apiUrl.replace(/\/$/, ''), { ...HEADERS, authorization: `Bearer ${appJwt(o.appId, o.privateKey)}` }, o.fetch, o.retryDelayMs);
  const installation = await app.find<{ id: number }>(`/repos/${o.slug}/installation`);
  if (!installation) throw new Error(`the GitHub App is not installed on ${o.slug}, so the factory has no access to it`);
  const name = o.slug.split('/')[1]!;
  const made = await app.request<{ token: string }>('POST', `/app/installations/${installation.id}/access_tokens`, { repositories: [name], permissions: { contents: 'write', pull_requests: 'write' } });
  return {
    token: made.token,
    kind: 'github-app',
    revoke: async () => {
      const own = new JsonApi('GitHub', o.apiUrl.replace(/\/$/, ''), { ...HEADERS, authorization: `Bearer ${made.token}` }, o.fetch, o.retryDelayMs);
      await own.request('DELETE', '/installation/token', undefined, { retry: 'never' }).catch(() => undefined);
    },
  };
}

/**
 * The GitHub credential for one run, in this order: the organization's GitHub App (GH_APP_ID and GH_APP_PRIVATE_KEY), a token
 * in FACTORY_GITHUB_TOKEN, or, only when asked for with `--github-auth gh`, the local GitHub CLI login for disposable
 * development repositories. Null when there is none: enough for a local-only run on a local repository.
 */
export async function githubCredential(registry: Registry, repo: RepoEntry, o: { env?: NodeJS.ProcessEnv; useGhCli?: boolean; fetch?: Fetch } = {}): Promise<GithubCredential | null> {
  const env = o.env ?? process.env;
  if (env.GH_APP_ID && env.GH_APP_PRIVATE_KEY) {
    return mintInstallationToken({ apiUrl: registry.github.apiUrl, appId: env.GH_APP_ID, privateKey: env.GH_APP_PRIVATE_KEY.replace(/\\n/g, '\n'), slug: repo.repository, fetch: o.fetch });
  }
  if (env.FACTORY_GITHUB_TOKEN) return { token: env.FACTORY_GITHUB_TOKEN, kind: 'token', revoke: async () => undefined };
  if (o.useGhCli) {
    const r = await run('gh', ['auth', 'token'], { timeoutMs: 15_000 });
    if (r.code !== 0 || !r.stdout.trim()) throw new Error('--github-auth gh was given but `gh auth token` returned nothing; run `gh auth login` first');
    return { token: r.stdout.trim(), kind: 'gh-cli', revoke: async () => undefined };
  }
  return null;
}

interface GhPull {
  number: number;
  html_url: string;
  draft: boolean;
  head: { ref: string; sha: string };
  base: { ref: string };
}

export interface PullRequest {
  number: number;
  url: string;
  branch: string;
  base: string;
  draft: boolean;
  headSha: string;
}

const toPr = (p: GhPull): PullRequest => ({ number: p.number, url: p.html_url, branch: p.head.ref, base: p.base.ref, draft: p.draft, headSha: p.head.sha });

/** What the engine needs from a code host. Tests replace it. */
export interface CodeHost {
  /** Open pull requests whose head branch starts with `prefix`, for the duplicate check. Every page is read. */
  openPrsWithPrefix(slug: string, prefix: string): Promise<PullRequest[]>;
  openDraftPr(o: { slug: string; branch: string; base: string; title: string; body: string }): Promise<PullRequest>;
}

export class GitHub implements CodeHost {
  private readonly api: JsonApi;

  constructor(o: { apiUrl: string; token: string; fetch?: Fetch; retryDelayMs?: number }) {
    this.api = new JsonApi('GitHub', o.apiUrl.replace(/\/$/, ''), { ...HEADERS, authorization: `Bearer ${o.token}` }, o.fetch, o.retryDelayMs);
  }

  async openPrsWithPrefix(slug: string, prefix: string): Promise<PullRequest[]> {
    // The whole list, never the first page: a duplicate on page two is still a duplicate.
    const all = await this.api.paginate<GhPull>(`/repos/${slug}/pulls?state=open`);
    return all.filter((p) => p.head.ref.startsWith(prefix)).map(toPr);
  }

  private async findPr(slug: string, branch: string): Promise<PullRequest | null> {
    const owner = slug.split('/')[0]!;
    const found = await this.api.request<GhPull[]>('GET', `/repos/${slug}/pulls?state=open&head=${encodeURIComponent(`${owner}:${branch}`)}`);
    return found[0] ? toPr(found[0]) : null;
  }

  /** Always a draft, always against the base the run selected at its start. */
  async openDraftPr(o: { slug: string; branch: string; base: string; title: string; body: string }): Promise<PullRequest> {
    const body = { title: outbound(o.title).slice(0, 240), head: o.branch, base: o.base, body: outbound(o.body).slice(0, 60_000), draft: true };
    let pr: PullRequest;
    try {
      // Not repeated after a timeout or a server error: the pull request may be there already.
      pr = toPr(await this.api.request<GhPull>('POST', `/repos/${slug(o.slug)}/pulls`, body, { retry: 'safe-only' }));
    } catch (err) {
      const again = err instanceof HttpError ? await this.findPr(o.slug, o.branch).catch(() => null) : null;
      if (!again) throw err;
      pr = again;
    }
    if (pr.base !== o.base) throw new Error(`the pull request targets ${pr.base}, not the selected base ${o.base}; this must not happen`);
    return pr;
  }
}

function slug(s: string): string {
  if (!/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(s)) throw new Error(`"${s}" is not owner/name`);
  return s;
}
