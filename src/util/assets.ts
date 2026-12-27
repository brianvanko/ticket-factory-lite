// The factory's own prompts, skills and Docker files. A file beside the registry wins; otherwise the one that ships
// with the factory is used, so a registry can live in any folder.
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

export const PACKAGE_ROOT = fileURLToPath(new URL('../..', import.meta.url));

export function assetPath(root: string, rel: string): string {
  const own = join(root, rel);
  return existsSync(own) ? own : join(PACKAGE_ROOT, rel);
}
