/**
 * A source file's text, in the encoding the file is written in.
 *
 * Every file is read as UTF-8 unless `codegraph.json` sets `fallbackEncoding`.
 * With it set, a file that has no byte-order mark and is not valid UTF-8 is
 * decoded with that encoding, so a project may hold files of both kinds.
 *
 * Whatever reads a project's source goes through here: the text shown must be
 * the text indexed, and `contentHash` is over the decoded text, so a reader
 * that decoded otherwise would find every such file changed.
 *
 * The key is read here and not in project-config.ts, which loads the grammar
 * tables: the CLI loads this module at startup.
 */
import { isUtf8 } from 'buffer';
import * as fs from 'fs';
import * as path from 'path';
import { logWarn } from './errors';
import { readRegularFileSync, readSourceBytes, readSourceText } from './file-limits';

/** project-config.ts's PROJECT_CONFIG_FILENAME. */
const CONFIG_FILENAME = 'codegraph.json';

/** By project root, for as long as the config file's mtime holds. */
const configured = new Map<string, { mtimeMs: number; encoding: string | null }>();
const decoders = new Map<string, InstanceType<typeof TextDecoder>>();

/**
 * Validate `fallbackEncoding`: a label `TextDecoder` knows, returned as the
 * encoding's canonical name. Anything else warns and counts as unset; never
 * throws. UTF-8 is what every file is tried as first, so naming it sets nothing.
 */
function parseFallbackEncoding(file: string): string | null {
  let raw: unknown;
  try {
    raw = (JSON.parse(readRegularFileSync(file, 'utf-8')) as { fallbackEncoding?: unknown } | null)?.fallbackEncoding;
  } catch {
    return null; // project-config.ts warns about a file that isn't JSON.
  }
  if (raw === undefined) return null;
  const hint = 'must be the name of a text encoding, like "windows-1250"';
  if (typeof raw !== 'string' || !raw.trim()) {
    logWarn(`Ignoring "fallbackEncoding" in ${CONFIG_FILENAME}: it ${hint}`, { file });
    return null;
  }
  try {
    const { encoding } = new TextDecoder(raw.trim());
    return encoding === 'utf-8' ? null : encoding;
  } catch {
    logWarn(`Ignoring "fallbackEncoding" in ${CONFIG_FILENAME}: "${raw}" is not a known encoding; it ${hint}`, { file });
    return null;
  }
}

/**
 * The project's validated `fallbackEncoding`, mtime-cached: the encoding of its
 * files that are not UTF-8, or null when `codegraph.json` sets none (the
 * zero-config default: all are read as UTF-8).
 */
export function loadFallbackEncoding(rootDir: string): string | null {
  const file = path.join(rootDir, CONFIG_FILENAME);
  let mtimeMs: number | undefined;
  try {
    // Most projects have no config file: don't pay for a thrown ENOENT.
    mtimeMs = fs.statSync(file, { throwIfNoEntry: false })?.mtimeMs;
  } catch {
    mtimeMs = undefined;
  }
  if (mtimeMs === undefined) {
    configured.delete(rootDir);
    return null;
  }
  const known = configured.get(rootDir);
  if (known && known.mtimeMs === mtimeMs) return known.encoding;
  const encoding = parseFallbackEncoding(file);
  configured.set(rootDir, { mtimeMs, encoding });
  return encoding;
}

/** Forget what was read; clearProjectConfigCache calls this. */
export function clearFallbackEncodingCache(): void {
  configured.clear();
}

/** What windows-1252 has at 0x80-0x9F. */
const WINDOWS_1252_C1 = '\u20AC\u0081\u201A\u0192\u201E\u2026\u2020\u2021\u02C6\u2030\u0160\u2039\u0152\u008D\u017D\u008F' +
  '\u0090\u2018\u2019\u201C\u201D\u2022\u2013\u2014\u02DC\u2122\u0161\u203A\u0153\u009D\u017E\u0178';

/** Whether a file starts with a UTF-8 or UTF-16 byte-order mark. */
function hasByteOrderMark(bytes: Buffer): boolean {
  return (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) ||
    (bytes[0] === 0xff && bytes[1] === 0xfe) || (bytes[0] === 0xfe && bytes[1] === 0xff);
}

/** The text of a file's `bytes`; `fallbackEncoding` is loadFallbackEncoding's answer for its project. */
export function decodeSource(bytes: Buffer, fallbackEncoding: string | null): string {
  if (fallbackEncoding === null || hasByteOrderMark(bytes) || isUtf8(bytes)) return bytes.toString('utf-8');
  let decoder = decoders.get(fallbackEncoding);
  if (!decoder) decoders.set(fallbackEncoding, (decoder = new TextDecoder(fallbackEncoding)));
  const text = decoder.decode(bytes);
  // Some Node versions decode windows-1252 as latin1, leaving control
  // characters where the letters and punctuation of 0x80-0x9F belong. A correct
  // decoder emits only the five undefined positions there, which map to themselves.
  return decoder.encoding === 'windows-1252'
    ? text.replace(/[\x80-\x9f]/g, (c) => WINDOWS_1252_C1[c.charCodeAt(0) - 0x80]!)
    : text;
}

// The next two take the encoding, for a caller that reads many files and loads
// it once. Unset, they read straight to a string, with no Buffer in between.

/** `fs.readFileSync(file, 'utf-8')` in the project's encoding. Throws what that throws. */
export function readAsSource(file: string, fallbackEncoding: string | null): string {
  if (fallbackEncoding === null) return fs.readFileSync(file, 'utf-8');
  return decodeSource(fs.readFileSync(file), fallbackEncoding);
}

/** `readSourceText` (file-limits.ts) in the project's encoding: null for what extraction wouldn't take. */
export function readBoundedAsSource(file: string, fallbackEncoding: string | null): string | null {
  if (fallbackEncoding === null) return readSourceText(file);
  const bytes = readSourceBytes(file);
  return bytes === null ? null : decodeSource(bytes, fallbackEncoding);
}

/**
 * {@link readAsSource} for a source file of the project at `rootDir`. Looks
 * `codegraph.json` up on every call: for one file at a time.
 */
export function readSourceFileSync(file: string, rootDir: string): string {
  return readAsSource(file, loadFallbackEncoding(rootDir));
}
