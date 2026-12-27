// The registry allowlist that a container with no route out reaches the package registries through. Moved here from
// src/sandbox.ts so the verification container can use it too; the agent sandbox's behaviour is unchanged.
// The allowlist itself is docker/egress/squid.conf: everything it does not list is denied.
import { assetPath } from './util/assets.js';
import { join } from 'node:path';
import { run } from './util/exec.js';
import { planeEnv } from './util/plane-env.js';

// Pinned: the multi-platform index of ubuntu/squid (Squid 6.13). Change it on purpose, in a reviewed commit.
export const EGRESS_IMAGE = 'ubuntu/squid@sha256:6a097f68bae708cedbabd6188d68c7e2e7a38cedd05a176e1cc0ba29e3bbe029';
export const EGRESS_PORT = 3128;

/** The variables that send a container's HTTP and HTTPS traffic through the allowlist, in both spellings tools read. */
export function egressVariables(url: string): Record<string, string> {
  return { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url };
}

/** Docker arguments that start the allowlist container. Pure, so they can be tested without Docker. */
export function egressRunArgs(o: { root: string; name: string; outNet: string }): string[] {
  return [
    'run', '-d', '--name', o.name, '--network', o.outNet,
    // Squid as its own user from the start: no capability, nothing writable but a small tmpfs.
    '--user', 'proxy:proxy',
    '--read-only',
    '--tmpfs', '/tmp:rw,mode=1777,size=16m',
    '--cap-drop', 'ALL',
    '--security-opt', 'no-new-privileges',
    '--pids-limit', '64',
    '--memory', '256m',
    // Squid sizes its tables by this limit, and a daemon default can be in the millions.
    '--ulimit', 'nofile=4096:4096',
    '-v', `${assetPath(o.root, 'docker/egress/squid.conf')}:/etc/squid/squid.conf:ro`,
    // The image's entrypoint script writes to the root filesystem. Squid is started directly, in the foreground.
    '--entrypoint', '/usr/sbin/squid',
    EGRESS_IMAGE, '-N', '-f', '/etc/squid/squid.conf',
  ];
}

/**
 * One allowlist container. It sits on an ordinary bridge network, its own way out, which the caller creates and removes,
 * and is connected to the caller's internal network, where containers reach it by name.
 */
export class EgressSidecar {
  constructor(private readonly o: { root: string; name: string; outNet: string }) {}

  get name(): string {
    return this.o.name;
  }

  /** What a container on the internal network puts in its proxy variables. */
  get url(): string {
    return `http://${this.o.name}:${EGRESS_PORT}`;
  }

  private docker(args: string[], timeoutMs = 120_000): ReturnType<typeof run> {
    // The Docker CLI runs with an allowlisted environment, never the orchestrator's own.
    return run('docker', args, { env: planeEnv(), timeoutMs });
  }

  private async must(args: string[], timeoutMs?: number): Promise<void> {
    const r = await this.docker(args, timeoutMs);
    if (r.code !== 0) throw new Error(`docker ${args.slice(0, 2).join(' ')} failed: ${r.stderr.trim().slice(-400)}`);
  }

  /** Starts the container on the outward network and connects it to `internalNet`. A first start may pull the image. */
  async start(internalNet: string): Promise<void> {
    await this.must(egressRunArgs(this.o), 10 * 60_000);
    await this.must(['network', 'connect', internalNet, this.o.name]);
    await this.waitListening();
  }

  private async waitListening(): Promise<void> {
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if ((await this.docker(['exec', this.o.name, 'bash', '-c', `exec 3<>/dev/tcp/127.0.0.1/${EGRESS_PORT}`], 10_000)).code === 0) return;
      await new Promise((r) => setTimeout(r, 200));
    }
    const logs = await this.docker(['logs', '--tail', '5', this.o.name]);
    throw new Error(`the registry allowlist did not start: ${`${logs.stdout}\n${logs.stderr}`.trim().slice(-400)}`);
  }

  /** Removes the container. Safe to call when it was never started. Networks are the caller's to remove. */
  async remove(): Promise<void> {
    await this.docker(['rm', '-f', '-v', this.o.name]);
  }
}
