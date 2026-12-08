// The agent in a container. Adapted from ticket-factory src/sandbox/launcher.ts (MIT), reduced to one run:
// a read-only root, no capabilities, no Docker socket, no credentials, and no route out except through two sidecars that
// live as long as the run: a model proxy that holds the API key, and a registry allowlist.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { buildClaudeArgs, lineCollector, parseStream, toResult, type AgentRunner, type ClaudeRequest, type ClaudeResult } from './claude.js';
import { run } from './util/exec.js';
import { planeEnv } from './util/plane-env.js';

export interface SandboxOptions {
  /** The factory repository, for docker/agent, docker/proxy and docker/egress. */
  root: string;
  runId: string;
  image: string;
  memory: string;
  /** The real key. It goes to the proxy container by name and to nothing else. */
  apiKey: string;
}

/** Docker arguments for one agent container. Pure, so the hardening can be tested without Docker. */
export function agentContainerArgs(o: { name: string; image: string; memory: string; workspace: string; readOnly: boolean; user: string; modelNet: string; proxyUrl: string; proxyHost: string; egressUrl: string; runToken: string; claudeArgs: string[]; extraEnv?: Record<string, string> }): string[] {
  if (/[:,]/.test(o.workspace)) throw new Error(`refusing to mount a workspace path with a colon or comma: ${o.workspace}`);
  const env: Record<string, string> = {
    // Synthetic profile values first, so none of them can replace what follows.
    ...planeEnv(o.extraEnv ?? {}, {}),
    ANTHROPIC_BASE_URL: o.proxyUrl,
    // Not a credential for the API: only this run's proxy accepts it.
    ANTHROPIC_API_KEY: o.runToken,
    NO_PROXY: o.proxyHost,
    no_proxy: o.proxyHost,
    HTTPS_PROXY: o.egressUrl,
    HTTP_PROXY: o.egressUrl,
    https_proxy: o.egressUrl,
    http_proxy: o.egressUrl,
    GIT_TERMINAL_PROMPT: '0',
  };
  return [
    'run', '--rm', '-i', '--name', o.name,
    '--user', o.user,
    '--read-only',
    '--tmpfs', '/tmp:rw,exec,mode=1777,size=2g',
    '--tmpfs', '/home/agent:rw,exec,mode=1777,size=1g',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', '1024',
    '--memory', o.memory,
    '--network', o.modelNet,
    ...Object.entries(env).flatMap(([k, v]) => ['-e', `${k}=${v}`]),
    '-v', `${o.workspace}:/workspace${o.readOnly ? ':ro' : ''}`,
    '-w', '/workspace',
    o.image,
    'claude', ...o.claudeArgs,
  ];
}

export class DockerClaude implements AgentRunner {
  private readonly id: string;
  private readonly runToken = randomBytes(24).toString('hex');
  private ready: Promise<void> | null = null;

  constructor(private readonly o: SandboxOptions) {
    this.id = `tfl-${o.runId.replace(/[^a-z0-9]/gi, '').toLowerCase()}-${randomBytes(2).toString('hex')}`;
  }

  private get net(): string { return `${this.id}-net`; }
  private get outNet(): string { return `${this.id}-out`; }
  private get proxy(): string { return `${this.id}-proxy`; }
  private get egress(): string { return `${this.id}-egress`; }

  private docker(args: string[], extraEnv: Record<string, string> = {}, timeoutMs = 120_000): ReturnType<typeof run> {
    // The Docker CLI runs with an allowlisted environment. The key is added for the one call that starts the proxy.
    return run('docker', args, { env: { ...planeEnv(), ...extraEnv }, timeoutMs });
  }

  private async must(args: string[], extraEnv: Record<string, string> = {}, timeoutMs?: number): Promise<void> {
    const r = await this.docker(args, extraEnv, timeoutMs);
    if (r.code !== 0) throw new Error(`docker ${args.slice(0, 2).join(' ')} failed: ${r.stderr.trim().slice(-400)}`);
  }

  /** Builds the agent image if missing and starts this run's networks and sidecars. */
  private async ensureInfra(): Promise<void> {
    if ((await this.docker(['image', 'inspect', this.o.image])).code !== 0) {
      await this.must(['build', '-q', '-t', this.o.image, '-f', join(this.o.root, 'docker/agent/Dockerfile'), join(this.o.root, 'docker/agent')], { DOCKER_BUILDKIT: '1' }, 20 * 60_000);
    }
    // The agents' network is internal: it has no route out. Each sidecar also sits on an ordinary bridge, its own way out.
    await this.must(['network', 'create', '--internal', this.net]);
    await this.must(['network', 'create', this.outNet]);
    await this.must(
      ['run', '-d', '--name', this.proxy, '--network', this.outNet, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        // By name, so the key never appears on a command line.
        '-e', 'ANTHROPIC_API_KEY', '-e', 'RUN_TOKEN',
        '-v', `${join(this.o.root, 'docker/proxy/proxy.mjs')}:/proxy.mjs:ro`, 'node:22-alpine', 'node', '/proxy.mjs'],
      { ANTHROPIC_API_KEY: this.o.apiKey, RUN_TOKEN: this.runToken },
    );
    await this.must(['network', 'connect', this.net, this.proxy]);
    await this.must(['run', '-d', '--name', this.egress, '--network', this.outNet, '-v', `${join(this.o.root, 'docker/egress/squid.conf')}:/etc/squid/squid.conf:ro`, 'ubuntu/squid:latest'], {}, 10 * 60_000);
    await this.must(['network', 'connect', this.net, this.egress]);
  }

  async run(req: ClaudeRequest): Promise<ClaudeResult> {
    this.ready ??= this.ensureInfra();
    await this.ready;
    const name = `${this.id}-agent-${randomBytes(3).toString('hex')}`;
    const collect = lineCollector(req.logFile);
    const args = agentContainerArgs({
      name,
      image: this.o.image,
      memory: this.o.memory,
      workspace: req.cwd,
      readOnly: req.readOnly === true,
      user: `${process.getuid?.() ?? 1000}:${process.getgid?.() ?? 1000}`,
      modelNet: this.net,
      proxyUrl: `http://${this.proxy}:8080`,
      proxyHost: this.proxy,
      egressUrl: `http://${this.egress}:3128`,
      runToken: this.runToken,
      extraEnv: req.env,
      // Extra directories do not exist in the container; skills are already inside the workspace.
      claudeArgs: buildClaudeArgs({ ...req, addDirs: [] }),
    });
    try {
      const exec = await run('docker', args, { env: planeEnv(), input: req.prompt, timeoutMs: req.timeoutMs, signal: req.signal, onStdout: collect.onStdout });
      return toResult(parseStream(collect.lines()), exec, req.timeoutMs);
    } finally {
      // Killing the Docker client does not stop the container.
      await this.docker(['rm', '-f', name]);
    }
  }

  /** Removes everything this run started. Safe to call when nothing was started. */
  async dispose(): Promise<void> {
    if (!this.ready) return;
    await this.ready.catch(() => undefined);
    await this.docker(['rm', '-f', '-v', this.proxy, this.egress]);
    await this.docker(['network', 'rm', this.net, this.outNet]);
  }
}
