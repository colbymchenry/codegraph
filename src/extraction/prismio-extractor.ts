import * as path from 'path';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import {
  Node,
  Edge,
  ExtractionResult,
  ExtractionError,
  UnresolvedReference,
  NodeKind,
} from '../types';
import { generateNodeId } from './tree-sitter-helpers';
import { getParser } from './grammars';
import { pushAll } from '../utils';

/**
 * PrismioExtractor — structural extractor for Prismio (`.psm`) source files.
 *
 * Reads the tree of the vendored tree-sitter-prismio grammar. It is a walker of
 * its own rather than a `LanguageExtractor` table because of what it records on
 * a call: the call as written (`run`, `io.println`), except that a receiver
 * whose type the file states is replaced by the type: `self.draw()` in
 * `impl Point` and `p.draw()` on `p: Point` are both `Point.draw`.
 */

const BUILTIN_TYPES = new Set([
  'Int', 'UInt', 'I8', 'I16', 'I32', 'I64', 'I128', 'Isize',
  'U8', 'U16', 'U32', 'U64', 'U128', 'Usize',
  'Float', 'F16', 'F32', 'F64', 'F128', 'BF16',
  'Bool', 'Char', 'String', 'Ptr', 'Void', 'Self', 'Fn', 'C',
]);

/** Expressions that begin with the value they work on: `Type.make()?.x`. */
const LEADS_WITH_VALUE = new Set([
  'call_expression', 'member_expression', 'index_expression', 'try_expression',
  'binary_expression', 'cast_expression', 'trailing_closure_call',
]);

const LEAVES = new Set([
  'identifier', 'integer', 'float', 'char', 'boolean', 'none', 'default_value', 'tuple_index',
  'string_content', 'escape_sequence', 'line_comment', 'block_comment', 'mutable_specifier',
]);

const isTypeName = (name: string) => /^[A-Z]/.test(name) && !BUILTIN_TYPES.has(name);

/** Where something is written: 1-based line, 0-based column. */
interface Position {
  line: number;
  column: number;
}

const startOf = (node: SyntaxNode): Position => ({
  line: node.startPosition.row + 1,
  column: node.startPosition.column,
});

/** The named children that are not comments. */
function parts(node: SyntaxNode): SyntaxNode[] {
  return node.namedChildren.filter((c) => { const t = c.type; return t !== 'line_comment' && t !== 'block_comment'; });
}

function partOfType(node: SyntaxNode, type: string): SyntaxNode | undefined {
  return node.namedChildren.find((c) => c.type === type);
}

function hasWord(node: SyntaxNode, word: string): boolean {
  return node.children.some((c) => !c.isNamed && c.type === word);
}

/** The name a type is known by: `a.Box<Int>?` is `Box`. */
function typeName(node: SyntaxNode | null | undefined): string | undefined {
  let n = node;
  while (n) {
    const type: string = n.type;
    if (type === 'type_identifier' || type === 'identifier') return n.text;
    if (type === 'generic_type' || type === 'scoped_type') n = n.childForFieldName('name');
    // A tuple, an array and a function type have no one name.
    else if (type === 'optional_type' || type === 'dyn_type' || type === 'impl_type') n = parts(n)[0];
    else return undefined;
  }
  return undefined;
}

type ContainerKind = 'file' | 'struct' | 'trait' | 'impl' | 'function';

interface Container {
  kind: ContainerKind;
  nodeId: string;
  /** The type (or function) that qualifies what is declared here. */
  owner?: string;
  /** `impl Trait for Type` */
  trait?: string;
  generics: Set<string>;
}

export class PrismioExtractor {
  private filePath: string;
  private source: string;
  /** Line number → the comment text of a line that holds nothing else. */
  private comments = new Map<number, string>();
  private nodes: Node[] = [];
  private edges: Edge[] = [];
  private unresolvedReferences: UnresolvedReference[] = [];
  private errors: ExtractionError[] = [];
  private seenNodeIds = new Map<string, number>();
  private typeNodes = new Map<string, string>();
  /** `impl` blocks, joined to their type once every type of the file is known. */
  private impls: { owner: string; trait?: string; memberIds: string[]; at: Position }[] = [];
  private updatedAt = Date.now();
  /** Whether the file has a syntax error, as one being typed often does. */
  private damaged = false;

