// Where untrusted commands run: the candidate's install, its tests, the application itself, and the journey runner.
// DockerBench is adapted from ticket-factory src/verify/docker.ts (Workbench, MIT). HostBench has the same interface for
// local use and is not a sandbox.
import { spawn, type ChildProcess } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { cpSync, existsSync, lstatSync, mkdirSync, openSync, readdirSync, rmSync } from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { run, shq, type ExecResult } from '../util/exec.js';
import { planeEnv } from '../util/plane-env.js';
import { interpolate, ServiceSet, type ServiceSpecs } from './services.js';

const HERE = dirname(fileURLToPath(import.meta.url));
export const RUNNER_FILES = ['journey-runner.mjs', 'openapi.mjs'].map((f) => join(HERE, f));

export interface BenchExec {
  timeoutMs?: number;
  logFile?: string;
  signal?: AbortSignal;
}

export interface JourneyRun {
  casesDir: string;
  baseUrl: string;
  /** Host folder for screenshots, video, trace and logs. Leave out for hidden cases: nothing about them is written. */
  capturesDir?: string;
  /** OpenAPI document, relative to the repository. */
  openapi?: string;
  signal?: AbortSignal;
}

export interface Bench {
  readonly kind: 'host' | 'docker';
  exec(command: string, opts?: BenchExec): Promise<ExecResult>;
  /** Starts the application and returns at once. Its output goes to `logFile` (host) or stays in the container until `appLog`. */
  startApp(command: string, logFile: string): Promise<void>;
  /** Whether the application has exited, and the status it answers on `url` from where it runs (null when it does not answer). */
  probe(url: string): Promise<{ status: number | null; exited: boolean }>;
  /** Copies the application's output to the host log file. */
  appLog(logFile: string): Promise<void>;
  runJourneys(o: JourneyRun): Promise<ExecResult>;
  /** Puts host files into the checkout. `rel` is relative to the repository root. */
  copyIn(hostPath: string, rel: string): Promise<void>;
  /** Copies something the candidate produced out as evidence. False when it is missing or refused. */
  collect(rel: string, hostDest: string): Promise<boolean>;
  /** Takes the bench off the network. False when this bench cannot (the host bench never can). */
  cutNetwork(): Promise<boolean>;
  stop(): Promise<void>;
}

const MAX_OUT_FILES = 20_000;
const MAX_OUT_BYTES = 500 * 1024 * 1024;

/**
 * Walks something a candidate produced and returns the first reason it must not be kept, or null. Only regular files and
 * folders are allowed: no symbolic links, devices, sockets or pipes, and a size and count cap. A link is never followed.
 */
export function findUnsafeOutput(root: string): string | null {
  let files = 0;
  let bytes = 0;
  const walk = (p: string): string | null => {
    const st = lstatSync(p);
    if (st.isSymbolicLink()) return `${relative(root, p) || '.'} is a symbolic link`;
    if (st.isDirectory()) {
      for (const name of readdirSync(p)) {
        const bad = walk(join(p, name));
        if (bad) return bad;
      }
      return null;
    }
    if (!st.isFile()) return `${relative(root, p) || '.'} is not a regular file`;
    files++;
    bytes += st.size;
    if (files > MAX_OUT_FILES) return `more than ${MAX_OUT_FILES} files`;
    if (bytes > MAX_OUT_BYTES) return `more than ${MAX_OUT_BYTES} bytes`;
    return null;
  };
  return walk(root);
}

const inside = (root: string, rel: string): string => {
  const p = resolve(root, rel);
  if (p !== resolve(root) && !p.startsWith(`${resolve(root)}/`)) throw new Error(`path leaves the checkout: ${rel}`);
  return p;
};

/** Runs commands on this machine, in the checkout, with the allowlisted environment only. */
export class HostBench implements Bench {
  readonly kind = 'host' as const;
  private env: Record<string, string>;
  private app: ChildProcess | null = null;
  private appExited = false;
  private readonly services: ServiceSet | null;
  private readonly ownsServices: boolean;
  private servicesUp = false;

