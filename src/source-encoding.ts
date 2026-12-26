/**
 * How a source file's bytes become text.
 *
 * Source is UTF-8 unless the file says otherwise. MetaEditor saves MQL5 files,
 * and Visual Studio some of its own, as UTF-16 with a byte-order mark; decoded
 * as UTF-8 such a file is NULs and replacement characters, and nothing in it is
 * indexed.
 *
 * Everything that reads a source file has to decode it the same way: the index
 * stores a hash of the text and positions in it, so a reader that decoded the
 * file otherwise would find it changed, or show other code at those lines.
 */
import * as fs from 'fs';

/** The UTF-16 byte order the file's mark declares, or null when it declares none. */
function utf16ByteOrder(bytes: Buffer): 'little' | 'big' | null {
  if (bytes.length < 2) return null;
  if (bytes[0] === 0xfe && bytes[1] === 0xff) return 'big';
  if (bytes[0] !== 0xff || bytes[1] !== 0xfe) return null;
  // `FF FE 00 00` is UTF-32's mark, not a UTF-16 file that starts with a NUL.
  return bytes.length >= 4 && bytes[2] === 0 && bytes[3] === 0 ? null : 'little';
}

/**
 * A source file's text. A UTF-16 file is decoded by its byte-order mark, which
 * stays as the first character, as a UTF-8 file's does. Any other file is
 * decoded as `encoding`.
 */
export function decodeSource(bytes: Buffer, encoding: BufferEncoding = 'utf-8'): string {
  const order = utf16ByteOrder(bytes);
  if (order === null) return bytes.toString(encoding);
  if (order === 'little') return bytes.toString('utf16le');
  // Node decodes little-endian only, and swaps whole units only: a trailing odd byte is no character.
  return Buffer.from(bytes.subarray(0, bytes.length & ~1)).swap16().toString('utf16le');
}

/** Whether a source file's text holds an ASCII `needle`, without decoding a file whose bytes answer it. */
export function sourceIncludes(bytes: Buffer, needle: string): boolean {
  return utf16ByteOrder(bytes) === null ? bytes.includes(needle) : decodeSource(bytes).includes(needle);
}

/** `fs.readFileSync` for a source file's text. Throws what a failed read throws. */
export function readSourceFileSync(file: string): string {
  return decodeSource(fs.readFileSync(file));
}