  constructor(filePath: string, source: string) {
    this.filePath = filePath;
    this.source = source;
  }

  extract(): ExtractionResult {
    const startTime = Date.now();
    try {
      this.parse();
    } catch (error) {
      this.errors.push({
        message: `Prismio extraction error: ${error instanceof Error ? error.message : String(error)}`,
        severity: 'error',
        code: 'parse_error',
      });
    }
    return {
      nodes: this.nodes,
      edges: this.edges,
      unresolvedReferences: this.unresolvedReferences,
      errors: this.errors,
      durationMs: Date.now() - startTime,
    };
  }

  private parse(): void {
    const parser = getParser('prismio');
    if (!parser) throw new Error('the prismio grammar is not loaded');
    const tree = parser.parse(this.source);
    if (!tree) throw new Error('the parser returned no tree');

    try {
      let lines = 1;
      for (let i = this.source.indexOf('\n'); i >= 0; i = this.source.indexOf('\n', i + 1)) lines++;
      const file = this.addNode({
        id: generateNodeId(this.filePath, 'file', this.filePath, 1),
        kind: 'file',
        name: path.basename(this.filePath),
        qualifiedName: this.filePath,
        filePath: this.filePath,
        language: 'prismio',
        startLine: 1,
        endLine: lines,
        startColumn: 0,
        endColumn: 0,
        updatedAt: this.updatedAt,
      });

      const root = tree.rootNode;
      this.damaged = root.hasError;
      this.readComments(root);
      this.parseItems(root.namedChildren, { kind: 'file', nodeId: file.id, generics: new Set() });
      this.linkImpls(file.id);
    } finally {
      tree.delete();
    }
  }

  private readComments(root: SyntaxNode): void {
    const source = this.source;
    if (!this.damaged && !source.includes('/*') && !source.includes('"""')) {
      for (let at = source.indexOf('//'), line = 1, counted = 0; at >= 0;) {
        const start = source.lastIndexOf('\n', at) + 1;
        let end = source.indexOf('\n', at);
        if (end < 0) end = source.length;
        if (source.slice(start, at).trim() === '') {
          for (let i = source.indexOf('\n', counted); i >= 0 && i < at; i = source.indexOf('\n', i + 1)) { line++; counted = i + 1; }
          this.comments.set(line, source.slice(at, end).replace(/^\/+/, '').trim());
        }
        at = source.indexOf('//', end);
      }
      return;
    }
    const lineStarts = [0];
    for (let i = this.source.indexOf('\n'); i >= 0; i = this.source.indexOf('\n', i + 1)) lineStarts.push(i + 1);
    for (const comment of root.descendantsOfType(['line_comment', 'block_comment'])) {
      if (!comment) continue;
      const { row, column } = comment.startPosition;
      const before = this.source.slice(lineStarts[row], lineStarts[row]! + column);
      if (before.trim() !== '') continue;
      if (comment.type === 'line_comment') {
        this.comments.set(row + 1, comment.text.replace(/^\/+/, '').trim());
      } else {
        for (let line = row; line < comment.endPosition.row; line++) this.comments.set(line + 1, '');
      }
    }
  }

  // ---------------------------------------------------------------------------
  // Nodes, edges and references
  // ---------------------------------------------------------------------------

  private addNode(node: Node): Node {
    const seen = this.seenNodeIds.get(node.id);
    this.seenNodeIds.set(node.id, (seen ?? 0) + 1);
    const stored = seen === undefined ? node : { ...node, id: `${node.id}_${seen}` };
    this.nodes.push(stored);
    return stored;
  }

  private addContains(source: string, target: string, line: number): void {
    this.edges.push({ source, target, kind: 'contains', line, provenance: 'tree-sitter' });
  }