  /**
   * `services`: what the profile names (this bench then starts them and removes them), or a set that is already managed
   * by the caller and shared for a while (this bench uses it and leaves it running).
   */
  constructor(
    private readonly dir: string,
    private readonly synthetic: Record<string, string> = {},
    services?: ServiceSpecs | ServiceSet,
  ) {
    // Throws RealCredentialError if a profile value looks like a real credential.
    this.env = { ...planeEnv(synthetic), CI: '1' };
    this.ownsServices = !(services instanceof ServiceSet);
    this.services = services instanceof ServiceSet ? services : services && Object.keys(services).length ? new ServiceSet(services, 'host') : null;
  }

  /** Starts the services on first use, and tells every later command where they are. Throws when one is not ready. */
  private async ready(signal?: AbortSignal): Promise<void> {
    if (!this.services || this.servicesUp) return;
    await this.services.start(signal);
    const found = this.services.env();
    this.env = { ...this.env, ...found, ...interpolate(this.synthetic, found) };
    this.servicesUp = true;
  }

  async exec(command: string, opts: BenchExec = {}): Promise<ExecResult> {
    await this.ready(opts.signal);
    return run('sh', ['-c', command], { cwd: this.dir, env: this.env, timeoutMs: opts.timeoutMs, logFile: opts.logFile, signal: opts.signal, group: true });
  }

  async startApp(command: string, logFile: string): Promise<void> {
    await this.ready();
    mkdirSync(dirname(logFile), { recursive: true });
    const out = openSync(logFile, 'a');
    this.appExited = false;
    this.app = spawn('sh', ['-c', command], { cwd: this.dir, env: this.env, stdio: ['ignore', out, out], detached: true });
    this.app.on('exit', () => (this.appExited = true));
    this.app.on('error', () => (this.appExited = true));
  }

  async probe(url: string): Promise<{ status: number | null; exited: boolean }> {
    try {
      const res = await fetch(url, { signal: AbortSignal.timeout(5000), redirect: 'manual' });
      return { status: res.status, exited: this.appExited };
    } catch {
      return { status: null, exited: this.appExited };
    }
  }

  async appLog(): Promise<void> {
    // Already written to the log file as it arrived.
  }

  runJourneys(o: JourneyRun): Promise<ExecResult> {
    // The runner is the factory's own code, so it runs from the factory's folder; only its target is the candidate.
    return run(process.execPath, [RUNNER_FILES[0]!, o.casesDir], {
      env: { ...this.env, BASE_URL: o.baseUrl, ...(o.capturesDir ? { CAPTURE_DIR: o.capturesDir } : {}), ...(o.openapi ? { OPENAPI_FILE: inside(this.dir, o.openapi) } : {}) },
      timeoutMs: 10 * 60_000,
      signal: o.signal,
    });
  }

  async copyIn(hostPath: string, rel: string): Promise<void> {
    cpSync(hostPath, inside(this.dir, rel), { recursive: true });
  }

  async collect(rel: string, hostDest: string): Promise<boolean> {
    const from = inside(this.dir, rel);
    if (!existsSync(from) || findUnsafeOutput(from)) return false;
    mkdirSync(dirname(hostDest), { recursive: true });
    cpSync(from, hostDest, { recursive: true });
    return true;
  }

  async cutNetwork(): Promise<boolean> {
    return false;
  }

  async stop(): Promise<void> {
    if (this.app?.pid && !this.appExited) {
      try {
        process.kill(-this.app.pid, 'SIGKILL');
      } catch {
        // already gone
      }
    }
    this.app = null;
    if (this.services && this.ownsServices) await this.services.stop();
    this.servicesUp = false;
  }
}

const rand = (): string => randomBytes(4).toString('hex');

/**
 * A throwaway container holding a copy of the candidate. Nothing on the host is mounted, the Docker socket is not passed,
 * and every Docker command runs with the allowlisted environment, never the orchestrator's own.
 */
export class DockerBench implements Bench {
  readonly kind = 'docker' as const;
  private name: string | null = null;
  private envArgs: string[];
  private readonly services: ServiceSet | null;

