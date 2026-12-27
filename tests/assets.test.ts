import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { findSkill } from '../src/skills.js';
import { assetPath, PACKAGE_ROOT } from '../src/util/assets.js';

describe('factory files for a registry kept elsewhere', () => {
  const elsewhere = (): string => mkdtempSync(join(tmpdir(), 'tfl-assets-'));

  it('come from the factory when the registry folder has none', () => {
    const root = elsewhere();
    expect(assetPath(root, 'agents/planner.md')).toBe(join(PACKAGE_ROOT, 'agents/planner.md'));
    expect(findSkill(root, 'tdd')).toContain(join(PACKAGE_ROOT, 'skills'));
  });

  it('are overridden one file at a time', () => {
    const root = elsewhere();
    mkdirSync(join(root, 'agents'));
    writeFileSync(join(root, 'agents', 'planner.md'), 'mine');
    expect(assetPath(root, 'agents/planner.md')).toBe(join(root, 'agents', 'planner.md'));
    expect(assetPath(root, 'agents/reviewer.md')).toBe(join(PACKAGE_ROOT, 'agents/reviewer.md'));
  });
});