  private addRef(from: string, name: string, kind: UnresolvedReference['referenceKind'], at: Position): void {
    this.unresolvedReferences.push({
      fromNodeId: from,
      referenceName: name,
      referenceKind: kind,
      line: at.line,
      column: at.column,
      filePath: this.filePath,
      language: 'prismio',
    });
  }

  private docstring(line: number): string | undefined {
    const found: string[] = [];
    for (let l = line - 1; this.comments.has(l); l--) found.push(this.comments.get(l)!);
    const joined = found.reverse().join('\n').trim();
    return joined || undefined;
  }

  private declare(
    kind: NodeKind,
    name: string,
    container: Container,
    at: SyntaxNode,
    extra: Partial<Node> = {},
    attributesLine = at.startPosition.row + 1
  ): Node {
    const startLine = at.startPosition.row + 1;
    const qualifiedName = container.owner ? `${container.owner}::${name}` : name;
    const node = this.addNode({
      id: generateNodeId(this.filePath, kind, qualifiedName, startLine),
      kind,
      name,
      qualifiedName,
      filePath: this.filePath,
      language: 'prismio',
      startLine,
      endLine: at.endPosition.row + 1,
      startColumn: at.startPosition.column,
      endColumn: at.endPosition.column,
      docstring: this.docstring(attributesLine),
      isExported: extra.visibility === 'public',
      updatedAt: this.updatedAt,
      ...extra,
    });
    this.addContains(container.nodeId, node.id, startLine);
    return node;
  }

  private signature(start: number, end: number): string {
    return this.source.slice(start, end).replace(/\s+/g, ' ').trim();
  }

  private visibility(node: SyntaxNode): 'public' | 'private' | 'internal' | undefined {
    return partOfType(node, 'visibility')?.text as 'public' | 'private' | 'internal' | undefined;
  }

  private generics(node: SyntaxNode, outer: Set<string>): Set<string> {
    const generics = new Set(outer);
    for (const parameter of partOfType(node, 'type_parameters')?.namedChildren ?? []) {
      const name = parameter.childForFieldName('name');
      if (name) generics.add(name.text);
    }
    return generics;
  }

  /** `references` edges for the named types written inside these subtrees. */
  private typeRefs(from: string, roots: (SyntaxNode | null | undefined)[], generics: Set<string>): void {
    const seen = new Set<string>();
    const stack = roots.filter((r): r is SyntaxNode => !!r).reverse();
    const after = /\s*([:=])?/y;
    while (stack.length > 0) {
      const node = stack.pop()!;
      const type = node.type;
      if (type !== 'identifier' && type !== 'type_identifier') {
        if (LEAVES.has(type)) continue;
        const children = node.namedChildren;
        for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
        continue;
      }
      const name = node.text;
      if (!isTypeName(name) || generics.has(name) || seen.has(name)) continue;
      // `Item:` names a parameter or an associated type, not a type used here.
      after.lastIndex = node.endIndex;
      if (after.exec(this.source)?.[1]) continue;
      seen.add(name);
      this.addRef(from, name, 'references', startOf(node));
    }
  }

  // ---------------------------------------------------------------------------
  // Declarations
  // ---------------------------------------------------------------------------

  private parseItems(items: SyntaxNode[], container: Container): void {
    let attributesLine: number | undefined;
    let decorators: string[] = [];
    for (const item of items) {
      if (item.type === 'line_comment' || item.type === 'block_comment') continue;
      if (item.type === 'attribute') {
        attributesLine ??= item.startPosition.row + 1;
        const name = item.childForFieldName('name');
        if (name) decorators.push(name.text);
        continue;
      }
      const decorated = decorators.length > 0 ? { decorators } : {};
      this.parseItem(item, container, attributesLine ?? item.startPosition.row + 1, decorated);
      attributesLine = undefined;
      decorators = [];
    }
  }

