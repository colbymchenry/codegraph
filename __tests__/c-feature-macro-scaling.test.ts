import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { clearCFeatureVariantMemos, isOffByDefault } from '../src/resolution/c-feature-variants';
import type { ResolutionContext } from '../src/resolution/types';

describe('C feature flag searches on a large component', () => {
  const roots: string[] = [];
  afterEach(() => { for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true }); });

  it('does not scan every file once for each absent flag', () => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-c-flags-'));
    roots.push(root);
    const files = Array.from({ length: 80 }, (_, i) => `header${i}.h`);
    for (const file of files) fs.writeFileSync(path.join(root, file), '/* a source header */\n');
    const flags = Array.from({ length: 40 }, (_, i) => `OPTION_${i}`);
    const feature = flags.map((name) => `#ifdef ${name}\nint choose_${name};\n#endif\n`).join('');
    fs.writeFileSync(path.join(root, 'feature.c'), feature);
    files.push('feature.c');
    let searches = 0;
    const read = (file: string): string | null => {
      try { return fs.readFileSync(path.join(root, file), 'utf8'); } catch { return null; }
    };
    const context = {
      getAllFiles: () => files,
      readFile: read,
      scanFile: (file: string) => { searches++; return read(file); },
      fileContains: (file: string, needle: string) => { searches++; return read(file)?.includes(needle) ?? false; },
    } as unknown as ResolutionContext;

    for (let i = 0; i < flags.length; i++) expect(isOffByDefault('feature.c', i * 3 + 2, context)).toBe(true);
    expect(searches).toBeLessThanOrEqual(files.length);

    // Incremental indexing must see a definition added since the prior scan.
    fs.writeFileSync(path.join(root, 'header0.h'), '# define OPTION_0 1\n');
    clearCFeatureVariantMemos(context);
    expect(isOffByDefault('feature.c', 2, context)).toBe(false);
  });
});
