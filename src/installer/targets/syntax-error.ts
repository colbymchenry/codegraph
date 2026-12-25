/**
 * The guard for the config files that are edited in place with `jsonc-parser`
 * (VS Code, JetBrains, opencode).
 *
 * `modify` also works on a file that doesn't parse, but there the place of an
 * edit is a guess: with a missing brace, CodeGraph's server went in beside the
 * list of servers instead of inside it. So a file with a syntax error is never
 * edited, and the user is told which file it is and where to look.
 */

import { parse, type ParseError } from 'jsonc-parser';

/** An agent's config has a syntax error, so nothing was written for that agent. */
export class ConfigSyntaxError extends Error {
  constructor(file: string, where: string) {
    super(
      `${file} has a syntax error${where}. CodeGraph can't add or update its server there safely, ` +
      'so the file was not changed: fix it, or move it aside, then run `codegraph install` again.',
    );
    this.name = 'ConfigSyntaxError';
  }
}

/**
 * Where `text` stops being JSON, in words that follow "has a syntax error", or
 * null when it parses. Comments, trailing commas, a byte order mark and a file
 * with nothing but comments in it are all fine.
 */
function syntaxErrorIn(text: string): string | null {
  const body = text.replace(/^\uFEFF/, '');
  const errors: ParseError[] = [];
  parse(body, errors, { allowTrailingComma: true, allowEmptyContent: true });
  const first = errors[0];
  if (!first) return null;
  // The parser reports a missing bracket where it stopped looking for it.
  if (first.offset >= body.trimEnd().length) {
    return ': a closing bracket or brace is missing somewhere, and the file ends before it';
  }
  return ` at or just before line ${body.slice(0, first.offset).split(/\r\n|\r|\n/).length}`;
}

/** Throws a `ConfigSyntaxError` when `text`, what `file` holds, doesn't parse. For install, before the first edit. */
export function assertParses(file: string, text: string): void {
  const where = syntaxErrorIn(text);
  if (where !== null) throw new ConfigSyntaxError(file, where);
}

/** Whether `text` has a syntax error. For uninstall, which leaves such a file as it is. */
export function hasSyntaxError(text: string): boolean {
  return syntaxErrorIn(text) !== null;
}

/**
 * What uninstall tells the user about a file with a syntax error that still
 * names CodeGraph's server. No notes for any other file.
 */
export function leftInPlaceNotes(file: string, text: string): string[] {
  const where = syntaxErrorIn(text);
  if (where === null || !/"codegraph"\s*:/.test(text)) return [];
  return [`${file} has a syntax error${where}, so CodeGraph did not change it. Remove "codegraph" from there yourself.`];
}