  private parseItem(item: SyntaxNode, container: Container, line: number, decorated: Partial<Node>): void {
    switch (item.type) {
      case 'import_declaration':
        return this.parseImport(item);
      case 'function_declaration':
      case 'function_signature':
        return this.parseFunction(item, container, line, decorated);
      case 'extern_function':
        return this.parseExternFn(item, container, line, decorated);
      case 'extern_variable':
      case 'variable_declaration':
      case 'associated_constant':
        return this.parseGlobal(item, container, line);
      case 'struct_declaration':
        return this.parseStruct(item, container, line, decorated);
      case 'enum_declaration':
      case 'codeset_declaration':
        return this.parseEnum(item, container, line, decorated);
      case 'trait_declaration':
        return this.parseTrait(item, container, line, decorated);
      case 'impl_declaration':
        return this.parseImpl(item, container);
      case 'type_alias':
      case 'typelist_declaration':
        return this.parseTypeAlias(item, container, line);
      case 'workload_declaration': {
        const name = item.childForFieldName('name');
        if (!name) return;
        const node = this.declare('function', name.text, container, item, {
          signature: this.signature(item.startIndex, name.endIndex),
        }, line);
        this.walkBody(item, node.id, container, new Map());
        return;
      }
      // `linux { ... }` around declarations, and what did not parse as a whole.
      case 'platform_items':
      case 'ERROR':
        return this.parseItems(item.namedChildren, container);
    }
  }

  private parseImport(item: SyntaxNode): void {
    const from = item.childForFieldName('from')?.text.replace(/\s+/g, '');
    const group = partOfType(item, 'import_group');
    if (group) {
      for (const entry of parts(group)) {
        const name = entry.childForFieldName('name')?.text;
        if (name) this.addImport(`${from}.${name}`, item, entry.childForFieldName('alias')?.text);
      }
      return;
    }
    const module = from ?? item.childForFieldName('path')?.text.replace(/\s+/g, '');
    if (module) this.addImport(module, item, item.childForFieldName('alias')?.text);
  }

  private addImport(module: string, statement: SyntaxNode, alias?: string): void {
    const file = this.nodes[0]!;
    const node = this.declare('import', module, { kind: 'file', nodeId: file.id, generics: new Set() }, statement, {
      signature: alias ? `import ${module} as ${alias}` : `import ${module}`,
      docstring: undefined,
    });
    this.addRef(file.id, node.name, 'imports', startOf(statement));
  }

  private parseFunction(item: SyntaxNode, container: Container, line: number, decorated: Partial<Node>): void {
    const name = item.childForFieldName('name');
    if (!name) return;
    const generics = this.generics(item, container.generics);
    const params = item.childForFieldName('parameters');
    const body = item.childForFieldName('body');

    const inType = container.kind === 'impl' || container.kind === 'trait';
    const kind: NodeKind = this.source.slice(item.startIndex, name.startIndex).includes('prop') && hasWord(item, 'prop') ? 'property' : inType ? 'method' : 'function';
    const returns = item.childForFieldName('return_type');
    const written = typeName(returns);
    const returnType = written === 'Self' ? container.owner : written;

    const mods = item.namedChildren.filter((c) => c.type === 'modifier').map((c) => c.text);
    const visibility = this.visibility(item);
    const implied = container.kind === 'trait' || (container.kind === 'impl' && container.trait !== undefined);
    const node = this.declare(kind, name.text, container, item, {
      signature: this.signature(item.startIndex, body ? body.startIndex : item.endIndex),
      visibility: visibility ?? (implied ? 'public' : 'private'),
      isExported: visibility === 'public',
      isAsync: mods.includes('async') || undefined,
      returnType,
      ...decorated,
    }, line);
    const header = item.namedChildren.filter((c) => c.type === 'where_clause' || c.type === 'contract_clause');
    this.typeRefs(node.id, [returns, ...header], generics);

    const locals = new Map<string, string>();
    for (const parameter of params ? parts(params) : []) {
      const type = parameter.childForFieldName('type');
      if (!type) continue;
      const named = typeName(type);
      const binding = parameter.childForFieldName('name');
      if (named && binding && /^[A-Z]/.test(named)) locals.set(binding.text, named);
      this.typeRefs(node.id, [type], generics);
    }
    if (inType && container.owner) locals.set('self', container.owner);

    const inner: Container = { kind: 'function', nodeId: node.id, owner: node.qualifiedName, generics };
    const bound = new Set<string>();
    const defaults: SyntaxNode[] = [];
    for (const parameter of params ? parts(params) : []) {
      const binding = parameter.childForFieldName('name');
      if (binding) bound.add(binding.text);
      const value = parameter.childForFieldName('default');
      if (value) defaults.push(value);
    }
    for (const value of defaults) this.walkBody(value, node.id, inner, new Map());
    if (!body) return;
    this.walkBody(body, node.id, inner, locals, bound);
  }

