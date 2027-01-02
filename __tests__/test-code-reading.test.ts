/**
 * An answer over many symbols of one Rust file blanks that file once, not once
 * a symbol: a trait with a thousand implementers in one file took over a
 * second to list (#1328).
 */
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import type { Node } from '../src/types';

const blanked = vi.hoisted(() => ({ calls: 0 }));
vi.mock('../src/resolution/rust-scopes', async (original) => {
  const real = await original<typeof import('../src/resolution/rust-scopes')>();
  return { ...real, blankRustCode: (src: string) => { blanked.calls++; return real.blankRustCode(src); } };
});

import { testCodeReading } from '../src/graph/test-code';

describe('testCodeReading', () => {
  let dir: string;
  beforeEach(() => { dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-test-code-')); });
  afterEach(() => fs.rmSync(dir, { recursive: true, force: true }));

  it('reads a Rust file once for all its symbols, and tells its unit tests apart', () => {
    const real = Array.from({ length: 200 }, (_, i) => `struct S${i};`);
    const fake = Array.from({ length: 200 }, (_, i) => `  struct F${i};`);
    fs.mkdirSync(path.join(dir, 'src'));
    fs.writeFileSync(path.join(dir, 'src/store.rs'), [...real, '#[cfg(test)]', 'mod tests {', ...fake, '}', 'struct Last;', ''].join('\n'));
    const isTest = testCodeReading(dir);
    const at = (line: number): boolean =>
      isTest({ id: `n${line}`, kind: 'struct', name: 'S', qualifiedName: 'S', filePath: 'src/store.rs', language: 'rust', startLine: line } as Node);
    blanked.calls = 0;
    const tests = Array.from({ length: 404 }, (_, i) => i + 1).filter(at);
    expect([tests[0], tests[tests.length - 1], tests.length]).toEqual([203, 403, 201]);
    expect(blanked.calls).toBe(1);
  });
});
