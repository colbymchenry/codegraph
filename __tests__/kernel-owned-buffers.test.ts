/**
 * The kernel's tables come back in buffers whose memory V8 owns, not in
 * external buffers.
 *
 * An external buffer (what napi makes from a Rust `Vec` by default) is freed
 * through a deleter V8 may run on a background thread, and Node then posts the
 * free callback to the buffer's environment from that thread. While a worker's
 * environment is torn down, Node closes the async handle that post signals a
 * moment before it stops signalling it, so an external buffer of a parse
 * worker swept in that moment ends the whole process on Windows (libuv's
 * `!(handle->flags & UV_HANDLE_CLOSING)` assertion, exit 0xC0000409). The
 * race itself cannot be forced from a test; what can be asserted is that the
 * kernel hands back no external buffer: Node marks every external buffer's
 * ArrayBuffer as untransferable, and a buffer V8 owns is not marked.
 *
 * Skips when no kernel binary is staged.
 */

import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as workerThreads from 'worker_threads';
import { getKernel } from '../src/extraction/kernel';
import type { KernelModule } from '../src/extraction/kernel/loader';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelBuilt = fs.existsSync(KERNEL_PATH);

/** Whether Node treats `ab` as memory it may not move: true for an external buffer's. */
function untransferable(ab: ArrayBufferLike): boolean {
  const probe = (workerThreads as { isMarkedAsUntransferable?: (v: unknown) => boolean }).isMarkedAsUntransferable;
  if (probe) return probe(ab);
  try {
    structuredClone(ab, { transfer: [ab as ArrayBuffer] });
    return false;
  } catch {
    return true;
  }
}

const SOURCE = [
  "import { join } from 'path';",
  'export class Greeter {',
  '  greet(name: string): string {',
  "    return join('hello', name);",
  '  }',
  '}',
  'export function main(): void {',
  "  new Greeter().greet('world');",
  '}',
  '',
].join('\n');

describe.skipIf(!kernelBuilt)('the kernel hands back buffers V8 owns', () => {
  it('extractFile: none of the five tables is an external buffer', () => {
    const kernel = getKernel() as KernelModule;
    expect(kernel).not.toBeNull();
    const out = kernel.extractFile('src/greeter.ts', SOURCE, 'typescript') as unknown as Record<string, Buffer>;
    const tables = ['meta', 'nodes', 'edges', 'refs', 'arena'];
    let checked = 0;
    for (const name of tables) {
      const buf = out[name];
      expect(Buffer.isBuffer(buf), name).toBe(true);
      if (buf.length === 0) continue;
      checked++;
      expect(untransferable(buf.buffer), `${name} is an external buffer`).toBe(false);
    }
    // The file has symbols, edges and references: the assertion above ran on real tables.
    expect(checked).toBeGreaterThanOrEqual(4);
  });

  it('the probe itself sees an external buffer', () => {
    // A buffer Node marks untransferable is reported as such, so a pass above is not the probe failing open.
    const ab = new ArrayBuffer(8);
    const mark = (workerThreads as { markAsUntransferable?: (v: object) => void }).markAsUntransferable;
    expect(typeof mark).toBe('function');
    mark!(ab);
    expect(untransferable(ab)).toBe(true);
  });
});