  private parseExternFn(item: SyntaxNode, container: Container, line: number, decorated: Partial<Node>): void {
    const name = item.childForFieldName('name');
    if (!name) return;
    const visibility = this.visibility(item);
    const node = this.declare('function', name.text, container, item, {
      signature: this.signature(item.startIndex, item.endIndex),
      visibility: visibility ?? 'private',
      isExported: visibility === 'public',
      ...decorated,
    }, line);
    this.typeRefs(
      node.id,
      [item.childForFieldName('parameters'), item.childForFieldName('return_type')],
      container.generics
    );
  }

  private parseStruct(item: SyntaxNode, container: Container, line: number, decorated: Partial<Node>): void {
    const name = item.childForFieldName('name');
    const body = item.childForFieldName('body');
    if (!name || !body) return;
    const visibility = this.visibility(item);
    const node = this.declare('struct', name.text, container, item, {
      visibility: visibility ?? 'internal',
      isExported: visibility === 'public',
      ...decorated,
    }, line);
    this.typeNodes.set(node.qualifiedName, node.id);
    const members: Container = {
      kind: 'struct',
      nodeId: node.id,
      owner: node.qualifiedName,
      generics: this.generics(item, container.generics),
    };
    this.parseFields(body, members);
  }

  private parseFields(list: SyntaxNode, container: Container): void {
    let attributesLine: number | undefined;
    for (const member of parts(list)) {
      if (member.type === 'attribute') {
        attributesLine ??= member.startPosition.row + 1;
        continue;
      }
      const line = attributesLine ?? member.startPosition.row + 1;
      attributesLine = undefined;
      if (member.type === 'struct_declaration') {
        this.parseStruct(member, container, line, {});
        continue;
      }
      const name = member.childForFieldName('name');
      if (member.type !== 'field_declaration' || !name) continue;
      const node = this.declare('field', name.text, container, member, {
        signature: this.signature(name.startIndex, member.endIndex),
        visibility: this.visibility(member) ?? 'private',
      }, line);
      this.typeRefs(node.id, [member.childForFieldName('type'), member.childForFieldName('value')], container.generics);
      const value = member.childForFieldName('value');
      if (value) this.walkBody(value, node.id, container, new Map());
    }
  }

  private parseEnum(item: SyntaxNode, container: Container, line: number, decorated: Partial<Node>): void {
    const name = item.childForFieldName('name');
    const body = item.childForFieldName('body');
    if (!name || !body) return;
    const visibility = this.visibility(item);
    const node = this.declare('enum', name.text, container, item, {
      visibility: visibility ?? 'internal',
      isExported: visibility === 'public',
      ...decorated,
    }, line);
    this.typeNodes.set(node.qualifiedName, node.id);
    const generics = this.generics(item, container.generics);
    const members: Container = { kind: 'struct', nodeId: node.id, owner: node.qualifiedName, generics };

    for (const variant of body.namedChildren) {
      const variantName = variant.type === 'enum_variant' ? variant.childForFieldName('name') : null;
      if (!variantName) continue;
      const payload = variant.namedChildren.filter((c) => c.type === 'variant_field' || c.type === 'field_list');
      const declared = this.declare('enum_member', variantName.text, members, variant, {
        visibility: node.visibility,
        isExported: node.isExported,
      });
      this.typeRefs(declared.id, payload, generics);
    }
  }

