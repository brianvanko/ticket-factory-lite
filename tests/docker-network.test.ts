// The verification container's limits, against a real Docker daemon. Needs the public npm registry.
//   TFL_DOCKER_TESTS=1 npx vitest run tests/docker-network.test.ts
import { execFileSync, spawnSync } from 'node:child_process';
import { existsSync, lstatSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { EGRESS_IMAGE, EgressSidecar } from '../src/egress.js';
import { DockerBench, MAX_APP_LOG } from '../src/verification/bench.js';
import { cleanupTemps, REPO_ROOT, tempDir } from './helpers.js';

const enabled = process.env.TFL_DOCKER_TESTS === '1' && spawnSync('docker', ['info'], { stdio: 'ignore' }).status === 0;
const docker = (...args: string[]): string => execFileSync('docker', args, { encoding: 'utf8' }).trim();
const nameOf = (b: DockerBench): string => (b as unknown as { name: string }).name;
const benches: DockerBench[] = [];
afterEach(async () => {
  for (const b of benches.splice(0)) await b.stop();
  cleanupTemps();
});
const bench = (): DockerBench => {
  const b = new DockerBench('tfl-verify:1', tempDir(), {}, '1g');
  benches.push(b);
  return b;
};

// Exit 0: an HTTP answer. Exit 7: no way there.
const DIRECT = (url: string): string => `node -e "fetch('${url}',{signal:AbortSignal.timeout(5000)}).then(()=>process.exit(0),()=>process.exit(7))"`;
// Asks the proxy in HTTPS_PROXY for a tunnel and prints the status it answers.
const TUNNEL = (target: string): string => `node -e "const u=new URL(process.env.HTTPS_PROXY);require('http').request({host:u.hostname,port:u.port,method:'CONNECT',path:'${target}'}).on('connect',r=>{console.log(r.statusCode);process.exit(0)}).on('error',e=>{console.log(e.code);process.exit(0)}).end()"`;
const NPM = 'npm view is-number@7.0.0 version --fetch-retries=0 --fetch-timeout=15000 --cache=/tmp/npm-$$';

describe.skipIf(!enabled)('the verification container (real Docker)', () => {
  it('reaches the registries through the allowlist during setup, and nothing at any other time', async () => {
    const b = bench();
    const offline = await b.exec(DIRECT('https://registry.npmjs.org'));
    expect(offline.code).toBe(7);
    expect((await b.exec('echo "[$HTTPS_PROXY]"')).stdout.trim()).toBe('[]');

    const install = await b.exec(NPM, { network: true, timeoutMs: 90_000 });
    expect(install.stdout.trim()).toBe('7.0.0');
    expect((await b.exec(TUNNEL('registry.npmjs.org:443'), { network: true })).stdout.trim()).toBe('200');
    for (const target of ['example.com:443', '1.1.1.1:443', 'registry.npmjs.org:22']) expect((await b.exec(TUNNEL(target), { network: true })).stdout.trim(), target).toBe('403');
    expect((await b.exec(DIRECT('https://example.com'), { network: true })).code).toBe(7);

    // The sidecar and its network are gone, so the address setup was given leads nowhere.
    const name = nameOf(b);
    expect(docker('ps', '-a', '--filter', `name=${name}-egress`, '--format', '{{.Names}}')).toBe('');
    expect((await b.exec(`HTTPS_PROXY=http://${name}-egress:3128 ${NPM}`, { timeoutMs: 60_000 })).code).not.toBe(0);
    expect((await b.exec(`node -e "require('dns').lookup('example.com',e=>process.exit(e?7:0))"`)).code).toBe(7);
    expect(await b.cutNetwork()).toBe(true);
  }, 300_000);

  it('has no capability, cannot gain one, and leaves nothing behind', async () => {
    const b = bench();
    const status = (await b.exec('cat /proc/self/status')).stdout;
    expect(status).toMatch(/CapEff:\s+0{16}/);
    expect(status).toMatch(/CapBnd:\s+0{16}/);
    expect(status).toMatch(/NoNewPrivs:\s+1/);
    const name = nameOf(b);
    await b.stop();
    expect(docker('ps', '-a', '--filter', `name=${name}`, '--format', '{{.Names}}')).toBe('');
    expect(docker('network', 'ls', '--filter', `name=${name}`, '--format', '{{.Name}}')).toBe('');
  }, 120_000);

  it('never copies a link or a pipe out as the application log, and keeps only the end of a long one', async () => {
    const b = bench();
    const out = tempDir();
    const settle = () => new Promise((r) => setTimeout(r, 1500));
    for (const [i, command] of ['rm /tmp/app.log; ln -s /etc/passwd /tmp/app.log', 'rm /tmp/app.log; mkfifo /tmp/app.log'].entries()) {
      await b.startApp(command);
      await settle();
      await b.appLog(join(out, `${i}.log`));
      expect(() => lstatSync(join(out, `${i}.log`)), command).toThrow();
    }
    await b.exec('rm -f /tmp/app.log');
    await b.startApp(`head -c ${MAX_APP_LOG + 4096} /dev/zero | tr '\\0' a; echo the-end`);
    await settle();
    await b.appLog(join(out, 'long.log'));
    expect(statSync(join(out, 'long.log')).size).toBe(MAX_APP_LOG);
    expect(readFileSync(join(out, 'long.log'), 'utf8').endsWith('the-end\n')).toBe(true);
    expect(existsSync(join(out, '0.log'))).toBe(false);
  }, 120_000);
});

describe.skipIf(!enabled)('the registry allowlist container (real Docker)', () => {
  it('runs the pinned image as its own user with a read-only root and no capability', async () => {
    const id = `tfl-egtest-${process.pid}`;
    const sidecar = new EgressSidecar({ root: REPO_ROOT, name: id, outNet: `${id}-out` });
    try {
      docker('network', 'create', `${id}-out`);
      docker('network', 'create', '--internal', `${id}-in`);
      await sidecar.start(`${id}-in`);
      const got = JSON.parse(docker('inspect', '--format', '{"user":{{json .Config.User}},"ro":{{json .HostConfig.ReadonlyRootfs}},"drop":{{json .HostConfig.CapDrop}},"sec":{{json .HostConfig.SecurityOpt}},"image":{{json .Config.Image}},"running":{{json .State.Running}}}', id));
      expect(got).toEqual({ user: 'proxy:proxy', ro: true, drop: ['ALL'], sec: ['no-new-privileges'], image: EGRESS_IMAGE, running: true });
      expect(EGRESS_IMAGE).toMatch(/@sha256:[0-9a-f]{64}$/);
    } finally {
      await sidecar.remove();
      spawnSync('docker', ['network', 'rm', `${id}-in`, `${id}-out`]);
    }
  }, 180_000);
});
