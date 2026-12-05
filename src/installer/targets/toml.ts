/**
 * TOML helpers for editing a dotted-key server table (Codex and Grok) or
 * named entries in a server array (Vibe), without reserializing the file.
 *
 * Strategy: treat the file as text. A small structural scan finds each
 * statement — table header, array-of-tables header, key/value — with its
 * key path decoded the way TOML reads it, and skips the lines of a value
 * that spans several (a multiline string, array or inline table). The
 * `[mcp_servers.codegraph]` block (its header line and the lines that follow
 * until the next header or EOF) is spliced in or out. Everything outside
 * that block is preserved verbatim, byte-for-byte.
 *
 * Dotted-table editor limitations (acceptable for its narrow use):
 *   - Only writes a top-level table header. Array-of-tables and sibling
 *     subtables are preserved as opaque blocks (we always write the full
 *     dotted key `[mcp_servers.codegraph]`).
 *   - Doesn't validate sibling TOML — if the file is malformed
 *     elsewhere, our injection won't fix it but won't make it worse.
 *   - Quotes string values with double quotes; escapes `\` and `"`.
 *   - Never rewrites a table written in another form (dotted keys, an
 *     inline table): those are reported as a conflict instead (#2562).
 */

import * as fs from 'fs';
import { atomicWriteFileSync, removeFileUnlessLinked } from './shared';
import type { WriteResult } from './types';

/**
 * Serialize a record into the body lines of a TOML table. Values
 * supported: string, string[]. Other types throw — the codex MCP
 * config only needs these two.
 */
export function serializeTomlTableBody(values: Record<string, string | string[]>): string {
  const lines: string[] = [];
  for (const [key, value] of Object.entries(values)) {
    if (typeof value === 'string') {
      lines.push(`${key} = ${quoteString(value)}`);
    } else if (Array.isArray(value) && value.every((v) => typeof v === 'string')) {
      const parts = value.map(quoteString).join(', ');
      lines.push(`${key} = [${parts}]`);
    } else {
      throw new Error(`Unsupported TOML value type for key "${key}"`);
    }
  }
  return lines.join('\n');
}