  private parseTrait(item: SyntaxNode, container: Container, line: number, decorated: Partial<Node>): void {
    const name = item.childForFieldName('name');
    const body = item.childForFieldName('body');
    if (!name || !body) return;
    const visibility = this.visibility(item);
    const node = this.declare('trait', name.text, container, item, {
      visibility: visibility ?? 'internal',
      isExported: visibility === 'public',
      ...decorated,
    }, line);
    this.typeNodes.set(node.qualifiedName, node.id);
    const supers = item.childForFieldName('supertraits');
    for (const bound of supers ? parts(supers) : []) {
      const base = typeName(bound);
      if (base) this.addRef(node.id, base, 'extends', startOf(bound));
    }
    this.parseItems(body.namedChildren, {
      kind: 'trait',
      nodeId: node.id,
      owner: node.qualifiedName,
      generics: this.generics(item, container.generics),
    });
  }

  /** `impl<T> Trait<T> for Target<T> where ... {` */
  private parseImpl(item: SyntaxNode, container: Container): void {
    const owner = typeName(item.childForFieldName('type'));
    const body = item.childForFieldName('body');
    if (!owner || !body) return;
    const trait = typeName(item.childForFieldName('trait'));

    const before = this.nodes.length;
    const generics = this.generics(item, container.generics);
    this.parseItems(body.namedChildren, { kind: 'impl', nodeId: container.nodeId, owner, trait, generics });
    const memberIds = this.nodes
      .slice(before)
      .filter((n) => n.qualifiedName === `${owner}::${n.name}`)
      .map((n) => n.id);
    this.impls.push({ owner, trait, memberIds, at: startOf(item) });
  }

  /**
   * Hangs each `impl` block's members on its type and names the trait, when the
   * type is declared in this file; otherwise the members stay on the file.
   */
  private linkImpls(fileId: string): void {
    const moved = new Map<string, string>();
    for (const impl of this.impls) {
      const typeId = this.typeNodes.get(impl.owner);
      if (impl.trait) this.addRef(typeId ?? fileId, impl.trait, typeId ? 'implements' : 'references', impl.at);
      if (!typeId) {
        this.addRef(fileId, impl.owner, 'references', impl.at);
        continue;
      }
      for (const id of impl.memberIds) moved.set(id, typeId);
    }
    if (moved.size === 0) return;
    for (const edge of this.edges) {
      if (edge.kind === 'contains' && moved.has(edge.target)) edge.source = moved.get(edge.target)!;
    }
  }

  private parseTypeAlias(item: SyntaxNode, container: Container, line: number): void {
    const name = item.childForFieldName('name');
    if (!name) return;
    const visibility = this.visibility(item);
    const node = this.declare('type_alias', name.text, container, item, {
      signature: this.signature(item.startIndex, item.endIndex),
      visibility: visibility ?? 'internal',
      isExported: visibility === 'public',
    }, line);
    this.typeNodes.set(node.qualifiedName, node.id);
    const rest = item.namedChildren.filter((c) => c.startIndex > name.startIndex);
    this.typeRefs(node.id, rest, container.generics);
  }

  private parseGlobal(item: SyntaxNode, container: Container, line: number): void {
    const pattern = item.childForFieldName('pattern') ?? item.childForFieldName('name');
    // A destructuring `let` declares no name of its own here.
    if (!pattern || pattern.type !== 'identifier') return;
    const type = item.childForFieldName('type');
    const value = item.childForFieldName('value');
    const visibility = this.visibility(item);
    const isExtern = item.type === 'extern_variable';

    // Up to the type when one is written, else to the first word of the value.
    let end = item.endIndex;
    if (!isExtern && type) end = type.endIndex;
    else if (!isExtern && value) {
      let first = value;
      while (first.firstChild && first.type !== 'string' && first.type !== 'char') first = first.firstChild;
      end = first.endIndex;
    }
    const node = this.declare(this.source.slice(item.startIndex, pattern.startIndex).includes('const') && hasWord(item, 'const') ? 'constant' : 'variable', pattern.text, container, item, {
      signature: this.signature(item.startIndex, end),
      visibility: visibility ?? 'private',
      isExported: visibility === 'public',
    }, line);
    this.typeRefs(node.id, [type], container.generics);
    if (value) this.walkBody(value, node.id, container, new Map());
  }

