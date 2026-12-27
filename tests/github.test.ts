import { createVerify, generateKeyPairSync } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { appJwt, GitHub, githubCredential, mintInstallationToken } from '../src/github.js';
import { fakeFetch } from './helpers.js';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();
const registry = { github: { apiUrl: 'https://api.github.com', gitUrl: 'https://github.com' } } as never;
const repo = { key: 'app', repository: 'acme/app' } as never;
const pull = (n: number, ref: string, base = 'main'): object => ({ number: n, html_url: `https://github.com/acme/app/pull/${n}`, draft: true, head: { ref, sha: 's', repo: { full_name: 'acme/app' } }, base: { ref: base } });

describe('GitHub App authentication', () => {
  it('signs a short-lived app JWT with the private key', () => {
    const jwt = appJwt('12345', pem, 1_700_000_000_000);
    const [h, p, sig] = jwt.split('.');
    const payload = JSON.parse(Buffer.from(p!, 'base64url').toString()) as { iss: string; iat: number; exp: number };
    expect(JSON.parse(Buffer.from(h!, 'base64url').toString())).toEqual({ alg: 'RS256', typ: 'JWT' });
    expect(payload.iss).toBe('12345');
    expect(payload.exp - payload.iat).toBeLessThanOrEqual(600);
    expect(createVerify('RSA-SHA256').update(`${h}.${p}`).verify(publicKey, Buffer.from(sig!, 'base64url'))).toBe(true);
  });

  it('mints an installation token for exactly one repository with least privilege, and revokes it', async () => {
    const f = fakeFetch({
      'GET /repos/acme/app/installation': { body: { id: 77 } },
      'POST /app/installations/77/access_tokens': { status: 201, body: { token: 'ghs_installation' } },
      'DELETE /installation/token': { status: 204 },
    });
    const cred = await mintInstallationToken({ apiUrl: 'https://api.github.com', appId: '1', privateKey: pem, slug: 'acme/app', fetch: f.fetch, retryDelayMs: 1 });
    expect(cred).toMatchObject({ token: 'ghs_installation', kind: 'github-app' });
    expect(JSON.parse(f.calls[1]!.body!)).toEqual({ repositories: ['app'], permissions: { contents: 'write', pull_requests: 'write' } });
    await cred.revoke();
    expect(f.calls[2]).toMatchObject({ method: 'DELETE' });
    expect(f.calls[2]!.headers.authorization).toBe('Bearer ghs_installation');
  });

  it('fails clearly when the app is not installed on the repository', async () => {
    const f = fakeFetch({});
    await expect(mintInstallationToken({ apiUrl: 'https://api.github.com', appId: '1', privateKey: pem, slug: 'acme/app', fetch: f.fetch, retryDelayMs: 1 })).rejects.toThrow(/not installed on acme\/app/);
  });

  it('prefers the app, then an explicit token, and never reads the ambient GITHUB_TOKEN or the gh login unasked', async () => {
    const f = fakeFetch({ 'GET /repos/acme/app/installation': { body: { id: 1 } }, 'POST /app/installations/1/access_tokens': { body: { token: 'ghs_app' } } });
    expect((await githubCredential(registry, repo, { env: { GH_APP_ID: '1', GH_APP_PRIVATE_KEY: pem.replace(/\n/g, '\\n'), FACTORY_GITHUB_TOKEN: 'pat' }, fetch: f.fetch }))!.kind).toBe('github-app');
    expect(await githubCredential(registry, repo, { env: { FACTORY_GITHUB_TOKEN: 'pat' } })).toMatchObject({ token: 'pat', kind: 'token' });
    expect(await githubCredential(registry, repo, { env: { GITHUB_TOKEN: 'ambient', GH_TOKEN: 'ambient' } })).toBeNull();
  });
});

