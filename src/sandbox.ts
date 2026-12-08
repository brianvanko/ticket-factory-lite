// The agent in a container. Adapted from ticket-factory src/sandbox/launcher.ts (MIT), reduced to one run:
// a read-only root, no capabilities, no Docker socket, no credentials, and no route out except through two sidecars that
// live as long as the run: a model proxy that holds the model credential (an Anthropic API key, or AWS credentials for
// Amazon Bedrock), and a registry allowlist.
import { randomBytes } from 'node:crypto';
import { join } from 'node:path';
import { buildClaudeArgs, lineCollector, parseStream, toResult, type AgentRunner, type ClaudeRequest, type ClaudeResult } from './claude.js';
import { ConfigError } from './config.js';
import { run } from './util/exec.js';
import { planeEnv } from './util/plane-env.js';

export interface SandboxOptions {
  /** The factory repository, for docker/agent, docker/proxy and docker/egress. */
  root: string;
  runId: string;
  image: string;
  memory: string;
  /** The real credential. It goes to the proxy container by name and to nothing else. */
  model: ModelAccess;
}

/** How the proxy reaches a model. Whatever it holds stays in the proxy container. */
export type ModelAccess =
  | { kind: 'anthropic'; apiKey: string }
  | {
      kind: 'bedrock';
      region: string;
      /** A Bedrock API key, or signing credentials. One of the two. */
      bearer?: string;
      accessKeyId?: string;
      secretAccessKey?: string;
      sessionToken?: string;
      /** When not empty, the only model ids the proxy forwards. */
      models: string[];
      /** Which Bedrock model or inference profile each Claude Code alias means. Names, not secrets. */
      pins: Record<string, string>;
    };

const PIN_VARS = ['ANTHROPIC_MODEL', 'ANTHROPIC_SMALL_FAST_MODEL', 'ANTHROPIC_DEFAULT_OPUS_MODEL', 'ANTHROPIC_DEFAULT_SONNET_MODEL', 'ANTHROPIC_DEFAULT_HAIKU_MODEL'];
const on = (v: string | undefined): boolean => v !== undefined && v !== '' && v !== '0' && v.toLowerCase() !== 'false';

/**
 * The model access a container-mode agent will use, read from the orchestrator's environment. Bedrock when
 * CLAUDE_CODE_USE_BEDROCK is set, else an Anthropic API key. An AWS profile or a single sign-on session is not usable
 * here: the proxy is a container and gets values, not this machine's AWS configuration.
 */
export function dockerModelAccess(host: NodeJS.ProcessEnv = process.env): ModelAccess {
  if (on(host.CLAUDE_CODE_USE_BEDROCK)) {
    const region = host.AWS_REGION || host.AWS_DEFAULT_REGION || '';
    if (!/^[a-z]{2}(-[a-z]+)+-\d$/.test(region)) throw new ConfigError('Amazon Bedrock needs AWS_REGION (for example us-east-1)');
    const pins = Object.fromEntries(PIN_VARS.filter((k) => host[k]).map((k) => [k, host[k]!]));
    const models = (host.FACTORY_BEDROCK_MODELS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
    if (host.AWS_BEARER_TOKEN_BEDROCK) return { kind: 'bedrock', region, bearer: host.AWS_BEARER_TOKEN_BEDROCK, models, pins };
    if (host.AWS_ACCESS_KEY_ID && host.AWS_SECRET_ACCESS_KEY) return { kind: 'bedrock', region, accessKeyId: host.AWS_ACCESS_KEY_ID, secretAccessKey: host.AWS_SECRET_ACCESS_KEY, ...(host.AWS_SESSION_TOKEN ? { sessionToken: host.AWS_SESSION_TOKEN } : {}), models, pins };
    throw new ConfigError('agent.mode docker with Amazon Bedrock needs AWS_BEARER_TOKEN_BEDROCK, or AWS_ACCESS_KEY_ID and AWS_SECRET_ACCESS_KEY (with AWS_SESSION_TOKEN for temporary credentials). An AWS profile or single sign-on session works in host mode only; `aws configure export-credentials --format env` prints values that work here.');
  }
  if (host.ANTHROPIC_API_KEY) return { kind: 'anthropic', apiKey: host.ANTHROPIC_API_KEY };
  throw new ConfigError('agent.mode docker needs ANTHROPIC_API_KEY, or Amazon Bedrock (CLAUDE_CODE_USE_BEDROCK=1, AWS_REGION and AWS credentials). The credential is given to a per-run proxy and never to the agent container. A local Claude Code session works in host mode only.');
}

/** Docker arguments for one agent container. Pure, so the hardening can be tested without Docker. */
export function agentContainerArgs(o: { name: string; image: string; memory: string; workspace: string; readOnly: boolean; user: string; modelNet: string; proxyUrl: string; proxyHost: string; egressUrl: string; runToken: string; claudeArgs: string[]; extraEnv?: Record<string, string>; bedrock?: { region: string; pins: Record<string, string> } }): string[] {
  if (/[:,]/.test(o.workspace)) throw new Error(`refusing to mount a workspace path with a colon or comma: ${o.workspace}`);
  const env: Record<string, string> = {
    // Synthetic profile values first, so none of them can replace what follows.
    ...planeEnv(o.extraEnv ?? {}, {}),
    // The run token is not a credential for any API: only this run's proxy accepts it.
    ...(o.bedrock
      ? {
          ...o.bedrock.pins,
          CLAUDE_CODE_USE_BEDROCK: '1',
          // Claude Code does not sign: it sends the run token as a bearer token to the proxy, which holds the AWS credentials.
          CLAUDE_CODE_SKIP_BEDROCK_AUTH: '1',
          ANTHROPIC_BEDROCK_BASE_URL: o.proxyUrl,
          AWS_REGION: o.bedrock.region,
          AWS_BEARER_TOKEN_BEDROCK: o.runToken,
        }
      : { ANTHROPIC_BASE_URL: o.proxyUrl, ANTHROPIC_API_KEY: o.runToken }),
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
    const m = this.o.model;
    // Only the variables this kind of access needs, and only those that have a value.
    const secrets: Record<string, string> = m.kind === 'anthropic'
      ? { ANTHROPIC_API_KEY: m.apiKey }
      : Object.fromEntries(Object.entries({ PROVIDER: 'bedrock', BEDROCK_REGION: m.region, BEDROCK_MODELS: m.models.join(','), AWS_BEARER_TOKEN_BEDROCK: m.bearer, AWS_ACCESS_KEY_ID: m.accessKeyId, AWS_SECRET_ACCESS_KEY: m.secretAccessKey, AWS_SESSION_TOKEN: m.sessionToken }).filter((e): e is [string, string] => Boolean(e[1])));
    const proxyEnv = { ...secrets, RUN_TOKEN: this.runToken };
    await this.must(
      ['run', '-d', '--name', this.proxy, '--network', this.outNet, '--read-only', '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges',
        // By name, so no credential ever appears on a command line.
        ...Object.keys(proxyEnv).flatMap((k) => ['-e', k]),
        '-v', `${join(this.o.root, 'docker/proxy')}:/proxy:ro`, 'node:22-alpine', 'node', '/proxy/proxy.mjs'],
      proxyEnv,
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
      ...(this.o.model.kind === 'bedrock' ? { bedrock: { region: this.o.model.region, pins: this.o.model.pins } } : {}),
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
