/**
 * C# source as its syntax tree has it, for what resolution needs and the
 * index does not keep: a name as it is written (its whole path, the type
 * arguments on each part), where it stands, and what is declared around it.
 * A Razor file is read as the C# class Razor compiles it to (./razor-csharp).
 *
 * Trees are native memory: a few are kept per resolution context, and
 * `releaseCsharpUnits` frees the rest between references. Nothing read from a
 * tree outlives the lookup of the reference it was read for.
 */

import type { Node as SyntaxNode, Point, Tree } from 'web-tree-sitter';
import { getParser, loadGrammarsForLanguages } from '../extraction/grammars';
import { blankCsharpPreprocessorDirectives } from '../extraction/languages/csharp';
import { razorRootNamespace } from './dotnet-projects';
import { razorAsCsharp, type RazorCsharp } from './razor-csharp';
import type { ResolutionContext } from './types';

export type { SyntaxNode };

/** One file's C#. */
export interface CsharpUnit {
  /** The file, project-relative. */
  file: string;
  root: SyntaxNode;
  /**
   * The smallest node at a position the extractor reported for a reference
   * (`line` 1-based): several where a Razor line holds more than one piece of
   * C#, none where it holds no C# code.
   */
  nodesAt(line: number, column: number): SyntaxNode[];
  /** The identifiers spelled `name` among what a Razor directive or tag on `line` names; none in a C# file. */
  identifiersOn(line: number, name: string): SyntaxNode[];
  /** Whether the type written at `node` may take type arguments it does not write: a Razor component tag. */
  typeArgumentsUnwritten(node: SyntaxNode): boolean;
}

/** Loads the C# grammar: asynchronous, so it runs before resolution starts reading C#. */
export async function loadCsharpGrammar(): Promise<void> {
  await loadGrammarsForLanguages(['csharp']);
}

interface HeldUnit {
  unit: CsharpUnit;
  tree: Tree;
}

const UNITS = new WeakMap<ResolutionContext, Map<string, HeldUnit | null>>();

/** How many trees stay parsed between references. */
const KEPT_UNITS = 24;

export function isRazorFile(file: string): boolean {
  return /\.(razor|cshtml)$/i.test(file);
}

function parseCsharp(text: string): Tree {
  const parser = getParser('csharp');
  if (!parser) throw new Error('The C# grammar is not loaded: ReferenceResolver.prepare() runs before a C# or Razor name is looked up in F#.');
  const tree = parser.parse(blankCsharpPreprocessorDirectives(text));
  if (!tree) throw new Error('The C# parser returned no tree.');
  return tree;
}

/** The assemblies a C# text's `InternalsVisibleTo` attributes name; null for one named by something else than a string, which can be any. */
export function csharpFriendAssemblies(text: string): Array<string | null> {
  if (!text.includes('InternalsVisibleTo')) return [];
  const tree = parseCsharp(text);
  const attributes = descendantsOf(tree.rootNode, 'attribute').filter((attribute) => {
    const name = fieldOf(attribute, 'name');
    return name !== null && ['InternalsVisibleTo', 'InternalsVisibleToAttribute'].includes(finalNameOf(name) ?? '');
  });
  const friends = attributes.map((attribute) => {
    const argument = descendantsOf(attribute, 'attribute_argument')[0]?.namedChildren[0];
    const written = argument?.type === 'string_literal' ? argument.namedChildren[0]?.text : undefined;
    return written === undefined ? null : written.split(',')[0]!.trim();
  });
  tree.delete();
  return friends;
}

function csharpFileUnit(file: string, tree: Tree): CsharpUnit {
  const root = tree.rootNode;
  return {
    file,
    root,
    nodesAt: (line, column) => [root.descendantForPosition({ row: line - 1, column })].filter((n): n is SyntaxNode => n !== null),
    identifiersOn: () => [],
    typeArgumentsUnwritten: () => false,
  };
}

/** Every identifier spelled `name` on row `row`. */
function identifiersOnRow(root: SyntaxNode, row: number, name: string): SyntaxNode[] {
  return descendantsOf(root, 'identifier', { row, column: 0 }, { row: row + 1, column: 0 }).filter((n) => n.startPosition.row === row && n.text === name);
}

function razorUnit(file: string, tree: Tree, razor: RazorCsharp): CsharpUnit {
  const root = tree.rootNode;
  return {
    file,
    root,
    nodesAt: (line, column) => (razor.codeRows.get(line) ?? [])
      .map((row) => root.descendantForPosition({ row, column }))
      .filter((n): n is SyntaxNode => n !== null),
    identifiersOn: (line, name) => (razor.directiveRows.get(line) ?? []).flatMap((row) => identifiersOnRow(root, row, name)),
    typeArgumentsUnwritten: (node) => razor.tagRows.has(node.startPosition.row),
  };
}

/** The C# of project file `file` (a `.cs`, or a Razor file as the class it compiles to); null for a file that cannot be read. */
export function csharpUnitOf(file: string, context: ResolutionContext): CsharpUnit | null {
  let units = UNITS.get(context);
  if (!units) UNITS.set(context, (units = new Map()));
  const held = units.get(file);
  if (held !== undefined) {
    // Most recently read last.
    units.delete(file);
    units.set(file, held);
    return held?.unit ?? null;
  }
  const text = context.readFile(file);
  const razor = text !== null && isRazorFile(file) ? razorAsCsharp(file, (p) => context.readFile(p), (dir) => razorRootNamespace(dir, context)) : null;
  const tree = text === null ? null : parseCsharp(razor?.text ?? text);
  const made = tree && { tree, unit: razor ? razorUnit(file, tree, razor) : csharpFileUnit(file, tree) };
  units.set(file, made);
  return made?.unit ?? null;
}

