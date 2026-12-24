import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { Node, NodeKind, ReferenceKind } from '../../types';
import { getChildByField, getNodeText, initSignature } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';

/**
 * Blood has no import statement. A file says which namespace its declarations
 * belong to (`namespace std.json`, once or several times), and code names a
 * declaration of another namespace by its dotted path (`std.json.decode(text)`).
 * So every declaration gets its full path as its qualified name
 * (`std::json::decode`), and every use is recorded as the path the code writes.
 *
 * A method call on a value names no type, and the type is what the callee hangs
 * on: `p.works()` is `Pack.works(p)`. The walk below keeps the binders in scope
 * with what they were bound to, and writes that in the receiver's place, for
 * `resolution/blood-paths.ts` to read against the index:
 *
 *   p: Pack           p.works()     Pack.works
 *   let p = load()?   p.works()     load()?.works
 *   for p in packs    p.works()     <packs>[].works
 *   .Some(p)          p.works()     <value>.Some.0.works
 *   xs.each { p => }  p.works()     <xs.each>#0.works      (closure parameter 0)
 *
 * `.Full` names no enum either. It is recorded under what is expected in its
 * place: the value a pattern is matched against, a declared type, or what the
 * function it is passed to takes (`<f>@0.Full`, parameter 0).
 *
 * A receiver nothing is known about is `_`, which never resolves.
 */

/** A longer receiver is written `_`, so a long builder chain stays linear to record. */
const MAX_CHAIN = 240;

