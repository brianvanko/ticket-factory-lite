import { execFileSync, spawnSync } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import { parseProfile } from '../src/config.js';
import { servicesNote } from '../src/factory.js';
import { RealCredentialError } from '../src/util/plane-env.js';
import { DockerBench, HostBench } from '../src/verification/bench.js';
import { runVerification } from '../src/verification/runner.js';
import { interpolate, serviceRunArgs, ServiceSet, serviceVarNames, type ServiceSpec } from '../src/verification/services.js';
import { cleanupTemps, tempDir } from './helpers.js';

afterEach(cleanupTemps);
const PG: ServiceSpec = { image: 'postgres:16', port: 5432, env: { POSTGRES_USER: 'test', POSTGRES_PASSWORD: 'test-password', POSTGRES_DB: 'app_test' }, ready: { command: 'pg_isready -U test', timeoutSeconds: 60 }, memory: '1g' };

describe('services in a profile', () => {
  it('are part of the profile, with defaults, and odd names or images are refused', () => {
    const p = parseProfile({ verification: ['npm test'], services: { postgres: { image: 'postgres:16', port: 5432, env: { POSTGRES_PASSWORD: 'test-password' } }, 'redis-cache': { image: 'redis:7', port: 6379 } } });
    expect(p.services.postgres).toEqual({ image: 'postgres:16', port: 5432, env: { POSTGRES_PASSWORD: 'test-password' }, ready: { timeoutSeconds: 90 }, memory: '1g' });
    expect(Object.keys(p.services)).toEqual(['postgres', 'redis-cache']);
    expect(parseProfile({ verification: [] }).services).toEqual({});
    expect(() => parseProfile({ services: { 'Bad Name': { image: 'x', port: 1 } } })).toThrow(/service names/);
    expect(() => parseProfile({ services: { db: { image: 'postgres; rm -rf /', port: 5432 } } })).toThrow(/not an image name/);
    expect(() => parseProfile({ services: { db: { image: 'postgres:16', port: 5432, volumes: ['/:/host'] } } })).toThrow(/Unrecognized key/);
  });

  it('each service is reached through two variables named after it', () => {
    expect(serviceVarNames('postgres')).toEqual({ host: 'POSTGRES_HOST', port: 'POSTGRES_PORT' });
    expect(serviceVarNames('redis-cache')).toEqual({ host: 'REDIS_CACHE_HOST', port: 'REDIS_CACHE_PORT' });
    expect(interpolate({ DATABASE_URL: 'postgresql://test:test-password@${POSTGRES_HOST}:${POSTGRES_PORT}/app_test', OTHER: 'keeps ${UNKNOWN} and $POSTGRES_HOST' }, { POSTGRES_HOST: '127.0.0.1', POSTGRES_PORT: '55123' })).toEqual({
      DATABASE_URL: 'postgresql://test:test-password@127.0.0.1:55123/app_test',
      OTHER: 'keeps ${UNKNOWN} and $POSTGRES_HOST',
    });
  });

  it('a service container gets no mount, a published port only on this machine, and stand-in credentials only', () => {
    const host = serviceRunArgs({ container: 'c', name: 'postgres', spec: PG, mode: 'host' });
    expect(host.join(' ')).toContain('-p 127.0.0.1::5432');
    expect(host).not.toContain('-v');
    expect(host.join(' ')).not.toMatch(/--privileged|docker\.sock|--network host/);
    expect(host.join(' ')).toContain('--security-opt no-new-privileges');
    const docker = serviceRunArgs({ container: 'c', name: 'postgres', spec: PG, mode: 'docker', network: 'tfl-svc-x' });
    expect(docker.join(' ')).toContain('--network tfl-svc-x --network-alias postgres');
    // Nothing is published to the host in container mode.
    expect(docker).not.toContain('-p');
    expect(() => serviceRunArgs({ container: 'c', name: 'postgres', spec: { ...PG, env: { POSTGRES_PASSWORD: 'k3J9xQ2mZ8vB1nR5tY7uW0pL4sD6fG' } }, mode: 'host' })).toThrow(RealCredentialError);
    expect(() => serviceRunArgs({ container: 'c', name: 'postgres', spec: { ...PG, image: '--privileged' }, mode: 'host' })).toThrow(/not an image name/);
  });

  it('the agent is told which services exist and how to find them, and whether it can reach them', () => {
    const p = parseProfile({ services: { postgres: { image: 'postgres:16', port: 5432 } } });
    expect(servicesNote(p, true).join('\n')).toMatch(/running for you[\s\S]*- postgres \(postgres:16\): `\$POSTGRES_HOST` and `\$POSTGRES_PORT`/);
    expect(servicesNote(p, false).join('\n')).toMatch(/not reachable from where you work/);
    expect(servicesNote(parseProfile({}), true)).toEqual([]);
  });
});

