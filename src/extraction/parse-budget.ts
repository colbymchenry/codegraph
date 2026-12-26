/**
 * How long a parse may run before it is given up.
 *
 * A parse that answers a request — the viewer's syntax highlighting, the
 * branch guards a Steps or Flow card reads — runs on the server's one thread,
 * so a parse that does not finish takes every other request down with it. A
 * free-format COBOL window handed to the fixed-format grammar kept
 * cobolcraft's Flow strip — and the whole viewer after it — parsing for good.
 *
 * Indexing parses can't run forever either (#3274). tree-sitter's error
 * recovery can loop without reading on (a half-typed JSX attribute,
 * `<a {{b:>c:d(e f)`, in a .tsx file), and nothing outside a parse can stop
 * it: a sync or the file watcher parses on the process's own thread, and a
 * parse worker's `terminate()` stops JavaScript and wasm but not the native
 * kernel, whose thread kept spinning and kept the process from exiting. So
 * every parse is cancelled instead: tree-sitter asks its progress callback as
 * it goes, and a `true` stops the parse. The file is then recorded as a parse
 * that timed out.
 */

import type { Parser, Tree } from 'web-tree-sitter';
import type { ExtractionResult } from '../types';

/** Longest a request-time parse may run before it is given up — far past any file that parses at all. */
export const REQUEST_PARSE_BUDGET_MS = 3000;

/** Base per-parse timeout for indexing; scaled up for large files (resolveParseBudgetMs). */
export const DEFAULT_PARSE_TIMEOUT_MS = 10_000;
/** Keep the default large-file budget bounded; the parse pool's hard-kill window is 3× this. */
const MAX_SCALED_PARSE_TIMEOUT_MS = 20_000;

/**
 * Resolve the base per-parse timeout from the `CODEGRAPH_PARSE_TIMEOUT_MS`
 * override. Slow storage (HDD, network folders) can need a larger budget; a
 * non-numeric / non-positive value falls back to the default (10s).
 */
export function resolveParseTimeoutMs(envVal: string | undefined): number {
  if (envVal !== undefined && envVal !== '') {
    const n = Number(envVal);
    if (Number.isFinite(n) && n > 0) return Math.floor(n);
  }
  return DEFAULT_PARSE_TIMEOUT_MS;
}

/**
 * Per-file soft timeout. Size scaling helps legitimate large sources, but an
 * uncapped linear budget gave data-only headers near the 1 MiB file limit a
 * 4.5–5 minute hard-kill window (#1555). Explicit larger base overrides remain
 * respected for slow storage.
 */
export function resolveParseBudgetMs(baseMs: number, contentLength: number): number {
  const scaled = baseMs + Math.floor(contentLength / 100_000) * 10_000;
  return Math.min(scaled, Math.max(baseMs, MAX_SCALED_PARSE_TIMEOUT_MS));
}

/** How long indexing gives the parse of a source this long: the parse pool's per-file budget. */
export function indexParseBudgetMs(contentLength: number): number {
  return resolveParseBudgetMs(resolveParseTimeoutMs(process.env.CODEGRAPH_PARSE_TIMEOUT_MS), contentLength);
}

/**
 * The most UTF-16 units web-tree-sitter hands the parser from one read: its
 * input buffer is 10 KiB, two bytes of which hold a terminator, and both the
 * copy into it and the C side's read length stop there.
 */
export const PARSE_CHUNK_UNITS = (10 * 1024 - 2) / 2;

/**
 * Grammars handed their source in small chunks rather than the largest read.
 * Their external scanner asks for the column of nearly every token (F#'s
 * offside rule), and each ask makes the wasm parser walk the chunk it was
 * handed from its start: over large chunks that is quadratic, and real F#
 * parses about three times as fast in 128-character chunks.
 */
const CHUNKED_INPUT_LANGUAGES: ReadonlySet<string> = new Set(['fsharp']);

/** The most UTF-16 units one parser read of a file in `language` returns. */
export function parseChunkUnits(language: string): number {
  return CHUNKED_INPUT_LANGUAGES.has(language) ? 128 : PARSE_CHUNK_UNITS;
}

/**
 * `parser.parse(source)` for a file in `language`, or null when it runs past
 * the budget. A cancelled parse is reset: the parser would otherwise resume it
 * on its next parse, of whatever file that is.
 *
 * The source goes in through a callback, not as the string. Given a string,
 * the runtime copies the rest of the file from wherever the lexer asks and
 * keeps the first PARSE_CHUNK_UNITS, so a read could end between the two
 * halves of a character outside the Basic Multilingual Plane; the lexer then
 * decoded two lone surrogates where the file has one character, and a
 * mathematical letter used as a name was a parse error. A read here ends
 * before a high surrogate whose low half would not fit. Once the parse is
 * over, the same callback is what the tree reads `node.text` from, and it
 * then returns the rest of the source, as the string form does, so a large
 * node's text is one slice and not many reads joined.
 */
export function parseWithinBudget(parser: Parser, source: string, language: string, budgetMs = REQUEST_PARSE_BUDGET_MS): Tree | null {
  const deadline = Date.now() + budgetMs;
  // The runtime hands the callback's return value to the parser: `true` cancels.
  const cancel = (() => Date.now() > deadline) as unknown as () => void;
  const chunkUnits = parseChunkUnits(language);
  let parsing = true;
  const read = (index: number): string => {
    if (!parsing) return source.slice(index);
    let end = index + chunkUnits;
    if (end < source.length) {
      const last = source.charCodeAt(end - 1);
      if (last >= 0xd800 && last <= 0xdbff) end--;
    }
    return source.slice(index, end);
  };
  let tree: Tree | null;
  try {
    tree = parser.parse(read, null, { progressCallback: cancel }) ?? null;
  } finally {
    parsing = false;
  }
  if (!tree) parser.reset();
  return tree;
}

/** The message a parse that ran past its budget records, as the parse pool words its own timeout. */
export function parseTimeoutMessage(budgetMs: number): string {
  return `Parse timed out after ${budgetMs}ms`;
}

/** What indexing stores for a file whose parse ran past its budget: no symbols, one error. */
export function parseTimeoutResult(filePath: string, budgetMs: number): ExtractionResult {
  return {
    nodes: [],
    edges: [],
    unresolvedReferences: [],
    errors: [{ message: parseTimeoutMessage(budgetMs), filePath, severity: 'error', code: 'parse_error' }],
    durationMs: budgetMs,
  };
}