  constructor(
    private readonly image: string,
    private readonly checkout: string,
    private readonly synthetic: Record<string, string> = {},
    private readonly memory = '4g',
    services: ServiceSpecs = {},
  ) {
    planeEnv(synthetic); // screens the profile's values
    this.envArgs = Object.entries({ ...synthetic, CI: '1' }).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    this.services = Object.keys(services).length ? new ServiceSet(services, 'docker') : null;
  }

  private dock(args: string[], opts: Parameters<typeof run>[2] = {}): Promise<ExecResult> {
    return run('docker', args, { ...opts, env: planeEnv() });
  }

  private async start(): Promise<string> {
    if (this.name) return this.name;
    if (this.services) await this.services.start();
    const name = `tfl-bench-${rand()}`;
    const started = await this.dock(['run', '-d', '--name', name, '--memory', this.memory, '--pids-limit', '2048', '--security-opt', 'no-new-privileges', this.image, 'sleep', 'infinity']);
    if (started.code !== 0) throw new Error(`could not start a verification container from ${this.image}: ${started.stderr.trim().slice(-300)}`);
    this.name = name;
    if (this.services) {
      // The services sit on a network with no route out. The bench joins it and keeps its own way to the registries.
      const joined = await this.dock(['network', 'connect', this.services.network!, name]);
      if (joined.code !== 0) throw new Error(`could not connect the verification container to its services: ${joined.stderr.trim().slice(-200)}`);
      const found = this.services.env();
      this.envArgs = Object.entries({ ...this.synthetic, ...found, ...interpolate(this.synthetic, found), CI: '1' }).flatMap(([k, v]) => ['-e', `${k}=${v}`]);
    }
    await this.copyIn(`${this.checkout}/.`, '.');
    return name;
  }

  async exec(command: string, opts: BenchExec = {}): Promise<ExecResult> {
    const name = await this.start();
    return this.dock(['exec', ...this.envArgs, '-w', '/work', name, 'sh', '-c', command], { logFile: opts.logFile, timeoutMs: opts.timeoutMs, signal: opts.signal });
  }

  async startApp(command: string): Promise<void> {
    const name = await this.start();
    await this.dock(['exec', '-d', ...this.envArgs, '-w', '/work', name, 'sh', '-c', `echo $$ > /tmp/app.pid; exec sh -c ${shq(command)} > /tmp/app.log 2>&1`]);
  }

  async probe(url: string): Promise<{ status: number | null; exited: boolean }> {
    const name = await this.start();
    const r = await this.dock(['exec', name, 'node', '-e', `fetch(${JSON.stringify(url)},{redirect:'manual',signal:AbortSignal.timeout(5000)}).then(r=>console.log(r.status),()=>console.log('none'))`], { timeoutMs: 15_000 });
    const alive = await this.dock(['exec', name, 'sh', '-c', 'kill -0 "$(cat /tmp/app.pid 2>/dev/null)" 2>/dev/null']);
    const status = Number(r.stdout.trim());
    return { status: Number.isFinite(status) && status > 0 ? status : null, exited: alive.code !== 0 };
  }

  async appLog(logFile: string): Promise<void> {
    if (!this.name) return;
    mkdirSync(dirname(logFile), { recursive: true });
    await this.dock(['cp', `${this.name}:/tmp/app.log`, logFile]);
  }