/** A type a member can be read from starts with a name, a tuple or a slice. */
const READABLE_TYPE = /^[A-Za-z_([]/;
/** The part of `LIMIT.max` or `Kind.Full.name` that is a constant or a variant itself, not only the way to a member. */
const VALUE_NAME = /^[A-Z][A-Z0-9_]*$/;
const SCALAR = /^(?:[iu](?:8|16|32|64|128)|f(?:16|32|64)|str|bool|char|bytes|cstr)$/;

type Binders = Map<string, string | null>;

const namedChildren = (node: SyntaxNode): SyntaxNode[] => node.namedChildren.filter((c): c is SyntaxNode => !!c);
const childOfType = (node: SyntaxNode, type: string): SyntaxNode | undefined => namedChildren(node).find((c) => c.type === type);
const squash = (text: string): string => text.replace(/\s+/g, ' ').trim();
const isRange = (node: SyntaxNode): boolean => node.type === 'binary_expr' && node.children.some((c) => !!c && !c.isNamed && c.type.startsWith('..'));
const isIdentifier = (node: SyntaxNode): boolean => node.type === 'identifier' || node.type === 'raw_identifier';

class BloodFile {
  /** Type declarations of this file by qualified name: what a companion function is contained in. */
  private readonly types = new Map<string, Node>();
  /** What the current declaration is: where its uses are recorded from. */
  private from = '';
  /** The dotted path `Self` stands for, and the bound of each type parameter in scope. */
  private self: string | null = null;
  private bounds: Binders = new Map();
  /** What `return` and `fail` in the current function give. */
  private returns: string | null = null;
  private fails: string[] = [];
  private scopes: Binders[] = [];
  private recorded = new Set<string>();
  /**
   * `xs.any { x => … }` with no parentheses, which the grammar reads as the
   * name `xs.any` and a block after it: the block, by the id of the name.
   */
  private readonly trailing = new Map<number, SyntaxNode>();
  /** What the `.len()` written straight after such a block is called on, by the id of the `.len`. */
  private readonly continued = new Map<number, string | null>();
  private readonly continuation = new Map<number, number>();

  constructor(private readonly ctx: ExtractorContext) {}

  /** A node's text; `r#test` is the name `test`, written where `test` is a keyword. */
  private text(node: SyntaxNode): string {
    return getNodeText(node, this.ctx.source).replace(/\br#(?=[A-Za-z_])/g, '');
  }

  // --- Declarations -------------------------------------------------------

  file(root: SyntaxNode): void {
    // A namespace item reaches to the next one, or to the end of the file.
    type Section = { header: SyntaxNode | null; items: Array<[SyntaxNode, string | undefined]> };
    const sections: Section[] = [{ header: null, items: [] }];
    const items = (nodes: SyntaxNode[]): void => {
      for (const [node, doc] of this.documented(nodes)) {
        if (node.type === 'namespace_item') sections.push({ header: node, items: [] });
        else if (node.type === 'ERROR') items(namedChildren(node));
        else sections[sections.length - 1]!.items.push([node, doc]);
      }
    };
    items(namedChildren(root));

    sections.forEach((section, i) => {
      let ns: string[] = [];
      let scope: Node | null = null;
      if (section.header) {
        ns = namedChildren(section.header).filter(isIdentifier).map((c) => this.text(c));
        const next = sections[i + 1]?.header;
        scope = this.ctx.createNode('namespace', ns.join('.'), section.header, {
          qualifiedName: ns.join('::'),
          endLine: next ? Math.max(next.startPosition.row, section.header.startPosition.row + 1) : root.endPosition.row + 1,
        });
      } else if (/^std\//.test(this.ctx.filePath)) {
        ns = ['std'];
      }
      if (scope) this.ctx.pushScope(scope.id);
      this.from = scope?.id ?? this.ctx.nodeStack[this.ctx.nodeStack.length - 1] ?? '';
      const home = this.from;
      // Types first: a companion function is contained in its type, wherever
      // in the file the type is declared.
      for (const [node, doc] of section.items) this.typeItem(node, ns, doc);
      for (const [node, doc] of section.items) {
        this.from = home;
        this.codeItem(node, ns, doc);
      }
      if (scope) this.ctx.popScope();
    });
  }

  /** Each node with the `///` lines above it. */
  private *documented(nodes: SyntaxNode[]): Generator<[SyntaxNode, string | undefined]> {
    let doc: string[] = [];
    for (const node of nodes) {
      if (node.type === 'doc_comment') {
        doc.push(this.docLine(node));
      } else if (node.type !== 'line_comment') {
        // After an attribute (`@derive(Eq)`, `/// …`, `struct`) the comment is inside the item.
        for (const child of namedChildren(node)) {
          if (child.type === 'doc_comment') doc.push(this.docLine(child));
          else if (child.type !== 'attribute' && child.type !== 'line_comment') break;
        }
        yield [node, doc.length > 0 ? doc.join('\n').trim() : undefined];
        doc = [];
      }
    }
  }

  private docLine(node: SyntaxNode): string {
    return this.text(node).replace(/^\/\/\/ ?/, '').trimEnd();
  }

  private names(node: SyntaxNode): string[] {
    return node.childrenForFieldName('name').filter((c): c is SyntaxNode => !!c && isIdentifier(c)).map((c) => this.text(c));
  }

  /**
   * The full path of a declaration. A name is declared in its namespace,
   * except one that starts with a namespace itself (`fn std.json.put_str`).
   * Types are written with a capital; a lowercase one can only be told by its
   * declaration beside the function.
   */
  private path(names: string[], ns: string[]): string[] {
    const local = names.length === 1 || /^[A-Z]/.test(names[0]!) || this.types.has([...ns, names[0]].join('::'));
    return local ? [...ns, ...names] : names;
  }

  private declare(
    kind: NodeKind, node: SyntaxNode, path: string[], docstring: string | undefined, extra: Partial<Node> = {},
  ): Node | null {
    const params = childOfType(node, 'type_parameters');
    const attributes = namedChildren(node).filter((c) => c.type === 'attribute');
    const decorators = attributes.map((a) => namedChildren(a).filter(isIdentifier).map((c) => this.text(c)).join('.'));
    return this.ctx.createNode(kind, path[path.length - 1]!, node, {
      qualifiedName: path.join('::'),
      docstring,
      ...(params ? { typeParameters: namedChildren(params).flatMap((p) => this.names(p)) } : {}),
      ...(decorators.length > 0 ? { decorators } : {}),
      ...extra,
    });
  }

  /** An unmarked declaration is public. */
  private visibility(node: SyntaxNode): Partial<Node> {
    const mark = childOfType(node, 'visibility');
    const hidden = !!mark && this.text(mark).startsWith('priv');
    return { visibility: hidden ? 'private' : 'public', isExported: !hidden };
  }

  private within(node: Node | null, body: () => void): void {
    if (!node) return;
    this.ctx.pushScope(node.id);
    this.enter(node.id, body);
    this.ctx.popScope();
  }

  /** Runs `body` with its uses recorded from `id`. */
  private enter(id: string, body: () => void): void {
    const saved = { from: this.from, recorded: this.recorded, scopes: this.scopes, self: this.self, bounds: this.bounds, returns: this.returns, fails: this.fails };
    this.from = id;
    this.recorded = new Set();
    this.bounds = new Map(this.bounds);
    this.scopes = [...this.scopes, new Map()];
    this.returns = null;
    this.fails = [];
    body();
    Object.assign(this, saved);
  }

  private typeItem(node: SyntaxNode, ns: string[], doc: string | undefined): void {
    const names = this.names(node);
    if (names.length === 0) return;
    const path = this.path(names, ns);
    const shown = this.visibility(node);
    const declareType = (kind: NodeKind, body: () => void): void => {
      const type = this.declare(kind, node, path, doc, shown);
      if (type) this.types.set(type.qualifiedName, type);
      this.within(type, () => {
        this.self = path.join('.');
        this.typeParameters(node);
        this.attributes(node);
        body();
      });
    };

    switch (node.type) {
      case 'struct_item':
        declareType('struct', () => this.fields(node, path));
        break;
      case 'enum_item':
        declareType('enum', () => {
          for (const [variant, variantDoc] of this.documented(namedChildren(node))) {
            if (variant.type !== 'variant') continue;
            const name = this.names(variant);
            const member = this.declare('enum_member', variant, [...path, ...name], variantDoc, {
              signature: squash(this.text(variant)),
            });
            this.typeRefs(variant);
            if (member) {
              this.ctx.pushScope(member.id);
              this.fields(variant, [...path, ...name]);
              this.ctx.popScope();
            }
          }
        });
        break;
      case 'trait_item':
        declareType('trait', () => this.members(node, path));
        break;
      case 'service_item':
        declareType('interface', () => {
          const layer = getChildByField(node, 'default');
          if (layer) this.typeRefs(layer);
          this.members(node, path);
        });
        break;
      case 'layer_item':
        declareType('class', () => {
          for (const service of node.childrenForFieldName('service')) if (service) this.typeRefs(service, 'implements');
          for (const list of namedChildren(node)) {
            if (list.type.endsWith('_clause') || list.type === 'brace_list') this.listed(list);
          }
          this.parameters(node);
          this.members(node, path);
        });
        break;
      case 'type_item': {
        // `type Port = u16 where self > 0`: a type and the rule its values keep.
        const value = getChildByField(node, 'value');
        if (!value) break;
        const alias = this.declare('type_alias', node, path, doc, {
          ...shown,
          signature: `= ${squash(this.ctx.source.slice(value.startIndex, node.endIndex)).replace(/ ?;$/, '')}`,
          returnType: this.written(value),
        });
        this.within(alias, () => {
          this.typeParameters(node);
          this.typeRefs(value);
          this.bind('self', this.typeOf(value));
          for (const rule of namedChildren(node)) if (rule.startIndex >= value.endIndex) this.expr(rule);
        });
        break;
      }
      case 'bundle_item': {
        const layers = getChildByField(node, 'items');
        const bundle = this.declare('constant', node, path, doc, {
          ...shown, signature: layers ? `= ${squash(this.text(layers))}` : undefined,
        });
        this.within(bundle, () => { if (layers) this.listed(layers); });
        break;
      }
    }
  }

  private codeItem(node: SyntaxNode, ns: string[], doc: string | undefined): void {
    switch (node.type) {
      case 'fn_item': {
        const names = this.names(node);
        if (names.length > 0) this.function(node, this.path(names, ns), doc, this.visibility(node));
        break;
      }
      case 'const_item': {
        const names = this.names(node);
        if (names.length > 0) this.constant(node, this.path(names, ns), doc, 'constant', this.visibility(node));
        break;
      }
      case 'impl_item':
        this.implementation(node, ns);
        break;
      case 'test_item': {
        const label = getChildByField(node, 'name');
        const name = label ? squash(this.text(label).slice(1, -1)) : '';
        if (!name) break;
        // Under a `test` scope, which is how the rest of the engine tells test
        // code that no file name gives away.
        const test = this.declare('function', node, [...ns, 'test', name], doc);
        this.within(test, () => {
          for (const child of namedChildren(node)) {
            if (child.type === 'parameters') this.parameters(child);
            else if (child.type !== 'attribute' && child.id !== label!.id) this.expr(child);
          }
        });
        break;
      }
      case 'manifest_item': {
        // `entry: "app.main"` in package.blood names the function the program starts in.
        for (const field of namedChildren(node)) {
          if (field.type !== 'field_initializer' || this.names(field)[0] !== 'entry') continue;
          const value = getChildByField(field, 'value');
          const entry = value ? this.text(value).replace(/^"|"$/g, '') : '';
          if (/^[\w.]+$/.test(entry)) this.record(entry, 'references', field);
        }
        break;
      }
    }
  }

  private function(node: SyntaxNode, path: string[], doc: string | undefined, extra: Partial<Node>): void {
    const params = getChildByField(node, 'parameters');
    const body = getChildByField(node, 'body');
    const returns = getChildByField(node, 'return');
    const head = this.ctx.source.slice((params ?? node).startIndex, body ? body.startIndex : node.endIndex);
    const owner = this.types.get(path.slice(0, -1).join('::'));
    const method = this.self !== null || path.length > 1 && (!!owner || /^[A-Z]/.test(path[path.length - 2]!));
    const nested = this.self !== null;
    if (owner && !nested) this.ctx.pushScope(owner.id);
    const fn = this.declare(method ? 'method' : 'function', node, path, doc, {
      signature: squash(head).replace(/[ ;=]+$/, ''),
      returnType: returns ? this.written(returns) : undefined,
      ...extra,
    });
    if (fn) {
      this.enter(fn.id, () => {
        if (!nested && method) this.self = path.slice(0, -1).join('.');
        this.typeParameters(node);
        this.attributes(node);
        if (params) this.parameters(params);
        for (const clause of namedChildren(node)) {
          if (clause.type === 'needs_clause') this.listed(clause);
          else if (clause.type === 'fails_clause') this.fails = this.listed(clause);
          else if (clause.type === 'requires_clause' || clause.type === 'ensures_clause') this.expr(clause);
        }
        if (returns) this.typeRefs(returns);
        this.returns = returns ? this.typeOf(returns) : null;
        if (body) this.expr(body, this.returns);
      });
    }
    if (owner && !nested) this.ctx.popScope();
  }

  private constant(node: SyntaxNode, path: string[], doc: string | undefined, kind: 'constant' | 'field', extra: Partial<Node>): void {
    const type = getChildByField(node, 'type');
    const value = getChildByField(node, 'value');
    const constant = this.declare(kind, node, path, doc, {
      signature: value ? initSignature(squash(this.text(value))) : undefined,
      returnType: type ? this.written(type) : undefined,
      ...extra,
    });
    if (!constant) return;
    this.enter(constant.id, () => {
      if (type) this.typeRefs(type);
      if (value) this.expr(value, type ? this.typeOf(type) : null);
    });
  }

  private fields(node: SyntaxNode, path: string[]): void {
    for (const [field, doc] of this.documented(namedChildren(node))) {
      if (field.type !== 'field') continue;
      const type = getChildByField(field, 'type');
      this.declare('field', field, [...path, ...this.names(field)], doc, {
        ...this.visibility(field),
        signature: type ? squash(this.text(type)) : undefined,
        returnType: type ? this.written(type) : undefined,
      });
      this.attributes(field);
      if (type && node.type !== 'variant') this.typeRefs(type);
      const value = getChildByField(field, 'default');
      if (value) this.expr(value, type ? this.typeOf(type) : null);
    }
  }

  /** The functions, constants and state of a trait, service, layer or impl. */
  private members(node: SyntaxNode, path: string[]): void {
    const members = [...this.documented(namedChildren(node))];
    for (const [member] of members) {
      if (member.type !== 'let_member') continue;
      const type = getChildByField(member, 'type');
      const value = getChildByField(member, 'value');
      const known = value ? this.expr(value, type ? this.typeOf(type) : null) : null;
      this.bind(this.names(member)[0], type ? this.typeOf(type) : known);
      if (type) this.typeRefs(type);
      this.declare('field', member, [...path, ...this.names(member)], undefined, {
        visibility: 'private', signature: type ? squash(this.text(type)) : undefined, returnType: type ? this.written(type) : undefined,
      });
    }
    for (const [member, doc] of members) {
      const names = this.names(member);
      if (member.type === 'defer_statement') this.expr(member);
      if (names.length === 0) continue;
      if (member.type === 'fn_item') {
        this.function(member, [...path, ...names], doc, getChildByField(member, 'body') ? {} : { isAbstract: true });
      } else if (member.type === 'const_item') {
        this.constant(member, [...path, ...names], doc, 'constant', {});
      }
    }
  }

  /** `impl Trait for Type { … }`: its functions are the type's, as `Type.op`. */
  private implementation(node: SyntaxNode, ns: string[]): void {
    const trait = getChildByField(node, 'trait');
    const type = getChildByField(node, 'type');
    if (!trait || !type) return;
    const names = type.type === 'type_path' ? this.typePath(type).split('.') : [squash(this.text(type))];
    const path = this.path(names, ns);
    const owner = this.types.get(path.join('::'));
    this.enter(owner?.id ?? this.from, () => {
      this.typeParameters(node);
      this.typeRefs(trait, owner ? 'implements' : 'references');
      if (!owner) this.typeRefs(type);
      if (owner) this.ctx.pushScope(owner.id);
      this.self = type.type === 'type_path' ? path.join('.') : names[0]!;
      this.members(node, path);
      if (owner) this.ctx.popScope();
    });
  }

  /** The traits of `@derive(std.Json)`, and a type used as an attribute (`@cli.Command(short: "n")`). The rest are the compiler's words. */
  private attributes(node: SyntaxNode): void {
    for (const attribute of namedChildren(node)) {
      if (attribute.type !== 'attribute') continue;
      const name = namedChildren(attribute).filter(isIdentifier).map((c) => this.text(c)).join('.');
      if (name.includes('.')) this.record(name, 'references', attribute);
      if (name !== 'derive') continue;
      for (const argument of namedChildren(attribute)) if (argument.type === 'attribute_argument') this.expr(argument);
    }
  }

  private typeParameters(node: SyntaxNode): void {
    for (const list of namedChildren(node)) {
      if (list.type !== 'type_parameters' && list.type !== 'where_clause') continue;
      for (const param of namedChildren(list)) {
        const bound = namedChildren(param).find((c) => c.type === 'type_path');
        const name = this.names(param)[0];
        if (name && (bound || !this.bounds.get(name))) this.bounds.set(name, bound ? this.typeOf(bound) : null);
      }
      this.typeRefs(list);
    }
  }

  private parameters(node: SyntaxNode): void {
    const list = node.type === 'parameters' ? node : childOfType(node, 'parameters');
    for (const param of list ? namedChildren(list) : []) {
      if (param.type !== 'parameter') continue;
      const type = getChildByField(param, 'type');
      const value = getChildByField(param, 'default');
      if (value) this.expr(value, type ? this.typeOf(type) : null);
      if (type) this.typeRefs(type);
      this.bind(this.names(param)[0], type ? this.typeOf(type) : null);
    }
  }

  // --- Types --------------------------------------------------------------

  /** `std.Vec<T>` without its arguments. */
  private typePath(node: SyntaxNode): string {
    return namedChildren(node)
      .filter((c) => c.type === 'type_segment')
      .map((c) => namedChildren(c).filter(isIdentifier).map((i) => this.text(i)).join('.'))
      .join('.');
  }

  /** A declared type as it is stored on the declaration: `Self` spelled out. */
  private written(node: SyntaxNode): string {
    const text = squash(this.text(node));
    return this.self === null ? text : text.replace(/\bSelf\b/g, () => this.self!);
  }

  /** The type of a binder: a type parameter is what bounds it, and unknown without a bound. */
  private typeOf(node: SyntaxNode): string | null {
    let text = this.written(node).replace(/^(?:(?:view|mut|move|dyn) )+/, '');
    if (this.bounds.size > 0) {
      text = text.replace(/(?<![\w.])[A-Za-z_]\w*/g, (name) => (this.bounds.has(name) ? this.bounds.get(name) ?? '_' : name));
    }
    return READABLE_TYPE.test(text) && !text.startsWith('fn(') && text.length <= MAX_CHAIN ? text : null;
  }

  private typeRefs(node: SyntaxNode, kind: ReferenceKind = 'references'): void {
    if (node.type === 'type_path') {
      const path = this.typePath(node);
      if (path && !this.bounds.has(path) && !SCALAR.test(path)) this.record(path, kind, node);
      kind = 'references';
    }
    for (const child of namedChildren(node)) this.typeRefs(child, kind);
  }

  /** Records the dotted names of `{ A, b.C }` in a needs, fails or bundle list, and gives them. */
  private listed(node: SyntaxNode): string[] {
    const names: string[] = [];
    let path = '';
    let start: SyntaxNode | null = null;
    const flush = (): void => {
      if (start && path && !this.bounds.has(path)) {
        this.record(path, 'references', start);
        names.push(path);
      }
      path = '';
      start = null;
    };
    for (const child of node.children) {
      if (!child) continue;
      if (child.type === 'brace_list' || child.type === 'path') names.push(...this.listed(child));
      else if (isIdentifier(child) || child.type === 'path_segment') {
        // Without a dot before it, a name starts the next entry.
        if (path && !path.endsWith('.')) flush();
        start ??= child;
        path += this.text(child);
      } else if (child.type === '.' && path) path += '.';
      else flush();
    }
    flush();
    return names;
  }

  // --- Uses ---------------------------------------------------------------

  private record(name: string, kind: ReferenceKind, node: SyntaxNode): void {
    // A symbol's second mention of the same name says nothing new; a second call does.
    if (kind !== 'calls') {
      const key = `${kind} ${name}`;
      if (this.recorded.has(key)) return;
      this.recorded.add(key);
    }
    this.ctx.addUnresolvedReference({
      fromNodeId: this.from,
      referenceName: name,
      referenceKind: kind,
      line: node.startPosition.row + 1,
      column: node.startPosition.column,
    });
  }

  private bind(name: string | undefined, type: string | null): void {
    if (name && name !== '_') this.scopes[this.scopes.length - 1]?.set(name, type);
  }

  /** What a name in scope is bound to; undefined when no binder has the name. */
  private lookup(name: string): string | null | undefined {
    for (let i = this.scopes.length - 1; i >= 0; i--) {
      const hit = this.scopes[i]!.get(name);
      if (hit !== undefined) return hit;
    }
    return undefined;
  }

  private scoped<T>(body: () => T): T {
    this.scopes.push(new Map());
    const result = body();
    this.scopes.pop();
    return result;
  }

  private static step(chain: string | null | undefined, step: string): string | null {
    return chain && chain.length + step.length <= MAX_CHAIN ? chain + step : null;
  }

  /**
   * Walks an expression, records what it uses, and gives what its value is as a
   * chain (see the top of the file), or null when that is not known. `want` is
   * the chain of what is expected in its place, which is what `.Variant` is of.
   */
  private expr(node: SyntaxNode, want: string | null = null): string | null {
    const field = (name: string): SyntaxNode | null => getChildByField(node, name);
    const visit = (child: SyntaxNode | null, wanted: string | null = null): string | null => (child ? this.expr(child, wanted) : null);

    switch (node.type) {
      case 'line_comment':
      case 'doc_comment':
      case 'identifier':
      case 'raw_identifier':
      case 'char':
        return null;
      case 'number':
        return /(?:[iu](?:8|16|32|64|128)|f(?:16|32|64))$/.exec(this.text(node))?.[0] ?? null;
      case 'boolean':
        return 'bool';
      case 'string':
        for (const child of namedChildren(node)) {
          if (child.type === 'interpolation_expression') this.expr(child);
          else if (child.type === 'interpolation_name') this.interpolated(this.text(child).slice(1), child);
        }
        return 'str';
      case 'block_string':
        // One token in the grammar: the names in it are read, not the expressions.
        for (const [, name, path] of this.text(node).matchAll(/\$(?:\$|([A-Za-z_]\w*)|\{([A-Za-z_]\w*(?:\.\w+)*)\})/g)) {
          if (name ?? path) this.interpolated((name ?? path)!, node);
        }
        return 'str';
      case 'raw_string':
        return 'str';
      case 'implicit_variant':
        return this.variant(node, want, 'references') && want;
      case 'self':
        return this.lookup('self') ?? null;
      case 'primary':
      case 'path':
      case 'member_expr':
      case 'applied_member_expr': {
        const closure = this.trailing.get(node.id);
        if (closure) return this.call(node, node, [], [closure]);
        if (node.type === 'primary' && namedChildren(node)[0]?.type !== 'path') return this.children(node, want);
        return this.use(node, 'references');
      }
      case 'call_expr':
      case 'generic_call_expr':
        return this.call(node, field('function'), namedChildren(node).filter((c) => c.type === 'argument'), [], want);
      case 'call_block_expr': {
        const call = field('function');
        const body = field('body');
        if (!call) return visit(body);
        return this.call(
          call, getChildByField(call, 'function'), namedChildren(call).filter((c) => c.type === 'argument'), body ? [body] : [], want,
        );
      }
      case 'index_expr': {
        const object = visit(field('object'));
        let slice = false;
        for (const index of node.childrenForFieldName('index')) {
          if (!index) continue;
          this.expr(index);
          slice ||= isRange(index);
        }
        return slice ? object : BloodFile.step(object, '[]');
      }
      case 'question_expr':
        return BloodFile.step(this.children(node), '?');
      case 'try_result_expr':
        return BloodFile.step(this.children(node), '!');
      case 'cast_expr': {
        const type = namedChildren(node).find((c) => c.type.endsWith('_type') || c.type === 'type_path');
        for (const child of namedChildren(node)) if (child !== type) this.expr(child);
        if (type) this.typeRefs(type);
        return type ? this.typeOf(type) : null;
      }
      case 'type_arguments':
        this.typeRefs(node);
        return null;
      case 'tuple_expr': {
        const items = namedChildren(node).filter((c) => !c.type.endsWith('_comment'));
        const types = items.map((c, i) => this.expr(c, items.length === 1 ? want : BloodFile.step(want, `.${i}`)));
        if (items.length === 1) return types[0]!;
        return types.every((t) => !t || /^[\w.]+$/.test(t)) ? `(${types.map((t) => t ?? '_').join(', ')})` : null;
      }
      case 'list_expr': {
        const item = BloodFile.step(want, '[]');
        const types = this.sequence(namedChildren(node), () => item);
        return types[0] && /^[\w.]+$/.test(types[0]) ? `[${types[0]}]` : null;
      }
      case 'binary_expr':
        return this.binary(node);
      case 'if_expr':
        return this.scoped(() => {
          const condition = field('condition');
          const then = field('then');
          const closure = condition && then ? this.closureAfter(condition, then) : false;
          visit(condition);
          const type = closure ? null : visit(then, want);
          for (const child of namedChildren(node)) if (child.type === 'if_expr') this.expr(child, want);
          visit(field('else'), want);
          return type;
        });
      case 'while_expr':
        return this.scoped(() => this.children(node) && null);
      case 'for_expr':
        return this.scoped(() => {
          const type = field('type');
          const item = this.item(field('iterable'));
          if (type) this.typeRefs(type);
          this.pattern(field('pattern'), type ? this.typeOf(type) : item);
          visit(field('body'));
          visit(field('else'));
          return null;
        });
      case 'comprehension':
        return this.scoped(() => {
          const type = field('type');
          const item = this.item(field('source'));
          visit(field('end'));
          this.pattern(field('pattern'), type ? this.typeOf(type) : item);
          visit(field('filter'));
          visit(field('key'));
          const made = visit(field('item'), field('key') ? null : BloodFile.step(want, '[]'));
          return made && !field('key') && /^[\w.]+$/.test(made) ? `[${made}]` : null;
        });
      case 'loop_expr':
        return this.scoped(() => {
          for (const state of namedChildren(node)) {
            if (state.type !== 'loop_state') continue;
            const type = getChildByField(state, 'type');
            const value = getChildByField(state, 'value');
            const known = value ? this.expr(value, type ? this.typeOf(type) : null) : null;
            if (type) this.typeRefs(type);
            this.bind(this.names(state)[0], type ? this.typeOf(type) : known);
          }
          visit(field('body'));
          return null;
        });
      case 'let_statement': {
        const type = field('type');
        const value = visit(field('value'), type ? this.typeOf(type) : null);
        visit(field('otherwise'));
        if (type) this.typeRefs(type);
        this.pattern(field('pattern'), type ? this.typeOf(type) : value);
        return null;
      }
      case 'match_expr': {
        const value = visit(field('value'));
        let type: string | null = null;
        for (const arm of namedChildren(node)) if (arm.type === 'match_arm') type = this.arm(arm, value, want) ?? type;
        return type;
      }
      case 'catch_expr':
      case 'try_expr': {
        const value = visit(field('value') ?? field('body'), want);
        for (const arm of namedChildren(node)) if (arm.type === 'catch_arm') this.arm(arm, null, want);
        return value;
      }
      case 'statement':
      case 'provide_expr':
      case 'scope_expr':
        return this.children(node, want);
      case 'return_expr':
        this.children(node, this.returns);
        return null;
      case 'fail_expr': {
        // `fail .Closed` is of the one error type that has it.
        const [error] = namedChildren(node);
        const head = error && this.variantOf(error);
        if (head && this.fails.length > 1) for (const type of this.fails) this.variant(head, type, 'references');
        this.children(node, this.fails.length === 1 ? this.fails[0]! : null);
        return null;
      }
      case 'assignment_expr': {
        const target = visit(field('left'));
        visit(field('right'), target);
        return null;
      }
      case 'closure':
        this.closure(node, null);
        return null;
      case 'block':
        if (childOfType(node, 'block_params')) {
          this.closure(node, null);
          return null;
        }
        return this.scoped(() => {
          const parts = namedChildren(node).filter((c) => !c.type.endsWith('_comment'));
          return this.sequence(parts, (last) => (last ? want : null)).pop() ?? null;
        });
      case 'construct_expr':
        return this.construct(node, want);
      default:
        return this.children(node);
    }
  }

  /** Visits every child; the value of the last one, which for a wrapper is its own. */
  private children(node: SyntaxNode, want: string | null = null): string | null {
    let last: string | null = null;
    for (const child of namedChildren(node)) {
      if (child.type.endsWith('_type') || child.type === 'type_path') this.typeRefs(child);
      else last = this.expr(child, want);
    }
    return last;
  }

  /** `$NAME` in a string. */
  private interpolated(path: string, node: SyntaxNode): void {
    const first = path.split('.')[0]!;
    if (this.lookup(first) === undefined && !this.bounds.has(first)) this.record(path, 'references', node);
  }

  /** The `.Variant` an expression or pattern is, or is built with. */
  private variantOf(node: SyntaxNode | null): SyntaxNode | null {
    let at = node;
    while (at && at.type !== 'implicit_variant') {
      if (at.type === 'call_expr') at = getChildByField(at, 'function');
      else if (at.type === 'construct_expr' || at.type === 'primary' || at.type === 'applied_head') at = namedChildren(at)[0] ?? null;
      else if (at.type === 'tuple_expr' && namedChildren(at).length === 1) at = namedChildren(at)[0]!;
      else return null;
    }
    return at;
  }

  /** Records `.Name` as a variant of `of`, and gives its chain; null when `of` is not known. */
  private variant(node: SyntaxNode, of: string | null, kind: ReferenceKind): string | null {
    const chain = BloodFile.step(of, `.${this.text(node).replace(/^\.\s*/, '')}`);
    if (chain) this.record(chain, kind, node);
    return chain;
  }

  /**
   * Visits siblings in order. A closure passed with no parentheses is its own
   * sibling in the tree (`let a = xs.filter`, `{ x => x > 1 }`), and so is a
   * call written after it (`.len()`): both are given to what they belong to.
   */
  private sequence(nodes: SyntaxNode[], want: (last: boolean) => string | null = () => null): Array<string | null> {
    const types: Array<string | null> = [];
    const skip = new Set<number>();
    nodes.forEach((node, i) => {
      if (skip.has(node.id)) return;
      const next = nodes[i + 1];
      const block = next && (next.type === 'block' ? next : getChildByField(next, 'value') ?? namedChildren(next)[0]);
      if (block?.type === 'block' && this.closureAfter(node, block, nodes[i + 2])) skip.add(next!.id);
      types.push(this.expr(node, want(i === nodes.length - 1)));
    });
    return types;
  }

  /** Whether `block` is the closure passed to the name `node` ends with; if so, it is remembered as that. */
  private closureAfter(node: SyntaxNode, block: SyntaxNode, after?: SyntaxNode): boolean {
    if (!childOfType(block, 'block_params')) return false;
    let tail: SyntaxNode | null = node;
    while (tail && tail.type !== 'member_expr' && tail.type !== 'applied_member_expr') {
      if (tail.type === 'primary' && namedChildren(tail)[0]?.type === 'path') break;
      const inner = namedChildren(tail);
      tail = inner[inner.length - 1] ?? null;
    }
    if (!tail || !/^[ \t]+$/.test(this.ctx.source.slice(tail.endIndex, block.startIndex))) return false;
    this.trailing.set(tail.id, block);
    if (after && /^\s*$/.test(this.ctx.source.slice(block.endIndex, after.startIndex))) {
      let head: SyntaxNode | undefined = after;
      while (head && head.type !== 'implicit_variant') head = namedChildren(head)[0];
      if (head && head.startIndex === after.startIndex) this.continuation.set(tail.id, head.id);
    }
    return true;
  }

  private binary(node: SyntaxNode): string | null {
    // `a + b + c + …` nests on the left, as deep as it is long.
    const right: SyntaxNode[] = [];
    let left = node;
    while (left.type === 'binary_expr') {
      right.push(left);
      const next = getChildByField(left, 'left');
      if (!next) break;
      left = next;
    }
    this.braced(left);
    let type = left.type === 'binary_expr' ? null : this.expr(left);
    for (const part of right.reverse()) {
      const operand = getChildByField(part, 'right');
      const operator = part.children.find((c) => c && !c.isNamed)?.type ?? '';
      if (operator === 'is') {
        this.pattern(operand, type);
        type = 'bool';
        continue;
      }
      const wanted = operator === '??' ? BloodFile.step(type, '?') : /^[=!]=$/.test(operator) ? type : null;
      const known = operand ? this.expr(operand, wanted) : null;
      if (/^(?:&&|\|\||in)$/.test(operator)) type = 'bool';
      else if (operator === '??') type = BloodFile.step(type, '?') ?? known;
      // On vectors a comparison gives a mask, not a bool.
      else if (/^(?:[=!<>]=|<|>)$/.test(operator)) type = null;
      else type ??= known;
    }
    return type;
  }

  /**
   * `x is .Some { v } && v > 0`, where the grammar can take the braces for a
   * block (after `if`, for the branch) that `&& v > 0` goes on from: the names
   * in them are the pattern's.
   */
  private braced(node: SyntaxNode): void {
    const block = node.type === 'if_expr' ? getChildByField(node, 'then') : node;
    if (block?.type !== 'block') return;
    for (const statement of namedChildren(block)) {
      const name = this.text(statement);
      if (/^[a-z_]\w*$/.test(name) && this.lookup(name) === undefined) this.bind(name, null);
    }
  }

  /** What one round of a loop gets: an item, or for `0..n` a number like `n`. */
  private item(items: SyntaxNode | null): string | null {
    if (!items) return null;
    const type = this.expr(items);
    return isRange(items) ? type : BloodFile.step(type, '[]');
  }

  /**
   * The names of a dotted expression and what it hangs on: `a.b.c` is
   * [a, b, c], `f(x).b` is [b] on the call. Null for anything else.
   */
  private dotted(node: SyntaxNode): { names: string[]; base: SyntaxNode | null } | null {
    const names: string[] = [];
    let at: SyntaxNode | null = node;
    while (at && (at.type === 'member_expr' || at.type === 'applied_member_expr')) {
      const args = childOfType(at, 'type_arguments');
      if (args) this.typeRefs(args);
      const property = getChildByField(at, 'property');
      names.push(property ? this.text(property) : '_');
      at = getChildByField(at, 'object');
    }
    names.reverse();
    const inner = at?.type === 'primary' ? namedChildren(at)[0] : at;
    if (inner?.type === 'path') {
      const segments = namedChildren(inner).map((s) => this.text(s));
      return { names: [...segments, ...names], base: null };
    }
    return names.length > 0 ? { names, base: at } : null;
  }

  /**
   * How many names of `LIMIT.max` (1), `app.LIMIT.max` (2) or `Kind.Full.name`
   * (2) are a constant or variant that the last one is a member of; 0 for a
   * plain path (`Line.new`), whose type the member already hangs on.
   */
  private valueLength(path: string[]): number {
    for (let i = path.length - 2; i >= 0; i--) {
      if (VALUE_NAME.test(path[i]!) || (i > 0 && /^[A-Z]/.test(path[i]!) && /^[A-Z]/.test(path[i - 1]!))) return i + 1;
    }
    return 0;
  }

  /** Whether a call's first parameter is what the callee is written on: `line.total()`, not `Line.total(line)`. */
  private onValue(callee: SyntaxNode): boolean {
    const dotted = this.dotted(callee);
    if (!dotted) return false;
    return !!dotted.base || this.lookup(dotted.names[0]!) !== undefined || this.valueLength(dotted.names) > 0;
  }

  /** Records a name used as a value or a callee, and gives its chain. */
  private use(node: SyntaxNode, kind: ReferenceKind): string | null {
    const dotted = this.dotted(node);
    if (!dotted) return this.expr(node);
    const { names, base } = dotted;
    const steps = (list: string[]): string => list.map((n) => `.${n}`).join('');
    let chain: string | null;
    if (base) {
      chain = BloodFile.step(this.expr(base), steps(names));
    } else {
      const bound = this.lookup(names[0]!);
      if (bound === undefined) {
        const path = names[0] === 'Self' && this.self ? [this.self, ...names.slice(1)] : names;
        const written = path.join('.');
        if (!(names.length === 1 && this.bounds.has(names[0]!)) && names[0] !== '_') this.record(written, kind, node);
        const value = this.valueLength(path);
        if (value > 0) this.record(path.slice(0, value).join('.'), 'references', node);
        return written;
      }
      // Calling a closure held in a variable calls nothing the index has.
      if (names.length === 1) return kind === 'calls' ? null : bound;
      chain = BloodFile.step(bound, steps(names.slice(1)));
    }
    if (kind === 'calls') this.record(chain ?? `_.${names[names.length - 1]}`, kind, node);
    return chain;
  }

  private call(
    node: SyntaxNode, callee: SyntaxNode | null, args: SyntaxNode[], closures: SyntaxNode[], want: string | null = null,
  ): string | null {
    const variant = callee?.type === 'primary' ? childOfType(callee, 'implicit_variant') : undefined;
    let chain: string | null = null;
    let made: string | null = null;
    if (variant && this.continued.has(variant.id)) {
      const name = this.text(variant).replace(/^\.\s*/, '');
      chain = BloodFile.step(this.continued.get(variant.id), `.${name}`);
      this.record(chain ?? `_.${name}`, 'calls', variant);
    } else if (variant) {
      made = this.variant(variant, want, 'references');
    } else if (callee && !variant) {
      chain = this.dotted(callee) ? this.use(callee, 'calls') : (this.expr(callee), null);
    }
    const generic = childOfType(node, 'type_arguments');
    if (generic) this.typeRefs(generic);

    const values = args.map((a) => getChildByField(a, 'value') ?? a);
    const first = callee && !variant && chain && this.onValue(callee) || this.continued.has(variant?.id ?? -1) ? 1 : 0;
    // Labelled arguments (`serve(fd, port: 80, host: h)`) are the fields of one struct parameter.
    let place = first - 1;
    let labelled = false;
    const wants = args.map((a) => {
      const label = getChildByField(a, 'label');
      if (!label || !labelled) place++;
      labelled = !!label;
      return BloodFile.step(made ?? chain, `${made ? '.' : '@'}${place}${label ? `.${this.text(label)}` : ''}`);
    });
    const passed = [...closures];
    values.forEach((value, i) => {
      const next = values[i + 1];
      if (next?.type === 'block' && this.closureAfter(value, next, values[i + 2])) {
        values.splice(i + 1, 1);
        wants.splice(i + 1, 1);
      }
      if (value.type === 'closure' || (value.type === 'block' && childOfType(value, 'block_params'))) passed.push(value);
      else this.expr(value, wants[i]);
    });
    for (const closure of passed) this.closure(closure, chain);
    if (variant && !chain) return made && want;

    const result = BloodFile.step(chain, `${generic ? squash(this.text(generic)) : ''}()`);
    const rest = this.continuation.get(node.id);
    if (rest === undefined) return result;
    this.continued.set(rest, result);
    return null;
  }

  /** A closure's parameters are what the function it is passed to declares them to be, unless it says. */
  private closure(node: SyntaxNode, callee: string | null): void {
    this.scoped(() => {
      let index = 0;
      const bind = (name: SyntaxNode, type: SyntaxNode | null): void => {
        if (type) this.typeRefs(type);
        this.bind(this.text(name), type ? this.typeOf(type) : BloodFile.step(callee, `#${index}`));
        index++;
      };
      for (const params of namedChildren(node)) {
        if (params.type === 'closure_parameter') bind(getChildByField(params, 'name')!, getChildByField(params, 'type'));
        if (params.type !== 'block_params') continue;
        // Names and types in one flat list: `p: Pack, i`.
        const parts = namedChildren(params);
        parts.forEach((part, i) => {
          if (isIdentifier(part)) bind(part, parts[i + 1] && !isIdentifier(parts[i + 1]!) ? parts[i + 1]! : null);
        });
      }
      const returns = getChildByField(node, 'return');
      if (returns) this.typeRefs(returns);
      const body = getChildByField(node, 'body');
      const outer = this.returns;
      this.returns = returns ? this.typeOf(returns) : null;
      if (body) this.expr(body, this.returns);
      else this.sequence(namedChildren(node).filter((c) => c.type !== 'block_params' && c !== returns));
      this.returns = outer;
    });
  }

  private construct(node: SyntaxNode, want: string | null): string | null {
    const [head, ...parts] = namedChildren(node);
    if (!head) return null;
    const variant = this.variantOf(head);
    const chain = variant ? this.variant(variant, want, 'instantiates') : this.constructed(head, 'instantiates');
    for (const part of parts) {
      if (part.type !== 'field_initializer') continue;
      const name = getChildByField(part, 'name');
      const value = getChildByField(part, 'value') ?? childOfType(part, 'spread');
      if (value) this.expr(value, name ? BloodFile.step(chain, `.${this.text(name)}`) : null);
      // `{ name }` is short for `{ name: name }`.
      else if (name && this.lookup(this.text(name)) === undefined) this.record(this.text(name), 'references', name);
    }
    return variant ? chain && want : chain;
  }

  /** The type or variant a literal or pattern names, with its type arguments. */
  private constructed(head: SyntaxNode, kind: ReferenceKind): string | null {
    if (head.type === 'self_type') return this.self;
    const args = head.type === 'applied_head' ? childOfType(head, 'type_arguments') : undefined;
    const named = head.type === 'applied_head' ? namedChildren(head)[0]! : head;
    if (args) this.typeRefs(args);
    const chain = this.use(named, kind);
    return args ? BloodFile.step(chain, squash(this.text(args))) : chain;
  }

  private arm(node: SyntaxNode, value: string | null, want: string | null): string | null {
    return this.scoped(() => {
      this.pattern(getChildByField(node, 'pattern'), value);
      const guard = getChildByField(node, 'guard');
      if (guard) this.expr(guard);
      const result = getChildByField(node, 'value');
      return result ? this.expr(result, want) : null;
    });
  }

  /** Binds the names of a pattern matched against a value that is `chain`. The grammar reads a pattern as an expression. */
  private pattern(node: SyntaxNode | null, chain: string | null): void {
    if (!node) return;
    switch (node.type) {
      case 'path': {
        const names = namedChildren(node).map((s) => this.text(s));
        if (names.length === 1 && !/^[A-Z]/.test(names[0]!)) this.bind(names[0], chain);
        else this.use(node, 'references');
        return;
      }
      case 'member_expr':
        this.use(node, 'references');
        return;
      case 'tuple_expr':
        namedChildren(node).forEach((item, i, all) => this.pattern(item, all.length === 1 ? chain : BloodFile.step(chain, `.${i}`)));
        return;
      case 'list_expr':
        for (const item of namedChildren(node)) this.pattern(item, BloodFile.step(chain, '[]'));
        return;
      case 'call_expr': {
        const payload = this.payload(getChildByField(node, 'function'), chain);
        namedChildren(node).filter((c) => c.type === 'argument').forEach((argument, i) => {
          this.pattern(getChildByField(argument, 'value'), BloodFile.step(payload, `.${i}`));
        });
        return;
      }
      case 'construct_expr': {
        const [head, ...parts] = namedChildren(node);
        const payload = this.payload(head ?? null, chain);
        for (const part of parts) {
          const name = part.type === 'field_initializer' ? getChildByField(part, 'name') : null;
          if (!name) continue;
          const type = BloodFile.step(payload, `.${this.text(name)}`);
          const value = getChildByField(part, 'value');
          if (value) this.pattern(value, type);
          else this.bind(this.text(name), type);
        }
        return;
      }
      case 'type_path':
        this.typeRefs(node);
        return;
      case 'implicit_variant':
        this.variant(node, chain, 'references');
        return;
      case 'identifier':
      case 'spread':
        return;
      default:
        // `a | b`, `mut x`, a parenthesized pattern.
        for (const child of namedChildren(node)) this.pattern(child, chain);
    }
  }

  /** What holds the fields a pattern's head takes apart: `value.Some` for `.Some(…)`, `Point` for `Point { … }`. */
  private payload(head: SyntaxNode | null, chain: string | null): string | null {
    if (!head) return null;
    const variant = this.variantOf(head);
    if (variant) return this.variant(variant, chain, 'references');
    // The two enums whose payload only the value's own type tells: `Some(v)`, `Option.Some(v)`.
    const known = /^(?:(?:std\.)?(?:Option|Result)\.)?(Some|None|Ok|Err)$/.exec(this.text(head));
    if (known) {
      const payload = BloodFile.step(chain, `.${known[1]}`);
      if (payload) this.record(payload, 'references', head);
      return payload;
    }
    return this.constructed(head, 'references');
  }
}

export const bloodExtractor: LanguageExtractor = {
  functionTypes: [],
  classTypes: [],
  methodTypes: [],
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: [],
  callTypes: [],
  variableTypes: [],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',
  visitNode: (node, ctx) => {
    if (node.type !== 'source_file') return false;
    new BloodFile(ctx).file(node);
    return true;
  },
};