function quoteString(s: string): string {
  // TOML basic strings: backslash and double-quote escapes; control
  // chars not expected in our payload (paths/args).
  return '"' + s.replace(/\\/g, '\\\\').replace(/"/g, '\\"') + '"';
}

/**
 * Build a full table block: header line + body. Suitable for direct
 * insertion into a TOML file.
 */
export function buildTomlTable(header: string, values: Record<string, string | string[]>): string {
  return `[${header}]\n${serializeTomlTableBody(values)}`;
}

/**
 * Why a table can't be written the usual way. `defined`: the file already
 * defines the table in a form we don't rewrite (dotted keys, an inline
 * table, an array of tables). `blocked`: a table header can't be added at
 * all, because the parent is set as a value or an array of tables.
 */
export interface TomlConflict {
  kind: 'defined' | 'blocked';
  /** 1-based line of the statement that causes it. */
  line: number;
  /** How that statement is written, for the message. */
  form: 'dotted keys' | 'an inline table' | 'a value' | 'an array of tables';
  /** The dotted key that statement sets, as written in the message. */
  key: string;
}

/**
 * Insert or replace a top-level dotted-key TOML table block in the
 * given file content. Preserves all other content verbatim.
 *
 * The existing table is found however its header line is written —
 * indented, spaced inside the brackets or around the dots, keys quoted,
 * a comment after it, CRLF — and a header-shaped line inside a multiline
 * value is never taken for it (#2562: only a column-0 `[mcp_servers.codegraph]`
 * was found, so an indented one got a second table appended and the file
 * stopped parsing). Further tables of the same name, as that bug left,
 * are removed. The block is written with the file's own line breaks.
 *
 * Returns `'inserted'` when the table was newly added, `'replaced'`
 * when an existing one was rewritten, `'unchanged'` when the
 * existing block already matches `block`, and `'conflict'` (content
 * untouched) when the table is defined in another form or can't be added.
 */
export function upsertTomlTable(
  fileContent: string,
  header: string,
  block: string,
):
  | { content: string; action: 'inserted' | 'replaced' | 'unchanged' }
  | { content: string; action: 'conflict'; conflict: TomlConflict } {
  const layout = layoutOf(fileContent, header.split('.'));
  const conflict = layout.defined ?? layout.blocked;
  if (conflict) return { content: fileContent, action: 'conflict', conflict };

  const eol = tomlLineBreak(fileContent);
  const ours = block.replace(/\r?\n/g, eol);
  const [first, ...duplicates] = layout.tables;

  if (!first) {
    // Insert at end with separating blank line if there's existing content.
    const trimmed = fileContent.trimEnd();
    const sep = trimmed.length > 0 ? eol + eol : '';
    return { content: trimmed + sep + ours + eol, action: 'inserted' };
  }

  const existingBlock = fileContent.substring(first.start, first.end).replace(/(?:\r?\n)+$/, '');
  if (duplicates.length === 0 && existingBlock === ours) {
    return { content: fileContent, action: 'unchanged' };
  }

  let content = fileContent;
  for (const dup of [...duplicates].reverse()) content = spliceBlock(content, dup, null, eol);
  return { content: spliceBlock(keepFinalLineBreak(fileContent, content, eol), first, ours, eol), action: 'replaced' };
}

/** `content` ending with a line break when `original` did (removing the last block drops it). */
function keepFinalLineBreak(original: string, content: string, eol: string): string {
  return content.length > 0 && original.endsWith('\n') && !content.endsWith('\n') ? content + eol : content;
}

/**
 * Remove a top-level dotted-key TOML table block. Returns the
 * possibly-empty new content + an action flag.
 *
 * Removes every definition of the table: each `[header]` block however
 * its line is written, its sub-tables (`[header.env]` alone would leave a
 * server entry with no command), and keys that define it with dotted keys
 * or an inline table. `'conflict'` (content untouched) when it is defined
 * inside a parent's inline table, which can't be edited safely.
 */
export function removeTomlTable(
  fileContent: string,
  header: string,
):
  | { content: string; action: 'removed' | 'not-found' }
  | { content: string; action: 'conflict'; conflict: TomlConflict } {
  const layout = layoutOf(fileContent, header.split('.'));
  if (layout.inParentValue) return { content: fileContent, action: 'conflict', conflict: layout.inParentValue };

  const eol = tomlLineBreak(fileContent);
  const blocks = [...layout.tables, ...layout.subTables];
  const removals = [
    ...blocks.map((b) => ({ ...b, isBlock: true })),
    ...layout.keys.map((k) => ({ start: k.start, end: k.end, isBlock: false })),
  ].sort((a, b) => b.start - a.start);
  if (removals.length === 0) return { content: fileContent, action: 'not-found' };

  let content = fileContent;
  for (const r of removals) {
    content = r.isBlock ? spliceBlock(content, r, null, eol) : content.slice(0, r.start) + content.slice(r.end);
  }
  return { content: keepFinalLineBreak(fileContent, content, eol), action: 'removed' };
}

/**
 * Whether the file defines the table in any form — a `[header]` block
 * however it is written, a sub-table of it, dotted keys, or an inline
 * table. What a Codex install counts as "already configured".
 */
export function tomlDefinesTable(fileContent: string, header: string): boolean {
  const layout = layoutOf(fileContent, header.split('.'));
  return layout.tables.length > 0 || layout.subTables.length > 0 || layout.defined !== null;
}

/** What a write or removal did to the file, and what the user should know about it. */
interface TomlFileResult {
  file: WriteResult['files'][number];
  note?: string;
}

/**
 * Write the `[header]` table `block` into `file`, creating the file if needed.
 * With `keepExisting`, a `[header]` table already there is left as it is: it's
 * the user's, however it differs from `block`.
 *
 * Never appends a second definition: a table defined twice makes the whole
 * file invalid TOML, and the agent then loads none of it (#2562). A definition
 * in another form is left as written, with a note. A parent that rules the
 * table out throws, with nothing changed.
 */
export function writeTomlTable(
  file: string,
  header: string,
  block: string,
  options: { keepExisting?: boolean } = {},
): TomlFileResult {
  // Single read — `existing === ''` derives both "is the file empty or absent"
  // and "what was its content," avoiding a TOCTOU window between two
  // `fs.existsSync` calls.
  const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf-8') : '';
  const created = existing.length === 0;
  const result = upsertTomlTable(existing, header, block);

  if (result.action === 'conflict') {
    const { conflict } = result;
    if (conflict.kind === 'defined') {
      // The user's own entry, in a form CodeGraph doesn't rewrite: it already
      // configures the agent, so it is left exactly as written.
      return {
        file: { path: file, action: 'unchanged' },
        note: `Left the ${header} entry in ${file} as you wrote it (${conflict.form}, line ${conflict.line}): CodeGraph only rewrites a [${header}] table.`,
      };
    }
    throw new Error(
      `${file} sets ${conflict.key} as ${conflict.form} (line ${conflict.line}), so a [${header}] table can't be added without breaking the file. ` +
      `Nothing was changed: add CodeGraph's server to ${conflict.key} yourself, or rewrite it as [${conflict.key}.<name>] tables, then run this again.`,
    );
  }
  if (result.action === 'unchanged' || (result.action === 'replaced' && options.keepExisting)) {
    return { file: { path: file, action: 'unchanged' } };
  }
  atomicWriteFileSync(file, result.content);
  return { file: { path: file, action: created ? 'created' : 'updated' } };
}

/**
 * Take every definition of the table out of `file`. A file left with nothing
 * in it is deleted, or emptied through a symbolic link (#2721). A definition
 * that can't be edited stays, with a note saying so.
 */
export function deleteTomlTable(file: string, header: string): TomlFileResult {
  if (!fs.existsSync(file)) return { file: { path: file, action: 'not-found' } };
  const content = fs.readFileSync(file, 'utf-8');
  const result = removeTomlTable(content, header);
  if (result.action === 'conflict') {
    const { conflict } = result;
    return {
      file: { path: file, action: 'not-found' },
      note: `${file} sets ${header} inside ${conflict.key} (${conflict.form}, line ${conflict.line}), which CodeGraph can't edit safely. Remove it from there yourself.`,
    };
  }
  if (result.action === 'not-found') return { file: { path: file, action: 'not-found' } };
  if (result.content.trim() === '') {
    removeFileUnlessLinked(file, '');
  } else {
    atomicWriteFileSync(file, result.content.trimEnd() + tomlLineBreak(content));
  }
  return { file: { path: file, action: 'removed' } };
}

/** The line break `content` uses (its first one); `\n` when it has none. */
export function tomlLineBreak(content: string): '\n' | '\r\n' {
  const nl = content.indexOf('\n');
  return nl > 0 && content[nl - 1] === '\r' ? '\r\n' : '\n';
}

/**
 * Replace (or, with `replacement` null, remove) the block at `range`,
 * rejoining what's around it with one blank line, in the file's line
 * breaks — the shape the installer has always left.
 */
function spliceBlock(content: string, range: { start: number; end: number }, replacement: string | null, eol: string): string {
  const before = content.substring(0, range.start).replace(/(?:\r?\n)+$/, '');
  const after = content.substring(range.end).replace(/^(?:\r?\n)+/, '');
  if (replacement === null) return before + (before && after ? eol + eol : '') + after;
  return before + (before ? eol + eol : '') + replacement + (after ? eol + eol : eol) + after;
}

// ---------------------------------------------------------------------------
// Structure scan
// ---------------------------------------------------------------------------

interface TomlStatement {
  kind: 'table' | 'array-table' | 'key';
  /** The decoded key path; for a key, including the table it sits in. Null when unreadable. */
  path: string[] | null;
  /** The table a key sits in (for a header, its own path). */
  table: string[] | null;
  /** Offset of the statement's first line. */
  start: number;
  /** Offset just past the statement's last line (its line break included). */
  end: number;
  /** 1-based line of the statement's first line. */
  line: number;
  /** For a key: whether its value is an inline table (`{`). */
  inlineTable?: boolean;
}

interface TableLayout {
  /** `[path]` blocks: from the header line to the next header or EOF. */
  tables: Array<{ start: number; end: number }>;
  /** Blocks of headers below `path` (`[path.env]`, `[[path.x]]`). */
  subTables: Array<{ start: number; end: number }>;
  /** Key statements that define `path` outside its own blocks. */
  keys: TomlStatement[];
  /** The first definition of `path` in a form other than a `[path]` block. */
  defined: TomlConflict | null;
  /** The first statement that makes a `[path]` header invalid. */
  blocked: TomlConflict | null;
  /** `path` set inside a parent's value (e.g. `mcp_servers = { codegraph = … }`). */
  inParentValue: TomlConflict | null;
}

function layoutOf(content: string, path: string[]): TableLayout {
  const statements = scanTomlStatements(content);
  // A header's block runs to the end of its last key, so blank and comment
  // lines before the next header (a comment heading the next table) stay
  // with what follows.
  const blockOf = (i: number) => {
    let end = statements[i]!.end;
    for (let j = i + 1; j < statements.length && statements[j]!.kind === 'key'; j++) end = statements[j]!.end;
    return { start: statements[i]!.start, end };
  };
  const layout: TableLayout = { tables: [], subTables: [], keys: [], defined: null, blocked: null, inParentValue: null };
  const keyText = path.join('.');

  statements.forEach((s, i) => {
    if (!s.path) return;
    if (s.kind !== 'key') {
      if (s.kind === 'table' && samePath(s.path, path)) {
        layout.tables.push(blockOf(i));
      } else if (startsWithPath(s.path, path)) {
        // `[path.env]`, `[[path.x]]` — and `[[path]]`, which also defines the
        // table as an array of tables we don't rewrite.
        layout.subTables.push(blockOf(i));
        if (samePath(s.path, path)) {
          const conflict: TomlConflict = { kind: 'defined', line: s.line, form: 'an array of tables', key: keyText };
          layout.defined ??= conflict;
          layout.blocked ??= { ...conflict, kind: 'blocked' };
        }
      } else if (s.kind === 'array-table' && startsWithPath(path, s.path)) {
        layout.blocked ??= { kind: 'blocked', line: s.line, form: 'an array of tables', key: s.path.join('.') };
      }
      return;
    }
    // A key inside the table's own blocks is its body, not a definition.
    if (s.table && startsWithPath(s.table, path)) return;
    if (startsWithPath(s.path, path)) {
      layout.keys.push(s);
      const form = s.path.length > path.length ? 'dotted keys' : s.inlineTable ? 'an inline table' : 'a value';
      layout.defined ??= { kind: 'defined', line: s.line, form, key: s.path.join('.') };
    } else if (startsWithPath(path, s.path)) {
      // A parent set as a value: `mcp_servers = { … }`. No `[path]` header
      // can follow it, and anything of ours inside it can't be edited.
      const conflict: TomlConflict = {
        kind: 'blocked', line: s.line, form: s.inlineTable ? 'an inline table' : 'a value', key: s.path.join('.'),
      };
      layout.blocked ??= conflict;
      const text = content.substring(s.start, s.end);
      const last = path[path.length - 1]!;
      if (new RegExp(String.raw`(^|[{,.\s])["']?${escapeRegExp(last)}["']?\s*[=.]`).test(text.slice(text.indexOf('=') + 1))) {
        layout.inParentValue ??= { ...conflict, kind: 'defined' };
        layout.defined ??= { ...conflict, kind: 'defined' };
      }
    }
  });
  return layout;
}

function samePath(a: readonly string[], b: readonly string[]): boolean {
  return a.length === b.length && a.every((x, i) => x === b[i]);
}

function startsWithPath(a: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= a.length && prefix.every((x, i) => x === a[i]);
}

function escapeRegExp(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Split `content` into statements. A line counts only when it starts
 * outside a multiline value; the lines of a value that spans several are
 * folded into the key statement that opened it.
 */
function scanTomlStatements(content: string): TomlStatement[] {
  const statements: TomlStatement[] = [];
  const state: TomlLexState = { multilineString: null, arrayDepth: 0, inlineTableDepth: 0 };
  let table: string[] | null = [];
  let open: TomlStatement | null = null;
  let lineStart = 0;
  let line = 1;

  while (lineStart < content.length) {
    const newlineIdx = content.indexOf('\n', lineStart);
    const lineEnd = newlineIdx === -1 ? content.length : newlineIdx;
    const next = newlineIdx === -1 ? content.length : newlineIdx + 1;
    const text = content.slice(lineStart, lineEnd);
    const clean = state.multilineString === null && state.arrayDepth === 0 && state.inlineTableDepth === 0;

    if (!clean) {
      if (open) open.end = next;
    } else {
      open = null;
      if (isTomlTableHeader(text)) {
        const parsed = parseTableHeader(text);
        table = parsed.path;
        statements.push({ kind: parsed.array ? 'array-table' : 'table', path: parsed.path, table, start: lineStart, end: next, line });
      } else {
        const key = parseKeyValueStart(text);
        if (key) {
          open = {
            kind: 'key',
            path: key.path && table ? [...table, ...key.path] : null,
            table,
            start: lineStart,
            end: next,
            line,
            inlineTable: key.inlineTable,
          };
          statements.push(open);
        }
      }
    }

    scanTomlLine(text, state);
    lineStart = next;
    line++;
  }
  return statements;
}

/** `[a.b]` / `[[a.b]]` (already known to be a header line) → its decoded path. */
function parseTableHeader(text: string): { array: boolean; path: string[] | null } {
  let i = skipWs(text, 0) + 1;
  const array = text[i] === '[';
  if (array) i++;
  const key = parseDottedKey(text, skipWs(text, i));
  return { array, path: key ? key.path : null };
}

/** `key = …` at the start of a line → the key's decoded path. */
function parseKeyValueStart(text: string): { path: string[] | null; inlineTable: boolean } | null {
  const start = skipWs(text, 0);
  if (start >= text.length || text[start] === '#' || text[start] === '\r') return null;
  const key = parseDottedKey(text, start);
  if (!key) return null;
  const eq = skipWs(text, key.end);
  if (text[eq] !== '=') return null;
  return { path: key.path, inlineTable: text[skipWs(text, eq + 1)] === '{' };
}

function skipWs(text: string, i: number): number {
  while (i < text.length && (text[i] === ' ' || text[i] === '\t')) i++;
  return i;
}

/**
 * A dotted key at `i`: bare parts, `"basic"` parts (escapes decoded) and
 * `'literal'` parts, joined by dots with optional spaces around them.
 * Returns the decoded parts and the offset just past the key, or null.
 */
function parseDottedKey(text: string, i: number): { path: string[]; end: number } | null {
  const path: string[] = [];
  for (;;) {
    const part = parseKeyPart(text, i);
    if (!part) return null;
    path.push(part.value);
    const dot = skipWs(text, part.end);
    if (text[dot] !== '.') return { path, end: part.end };
    i = skipWs(text, dot + 1);
  }
}

function parseKeyPart(text: string, i: number): { value: string; end: number } | null {
  const ch = text[i];
  if (ch === '"') {
    let j = i + 1;
    while (j < text.length && text[j] !== '"') j += text[j] === '\\' ? 2 : 1;
    if (j >= text.length) return null;
    const value = decodeBasicString(text.slice(i + 1, j));
    return value === null ? null : { value, end: j + 1 };
  }
  if (ch === "'") {
    const j = text.indexOf("'", i + 1);
    return j === -1 ? null : { value: text.slice(i + 1, j), end: j + 1 };
  }
  let j = i;
  while (j < text.length && /[A-Za-z0-9_-]/.test(text[j]!)) j++;
  return j === i ? null : { value: text.slice(i, j), end: j };
}

const SIMPLE_ESCAPES: Record<string, string> = {
  b: String.fromCharCode(8), t: String.fromCharCode(9), n: String.fromCharCode(10), f: String.fromCharCode(12),
  r: String.fromCharCode(13), e: String.fromCharCode(27), '"': '"', '\\': '\\',
};

/** The value of a TOML basic string's body, or null for an invalid escape. */
function decodeBasicString(raw: string): string | null {
  let out = '';
  for (let i = 0; i < raw.length; i++) {
    if (raw[i] !== '\\') {
      out += raw[i];
      continue;
    }
    const esc = raw[++i] ?? '';
    if (esc in SIMPLE_ESCAPES) {
      out += SIMPLE_ESCAPES[esc];
      continue;
    }
    const width = esc === 'x' ? 2 : esc === 'u' ? 4 : esc === 'U' ? 8 : 0;
    const hex = raw.slice(i + 1, i + 1 + width);
    if (width === 0 || hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) return null;
    const codePoint = parseInt(hex, 16);
    if (codePoint > 0x10ffff || (codePoint >= 0xd800 && codePoint <= 0xdfff)) return null;
    out += String.fromCodePoint(codePoint);
    i += width;
  }
  return out;
}

type MultilineStringDelimiter = '"""' | "'''";

interface TomlLexState {
  multilineString: MultilineStringDelimiter | null;
  arrayDepth: number;
  inlineTableDepth: number;
}

const TOML_KEY_PART = String.raw`(?:[A-Za-z0-9_-]+|"(?:\\.|[^"\\])*"|'[^']*')`;
const TOML_DOTTED_KEY = String.raw`${TOML_KEY_PART}(?:[ \t]*\.[ \t]*${TOML_KEY_PART})*`;
const TOML_TABLE = String.raw`\[[ \t]*${TOML_DOTTED_KEY}[ \t]*\]`;
const TOML_ARRAY_TABLE = String.raw`\[\[[ \t]*${TOML_DOTTED_KEY}[ \t]*\]\]`;
const TOML_TABLE_HEADER = new RegExp(
  String.raw`^[ \t]*(?:${TOML_TABLE}|${TOML_ARRAY_TABLE})[ \t]*(?:#.*)?\r?$`
);

function isTomlTableHeader(line: string): boolean {
  return TOML_TABLE_HEADER.test(line);
}

/** Track value constructs that may legally span lines so bracket-shaped string
 * content and nested arrays cannot be mistaken for sibling table headers. */
function scanTomlLine(line: string, state: TomlLexState): void {
  for (let i = 0; i < line.length;) {
    if (state.multilineString !== null) {
      const end = findMultilineStringEnd(line, i, state.multilineString);
      if (end === -1) return;
      i = end + state.multilineString.length;
      // TOML permits one or two quote characters after a multiline string's closing delimiter.
      while (i < line.length && i < end + 5 && line[i] === state.multilineString[0]) i++;
      state.multilineString = null;
      continue;
    }

    if (line[i] === '#') return;

    const multiline = line.startsWith('"""', i)
      ? '"""'
      : line.startsWith("'''", i)
        ? "'''"
        : null;
    if (multiline !== null) {
      state.multilineString = multiline;
      i += multiline.length;
      continue;
    }

    const ch = line[i]!;
    if (ch === '"' || ch === "'") {
      i = skipSingleLineString(line, i, ch);
      continue;
    }
    if (ch === '[') state.arrayDepth++;
    else if (ch === ']' && state.arrayDepth > 0) state.arrayDepth--;
    else if (ch === '{') state.inlineTableDepth++;
    else if (ch === '}' && state.inlineTableDepth > 0) state.inlineTableDepth--;
    i++;
  }
}

function findMultilineStringEnd(
  line: string,
  from: number,
  delimiter: MultilineStringDelimiter,
): number {
  let end = line.indexOf(delimiter, from);
  while (delimiter === '"""' && end !== -1 && isBackslashEscaped(line, end)) {
    end = line.indexOf(delimiter, end + 1);
  }
  return end;
}

function isBackslashEscaped(line: string, index: number): boolean {
  let backslashes = 0;
  for (let i = index - 1; i >= 0 && line[i] === '\\'; i--) backslashes++;
  return backslashes % 2 === 1;
}

function skipSingleLineString(line: string, start: number, quote: '"' | "'"): number {
  for (let i = start + 1; i < line.length; i++) {
    if (quote === '"' && line[i] === '\\') {
      i++;
      continue;
    }
    if (line[i] === quote) return i + 1;
  }
  return line.length;
}

// ---------------------------------------------------------------------------
// Strict scan for named arrays of tables
// ---------------------------------------------------------------------------

type TomlRange = [number, number];

export type TomlValue =
  | { kind: 'string'; value: string; range: TomlRange }
  | { kind: 'boolean'; value: boolean; range: TomlRange }
  | { kind: 'array'; elements: TomlValue[]; commas: number[]; range: TomlRange }
  | { kind: 'inline-table'; fields: ReadonlyMap<string, TomlValue>; range: TomlRange }
  | { kind: 'scalar'; range: TomlRange };

export interface TomlArrayTable {
  fields: ReadonlyMap<string, TomlValue>;
  ranges: TomlRange[];
}

export type TomlRootArray =
  | { kind: 'absent' }
  | { kind: 'table' }
  | { kind: 'value'; value: TomlValue }
  | { kind: 'tables'; tables: TomlArrayTable[] };

interface ScannedTable {
  kind: 'table';
  declaration: 'explicit' | 'implicit' | 'dotted';
  entries: Map<string, ScannedEntry>;
  ranges?: TomlRange[];
}

type ScannedEntry =
  | ScannedTable
  | { kind: 'tables'; tables: ScannedTable[] }
  | { kind: 'value'; value: TomlValue };

function scannedTable(declaration: ScannedTable['declaration'], ranges?: TomlRange[]): ScannedTable {
  return { kind: 'table', declaration, entries: new Map(), ranges };
}

function directFields(table: ScannedTable): ReadonlyMap<string, TomlValue> {
  const fields = new Map<string, TomlValue>();
  for (const [key, entry] of table.entries) {
    if (entry.kind === 'value') fields.set(key, entry.value);
  }
  return fields;
}

function defineTomlValue(table: ScannedTable, path: string[], value: TomlValue): void {
  let parent = table;
  for (const key of path.slice(0, -1)) {
    let child = parent.entries.get(key);
    if (!child) {
      child = scannedTable('dotted', parent.ranges);
      parent.entries.set(key, child);
    }
    if (child.kind !== 'table' || child.declaration === 'explicit') {
      throw new Error(`TOML key "${path.join('.')}" redefines a table or value`);
    }
    child.declaration = 'dotted';
    parent = child;
  }
  const last = path[path.length - 1]!;
  if (parent.entries.has(last)) throw new Error(`TOML key "${path.join('.')}" is defined more than once`);
  parent.entries.set(last, { kind: 'value', value });
}

function defineTomlTable(root: ScannedTable, path: string[], array: boolean, arrayKey: string): ScannedTable {
  let parent = root;
  for (let i = 0; i < path.length; i++) {
    const key = path[i]!;
    const last = i === path.length - 1;
    let child = parent.entries.get(key);
    if (last && array) {
      if (!child) {
        child = { kind: 'tables', tables: [] };
        parent.entries.set(key, child);
      }
      if (child.kind !== 'tables') throw new Error(`TOML table "${path.join('.')}" redefines a value`);
      const ranges = path.length === 1 && key === arrayKey ? [] : parent.ranges;
      const table = scannedTable('explicit', ranges);
      child.tables.push(table);
      return table;
    }
    if (!child) {
      child = scannedTable(last ? 'explicit' : 'implicit', parent.ranges);
      parent.entries.set(key, child);
    } else if (child.kind === 'tables' && !last) {
      child = child.tables[child.tables.length - 1]!;
    } else if (child.kind !== 'table') {
      throw new Error(`TOML table "${path.join('.')}" redefines a value`);
    } else if (last) {
      if (child.declaration !== 'implicit') throw new Error(`TOML table "${path.join('.')}" is defined more than once`);
      child.declaration = 'explicit';
    }
    parent = child;
  }
  return parent;
}

class TomlReader {
  constructor(private readonly content: string, public position: number, private readonly end: number) {}

  private fail(reason: string): never {
    const line = this.content.slice(0, this.position).split('\n').length;
    throw new Error(`Invalid TOML at line ${line}: ${reason}`);
  }

  private peek(): string {
    return this.position < this.end ? this.content[this.position]! : '';
  }

  private take(char: string): void {
    if (this.peek() !== char) this.fail(`expected "${char}"`);
    this.position++;
  }

  skipSpaces(): void {
    while (this.peek() === ' ' || this.peek() === '\t') this.position++;
  }

  private skipComment(): void {
    this.take('#');
    while (this.peek() && this.peek() !== '\n' && this.peek() !== '\r') {
      const code = this.peek().charCodeAt(0);
      if ((code < 0x20 && code !== 9) || code === 0x7f) this.fail('invalid control character in comment');
      this.position++;
    }
  }

  skipTrivia(): void {
    while (this.position < this.end) {
      this.skipSpaces();
      if (this.peek() === '#') this.skipComment();
      if (this.peek() === '\r') {
        this.position++;
        if (this.peek() !== '\n') this.fail('expected a line feed after carriage return');
      }
      if (this.peek() === '\n') {
        this.position++;
        continue;
      }
      break;
    }
  }

  finishStatement(): void {
    this.skipSpaces();
    if (this.peek() === '#') this.skipComment();
    if (this.peek() === '\r') {
      this.position++;
      if (this.peek() !== '\n') this.fail('expected a line feed after carriage return');
    }
    if (this.peek() === '\n') this.position++;
    if (this.position !== this.end) this.fail('unexpected text after statement');
  }

  key(): string[] {
    const path: string[] = [];
    for (;;) {
      this.skipSpaces();
      const ch = this.peek();
      if (ch === '"' || ch === "'") {
        path.push(this.string(false).value);
      } else {
        const start = this.position;
        while (/[A-Za-z0-9_-]/.test(this.peek()) && this.peek()) this.position++;
        if (this.position === start) this.fail('expected a key');
        path.push(this.content.slice(start, this.position));
      }
      this.skipSpaces();
      if (this.peek() !== '.') return path;
      this.position++;
    }
  }

  header(array: boolean): { path: string[]; range: TomlRange } {
    this.skipSpaces();
    const start = this.position;
    this.take('[');
    if (array) this.take('[');
    const path = this.key();
    this.skipSpaces();
    this.take(']');
    if (array) this.take(']');
    const end = this.position;
    this.finishStatement();
    return { path, range: [start, end] };
  }

  keyValue(): { path: string[]; value: TomlValue; range: TomlRange } {
    this.skipSpaces();
    const start = this.position;
    const path = this.key();
    this.take('=');
    this.skipSpaces();
    const value = this.value();
    const end = this.position;
    this.finishStatement();
    return { path, value, range: [start, end] };
  }

  private string(multilineAllowed: boolean): Extract<TomlValue, { kind: 'string' }> {
    const start = this.position;
    const quote = this.peek();
    const multiline = multilineAllowed && this.content.slice(start, start + 3) === quote.repeat(3);
    this.position += multiline ? 3 : 1;
    if (multiline && this.peek() === '\r' && this.content[this.position + 1] === '\n') this.position += 2;
    else if (multiline && this.peek() === '\n') this.position++;
    let value = '';

    while (this.position < this.end) {
      const ch = this.peek();
      if (ch === quote) {
        if (!multiline) {
          this.position++;
          return { kind: 'string', value, range: [start, this.position] };
        }
        let count = 0;
        while (this.content[this.position + count] === quote && this.position + count < this.end) count++;
        if (count >= 3) {
          if (count > 5) this.fail('too many quotes at the end of a multiline string');
          value += quote.repeat(count - 3);
          this.position += count;
          return { kind: 'string', value, range: [start, this.position] };
        }
        value += quote.repeat(count);
        this.position += count;
        continue;
      }
      if (quote === '"' && ch === '\\') {
        let next = this.position + 1;
        while (this.content[next] === ' ' || this.content[next] === '\t') next++;
        if (multiline && (this.content[next] === '\n' || (
          this.content[next] === '\r' && this.content[next + 1] === '\n'
        ))) {
          this.position = next;
          while (this.position < this.end && /[ \t\r\n]/.test(this.peek())) {
            if (this.peek() === '\r' && this.content[this.position + 1] !== '\n') this.fail('invalid line ending');
            this.position++;
          }
          continue;
        }
        this.position++;
        const escape = this.peek();
        if ('btnfr"\\'.includes(escape) && escape) {
          value += SIMPLE_ESCAPES[escape]!;
          this.position++;
          continue;
        }
        const width = escape === 'u' ? 4 : escape === 'U' ? 8 : 0;
        const hex = this.content.slice(this.position + 1, this.position + 1 + width);
        if (!width || hex.length !== width || !/^[0-9A-Fa-f]+$/.test(hex)) this.fail('invalid string escape');
        const code = parseInt(hex, 16);
        if (code > 0x10ffff || (code >= 0xd800 && code <= 0xdfff)) this.fail('invalid Unicode escape');
        value += String.fromCodePoint(code);
        this.position += 1 + width;
        continue;
      }
      const code = ch.charCodeAt(0);
      if (ch === '\n' || ch === '\r') {
        if (!multiline) this.fail('newline in a single-line string');
        if (ch === '\r' && this.content[this.position + 1] !== '\n') this.fail('invalid line ending');
      } else if ((code < 0x20 && code !== 9) || code === 0x7f) {
        this.fail('invalid control character in string');
      }
      value += ch;
      this.position++;
    }
    return this.fail('unterminated string');
  }

  private array(): Extract<TomlValue, { kind: 'array' }> {
    const start = this.position;
    this.take('[');
    const elements: TomlValue[] = [];
    const commas: number[] = [];
    this.skipTrivia();
    while (this.peek() !== ']') {
      if (!this.peek()) this.fail('unterminated array');
      elements.push(this.value());
      this.skipTrivia();
      if (this.peek() === ']') break;
      commas.push(this.position);
      this.take(',');
      this.skipTrivia();
    }
    this.take(']');
    return { kind: 'array', elements, commas, range: [start, this.position] };
  }

  private inlineTable(): Extract<TomlValue, { kind: 'inline-table' }> {
    const start = this.position;
    this.take('{');
    const table = scannedTable('explicit');
    this.skipSpaces();
    while (this.peek() !== '}') {
      if (!this.peek()) this.fail('unterminated inline table');
      const path = this.key();
      this.take('=');
      this.skipSpaces();
      defineTomlValue(table, path, this.value());
      this.skipSpaces();
      if (this.peek() === '}') break;
      this.take(',');
      this.skipSpaces();
      if (this.peek() === '}') this.fail('trailing comma in an inline table');
    }
    this.take('}');
    return { kind: 'inline-table', fields: directFields(table), range: [start, this.position] };
  }

  private value(): TomlValue {
    const ch = this.peek();
    if (ch === '"' || ch === "'") return this.string(true);
    if (ch === '[') return this.array();
    if (ch === '{') return this.inlineTable();

    const start = this.position;
    while (this.peek() && !/[ \t\r\n,\]}#]/.test(this.peek())) this.position++;
    let text = this.content.slice(start, this.position);
    if (/^\d{4}-\d{2}-\d{2}$/.test(text) && this.peek() === ' ' &&
        /^\d{2}:\d{2}:\d{2}/.test(this.content.slice(this.position + 1, this.end))) {
      this.position++;
      while (this.peek() && !/[ \t\r\n,\]}#]/.test(this.peek())) this.position++;
      text = this.content.slice(start, this.position);
    }
    const range: TomlRange = [start, this.position];
    if (text === 'true' || text === 'false') return { kind: 'boolean', value: text === 'true', range };
    if (!validTomlScalar(text)) this.fail('invalid value');
    return { kind: 'scalar', range };
  }
}

function validTomlScalar(text: string): boolean {
  const decimal = /^[+-]?(?:0|[1-9](?:_?[0-9])*)(?:\.[0-9](?:_?[0-9])*)?(?:[eE][+-]?[0-9](?:_?[0-9])*)?$/;
  if (decimal.test(text) || /^[+-]?(?:inf|nan)$/.test(text) ||
      /^0x[0-9A-Fa-f](?:_?[0-9A-Fa-f])*$/.test(text) ||
      /^0o[0-7](?:_?[0-7])*$/.test(text) || /^0b[01](?:_?[01])*$/.test(text)) return true;

  const dateTime = /^(\d{4})-(\d{2})-(\d{2})(?:[Tt ](\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:[Zz]|([+-])(\d{2}):(\d{2}))?)?$/.exec(text);
  const time = /^(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?$/.exec(text);
  const validTime = (hour: string, minute: string, second: string) =>
    Number(hour) <= 23 && Number(minute) <= 59 && Number(second) <= 60;
  if (time) return validTime(time[1]!, time[2]!, time[3]!);
  if (!dateTime) return false;
  const year = Number(dateTime[1]);
  const month = Number(dateTime[2]);
  const day = Number(dateTime[3]);
  const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
  const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];
  if (month < 1 || month > 12 || day < 1 || day > days[month - 1]!) return false;
  if (dateTime[4] && !validTime(dateTime[4], dateTime[5]!, dateTime[6]!)) return false;
  return !dateTime[7] || (Number(dateTime[8]) <= 23 && Number(dateTime[9]) <= 59);
}

/**
 * Read a root array of tables, including the source ranges owned by each
 * element. Unlike the dotted-table editor, refuse malformed TOML before
 * configuration is changed.
 */
export function scanTomlTableArray(content: string, key: string): TomlRootArray {
  const statements = scanTomlStatements(content);
  const root = scannedTable('explicit');
  let current = root;
  let cursor = 0;

  for (const statement of statements) {
    const trivia = new TomlReader(content, cursor, statement.start);
    trivia.skipTrivia();
    if (trivia.position !== statement.start) throw new Error(`Invalid TOML before line ${statement.line}`);
    const reader = new TomlReader(content, statement.start, statement.end);
    if (statement.kind === 'key') {
      const entry = reader.keyValue();
      defineTomlValue(current, entry.path, entry.value);
      current.ranges?.push(entry.range);
    } else {
      const header = reader.header(statement.kind === 'array-table');
      current = defineTomlTable(root, header.path, statement.kind === 'array-table', key);
      current.ranges?.push(header.range);
    }
    cursor = statement.end;
  }
  const tail = new TomlReader(content, cursor, content.length);
  tail.skipTrivia();
  if (tail.position !== content.length) throw new Error('Invalid TOML after the last statement');

  const result = root.entries.get(key);
  if (!result) return { kind: 'absent' };
  if (result.kind === 'value') return result;
  if (result.kind === 'table') return { kind: 'table' };
  return {
    kind: 'tables',
    tables: result.tables.map((table) => ({ fields: directFields(table), ranges: table.ranges! })),
  };
}