  async runJourneys(o: JourneyRun): Promise<ExecResult> {
    const name = await this.start();
    const id = rand();
    const root = ['exec', '-u', 'root', name];
    // The runner and the cases are owned by root and closed to the candidate's user, so the application cannot read a hidden case.
    await this.dock([...root, 'sh', '-c', `mkdir -p /cases-${id} /captures-${id} && chmod 700 /cases-${id} /captures-${id}`]);
    await this.dock(['cp', `${o.casesDir}/.`, `${name}:/cases-${id}/`]);
    for (const f of RUNNER_FILES) await this.dock(['cp', f, `${name}:/runner/`]);
    const env = ['-e', `BASE_URL=${o.baseUrl}`, ...(o.capturesDir ? ['-e', `CAPTURE_DIR=/captures-${id}`] : []), ...(o.openapi ? ['-e', `OPENAPI_FILE=/work/${o.openapi}`] : [])];
    const r = await this.dock([...root.slice(0, 3), ...env, '-w', '/runner', name, 'node', '/runner/journey-runner.mjs', `/cases-${id}`], { timeoutMs: 10 * 60_000, signal: o.signal });
    if (o.capturesDir) {
      const tmp = `${o.capturesDir}.incoming`;
      rmSync(tmp, { recursive: true, force: true });
      mkdirSync(dirname(tmp), { recursive: true });
      const cp = await this.dock(['cp', `${name}:/captures-${id}`, tmp]);
      if (cp.code === 0 && !findUnsafeOutput(tmp)) cpSync(tmp, o.capturesDir, { recursive: true });
      rmSync(tmp, { recursive: true, force: true });
    }
    await this.dock([...root, 'rm', '-rf', `/cases-${id}`, `/captures-${id}`]);
    return r;
  }

  /**
   * Streams files in as a tar archive that is unpacked by the container's own user. Nothing runs as root, the files belong
   * to the user that will run the commands, and `no-new-privileges` stays on.
   */
  async copyIn(hostPath: string, rel: string): Promise<void> {
    const name = this.name ?? (await this.start());
    const whole = rel === '.';
    if (!whole && (rel.startsWith('/') || rel.split('/').includes('..'))) throw new Error(`path leaves the checkout: ${rel}`);
    if (!whole && basename(hostPath) !== basename(rel)) throw new Error(`cannot rename while copying in: ${hostPath} to ${rel}`);
    const srcDir = whole ? hostPath.replace(/\/\.$/, '') : dirname(hostPath);
    const entry = whole ? '.' : basename(hostPath);
    const destDir = whole || dirname(rel) === '.' ? '/work' : `/work/${dirname(rel)}`;
    const script = 'tar -C "$1" -cf - -- "$2" | docker exec -i "$3" sh -c \'mkdir -p "$1" && tar -C "$1" -xf - --no-same-owner\' sh "$4"';
    // COPYFILE_DISABLE keeps macOS from adding ._ resource files to the archive.
    const r = await run('sh', ['-c', script, 'sh', srcDir, entry, name, destDir], { env: { ...planeEnv(), COPYFILE_DISABLE: '1' }, timeoutMs: 10 * 60_000 });
    if (r.code !== 0) throw new Error(`copying into the container failed: ${(r.stderr || r.stdout).trim().slice(-300)}`);
  }

  async collect(rel: string, hostDest: string): Promise<boolean> {
    if (!this.name || rel.split('/').includes('..') || rel.startsWith('/')) return false;
    const from = `/work/${rel}`;
    // Measure inside the container first: `docker cp` writes everything to the host before any check can run.
    const probe = await this.dock(['exec', this.name, 'sh', '-c', `p=${shq(from)}; [ -e "$p" ] || exit 3; echo "$(find "$p" | wc -l) $(du -sb "$p" | cut -f1)"`]);
    if (probe.code !== 0) return false;
    const [files, bytes] = probe.stdout.trim().split(/\s+/).map(Number);
    if ((files ?? 0) > MAX_OUT_FILES || (bytes ?? 0) > MAX_OUT_BYTES) return false;
    mkdirSync(dirname(hostDest), { recursive: true });
    const cp = await this.dock(['cp', `${this.name}:${from}`, hostDest]);
    if (cp.code !== 0) return false;
    if (findUnsafeOutput(hostDest)) {
      rmSync(hostDest, { recursive: true, force: true });
      return false;
    }
    return true;
  }

  async cutNetwork(): Promise<boolean> {
    const name = await this.start();
    return (await this.dock(['network', 'disconnect', 'bridge', name])).code === 0;
  }

  async stop(): Promise<void> {
    if (this.name) await this.dock(['rm', '-f', '-v', this.name]);
    this.name = null;
    if (this.services) await this.services.stop();
  }
}
