/**
 * Stable symbol keys: a name for a symbol that an edit elsewhere in its file
 * leaves alone, and a hash of the symbol's own text. A node's id holds its
 * line, so it can do neither. See docs/design/stable-symbol-keys.md.
 *
 * Both are worked out here from a file's nodes and its text and nothing else:
 * not from edges, which depend on other files, nor from what the index held
 * before. So a sync, a full index and the backfill of an older index
 * (ExtractionOrchestrator.backfillSymbolKeys) give a symbol the same key.
 */

import * as crypto from 'crypto';
import { NODE_KINDS, Node } from '../types';
import { isConfigLeafNode } from '../utils';

/** What a node's row stores of its key: the columns of `nodes` the `symbol_keys` view builds the key from. */
export interface SymbolKeyRow {
  /** The key's name part, where the qualified name will not do. */
  name: string | null;
  /** The symbol's place, from 1, among those of its file the key would not tell apart; null when it is the only one. */
  ordinal: number | null;
  /** The hash of the symbol's text; empty where the text may hold a secret. */
  hash: string;
}

const STABLE_KEY = new RegExp(`#(?:${NODE_KINDS.join('|')}):`, 'g');

/** The file paths `text` could begin with if it is a stable key; none when it is not one. */
export function stableKeyPaths(text: string): string[] {
  return text.includes('#') ? [...text.matchAll(STABLE_KEY)].map((m) => text.slice(0, m.index)) : [];
}

/** Whether `text` is written as a stable key, whether or not a symbol has it. */
export function isStableKey(text: string): boolean {
  return stableKeyPaths(text).length > 0;
}

/** The key rows of a file's nodes, by node id. `nodes` is every node of the file, `content` its text. */
export function symbolKeyRows(nodes: readonly Node[], content: string): Map<string, SymbolKeyRow> {
  const textHash = textHasher(content);
  // The last node of an id is the one the index keeps.
  const inOrder = [...new Map(nodes.map((n) => [n.id, n])).values()].sort(
    (a, b) => a.startLine - b.startLine || a.startColumn - b.startColumn || compare(a.name, b.name) || compare(a.id, b.id)
  );
  const traitOf = inOrder.some((n) => n.language === 'rust') ? rustTraits(content) : undefined;
  const rows = new Map<string, SymbolKeyRow>();
  const firstNamed = new Map<string, SymbolKeyRow>();
  const counts = new Map<string, number>();
  for (const node of inOrder) {
    const qualifiedName = node.qualifiedName ?? node.name;
    const name = keyName(node, qualifiedName, traitOf?.(node, qualifiedName));
    const row: SymbolKeyRow = {
      name: name === qualifiedName ? null : name,
      ordinal: null,
      hash: isConfigLeafNode(node) ? '' : textHash(node),
    };
    rows.set(node.id, row);
    const shared = `${node.kind}:${name}`;
    const count = (counts.get(shared) ?? 0) + 1;
    counts.set(shared, count);
    if (count === 1) {
      firstNamed.set(shared, row);
    } else {
      firstNamed.get(shared)!.ordinal = 1;
      row.ordinal = count;
    }
  }
  return rows;
}

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

