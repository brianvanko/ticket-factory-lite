import { mkdirSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { baseBranchAllowed, ConfigError, loadConfig, loadProfile, profileCommands, remoteUrl, resolveRepository } from '../src/config.js';
import { HostBench } from '../src/verification/bench.js';
import { RealCredentialError } from '../src/util/plane-env.js';
import { cleanupTemps, REPO_ROOT, tempDir } from './helpers.js';

afterEach(cleanupTemps);

function registry(extra = ''): ReturnType<typeof loadConfig> {
  const root = tempDir();
  mkdirSync(join(root, 'profiles'));
  writeFileSync(join(root, 'profiles', 'node.yaml'), 'setup: [npm ci]\nverification:\n  - npm test\n  - { name: e2e, run: npx playwright test, mandatory: false, artifacts: [playwright-report] }\nreadiness: { url: "http://localhost:3000" }\nstart: npm start\nenv: { NODE_ENV: test }\n');
  writeFileSync(
    join(root, 'repositories.yaml'),
    `organization: acme
repositories:
  frontend: { repository: acme/frontend, jiraProjects: [WEB], profile: node }
  backend:
    repository: acme/backend
    jiraProjects: [API, SHARED]
    profile: node
    allowedBaseBranches: [main, develop, "release/*"]
    overrides: { readiness: { url: "http://localhost:8080/health" }, verification: [npm run check] }
  payments: { repository: acme/payments, jiraProjects: [PAY, SHARED], profile: node }
${extra}`,
  );
  return loadConfig(join(root, 'repositories.yaml'));
}

describe('repository resolution and authorization', () => {
  const { registry: r } = registry();

  it('1. an explicit repository wins, by key or by owner/name', () => {
    expect(resolveRepository(r, { id: 'WEB-1', projectKey: 'WEB', repositoryHint: 'payments' }, 'backend')).toMatchObject({ repo: { key: 'backend' }, via: 'explicit' });
    expect(resolveRepository(r, { id: 'm' }, 'ACME/Backend').repo.key).toBe('backend');
  });

  it('2. then the ticket repository field', () => {
    expect(resolveRepository(r, { id: 'WEB-1', projectKey: 'WEB', repositoryHint: 'acme/payments' })).toMatchObject({ repo: { key: 'payments' }, via: 'jira-field' });
  });

  it('then a factory-<key> label, which also settles a project shared by several repositories', () => {
    expect(resolveRepository(r, { id: 'SHARED-1', projectKey: 'SHARED', labelHints: ['payments'] })).toMatchObject({ repo: { key: 'payments' }, via: 'jira-label' });
    // The label works from any project, mapped or not, and forgives case and an underscore for a dash.
    expect(resolveRepository(r, { id: 'OTHER-9', projectKey: 'OTHER', labelHints: ['Payments'] }).repo.key).toBe('payments');
    // The repository field still wins over a label.
    expect(resolveRepository(r, { id: 'WEB-1', projectKey: 'WEB', repositoryHint: 'backend', labelHints: ['payments'] })).toMatchObject({ via: 'jira-field', repo: { key: 'backend' } });
    // A label is a claim by whoever edited the ticket: an unknown name is refused, and it never falls through to the project.
    expect(() => resolveRepository(r, { id: 'WEB-1', projectKey: 'WEB', labelHints: ['evil'] })).toThrow(/not an authorized repository/);
    expect(() => resolveRepository(r, { id: 'WEB-1', projectKey: 'WEB', labelHints: ['backend', 'payments'] })).toThrow(/more than one repository \(backend, payments\)/);
  });

  it('3. then the project mapping', () => {
    expect(resolveRepository(r, { id: 'WEB-1', projectKey: 'WEB' })).toMatchObject({ repo: { key: 'frontend' }, via: 'jira-project' });
  });

  it('refuses a repository outside the allowlist, whoever names it', () => {
    expect(() => resolveRepository(r, { id: 'm' }, 'evil/repo')).toThrow(/not an authorized repository/);
    expect(() => resolveRepository(r, { id: 'm' }, 'acme/frontend-secrets')).toThrow(ConfigError);
    // A ticket that names an unauthorized repository does not fall through to its project's repository.
    expect(() => resolveRepository(r, { id: 'WEB-1', projectKey: 'WEB', repositoryHint: 'evil/repo' })).toThrow(/not an authorized repository/);
  });

  it('fails clearly on an ambiguous or missing mapping', () => {
    expect(() => resolveRepository(r, { id: 'SHARED-1', projectKey: 'SHARED' })).toThrow(/more than one repository \(backend, payments\)/);
    expect(() => resolveRepository(r, { id: 'OPS-1', projectKey: 'OPS' })).toThrow(/not mapped/);
    expect(() => resolveRepository(r, { id: 'manual-x' })).toThrow(/no repository given/);
    // The ambiguity is resolved by naming one.
    expect(resolveRepository(r, { id: 'SHARED-1', projectKey: 'SHARED' }, 'payments').repo.key).toBe('payments');
  });
});

describe('profiles', () => {
  it('applies repository overrides to the shared profile: objects merge, lists replace', () => {
    const c = registry();
    const backend = loadProfile(c, { ...c.registry.repositories.backend!, key: 'backend' });
    expect(backend.readiness).toEqual({ url: 'http://localhost:8080/health', timeoutSeconds: 120 });
    expect(profileCommands(backend).map((x) => x.run)).toEqual(['npm run check']);
    const frontend = loadProfile(c, { ...c.registry.repositories.frontend!, key: 'frontend' });
    expect(frontend.readiness?.url).toBe('http://localhost:3000');
    expect(profileCommands(frontend)).toEqual([
      { name: 'npm test', run: 'npm test', mandatory: true, artifacts: [] },
      { name: 'e2e', run: 'npx playwright test', mandatory: false, artifacts: ['playwright-report'] },
    ]);
  });

  it('authorizes base branches per repository, with globs', () => {
    const c = registry();
    const backend = { ...c.registry.repositories.backend!, key: 'backend' };
    const frontend = { ...c.registry.repositories.frontend!, key: 'frontend' };
    expect(baseBranchAllowed(backend, 'release/2026.12')).toBe(true);
    expect(baseBranchAllowed(frontend, 'release/2026.12')).toBe(false);
    expect(baseBranchAllowed(frontend, 'master')).toBe(false);
    expect(remoteUrl(c.registry, frontend)).toBe('https://github.com/acme/frontend.git');
  });

  it('rejects an unknown profile, an unknown key and a malformed registry with a readable message', () => {
    const c = registry();
    expect(() => loadProfile(c, { ...c.registry.repositories.frontend!, key: 'frontend', profile: 'missing' })).toThrow(/profile "missing" not found/);
    expect(() => loadProfile(c, { ...c.registry.repositories.frontend!, key: 'frontend', profile: '../../etc/passwd' })).toThrow(/not a profile name/);
    expect(() => loadProfile(c, { ...c.registry.repositories.frontend!, key: 'frontend', overrides: { verifcation: [] } })).toThrow(/Unrecognized key/);
    expect(() => registry('  Bad Key: { repository: acme/x, profile: node }\n')).toThrow(/repository keys/);
    expect(() => registry('  x: { repository: not-a-slug, profile: node }\n')).toThrow(/owner\/name/);
    expect(() => loadConfig('/nonexistent/repositories.yaml')).toThrow(/no repository registry/);
  });

  it('refuses a profile whose environment looks like a real credential', () => {
    expect(() => new HostBench('/tmp', { STRIPE_SECRET_KEY: 'whatever' })).toThrow(RealCredentialError);
    expect(() => new HostBench('/tmp', { NOTE: 'ghp_abcdefghijklmnopqrstuvwxyz0123456789' })).toThrow(RealCredentialError);
    expect(() => new HostBench('/tmp', { NODE_ENV: 'test', PORT: '3000' })).not.toThrow();
    // A secret-looking name is accepted only with a value nobody could take for a real one.
    expect(() => new HostBench('/tmp', { NEXTAUTH_SECRET: 'synthetic-test-secret-0123456789abcdef', DATABASE_URL: 'postgresql://app:app@localhost:5432/app', NEXTAUTH_URL: 'http://localhost:3000', JWT_SECRET: 'dummy' })).not.toThrow();
    expect(() => new HostBench('/tmp', { NEXTAUTH_SECRET: 'k3J9xQ2mZ8vB1nR5tY7uW0pL4sD6fG' })).toThrow(RealCredentialError);
    expect(() => new HostBench('/tmp', { STRIPE_SECRET_KEY: 'sk_live_abcdefghijklmnop1234' })).toThrow(RealCredentialError);
    // A database address that points at a service the factory starts is a stand-in; the same address on a real host is not.
    expect(() => new HostBench('/tmp', { DATABASE_URL: 'postgresql://test:test-password@${POSTGRES_HOST}:${POSTGRES_PORT}/app_test' })).not.toThrow();
    expect(() => new HostBench('/tmp', { DATABASE_URL: 'postgresql://app:Xk29fjq8Lz@db.prod.internal:5432/app' })).toThrow(RealCredentialError);
    expect(() => new HostBench('/tmp', { DATABASE_URL: 'postgresql://app:hunter2secret@db.internal.example-corp.com:5432/app' })).toThrow(RealCredentialError);
    // The words people use for throwaway credentials are stand-ins too (seen from a real onboarding run).
    expect(() => new HostBench('/tmp', { MYSQL_ROOT_PASSWORD: 'root_password', MYSQL_ALLOW_EMPTY_PASSWORD: 'yes', POSTGRES_PASSWORD: 'postgres', DB_PASSWORD: 'password123' })).not.toThrow();
    expect(() => new HostBench('/tmp', { DB_PASSWORD: 'Tr0ub4dor&3xyz' })).toThrow(RealCredentialError);
    // A real-shaped key is refused whatever the words around it say.
    expect(() => new HostBench('/tmp', { API_KEY: 'test ghp_abcdefghijklmnopqrstuvwxyz0123456789' })).toThrow(RealCredentialError);
  });

  it('the registry and every shared profile shipped in this repository are valid', () => {
    const c = loadConfig(join(REPO_ROOT, 'repositories.yaml'));
    for (const [key, r] of Object.entries(c.registry.repositories)) expect(() => loadProfile(c, { ...r, key })).not.toThrow();
    for (const name of ['nextjs', 'react', 'nestjs', 'fastify', 'node', 'sample-app']) expect(() => loadProfile(c, { ...c.registry.repositories.frontend!, key: 'frontend', profile: name, overrides: {} })).not.toThrow();
  });
});
