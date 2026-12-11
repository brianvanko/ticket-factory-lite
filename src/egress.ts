// The registry allowlist that a container with no route out reaches the package registries through. Moved here from
// src/sandbox.ts so the verification container can use it too; the agent sandbox's behaviour is unchanged.
// The allowlist itself is docker/egress/squid.conf: everything it does not list is denied.
import { join } from 'node:path';
import { run } from './util/exec.js';
import { planeEnv } from './util/plane-env.js';

export const EGRESS_IMAGE = 'ubuntu/squid:latest';
export const EGRESS_PORT = 3128;

/** The variables that send a container's HTTP and HTTPS traffic through the allowlist, in both spellings tools read. */
export function egressVariables(url: string): Record<string, string> {
  return { HTTPS_PROXY: url, HTTP_PROXY: url, https_proxy: url, http_proxy: url };
}

/** Docker arguments that start the allowlist container. Pure, so they can be tested without Docker. */
export function egressRunArgs(o: { root: string; name: string; outNet: string }): string[] {
  return ['run', '-d', '--name', o.name, '--network', o.outNet, '-v', `${join(o.root, 'docker/egress/squid.conf')}:/etc/squid/squid.conf:ro`, EGRESS_IMAGE];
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
  }

  /** Removes the container. Safe to call when it was never started. Networks are the caller's to remove. */
  async remove(): Promise<void> {
    await this.docker(['rm', '-f', '-v', this.o.name]);
  }
}