describe('pull requests', () => {
  it('opens a draft against the given base, with secrets and email addresses removed', async () => {
    const f = fakeFetch({ 'POST /repos/acme/app/pulls': (_u, init) => ({ status: 201, body: pull(9, (JSON.parse(String(init.body)) as { head: string }).head) }) });
    const gh = new GitHub({ apiUrl: 'https://api.github.com', token: 't', fetch: f.fetch, retryDelayMs: 1 });
    const pr = await gh.openDraftPr({ slug: 'acme/app', branch: 'factory/APP-1-abcde', base: 'main', title: 'APP-1: fix for dana@example.com', body: 'token ghp_abcdefghijklmnopqrstuvwxyz0123456789' });
    expect(pr).toMatchObject({ number: 9, base: 'main', draft: true, url: 'https://github.com/acme/app/pull/9' });
    const sent = JSON.parse(f.calls[0]!.body!) as Record<string, unknown>;
    expect(sent).toMatchObject({ draft: true, base: 'main', head: 'factory/APP-1-abcde' });
    expect(JSON.stringify(sent)).not.toMatch(/ghp_abc|dana@example/);
    // There is no code path that merges, approves or marks ready. The only writes are a draft PR and a comment.
    expect(Object.getOwnPropertyNames(GitHub.prototype).sort()).toEqual(['checkLog', 'comment', 'commitChecks', 'constructor', 'findPr', 'issueEditedAt', 'openDraftPr', 'openPrsWithPrefix', 'read', 'readAll', 'useToken']);
  });

  it('refuses a pull request that came back against another base', async () => {
    const f = fakeFetch({ 'POST /repos/acme/app/pulls': { status: 201, body: pull(9, 'factory/APP-1-abcde', 'develop') } });
    await expect(new GitHub({ apiUrl: 'https://api.github.com', token: 't', fetch: f.fetch }).openDraftPr({ slug: 'acme/app', branch: 'factory/APP-1-abcde', base: 'main', title: 't', body: 'b' })).rejects.toThrow(/targets develop, not the selected base main/);
  });

  it('after a lost answer it looks for the pull request instead of creating a second one', async () => {
    let posts = 0;
    const f = fakeFetch({
      'POST /repos/acme/app/pulls': () => (posts++, { status: 502, body: {} }),
      'GET /repos/acme/app/pulls?state=open&head=': { body: [pull(4, 'factory/APP-1-abcde')] },
    });
    const pr = await new GitHub({ apiUrl: 'https://api.github.com', token: 't', fetch: f.fetch, retryDelayMs: 1 }).openDraftPr({ slug: 'acme/app', branch: 'factory/APP-1-abcde', base: 'main', title: 't', body: 'b' });
    expect(pr.number).toBe(4);
    expect(posts).toBe(1);
  });

  it('reads every page when looking for an existing factory PR of a ticket', async () => {
    const page1 = Array.from({ length: 100 }, (_, i) => pull(i + 1, `feature/${i}`));
    const f = fakeFetch({
      'GET /repos/acme/app/pulls?state=open&per_page=100&page=1': { body: page1 },
      'GET /repos/acme/app/pulls?state=open&per_page=100&page=2': { body: [pull(101, 'factory/APP-1-zzzzz'), pull(102, 'factory/APP-10-yyyyy')] },
    });
    const found = await new GitHub({ apiUrl: 'https://api.github.com', token: 't', fetch: f.fetch, retryDelayMs: 1 }).openPrsWithPrefix('acme/app', 'factory/APP-1-');
    expect(found.map((p) => p.number)).toEqual([101]);
  });

  it('does not let a fork\'s branch pass for a factory branch', async () => {
    const forked = { ...pull(1, 'factory/APP-1-zzzzz'), head: { ref: 'factory/APP-1-zzzzz', sha: 's', repo: { full_name: 'mallory/app' } } };
    const f = fakeFetch({ 'GET /repos/acme/app/pulls': { body: [forked] } });
    expect(await new GitHub({ apiUrl: 'https://api.github.com', token: 't', fetch: f.fetch }).openPrsWithPrefix('acme/app', 'factory/APP-1-')).toEqual([]);
  });
});
