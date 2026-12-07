import { mkdtempSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';

const PREFIX = 'tfl-run-';

/** One temporary folder per run, with the run id in its name, so concurrent runs never share a path. */
export function createRunDir(runId: string): string {
  return realpathSync(mkdtempSync(join(tmpdir(), `${PREFIX}${runId.replace(/[^A-Za-z0-9]/g, '')}-`)));
}

/** Deletes a run folder. It refuses anything that is not a folder this module made, directly under the temp folder. */
export function removeRunDir(dir: string): void {
  if (!basename(dir).startsWith(PREFIX) || dirname(dir) !== realpathSync(tmpdir())) throw new Error(`refusing to delete ${dir}: not a run folder`);
  rmSync(dir, { recursive: true, force: true, maxRetries: 3 });
}
