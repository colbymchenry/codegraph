/**
 * Editing an agent's JSON config in place with `jsonc-parser`, for the targets
 * with a config shape of their own (VS Code, JetBrains, opencode).
 *
 * `modify` also works on a file that doesn't parse, but there the place of an
 * edit is a guess: with a missing brace, CodeGraph's server went in beside the
 * list of servers instead of inside it. So a file with a syntax error is never
 * edited, and the user is told which file it is and where to look. The other
 * way round, an edit never turns a file that parses into one that doesn't.
 */

import { applyEdits, createScanner, modify, parse, visit, type ParseError } from 'jsonc-parser';

const FORMATTING = { tabSize: 2, insertSpaces: true, eol: '\n' };
const BOM = '\uFEFF';

/** An agent's config can't be edited, so nothing was written for that agent. */
export class ConfigNotEditableError extends Error {
  constructor(file: string, problem: string) {
    super(
      `${file} ${problem}. CodeGraph can't add or update its server there safely, ` +
      'so the file was not changed: fix it, or move it aside, then run `codegraph install` again.',
    );
    this.name = 'ConfigNotEditableError';
  }
}

function isObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The mark a file may start with, and the rest. `modify` takes the mark for text. */
function splitBom(text: string): [string, string] {
  return text.startsWith(BOM) ? [BOM, text.slice(BOM.length)] : ['', text];
}

/** What `text` holds, and its first syntax error. Comments, trailing commas and nothing but comments are no error. */
function read(text: string): { body: string; value: unknown; error: ParseError | undefined } {
  const body = splitBom(text)[1];
  const errors: ParseError[] = [];
  const value: unknown = parse(body, errors, { allowTrailingComma: true, allowEmptyContent: true });
  return { body, value, error: errors[0] };
}

/** The syntax error in `text`, as in "... has a syntax error at or just before line 3", or null when it parses. */
function syntaxProblem(text: string): string | null {
  const { body, error } = read(text);
  if (!error) return null;
  // The parser reports a missing bracket where it stopped looking for it.
  if (error.offset >= body.trimEnd().length) {
    return 'has a syntax error: a closing bracket or brace is missing somewhere, and the file ends before it';
  }
  return `has a syntax error at or just before line ${body.slice(0, error.offset).split(/\r\n|\r|\n/).length}`;
}

/** Whether `text` has a syntax error. For uninstall, which leaves such a file as it is. */
export function hasSyntaxError(text: string): boolean {
  return syntaxProblem(text) !== null;
}

/**
 * Throws a `ConfigNotEditableError` when `text`, what `file` holds, doesn't
 * parse, or when it or an object on the way to `serverPath` is something else
 * (a list, `null`, a string). For install, before the first edit.
 */
export function assertEditable(file: string, text: string, serverPath: readonly string[]): void {
  const problem = syntaxProblem(text);
  if (problem !== null) throw new ConfigNotEditableError(file, problem);
  let value = read(text).value;
  for (let depth = 0; value !== undefined && depth < serverPath.length; depth++) {
    if (!isObject(value)) {
      const what = depth === 0 ? 'is not a JSON object' : `sets "${serverPath.slice(0, depth).join('.')}" to something that is not an object`;
      throw new ConfigNotEditableError(file, what);
    }
    value = value[serverPath[depth]!];
  }
}

/** `text` with the value at `jsonPath` set. Comments, formatting and every other key stay. */
export function setInPlace(text: string, jsonPath: string[], value: unknown): string {
  const [bom, body] = splitBom(text);
  return bom + applyEdits(body, modify(body, jsonPath, value, { formattingOptions: FORMATTING }));
}

/** `text` without the key at `jsonPath`. */
export function removeInPlace(text: string, jsonPath: string[]): string {
  return withoutStrayComma(text, setInPlace(text, jsonPath, undefined));
}

/**
 * `after`, what `before` became when `modify` took a key out of it, without the
 * trailing comma that is left when the key was its object's only one:
 * `{ , }` doesn't parse.
 */
export function withoutStrayComma(before: string, after: string): string {
  const [bom] = splitBom(after);
  const { body, error } = read(after);
  if (!error || body[error.offset] !== ',' || hasSyntaxError(before)) return after;
  const head = body.slice(0, error.offset);
  const tail = body.slice(error.offset + 1);
  // The comma's own line goes with it, unless a comment ends on that line break.
  const tidy = bom + head.trimEnd() + tail;
  return hasSyntaxError(tidy) ? bom + head + tail : tidy;
}

/**
 * What uninstall tells the user about a file with a syntax error that still
 * has CodeGraph's server in it. No notes for any other file. `list` is the key
 * the agent keeps its servers under.
 */
export function leftInPlaceNotes(file: string, text: string, list: string): string[] {
  const problem = syntaxProblem(text);
  if (problem === null || !namesCodegraphServer(text, list)) return [];
  return [`${file} ${problem}, so CodeGraph did not change it. Remove "codegraph" from there yourself.`];
}

/**
 * Whether a text with a syntax error has a `codegraph` key that is CodeGraph's
 * server. The parser reads on past an error, and says where most keys are: ours
 * is one anywhere below `list` (a missing brace nests it deeper than it was
 * written) or at the top. A key with that name elsewhere is the user's. One the
 * parser never reached is taken for ours. Comments hold no keys.
 */
function namesCodegraphServer(text: string, list: string): boolean {
  const body = splitBom(text)[1];
  let placed = 0;
  let ours = false;
  visit(body, {
    onObjectProperty: (name, _offset, _length, _line, _character, parents) => {
      if (name !== 'codegraph') return;
      placed++;
      const above = parents();
      if (above.length === 0 || above.includes(list)) ours = true;
    },
  }, { allowTrailingComma: true });
  if (ours) return true;

  let keys = 0;
  let previous = '';
  const scanner = createScanner(body, true);
  while (scanner.getPosition() < body.length) {
    scanner.scan();
    const colon = body[scanner.getTokenOffset()] === ':';
    if (colon && (previous === 'codegraph' || previous === "'codegraph'")) keys++;
    previous = colon ? '' : scanner.getTokenValue();
  }
  return keys > placed;
}
