import { describe, expect, it } from 'vitest';
import { getKernel } from '../src/extraction/kernel';
import { maskCppRawStrings } from '../src/extraction/languages/c-cpp';
import { cppPreParseReference } from './cpp-preparse-reference';

const raw = 'u8R"tag(😀\r\nclass HIDDEN_API X {};)tag"';
const hidden = raw.replace(/[^\r\n]/g, '\0');
const kernel = process.env.CODEGRAPH_KERNEL === '0' ? null : getKernel();
const readers = [
  {
    name: 'TypeScript',
    maskRaw: (source: string) => maskCppRawStrings(source).source,
    maskCode(source: string): string {
      const ref = cppPreParseReference();
      ref.__memo.set(null);
      return ref.__internals.maskCppCode(source);
    },
  },
];
if (kernel) {
  const step = (name: string, text: string): string => JSON.parse(kernel.debugPreParseStep!(name, text, ''));
  readers.push({
    name: 'kernel',
    maskRaw: (text) => step('mask_cpp_raw_strings', text),
    maskCode: (text) => step('mask_cpp_code', text),
  });
}

describe.each(readers)('C++ quotes at end of file in $name', ({ maskRaw, maskCode }) => {
  it('still sees other tokens after a failed quote, including across comments', () => {
    const prefix = "1'000 L'broken \\' /* R\"(ignored)\" */ \\' ";
    expect(maskRaw(prefix + raw + '\\')).toBe(prefix + hidden + '\\');
    const tail = '"broken \\" /*x*/ u8\'a\' \\" // y\r\nend\\';
    expect(maskCode(tail)).toBe('"broken \\"       ' + '\x01'.repeat(5) + ' \\"     \r\nend\\');
  });

  it('keeps ordinary escapes and the previous recovery for an unfinished literal', () => {
    const start = '"x\\" \\"';
    for (const end of ['"', '', '\\\\']) {
      const text = start + end;
      expect(maskCode(text)).toBe('\x01'.repeat(text.length));
    }
    expect(maskCode(start + '\\')).toBe(start + '\\');
  });

  // Each escaped quote was tried as another opener. The comments force the
  // scanner to remember a failed search even after it finds a different token.
  it.each(['raw', 'code'])('bounds growth of the %s mask with a dangling backslash', (kind) => {
    const isRaw = kind === 'raw';
    const mask = isRaw ? maskRaw : maskCode;
    const quote = isRaw ? '"' : "'";
    const run = ('\\' + quote).repeat(64);
    function measure(count: number): number {
      const source = (isRaw ? raw : '') + quote + (run + '/*x*/').repeat(count) + '\\';
      const expected = (isRaw ? hidden : '') + quote + (run + (isRaw ? '/*x*/' : '     ')).repeat(count) + '\\';
      expect(mask(source)).toBe(expected);
      return Math.min(...[1, 2, 3].map(() => {
        const start = performance.now();
        mask(source);
        return performance.now() - start;
      }));
    }
    const small = measure(24);
    const large = measure(192);
    expect(large, '8x as many quotes, ' + small.toFixed(2) + ' ms to ' + large.toFixed(2) + ' ms')
      .toBeLessThan(Math.max(20, 24 * small));
  }, 10000);
});
