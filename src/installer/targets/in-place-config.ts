/**
 * Editing an agent's JSON config in place using `jsonc-parser` token offsets.
 *
 * Callers validate the document before editing it. Recovery offsets after a
 * syntax error can point beside the intended object instead of inside it.
 */

import { applyEdits, createScanner, findNodeAtLocation, parse, parseTree, SyntaxKind, visit, type Node, type ParseError } from 'jsonc-parser';
import { ConfigNotEditableError, isJsonObject, jsonDeepEqual } from './shared';

export { ConfigNotEditableError } from './shared';

const BOM = '\uFEFF';

/** The mark a file may start with, and the body passed to the parser. */
function splitBom(text: string): [string, string] {
  return text.startsWith(BOM) ? [BOM, text.slice(BOM.length)] : ['', text];
}

/** The first syntax error, allowing trailing commas and files containing only comments. */
function read(text: string): { body: string; error: ParseError | undefined } {
  const body = splitBom(text)[1];
  const errors: ParseError[] = [];
  parse(body, errors, { allowTrailingComma: true, allowEmptyContent: true });
  return { body, error: errors[0] };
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
  assertUniquePath(file, text, serverPath);
  let node = parseTree(splitBom(text)[1]);
  for (let depth = 0; node !== undefined && depth < serverPath.length; depth++) {
    if (node.type !== 'object') {
      const what = depth === 0 ? 'is not a JSON object' : `sets "${serverPath.slice(0, depth).join('.')}" to something that is not an object`;
      throw new ConfigNotEditableError(file, what);
    }
    node = findNodeAtLocation(node, [serverPath[depth]!]);
  }
}

export class AmbiguousConfigPathError extends ConfigNotEditableError {}

function duplicateSetting(file: string, problem: string, removing: boolean): never {
  if (removing) {
    throw new AmbiguousConfigPathError(`${file} ${problem}, so CodeGraph left it as it is. Remove the CodeGraph server from that file yourself.`);
  }
  throw new ConfigNotEditableError(file, problem);
}

/** Name the repeated key on this path, ignoring repeats in unrelated objects. */
export function assertUniquePath(file: string, text: string, jsonPath: readonly string[], removing = false): void {
  let node = parseTree(splitBom(text)[1]);
  for (let index = 0; node?.type === 'object' && index < jsonPath.length; index++) {
    const matches = node.children?.filter((property) => property.children?.[0]?.value === jsonPath[index]);
    if (matches && matches.length > 1) {
      const problem = `defines "${jsonPath.slice(0, index + 1).join('.')}" more than once`;
      duplicateSetting(file, problem, removing);
    }
    node = matches?.[0]?.children?.[1];
  }
}

/** Find the server even when another definition of its container hides it. */
export function containsServerPath(text: string, path: readonly string[]): boolean {
  const root = parseTree(splitBom(text)[1]);
  let nodes = root ? [root] : [];
  for (const key of path) {
    nodes = nodes.flatMap((node) => (node.type === 'object' ? node.children ?? [] : [])
      .filter((property) => property.children?.[0]?.value === key)
      .flatMap((property) => property.children?.[1] ?? []));
  }
  return nodes.some((node) => node.type === 'object' || node.type === 'array' || Boolean(node.value));
}

/** A migration serializes this entry, so its nested properties must be unique too. */
export function assertUniqueServerSettings(file: string, text: string, path: readonly string[], removing = false): void {
  const root = parseTree(splitBom(text)[1]);
  const server = root && findNodeAtLocation(root, [...path]);
  if (!server) return;
  const nodes: Node[] = [server];
  for (let node = nodes.pop(); node; node = nodes.pop()) {
    if (node.type === 'object') {
      const keys = new Set<string>();
      for (const property of node.children ?? []) {
        const key: string = property.children?.[0]?.value;
        if (keys.has(key)) duplicateSetting(file, `defines "${key}" more than once inside "${path.join('.')}"`, removing);
        keys.add(key);
        const value = property.children?.[1];
        if (value) nodes.push(value);
      }
    } else if (node.type === 'array') {
      for (const item of node.children ?? []) nodes.push(item);
    }
  }
}

export function hasRemoteTransport(server: Record<string, unknown>): boolean {
  return server.type === 'remote' || server.type === 'http' || server.type === 'sse' ||
    server.type === 'streamable-http' || [server.url, server.httpUrl, server.serverUrl]
      .some((endpoint) => typeof endpoint === 'string' && endpoint.length > 0);
}

function lineIndent(text: string, offset: number): string | undefined {
  const start = offset === 0 ? 0 : Math.max(text.lastIndexOf('\n', offset - 1), text.lastIndexOf('\r', offset - 1)) + 1;
  const indent = text.slice(start, offset);
  return /^[ \t]*$/.test(indent) ? indent : undefined;
}

function commaIn(text: string, start: number, end: number): number | undefined {
  const scanner = createScanner(text.slice(start, end), true);
  return scanner.scan() === SyntaxKind.CommaToken ? start + scanner.getTokenOffset() : undefined;
}

