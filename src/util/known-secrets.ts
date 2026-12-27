// The secrets the secret scanner found, held in memory only, so that they can be taken out of everything the run keeps or
// sends. `scrub` guesses at credentials by their shape; this removes the exact values, whatever their shape.
import { chmodSync, lstatSync, readdirSync, readFileSync, readlinkSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { scrub } from './scrub.js';

export const SECRET_MARK = '[redacted:scanned-secret]';
/** Shorter values would blank out ordinary words. */
const MIN_VALUE = 6;
/** A line of a multi-line secret (a private key) is redacted on its own when it is at least this long. */
const MIN_LINE = 12;
/** The shortest part of a secret that is removed where a text was cut in the middle of it. */
const MIN_FRAGMENT = 8;
const MAX_FILE = 200 * 1024 * 1024;

const json = (s: string): string => JSON.stringify(s).slice(1, -1);

export class KnownSecrets {
  private readonly forms = new Set<string>();
  /** Longest first, so that a whole value goes before a part of it. */
  private ordered: string[] = [];

  get size(): number {
    return this.forms.size;
  }

  add(value: string): void {
    if (value.length < MIN_VALUE) return;
    const lines = value.includes('\n') ? value.split(/\r?\n/).map((l) => l.trim()).filter((l) => l.length >= MIN_LINE && !l.startsWith('-----')) : [];
    for (const v of [value, ...lines]) {
      // As it stands, inside a JSON string (once, and twice for a log that quotes JSON), in a URL, in base64, and as
      // `scrub` leaves it when one of its patterns matched only a part.
      for (const form of [v, json(v), json(json(v)), /* a lone surrogate would throw */ encodeURIComponent(Buffer.from(v).toString()), Buffer.from(v).toString('base64'), scrub(v)]) {
        if (form.replace(/\[redacted[^\]]*\]/g, '').length >= MIN_VALUE) this.forms.add(form);
      }
    }
    this.ordered = [...this.forms].sort((a, b) => b.length - a.length);
  }

  private replace(s: string, forms: string[]): string {
    let out = s;
    for (const f of forms) out = out.split(f).join(SECRET_MARK);
    // A log's tail or a shortened summary can begin or end inside a secret.
    for (const f of forms) {
      for (let n = f.length - 1; n >= MIN_FRAGMENT; n--) {
        if (out.endsWith(f.slice(0, n))) {
          out = out.slice(0, -n) + SECRET_MARK;
          break;
        }
      }
      for (let n = f.length - 1; n >= MIN_FRAGMENT; n--) {
        if (out.startsWith(f.slice(-n))) {
          out = SECRET_MARK + out.slice(n);
          break;
        }
      }
    }
    return out;
  }

  text(s: string): string {
    return this.replace(s, this.ordered);
  }

  /** A copy of plain data with every string redacted, keys included. */
  deep<T>(value: T): T {
    if (this.size === 0) return value;
    if (typeof value === 'string') return this.text(value) as T;
    if (Array.isArray(value)) return value.map((v) => this.deep(v)) as T;
    if (typeof value !== 'object' || value === null) return value;
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [this.text(k), this.deep(v)])) as T;
  }

  /**
   * Redacts every file under a folder, whatever it is called. A file that cannot be rewritten safely (binary and holding a
   * value, too large to read, or unreadable) is removed, and so is a link whose target names a value. Returns how many
   * were removed.
   * Compressed content is not opened.
   */
  tree(dir: string): number {
    if (this.size === 0 || !lstatSync(dir, { throwIfNoEntry: false })) return 0;
    // Files are searched as bytes, so that a binary one is searched too.
    const bytes = this.ordered.map((f) => Buffer.from(f).toString('latin1'));
    let removed = 0;
    let renamed = 0;
    const one = (p: string): void => {
      const st = lstatSync(p);
      if (st.isDirectory()) return walk(p);
      if (st.isSymbolicLink()) {
        const target = readlinkSync(p);
        if (this.text(target) === target) return;
      } else if (!st.isFile()) return;
      else if (st.size <= MAX_FILE) {
        const before = readFileSync(p).toString('latin1');
        const after = this.replace(before, bytes);
        if (after === before) return;
        if (!before.includes('\0')) return writeFileSync(p, Buffer.from(after, 'latin1'));
      }
      rmSync(p);
      removed++;
    };
    const walk = (d: string): void => {
      // Evidence keeps the permissions the candidate gave it.
      const { mode } = lstatSync(d);
      if ((mode & 0o700) !== 0o700) chmodSync(d, mode | 0o700);
      for (const name of readdirSync(d)) {
        let p = join(d, name);
        const safe = this.text(name);
        if (safe !== name) {
          const to = join(d, `redacted-name-${++renamed}`);
          renameSync(p, to);
          p = to;
        }
        try {
          one(p);
        } catch {
          // What cannot be checked is not kept.
          rmSync(p, { recursive: true, force: true });
          removed++;
        }
      }
    };
    walk(dir);
    return removed;
  }
}
