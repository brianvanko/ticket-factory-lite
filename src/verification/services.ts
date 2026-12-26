// Services an application needs in order to be tested: a database, a cache, a queue. A profile names them; the factory
// starts them as throwaway containers for one bench, tells the commands where they are, and removes them afterwards.
//
//   services:
//     postgres:
//       image: postgres:16
//       port: 5432
//       env: { POSTGRES_USER: test, POSTGRES_PASSWORD: test-password, POSTGRES_DB: app_test }
//       ready: { command: "pg_isready -U test", timeoutSeconds: 60 }
//
// A command or a profile `env` value finds a service through two variables per service, named after it in upper case:
// POSTGRES_HOST and POSTGRES_PORT. In an `env` value they are written ${POSTGRES_HOST} and ${POSTGRES_PORT}.
//
// - host mode: the port is published on 127.0.0.1 at a free port, so two runs never collide.
// - docker mode: the service joins a network that has no route out; the verification container joins it too and reaches
//   the service by its name. That network stays attached when the container is taken off the internet for hidden tests.
//
// Images are named by a person in a reviewed profile. Their environment is screened like any other profile value: a
// stand-in password is accepted, anything shaped like a real credential is refused.
import { randomBytes } from 'node:crypto';
import { run, type ExecResult } from '../util/exec.js';
import { planeEnv } from '../util/plane-env.js';
import { scrub } from '../util/scrub.js';

export interface ServiceSpec {
  image: string;
  /** The port the service listens on inside its container. */
  port: number;
  env: Record<string, string>;
  /** Replaces the image's default command. */
  command?: string;
  ready: { command?: string; timeoutSeconds: number };
  memory: string;
}

export type ServiceSpecs = Record<string, ServiceSpec>;

const VAR = (name: string): string => name.toUpperCase().replace(/[^A-Z0-9]/g, '_');
export const serviceVarNames = (name: string): { host: string; port: string } => ({ host: `${VAR(name)}_HOST`, port: `${VAR(name)}_PORT` });

/** Replaces ${NAME} in profile values with what the services turned out to be. An unknown name is left as written. */
export function interpolate(values: Record<string, string>, known: Record<string, string>): Record<string, string> {
  const out: Record<string, string> = {};
  for (const [k, v] of Object.entries(values)) out[k] = v.replace(/\$\{([A-Z][A-Z0-9_]*)\}/g, (all, name: string) => (name in known ? known[name]! : all));
  return out;
}

/** Docker arguments that start one service. Pure, so the shape can be tested without Docker. */
export function serviceRunArgs(o: { container: string; name: string; spec: ServiceSpec; mode: 'host' | 'docker'; network?: string }): string[] {
  if (!/^[a-z][a-z0-9-]*$/.test(o.name)) throw new Error(`"${o.name}" is not a service name`);
  if (!/^[A-Za-z0-9][A-Za-z0-9._/:@-]*$/.test(o.spec.image)) throw new Error(`"${o.spec.image}" is not an image name`);
  // Throws RealCredentialError when a value could be a real credential.
  planeEnv(o.spec.env, {});
  return [
    'run', '-d', '--name', o.container,
    '--memory', o.spec.memory,
    '--pids-limit', '1024',
    '--security-opt', 'no-new-privileges',
    // No mount of any kind: a service gets no file from the host and none from the candidate.
    ...(o.mode === 'host' ? ['-p', `127.0.0.1::${o.spec.port}`] : ['--network', o.network!, '--network-alias', o.name]),
    ...Object.entries(o.spec.env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    o.spec.image,
    ...(o.spec.command ? ['sh', '-c', o.spec.command] : []),
  ];
}

/**
 * A network with no route out. `isolated` also leaves the host without an address on it, so a container cannot reach what
 * the Docker host itself listens on; a daemon too old to know the option gets a plain internal network.
 */
export async function createInternalNetwork(name: string, dock: (args: string[]) => Promise<ExecResult>): Promise<void> {
  let made = await dock(['network', 'create', '--internal', '-o', 'com.docker.network.bridge.gateway_mode_ipv4=isolated', name]);
  if (made.code !== 0 && /gateway.?mode/i.test(made.stderr)) made = await dock(['network', 'create', '--internal', name]);
  if (made.code !== 0) throw new Error(`could not create the internal network ${name}: ${made.stderr.trim().slice(-200)}`);
}

export class ServiceError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ServiceError';
  }
}

/** The services of one bench. Started once, removed with `stop`, never shared between runs. */
export class ServiceSet {
  private readonly id = randomBytes(4).toString('hex');
  private readonly containers = new Map<string, string>();
  private found: Record<string, string> = {};
  private net: string | null = null;
  private started: Promise<void> | null = null;

  constructor(
    private readonly specs: ServiceSpecs,
    private readonly mode: 'host' | 'docker',
  ) {}

  get empty(): boolean {
    return Object.keys(this.specs).length === 0;
  }

  /** The internal network the services are on, in docker mode, once started. */
  get network(): string | null {
    return this.net;
  }

