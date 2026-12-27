// Secret and dependency scanning of the change. Both tools run from images pinned by digest, on a copy of the tree, and
// only what the change adds counts: the base commit is scanned too, and its findings are subtracted.
import { createHash } from 'node:crypto';
import { cpSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { run, type ExecResult } from '../util/exec.js';
import { planeEnv } from '../util/plane-env.js';

export const SCANNER_IMAGES = {
  gitleaks: 'ghcr.io/gitleaks/gitleaks:v8.30.1@sha256:c00b6bd0aeb3071cbcb79009cb16a60dd9e0a7c60e2be9ab65d25e6bc8abbb7f',
  osv: 'ghcr.io/google/osv-scanner:v2.8.1@sha256:d643fe87a1690564aad3675d994a2b602b03ac8284f54ee832b2222d0c0c2612',
} as const;
export type ScannerName = keyof typeof SCANNER_IMAGES;

export interface ScanRequest {
  image: string;
  /** Host folder with `src/` (the tree) and `cfg/` (the factory's own scanner configuration), mounted read-only. */
  dir: string;
  args: string[];
  /** The vulnerability database is online; the secret scanner gets no network at all. */
  network: boolean;
  signal?: AbortSignal;
}
export type ScanRunner = (req: ScanRequest) => Promise<ExecResult>;

export const dockerScan: ScanRunner = (req) => {
  const user = process.getuid ? ['--user', `${process.getuid()}:${process.getgid!()}`] : [];
  return run('docker', ['run', '--rm', ...(req.network ? [] : ['--network', 'none']), '--cap-drop', 'ALL', '--security-opt', 'no-new-privileges', '--read-only', '--tmpfs', '/tmp', '--memory', '2g', ...user, '-e', 'HOME=/tmp', '-v', `${req.dir}:/scan:ro`, req.image, ...req.args], { env: planeEnv(), timeoutMs: 10 * 60_000, signal: req.signal });
};

export interface Finding {
  /** What makes it the same finding in two trees. Never holds the secret itself. */
  key: string;
  /** Tells two occurrences under one key apart. */
  instance: string;
  /** For people and for the agent: rule or advisory, and where. */
  text: string;
  file: string;
}

const clean = (s: unknown): string => String(s ?? '').replace(/[^\x20-\x7e]/g, '?').slice(0, 200);
const rel = (p: unknown): string => String(p ?? '').replace(/^\/scan\/src\/?/, '');

/** `onSecret` is given each value found, for redaction. It is the only way a value leaves this function. */
export function parseGitleaks(json: string, onSecret?: (value: string) => void): Finding[] {
  const list = JSON.parse(json) as { RuleID: string; File: string; StartLine: number; Secret: string }[];
  if (!Array.isArray(list)) throw new Error('unexpected gitleaks report');
  for (const f of list) onSecret?.(String(f.Secret));
  return list.map((f) => ({
    key: `${f.RuleID}:${createHash('sha256').update(String(f.Secret)).digest('hex')}`,
    instance: `${rel(f.File)}:${f.StartLine}`,
    file: rel(f.File),
    text: `secret (rule ${clean(f.RuleID)}) in ${clean(rel(f.File))} line ${Number(f.StartLine) || 0}`,
  }));
}

export function parseOsv(json: string): Finding[] {
  const report = JSON.parse(json) as { results?: { source?: { path?: string }; packages?: { package: { name: string; version: string; ecosystem: string }; groups?: { ids: string[] }[] }[] }[] };
  if (typeof report !== 'object' || report === null || !('results' in report)) throw new Error('unexpected osv-scanner report');
  return (report.results ?? []).flatMap((r) => (r.packages ?? []).flatMap((p) => (p.groups ?? []).map((g) => {
    const id = [...g.ids].sort()[0] ?? 'unknown';
    return {
      key: `${p.package.ecosystem}:${p.package.name}:${id}`,
      // Per version, not per file: moving a lock file adds nothing, a second vulnerable version does.
      instance: p.package.version,
      file: rel(r.source?.path),
      text: `${clean(id)} in ${clean(p.package.name)}@${clean(p.package.version)} (${clean(rel(r.source?.path))})`,
    };
  })));
}

/**
 * OSV-Scanner skips a lock file it cannot parse and reports on the rest, so it says so only on stderr. Such a file counts
 * as a finding: one the base already could not read passes, one the change made unreadable does not.
 */
export function unreadableFiles(stderr: string): Finding[] {
  return [...stderr.matchAll(/Error running \S+ extractor: \/?(?:scan\/src\/)?([^:\n]+):/g)].map((m) => ({ key: `unreadable:${m[1]}`, instance: m[1]!, file: m[1]!, text: `${clean(m[1])} could not be read, so its dependencies were not checked` }));
}

/** The findings the candidate has beyond the base: more distinct occurrences under a key than before. */
export function newFindings(base: Finding[], head: Finding[]): Finding[] {
  const group = (list: Finding[]): Map<string, Map<string, Finding>> => {
    const out = new Map<string, Map<string, Finding>>();
    for (const f of list) (out.get(f.key) ?? out.set(f.key, new Map()).get(f.key)!).set(f.instance, f);
    return out;
  };
  const before = group(base);
  return [...group(head)].flatMap(([key, now]) => {
    const had = before.get(key);
    const extra = now.size - (had?.size ?? 0);
    if (extra <= 0) return [];
    // Name the occurrences the base did not have at that place.
    return [...now].sort((a, b) => Number(had?.has(a[0]) ?? false) - Number(had?.has(b[0]) ?? false)).slice(0, extra).map(([, f]) => f);
  });
}

/** Files by which a repository tells a scanner to look away. They are removed from the copy that is scanned. */
const SUPPRESSIONS = new Set(['.git', '.gitleaksignore', '.gitleaks.toml', 'osv-scanner.toml']);

function stripSuppressions(dir: string): void {
  for (const name of readdirSync(dir)) {
    const p = join(dir, name);
    if (SUPPRESSIONS.has(name.toLowerCase())) rmSync(p, { recursive: true, force: true });
    else if (lstatSync(p).isDirectory()) stripSuppressions(p);
  }
}

export async function scanTree(name: ScannerName, tree: string, runner: ScanRunner, signal?: AbortSignal, onSecret?: (value: string) => void): Promise<Finding[]> {
  const dir = mkdtempSync(join(tmpdir(), 'tfl-scan-'));
  try {
    cpSync(tree, join(dir, 'src'), { recursive: true, verbatimSymlinks: true });
    stripSuppressions(join(dir, 'src'));
    const cfg = join(dir, 'cfg');
    mkdirSync(cfg);
    writeFileSync(join(cfg, 'gitleaks.toml'), '[extend]\nuseDefault = true\n');
    writeFileSync(join(cfg, 'osv.toml'), '');
    const args = name === 'gitleaks'
      // Exit 0 with findings, so that any other exit code means the scan did not happen. `allow` comments are ignored.
      ? ['dir', '/scan/src', '--config', '/scan/cfg/gitleaks.toml', '--ignore-gitleaks-allow', '--report-format', 'json', '--report-path', '-', '--no-banner', '--exit-code', '0', '--log-level', 'error']
      : ['scan', 'source', '--recursive', '--no-ignore', '--allow-no-lockfiles', '--no-resolve', '--config', '/scan/cfg/osv.toml', '--format', 'json', '--verbosity', 'error', '/scan/src'];
    const r = await runner({ image: SCANNER_IMAGES[name], dir, args, network: name === 'osv', signal });
    // The output of the secret scanner holds the secrets: it is parsed here and never logged or written anywhere.
    const fine = !r.timedOut && !r.aborted && !r.truncated && (r.code === 0 || (name === 'osv' && r.code === 1));
    if (!fine) throw new Error(`${name} did not complete (exit ${r.code}${r.timedOut ? ', timed out' : ''})${name === 'osv' ? `: ${clean(r.stderr.trim().slice(-200))}` : ''}`);
    try {
      return name === 'gitleaks' ? parseGitleaks(r.stdout, onSecret) : [...parseOsv(r.stdout), ...unreadableFiles(r.stderr)];
    } catch {
      throw new Error(`${name} returned a report that could not be read`);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}