/** Set one property without formatting the adjacent text, including inline comments. */
export function setInPlace(text: string, jsonPath: readonly string[], value: unknown): string {
  const [bom, body] = splitBom(text);
  const root = parseTree(body);
  const eol = body.includes('\r\n') ? '\r\n' : '\n';
  const indent = /(?:^|[\r\n])([ \t]+)"/.exec(body)?.[1] ?? '  ';
  const serialize = (data: unknown, baseIndent: string) =>
    JSON.stringify(data, null, indent).replace(/\n/g, eol + baseIndent);
  if (!root) {
    const data = jsonPath.reduceRight((child, key) => ({ [key]: child }), value);
    return bom + body + (body && !/[\r\n]$/.test(body) ? eol : '') + serialize(data, '') + eol;
  }

  const existing = findNodeAtLocation(root, [...jsonPath]);
  if (existing) {
    const start = existing.offset;
    const baseIndent = lineIndent(body, existing.parent?.offset ?? start) ?? '';
    return bom + body.slice(0, start) + serialize(value, baseIndent) + body.slice(start + existing.length);
  }

  let end = jsonPath.length - 1;
  let parent = findNodeAtLocation(root, jsonPath.slice(0, end));
  while (!parent) {
    value = { [jsonPath[end]!]: value };
    parent = findNodeAtLocation(root, jsonPath.slice(0, --end));
  }
  const last = parent.children?.at(-1);
  const close = parent.offset + parent.length - 1;
  const lastEnd = last ? last.offset + last.length : parent.offset + 1;
  const closeIndent = lineIndent(body, close);
  const baseIndent = closeIndent ?? lineIndent(body, parent.parent?.offset ?? parent.offset) ?? indent.repeat(end);
  const propertyIndent = (last && lineIndent(body, last.offset)) ?? baseIndent + indent;
  const start = close - (closeIndent?.length ?? 0);
  const property = `${propertyIndent}${JSON.stringify(jsonPath[end])}: ${serialize(value, propertyIndent)}`;
  const separator = last && commaIn(body, lastEnd, close) === undefined ? ',' : '';
  const prefix = closeIndent === undefined ? eol : '';
  const suffix = eol + (closeIndent === undefined ? baseIndent : '');
  return bom + body.slice(0, lastEnd) + separator + body.slice(lastEnd, start) +
    prefix + property + suffix + body.slice(start);
}

/** Remove just the property and one separator, keeping nearby comments. */
export function removeInPlace(text: string, jsonPath: readonly string[]): string {
  const [bom, body] = splitBom(text);
  const root = parseTree(body);
  if (!root) return text;
  const property = findNodeAtLocation(root, [...jsonPath])?.parent;
  const siblings = property?.parent?.children;
  if (!property || !siblings) return text;

  const index = siblings.indexOf(property);
  const previous = siblings[index - 1];
  const next = siblings[index + 1];
  let start = property.offset;
  let end = start + property.length;
  const close = property.parent!.offset + property.parent!.length - 1;
  const followingComma = commaIn(body, end, next?.offset ?? close);
  const precedingComma = previous && commaIn(body, previous.offset + previous.length, start);
  let comma = followingComma ?? precedingComma;
  if (followingComma === end) {
    end++;
    comma = undefined;
  }
  const ownLine = lineIndent(body, start);
  const ending = /^[ \t]*(?:\r\n|\r|\n)/.exec(body.slice(end));
  if (ownLine !== undefined && ending) {
    start -= ownLine.length;
    end += ending[0].length;
  }
  const edits = [{ offset: start, length: end - start, content: '' }];
  if (comma !== undefined) edits.push({ offset: comma, length: 1, content: '' });
  return bom + applyEdits(body, edits);
}

/** An empty wrapper holding a comment belongs to the user. */
export function removeEmptyObject(text: string, jsonPath: readonly string[]): string {
  const body = splitBom(text)[1];
  const root = parseTree(body);
  if (!root) return text;
  const node = findNodeAtLocation(root, [...jsonPath]);
  if (node?.type !== 'object' || node.children?.length) return text;
  return /^\{\s*\}$/.test(body.slice(node.offset, node.offset + node.length))
    ? removeInPlace(text, jsonPath)
    : text;
}

/** Merge managed defaults while preserving every explicitly set field unless it matches a known old default. */
export function fillServerDefaults(
  file: string,
  text: string,
  serverPath: readonly string[],
  current: unknown,
  defaults: Record<string, unknown>,
  outdated: Record<string, unknown> = {},
): string {
  if (!isJsonObject(current)) return setInPlace(text, serverPath, defaults);
  if (hasRemoteTransport(current)) return text;
  for (const [key, value] of Object.entries(defaults)) {
    const jsonPath = [...serverPath, key];
    assertUniquePath(file, text, jsonPath);
    if (!Object.hasOwn(current, key) ||
        (Object.hasOwn(outdated, key) && jsonDeepEqual(current[key], outdated[key]) && !jsonDeepEqual(current[key], value))) {
      text = setInPlace(text, jsonPath, value);
    }
  }
  return text;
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