  // ---------------------------------------------------------------------------
  // Bodies
  // ---------------------------------------------------------------------------

  /** Records what is called and built in `root`, in source order. */
  private walkBody(
    root: SyntaxNode,
    owner: string,
    container: Container,
    locals: Map<string, string>,
    bound: Set<string> = new Set()
  ): void {
    // A stack, not recursion: a long `a + b + ...` chain is a deep tree.
    const stack: SyntaxNode[] = [root];
    const before = this.unresolvedReferences.length;
    while (stack.length > 0) {
      const node = stack.pop()!;
      const type = node.type;
      if (LEAVES.has(type)) continue;
      switch (type) {
        // A function written inside this one is its own symbol.
        case 'function_declaration': {
          // One at the margin of a damaged file is not nested: an unclosed
          // bracket above has swallowed it (the compiler resumes by column too).
          // `public fn` starts the node at `fn`, so it is the line that is read.
          const lineStart = node.startIndex - node.startPosition.column;
          const escaped = this.damaged && !/\s/.test(this.source[lineStart] ?? ' ');
          const outer: Container = escaped
            ? { kind: 'file', nodeId: this.nodes[0]!.id, generics: new Set() }
            : { ...container, kind: 'function' };
          this.parseFunction(node, outer, node.startPosition.row + 1, {});
          continue;
        }
        case 'attribute':
          continue;
        case 'variable_declaration':
        case 'let_condition': {
          const pattern = node.childForFieldName('pattern');
          if (pattern?.type === 'identifier') bound.add(pattern.text);
          this.bind(node, locals);
          break;
        }
        case 'call_expression': {
          this.addCall(owner, node.childForFieldName('function'), locals);
          for (const argument of partOfType(node, 'arguments')?.namedChildren ?? []) {
            this.addFunctionValue(owner, argument, bound);
          }
          break;
        }
        // `draw: paintNothing` hands a function on without calling it.
        case 'field_initializer':
          this.addFunctionValue(owner, node.childForFieldName('value'), bound);
          break;
        // `Some(x)` as a pattern reads like the call that builds it.
        case 'variant_pattern':
          this.addPatternCall(owner, node, locals);
          break;
        case 'struct_literal':
          this.addBuild(owner, node.childForFieldName('name'));
          break;
        // `Empty {}` builds one too; `items.map { ... }` calls what takes the block.
        case 'trailing_closure_call': {
          const callee = node.childForFieldName('function');
          if (!callee || callee.type === 'call_expression') break;
          if (!this.addBuild(owner, callee)) this.addCall(owner, callee, locals);
          break;
        }
      }
      const children = node.namedChildren;
      for (let i = children.length - 1; i >= 0; i--) stack.push(children[i]!);
    }
    // The tree is visited outside in, so `a().b()` meets `b` first.
    const found = this.unresolvedReferences.splice(before);
    found.sort((a, b) => a.line - b.line || a.column - b.column);
    pushAll(this.unresolvedReferences, found);
  }

  /** Remembers what type a binding was given, to name its method calls. */
  private bind(node: SyntaxNode, locals: Map<string, string>): void {
    const pattern = node.childForFieldName('pattern');
    if (!pattern || pattern.type !== 'identifier') return;
    let type: string | undefined;
    const annotation = node.childForFieldName('type');
    if (annotation) {
      const named = typeName(annotation);
      if (named && /^[A-Z]/.test(named)) type = named;
    } else {
      type = this.builtType(node.childForFieldName('value'));
    }
    if (type) locals.set(pattern.text, type);
    else locals.delete(pattern.text);
  }