  /** NAME_HOST and NAME_PORT for every service. Empty until `start` has finished. */
  env(): Record<string, string> {
    return { ...this.found };
  }

  private dock(args: string[], timeoutMs = 120_000): Promise<ExecResult> {
    return run('docker', args, { env: planeEnv(), timeoutMs });
  }

  /** Starts every service and waits until each is ready. Safe to call more than once. Throws ServiceError with the reason. */
  start(signal?: AbortSignal): Promise<void> {
    if (this.empty) return Promise.resolve();
    this.started ??= this.up(signal).catch(async (err) => {
      await this.stop();
      throw err;
    });
    return this.started;
  }

  private async up(signal?: AbortSignal): Promise<void> {
    if (this.mode === 'docker') {
      this.net = `tfl-svc-${this.id}`;
      await createInternalNetwork(this.net, (args) => this.dock(args)).catch((err: Error) => {
        throw new ServiceError(err.message);
      });
    }
    for (const [name, spec] of Object.entries(this.specs)) {
      const container = `tfl-svc-${this.id}-${name}`;
      // A first start may have to pull the image.
      const started = await this.dock(serviceRunArgs({ container, name, spec, mode: this.mode, network: this.net ?? undefined }), 15 * 60_000);
      if (started.code !== 0) throw new ServiceError(`service ${name} (${spec.image}) could not be started: ${started.stderr.trim().split('\n').slice(-2).join(' ').slice(0, 300)}`);
      this.containers.set(name, container);
      const vars = serviceVarNames(name);
      if (this.mode === 'docker') this.found = { ...this.found, [vars.host]: name, [vars.port]: String(spec.port) };
      else {
        const mapped = await this.dock(['port', container, String(spec.port)]);
        const hostPort = /:(\d+)\s*$/m.exec(mapped.stdout.trim().split('\n')[0] ?? '')?.[1];
        // A container that has already died has no port either: say that it died, and why, before anything else.
        if (!hostPort) throw new ServiceError((await this.exited(name, container)) ?? `service ${name} did not publish port ${spec.port}`);
        this.found = { ...this.found, [vars.host]: '127.0.0.1', [vars.port]: hostPort };
      }
    }
    for (const [name, spec] of Object.entries(this.specs)) await this.waitReady(name, spec, signal);
  }

  private async waitReady(name: string, spec: ServiceSpec, signal?: AbortSignal): Promise<void> {
    const container = this.containers.get(name)!;
    const deadline = Date.now() + spec.ready.timeoutSeconds * 1000;
    // Ready means the port accepts a connection, asked from inside the service's own network (the same in both modes),
    // and, when the profile gives a command, that the command passes too. Both, because database images run a temporary
    // server while they initialise: it answers a ping on its socket, does not listen on the port, and is then replaced.
    // A command alone would call that temporary server ready.
    const port = ['run', '--rm', '--network', `container:${container}`, 'node:22-alpine', 'node', '-e', `require('net').connect(${spec.port},'127.0.0.1').on('connect',()=>process.exit(0)).on('error',()=>process.exit(1))`];
    const command = spec.ready.command ? ['exec', container, 'sh', '-c', spec.ready.command] : null;
    let last = '';
    while (Date.now() < deadline) {
      if (signal?.aborted) throw new ServiceError(`service ${name}: the run was cancelled`);
      const dead = await this.exited(name, container);
      if (dead) throw new ServiceError(dead);
      const open = await this.dock(port, 30_000);
      if (open.code === 0) {
        if (!command) return;
        const r = await this.dock(command, 30_000);
        if (r.code === 0) return;
        last = (r.stderr || r.stdout).trim().split('\n').slice(-1)[0]?.slice(0, 160) ?? '';
      } else last = `port ${spec.port} does not accept connections yet`;
      await new Promise((res) => setTimeout(res, 1000));
    }
    throw new ServiceError(`service ${name} was not ready after ${spec.ready.timeoutSeconds} s${last ? ` (${last})` : ''}`);
  }

  /** Why a service container is no longer running, with the end of its own output, or null while it runs. */
  private async exited(name: string, container: string): Promise<string | null> {
    const state = await this.dock(['inspect', '--format', '{{.State.Running}} {{.State.ExitCode}}', container], 20_000);
    if (!state.stdout.trim().startsWith('false')) return null;
    const logs = await this.dock(['logs', '--tail', '5', container], 20_000);
    return `service ${name} exited before it was ready (exit ${state.stdout.trim().split(' ')[1] ?? '?'}): ${scrub(`${logs.stdout}\n${logs.stderr}`.trim().split('\n').slice(-2).join(' ')).slice(0, 300)}`;
  }

  /** Removes every container and the network. Safe to call when nothing was started, and more than once. */
  async stop(): Promise<void> {
    const names = [...this.containers.values()];
    this.containers.clear();
    if (names.length) await this.dock(['rm', '-f', '-v', ...names]);
    if (this.net) await this.dock(['network', 'rm', this.net]);
    this.net = null;
    this.started = null;
    this.found = {};
  }
}