const docker = process.env.TFL_DOCKER_TESTS === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const dockerOut = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8' }).trim();
// A stand-in for a database: a small HTTP server that says what it was configured with.
const ECHO: ServiceSpec = { image: 'node:22-alpine', port: 7000, env: { GREETING: 'hello-from-test-service' }, command: `node -e "require('http').createServer((q,s)=>s.end(process.env.GREETING)).listen(7000)"`, ready: { timeoutSeconds: 60 }, memory: '256m' };
const ASK = `node -e "fetch(process.env.SERVICE_URL).then(r=>r.text()).then(t=>{console.log(t)},e=>{console.log('unreachable');process.exit(4)})"`;

describe.skipIf(!docker)('services against real Docker', () => {
  it('host mode: commands reach the service through its variables; two benches get their own; nothing is left behind', async () => {
    const a = new HostBench(tempDir(), { SERVICE_URL: 'http://${ECHO_HOST}:${ECHO_PORT}/' }, { echo: ECHO });
    const b = new HostBench(tempDir(), { SERVICE_URL: 'http://${ECHO_HOST}:${ECHO_PORT}/' }, { echo: ECHO });
    try {
      const [ra, rb] = await Promise.all([a.exec(`${ASK}; echo "port=$ECHO_PORT host=$ECHO_HOST"`), b.exec(`${ASK}; echo "port=$ECHO_PORT"`)]);
      expect(ra.stdout).toContain('hello-from-test-service');
      expect(ra.stdout).toMatch(/port=\d+ host=127\.0\.0\.1/);
      expect(rb.stdout).toContain('hello-from-test-service');
      // Each bench has its own service on its own port.
      expect(/port=(\d+)/.exec(ra.stdout)![1]).not.toBe(/port=(\d+)/.exec(rb.stdout)![1]);
      expect(dockerOut('ps', '--filter', 'name=tfl-svc-', '--format', '{{.Names}}').split('\n').filter(Boolean)).toHaveLength(2);
    } finally {
      await a.stop();
      await b.stop();
    }
    expect(dockerOut('ps', '-a', '--filter', 'name=tfl-svc-', '--format', '{{.Names}}')).toBe('');
  }, 300_000);

  it('container mode: the service is reached by name, still reached after the internet is cut, and has no route out itself', async () => {
    const bench = new DockerBench('tfl-verify:1', tempDir(), { SERVICE_URL: 'http://${ECHO_HOST}:${ECHO_PORT}/' }, '1g', { echo: ECHO });
    try {
      const r = await bench.exec(`${ASK}; echo "host=$ECHO_HOST port=$ECHO_PORT"`);
      expect(r.stdout).toContain('hello-from-test-service');
      expect(r.stdout).toContain('host=echo port=7000');
      expect(await bench.cutNetwork()).toBe(true);
      expect((await bench.exec(ASK)).stdout).toContain('hello-from-test-service');
      expect((await bench.exec(`node -e "fetch('https://registry.npmjs.org').then(()=>process.exit(0),()=>process.exit(7))"`)).code).toBe(7);
      const svc = dockerOut('ps', '--filter', 'name=tfl-svc-', '--format', '{{.Names}}').split('\n')[0]!;
      expect(spawnSync('docker', ['exec', svc, 'node', '-e', "fetch('https://registry.npmjs.org',{signal:AbortSignal.timeout(4000)}).then(()=>process.exit(0),()=>process.exit(7))"]).status).toBe(7);
      expect(JSON.parse(dockerOut('inspect', '--format', '{{json .Mounts}}', svc))).toEqual([]);
    } finally {
      await bench.stop();
    }
    expect(dockerOut('ps', '-a', '--filter', 'name=tfl-svc-', '--format', '{{.Names}}')).toBe('');
    expect(dockerOut('network', 'ls', '--filter', 'name=tfl-svc-', '--format', '{{.Name}}')).toBe('');
  }, 300_000);

  it('a service that never becomes ready fails the check as "could not run", and is cleaned up', async () => {
    const dead: ServiceSpec = { ...ECHO, command: 'echo "config error: cannot start"; exit 3' };
    const set = new ServiceSet({ broken: dead }, 'host');
    await expect(set.start()).rejects.toThrow(/service broken exited before it was ready[\s\S]*config error/);
    const bench = new HostBench(tempDir(), {}, { broken: dead });
    const checks = await runVerification(bench, parseProfile({ verification: ['echo should-not-run'] }), { artifacts: tempDir(), rel: 'r' });
    expect(checks[0]).toMatchObject({ status: 'could_not_run' });
    expect(checks[0]!.note).toMatch(/service broken exited before it was ready/);
    await bench.stop();
    expect(dockerOut('ps', '-a', '--filter', 'name=tfl-svc-', '--format', '{{.Names}}')).toBe('');
  }, 300_000);
});