/** The qualified name without what an edit elsewhere, or a renamed file, would change in it. */
function keyName(node: Node, qualifiedName: string, trait: string | undefined): string {
  let name = qualifiedName;
  if (node.kind === 'file') {
    name = node.name;
  } else if (name.startsWith(node.filePath)) {
    // A route or a component is qualified by its file, which the key begins with.
    name = name.slice(node.filePath.length).replace(/^(?:::|#)/, '') || node.name;
  }
  // An anonymous class is named for its line: `<Runnable$anon@12>`.
  if (name.includes('$anon@')) name = name.replace(/\$anon@\d+>/g, '$anon>');
  // `impl From<A> for Foo`'s `from`, as Rust itself writes it.
  if (trait) name = `<${name.slice(0, -node.name.length - 2)} as ${trait}>::${node.name}`;
  // Never read as the ordinal of another symbol.
  return /~\d+$/.test(name) ? `${name}~1` : name;
}

/** Hashes a node's text: from its start to its end, line breaks read as `\n`. */
function textHasher(content: string): (node: Node) => string {
  const lineStarts = [0];
  for (let at = content.indexOf('\n'); at !== -1; at = content.indexOf('\n', at + 1)) lineStarts.push(at + 1);
  const offset = (line: number, column: number): number =>
    line > lineStarts.length ? content.length : Math.min(lineStarts[Math.max(line, 1) - 1]! + column, content.length);
  const hasCrLf = content.includes('\r\n');
  // Many nodes can span one statement (`import { a, b, … }`): it is read once.
  const hashes = new Map<number, string>();
  return (node) => {
    let start = offset(node.startLine, node.startColumn);
    let end = offset(node.endLine, node.endColumn);
    if (node.kind === 'file') {
      start = 0;
      end = content.length;
    } else if (end <= start) {
      // A node that gives its lines and no columns: a route.
      start = offset(node.startLine, 0);
      end = offset(Math.max(node.endLine, node.startLine) + 1, 0);
    }
    const range = start * (content.length + 1) + end;
    let hash = hashes.get(range);
    if (hash === undefined) {
      const text = content.slice(start, end);
      hash = crypto.createHash('sha256').update(hasCrLf ? text.replace(/\r\n/g, '\n') : text).digest('hex').slice(0, 16);
      hashes.set(range, hash);
    }
    return hash;
  };
}

/** As far as an `impl` header is read for its `{`. */
const MAX_IMPL_HEADER_CHARS = 2000;

/**
 * Which trait the `impl` block around a Rust node is for. The blocks are not in
 * the graph, and two of one type give their methods one qualified name
 * (`Display` and `Debug` both give `A::fmt`), so the trait is read from the
 * block's header. A node belongs to the nearest header above it that names the
 * type it is qualified by. Called with a file's nodes in source order.
 */
function rustTraits(content: string): (node: Node, qualifiedName: string) => string | undefined {
  const headers = content.matchAll(/^[ \t]*(?:(?:unsafe|default)[ \t]+)*impl\b/gm);
  let line = 1;
  let counted = 0;
  const lineOf = (at: number): number => {
    for (let nl = content.indexOf('\n', counted); nl !== -1 && nl < at; nl = content.indexOf('\n', counted)) {
      line++;
      counted = nl + 1;
    }
    return line;
  };
  let next = headers.next();
  const traits = new Map<string, string | undefined>();
  return (node, qualifiedName) => {
    while (!next.done && lineOf(next.value.index) <= node.startLine) {
      const header = implHeader(content, next.value.index + next.value[0].length);
      if (header) traits.set(header.type, header.trait);
      next = headers.next();
    }
    if (!qualifiedName.endsWith(`::${node.name}`)) return undefined;
    const scope = qualifiedName.slice(0, -node.name.length - 2);
    return traits.get(scope.slice(scope.lastIndexOf('::') + 1).trim());
  };
}

/** The simple name of the type an `impl` block is on, and its trait if any, from the text after `impl`. */
function implHeader(content: string, from: number): { type: string; trait?: string } | null {
  const text = content.slice(from, from + MAX_IMPL_HEADER_CHARS).replace(/\/\/[^\n]*|\/\*[\s\S]*?\*\//g, ' ');
  let depth = 0;
  let start = -1; // where the trait or the type begins, past the block's own `<…>`
  let trait: string | undefined;
  for (let i = 0; i < text.length; i++) {
    const c = text[i]!;
    if (start === -1 && depth === 0 && /[^\s<]/.test(c)) start = i;
    if (c === '<' || c === '(' || c === '[') {
      depth++;
    } else if (c === ')' || c === ']' || (c === '>' && text[i - 1] !== '-' && text[i - 1] !== '=')) {
      depth--;
    } else if (depth === 0 && start !== -1) {
      const word = c === '{' ? c : /\s/.test(text[i - 1] ?? ' ') ? /^(?:for(?=\s)(?!\s*<)|where\b)/.exec(text.slice(i, i + 40))?.[0] : undefined;
      if (word === 'for') {
        trait = withoutParameterNames(compactRust(text.slice(start, i)), text.slice(0, start));
        start = i + 3;
      } else if (word) {
        const type = /^(?:&\s*(?:'\w+\s+)?(?:mut\s+)?)*((?:::)?[\w\s:]+)/.exec(text.slice(start, i).trim())?.[1];
        const name = type?.split('::').pop()!.trim();
        return name ? { type: name, trait } : null;
      }
    }
  }
  return null;
}

/** A trait with the block's own parameters, declared in `generics`, written `_`: renaming one is no change to the trait. */
function withoutParameterNames(trait: string, generics: string): string {
  const declared = new Set<string>();
  let depth = 0;
  for (const { 0: token, index } of generics.matchAll(/[-=]>|[<([>)\],]/g)) {
    if (/[<([]/.test(token)) depth++;
    else if (/^[>)\]]/.test(token)) depth--;
    if (depth !== 1 || !/[<,]/.test(token)) continue;
    const name = /^\s*(?:const\s+)?('?\w+)/.exec(generics.slice(index + 1, index + 100))?.[1];
    if (name) declared.add(name);
  }
  return trait.replace(/'?\w+/g, (word, at: number) =>
    !declared.has(word) || trait.startsWith('::', at - 2) ? word : word.startsWith("'") ? "'_" : '_');
}

/** Rust source with the spacing a formatter may change taken out. */
function compactRust(text: string): string {
  return text.trim().replace(/\s+/g, ' ').replace(/ ?([^\w' ]) ?/g, '$1').replace(/,(?=[>)])/g, '');
}