  /** A bare name that no parameter or `let` binds may be a function. */
  private addFunctionValue(owner: string, value: SyntaxNode | null, bound: Set<string>): void {
    if (value?.type !== 'identifier') return;
    const name = value.text;
    if (bound.has(name) || !/^[a-z_]/.test(name)) return;
    this.addRef(owner, name, 'function_ref', startOf(value));
  }

  /**
   * `Type { ... }` gives a `Type`; `Type.make()` what `make` returns, and `make()`
   * what that function returns, both of which the resolver reads.
   */
  private builtType(value: SyntaxNode | null): string | undefined {
    const call = value?.type === 'try_expression' ? parts(value)[0] : value;
    if (call?.type === 'call_expression') {
      const name = this.headName(call.childForFieldName('function'));
      if (name && /^[a-z_]/.test(name)) return `${name}()`;
    }
    for (let node = value; node; node = LEADS_WITH_VALUE.has(node.type) ? parts(node)[0] ?? null : null) {
      if (node.type === 'struct_literal' || node.type === 'trailing_closure_call') {
        const head = this.headName(node.childForFieldName('name') ?? node.childForFieldName('function'));
        if (head && isTypeName(head)) return head;
      }
      if (node.type === 'call_expression') {
        const callee = node.childForFieldName('function');
        if (callee?.type === 'member_expression') {
          const head = this.headName(callee.childForFieldName('object'));
          const member = callee.childForFieldName('member');
          if (head && member && isTypeName(head)) return `${head}.${member.text}`;
        }
      }
    }
    return undefined;
  }

  /** `name` or `name<T>`. */
  private headName(node: SyntaxNode | null): string | undefined {
    if (node?.type === 'generic_expression') return node.childForFieldName('name')?.text;
    return node?.type === 'identifier' ? node.text : undefined;
  }

  private addBuild(owner: string, callee: SyntaxNode | null): boolean {
    const name = this.headName(callee);
    if (!callee || !name || !isTypeName(name)) return false;
    this.addRef(owner, name, 'instantiates', startOf(callee));
    return true;
  }

  private addCall(owner: string, callee: SyntaxNode | null, locals: Map<string, string>): void {
    if (!callee) return;
    if (callee.type !== 'member_expression') {
      const name = this.headName(callee);
      if (name && !BUILTIN_TYPES.has(name)) this.addRef(owner, name, 'calls', startOf(callee));
      return;
    }

    const member = callee.childForFieldName('member');
    // `default` is reserved, and `t.0` is a tuple element.
    if (!member || member.type !== 'identifier' || member.text === 'default' || member.text === 'Fn') return;

    // Walk the receiver back to the name it starts with: `a.b.name(`.
    const chain: string[] = [];
    let receiver = callee.childForFieldName('object');
    while (receiver?.type === 'member_expression') {
      chain.unshift(receiver.childForFieldName('member')?.text ?? '');
      receiver = receiver.childForFieldName('object');
    }
    if (chain.length === 0 && receiver?.type === 'string') {
      this.addRef(owner, `String.${member.text}`, 'calls', startOf(member));
      return;
    }
    const base = this.headName(receiver);
    this.addRef(owner, this.methodName(base, chain, member.text, locals), 'calls', startOf(member));
  }

  /** `_.name` when nothing says what the receiver is. */
  private methodName(base: string | undefined, chain: string[], name: string, locals: Map<string, string>): string {
    if (!base) return `_.${name}`;
    return [locals.get(base) ?? base, ...chain, name].join('.');
  }

  private addPatternCall(owner: string, pattern: SyntaxNode, locals: Map<string, string>): void {
    const path = partOfType(pattern, 'pattern_path');
    if (!path) return;
    const names = path.namedChildren.filter((c) => c.type === 'identifier');
    const last = names.pop();
    if (!last) return;
    const [base, ...chain] = names.map((n) => n.text);
    const written = base === undefined ? last.text : this.methodName(base, chain, last.text, locals);
    this.addRef(owner, written, 'calls', startOf(last));
  }
}