/** Frees all but the trees read last. Called between references: no node of a freed tree may be in use. */
export function releaseCsharpUnits(context: ResolutionContext, keep = KEPT_UNITS): void {
  const units = UNITS.get(context);
  if (!units) return;
  while (units.size > keep) {
    const oldest = units.keys().next().value as string;
    units.get(oldest)?.tree.delete();
    units.delete(oldest);
  }
}

/** Forget every tree; called when the resolver drops its caches. */
export function clearCsharpUnits(context: ResolutionContext): void {
  releaseCsharpUnits(context, 0);
  UNITS.delete(context);
}

/**
 * What is read from one syntax tree, by what starts it empty. None of it changes while the tree lives, and a tree is
 * read for many names.
 */
const TREE_MEMOS = new WeakMap<object, Map<object, unknown>>();

/** What `make` starts empty for each syntax tree, by a node of the tree. */
export function perTree<Memo>(make: () => Memo): (node: SyntaxNode) => Memo {
  return (node) => {
    let memos = TREE_MEMOS.get(node.tree);
    if (!memos) TREE_MEMOS.set(node.tree, (memos = new Map()));
    return once(memos, make, make) as Memo;
  };
}

/** `read`'s answer for `id`, kept in `memo`. */
export function once<Id, T>(memo: Map<Id, T>, id: Id, read: () => T): T {
  if (!memo.has(id)) memo.set(id, read());
  return memo.get(id)!;
}

/** `read`, done once for each node of a tree. */
export function oncePerSyntax<T>(read: (node: SyntaxNode) => T): (node: SyntaxNode) => T {
  const memoOf = perTree(() => new Map<number, T>());
  return (node) => once(memoOf(node), node.id, () => read(node));
}

/** The nearest node around `node` that `is` holds of. */
export function enclosing(node: SyntaxNode, is: (around: SyntaxNode) => boolean): SyntaxNode | null {
  for (let n = node.parent; n; n = n.parent) if (is(n)) return n;
  return null;
}

/** A node's child in field `field`, or null. */
export function fieldOf(node: SyntaxNode, field: string): SyntaxNode | null {
  return node.childForFieldName(field);
}

/** Whether `node` is what the syntax around it holds in field `field`. */
export function isFieldOfParent(node: SyntaxNode, field: string): boolean {
  return node.parent !== null && fieldOf(node.parent, field)?.id === node.id;
}

/** The named children of a node; none of one that is not written. */
export function namedChildrenOf(node: SyntaxNode | null | undefined): SyntaxNode[] {
  return (node?.namedChildren ?? []).filter((c): c is SyntaxNode => c !== null);
}

/** Those that are a `type`. */
export const childrenOf = (node: SyntaxNode | null | undefined, type: string): SyntaxNode[] => namedChildrenOf(node).filter((c) => c.type === type);

/** The nodes of type `type` in `node`, in the order written; of those from `start` to `end` where they are given. */
export function descendantsOf(node: SyntaxNode, type: string, start?: Point, end?: Point): SyntaxNode[] {
  return node.descendantsOfType(type, start, end).filter((c): c is SyntaxNode => c !== null);
}

/** The first child of `node` that is a `type`. */
export const childOf = (node: SyntaxNode, type: string): SyntaxNode | undefined => childrenOf(node, type)[0];

/** A name between dots, with how many type arguments it is written with: null where none are written though it may take some. */
export interface SimpleName {
  name: string;
  typeArguments: number | null;
}

/** The name an `identifier` or a `generic_name` writes. */
export function simpleNameOf(node: SyntaxNode): SimpleName | null {
  if (node.type === 'identifier') return { name: node.text, typeArguments: 0 };
  if (node.type !== 'generic_name') return null;
  const identifier = childOf(node, 'identifier');
  const list = childOf(node, 'type_argument_list');
  return identifier ? { name: identifier.text, typeArguments: list ? list.namedChildCount : 0 } : null;
}

/** The last name of what a name-like node writes, with its type arguments: `Color` of `System.Drawing.Color`, `Confirm` of `o.Confirm`. */
export function finalSimpleNameOf(node: SyntaxNode): SimpleName | null {
  switch (node.type) {
    case 'identifier':
    case 'generic_name':
      return simpleNameOf(node);
    case 'qualified_name':
    case 'alias_qualified_name':
    case 'member_access_expression':
    case 'member_binding_expression': {
      const name = fieldOf(node, 'name');
      return name ? finalSimpleNameOf(name) : null;
    }
    case 'conditional_access_expression': {
      const binding = childOf(node, 'member_binding_expression');
      return binding ? finalSimpleNameOf(binding) : null;
    }
    default:
      return null;
  }
}

/** That name alone. */
export function finalNameOf(node: SyntaxNode): string | null {
  return finalSimpleNameOf(node)?.name ?? null;
}

/** Whether a node has a child token of type `token` (`static`, `global`, `this`). */
export function hasToken(node: SyntaxNode, token: string): boolean {
  for (let i = 0; i < node.childCount; i++) if (node.child(i)?.type === token) return true;
  return false;
}

export function samePosition(a: SyntaxNode, b: SyntaxNode): boolean {
  return a.startPosition.row === b.startPosition.row && a.startPosition.column === b.startPosition.column;
}
