// Copied from ticket-factory (MIT). See NOTICE.md.
import { basename } from 'node:path';

/**
 * Which path a test runner printed for one test file. Runners print a path that may be longer than the one the plane knows (an
 * absolute path, `./`) or shorter (the run started in a subfolder). A bare file name proves nothing: `util.test.ts` is also the end
 * of `myutil.test.ts`, and `src/a/index.test.ts` and `src/b/index.test.ts` share a name. So a printed path counts for the file only
 * when one is the other on a `/` boundary, and a shorter one counts only when it fits no other file in the output.
 */
const escapeRe = (s: string): string => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const fwd = (s: string): string => s.replace(/\\/g, '/');

/** The printed token for `file` in the runner's output, exactly as printed (so it can go into a regular expression), or null. */
export function printedPath(output: string, file: string): string | null {
  const want = fwd(file).replace(/^\.\//, '');
  const name = basename(want);
  // Every run of path characters that ends in the file's own name. `:` stays out so `file.py::test` gives `file.py`.
  const seen = new Set([...output.matchAll(new RegExp(`[\\w./\\\\@+~-]*${escapeRe(name)}(?![\\w.-])`, 'g'))].map((m) => m[0]));
  const tokens = [...seen].map((printed) => ({ printed, path: fwd(printed).replace(/^\.\//, '') }));
  // The same file: equal, or printed with something in front of it ("./", an absolute directory).
  const longer = tokens.filter((t) => t.path === want || t.path.endsWith(`/${want}`));
  if (longer.length > 0) return longer[0]!.printed;
  // Printed shorter: only if it is a tail of this file's path, and only one such tail is in the output.
  const shorter = tokens.filter((t) => want.endsWith(`/${t.path}`));
  if (shorter.length === 0) return null;
  // `index.test.ts` beside `b/index.test.ts`: the longest tail that fits only this file wins, and a tie between files is ambiguous.
  const longest = Math.max(...shorter.map((t) => t.path.length));
  const best = shorter.filter((t) => t.path.length === longest);
  if (best.length !== 1) return null;
  // A bare name that other printed paths also end with could belong to one of them.
  const others = tokens.filter((t) => t.printed !== best[0]!.printed && t.path.endsWith(`/${best[0]!.path}`));
  return others.length === 0 ? best[0]!.printed : null;
}

/** A regular expression source that matches exactly the printed path of `file`, or null when the output does not show it. */
export function printedPathRe(output: string, file: string): string | null {
  const p = printedPath(output, file);
  return p === null ? null : escapeRe(p);
}

/** What jest's own output says about one file's tests. `verbose` is true when the output lists the file's tests one by one. */
export interface JestFileState {
  /** The file has a PASS or FAIL line. */
  listed: boolean;
  pass: boolean;
  verbose: boolean;
  /** Some test in the file was skipped (known only when `verbose`). */
  skipped: boolean;
  /** Skipped and passed tests in the whole run, from the `Tests:` summary line (null when there is none). */
  runSkipped: number | null;
  runPassed: number | null;
}

/**
 * Reads one file out of jest's output. Without `--verbose` jest prints only `PASS file` and a summary for the whole run, so a skip
 * can only be placed in a file when the output lists tests. The caller decides what to do when it cannot.
 */
export function jestFileState(output: string, printed: string | null): JestFileState {
  const summary = /^\s*Tests:\s+(.*)$/m.exec(output)?.[1] ?? null;
  const runSkipped = summary === null ? null : Number(/(\d+) skipped/.exec(summary)?.[1] ?? 0);
  const runPassed = summary === null ? null : Number(/(\d+) passed/.exec(summary)?.[1] ?? 0);
  const none = { listed: false, pass: false, verbose: false, skipped: false, runSkipped, runPassed };
  if (printed === null) return none;
  const lines = output.split('\n');
  const at = lines.findIndex((l) => new RegExp(`^\\s*(PASS|FAIL)\\s+${escapeRe(printed)}(?![\\w.-])`).test(l));
  if (at < 0) return none;
  const pass = /^\s*PASS\b/.test(lines[at]!);
  const block: string[] = [];
  for (const l of lines.slice(at + 1)) {
    if (/^\s*(PASS|FAIL)\s/.test(l) || /^(Test Suites|Tests|Snapshots|Time|Ran all test suites)\b/.test(l.trim())) break;
    block.push(l);
  }
  const text = block.join('\n');
  const skipped = /○|\bskipped\b/.test(text);
  const verbose = skipped || /[✓✔×✕]/.test(text);
  return { listed: true, pass, verbose, skipped, runSkipped, runPassed };
}
