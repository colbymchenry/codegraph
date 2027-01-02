import type { Node as SyntaxNode, Tree } from 'web-tree-sitter';
import { getNodeText, getChildByField, namedChildrenOf } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';

export const RUBY_QUOTED_APPEND_RETRIES = 4;
const RUBY_QUOTED_APPEND_MENTION_LIMIT = 4;

const RUBY_WHITESPACE = /[\t-\r ]/;

function rubyQuotedAppendPattern(): RegExp {
  return /(?:^|\n)[ \t]*([a-z_][A-Za-z_0-9]*)[ \t]+<<["']/g;
}

// A direct binding needs an identifier at the exact span of its name.
function mayBindBeforeRubyQuotedAppend(tree: Tree, prefix: string, name: string): boolean {
  let start = prefix.indexOf(name);
  if (start < 0) return false;
  const root = tree.rootNode;
  for (let checked = 0; checked < RUBY_QUOTED_APPEND_MENTION_LIMIT; checked++) {
    const end = start + name.length;
    const mention = root.namedDescendantForIndex(start, end);
    if (!mention || (mention.type === 'identifier' && mention.startIndex === start && mention.endIndex === end)) {
      return true;
    }
    start = prefix.indexOf(name, start + 1);
    if (start < 0) return false;
  }
  return true;
}

export function mayHaveRubyQuotedAppend(source: string, tree: Tree): boolean {
  const pattern = rubyQuotedAppendPattern();
  const first = pattern.exec(source);
  if (!first) return false;
  // Check only the first candidate's prefix. Keep the walk for any other candidate.
  if (!mayBindBeforeRubyQuotedAppend(tree, source.slice(0, first.index), first[1]!) && !pattern.test(source)) return false;
  // A clean retry can read an empty marker or a bare Unicode word as a
  // shift, exposing the body as code. Check the source before any retries.
  return !/<<[-~]?(?:''|""|``|[A-Za-z_0-9]*[\u0080-\uffff])/.test(source);
}

interface RubyQuotedAppend {
  start: number;
  operator: number;
  end: number;
}

function quotedAppendSpan(
  source: string, call: SyntaxNode, name: SyntaxNode, args: SyntaxNode, opener: SyntaxNode,
): RubyQuotedAppend | null {
  const start = name.startIndex;
  const operator = opener.startIndex;
  const end = opener.endIndex;
  const quote = source[operator + 2];
  const lineStart = start - name.startPosition.column;
  if (args.namedChildCount !== 1 || call.endIndex !== end ||
    end - operator <= 4 || (quote !== '"' && quote !== "'") || source[end - 1] !== quote ||
    name.startPosition.row !== opener.endPosition.row ||
    !rubyQuotedAppendPattern().test(source.slice(lineStart, operator + 3))) return null;
  return { start, operator, end };
}

// An unterminated heredoc can consume both closing ends, leaving a
// top-level ERROR with the apparent command and heredoc as siblings.
// There is no method body to prove a binding until after a tentative parse.
export function rubyQuotedAppendInRootError(
  root: SyntaxNode, source: string, deadline: number, visibleSites: Map<number, string>,
): RubyQuotedAppend | null {
  if (!root.isError) return null;
  const body = root.lastNamedChild;
  const marker = body?.lastNamedChild;
  let statement = body?.previousNamedSibling;
  if (statement?.type === 'comment') {
    const before = statement.previousNamedSibling;
    if (source[statement.startIndex] !== '#' || !before || before.endPosition.row !== statement.startPosition.row ||
      !/^[ \t]*$/.test(source.slice(before.endIndex, statement.startIndex))) return null;
    statement = before;
  }
  // A trailing semicolon can wrap the command and preceding statements in a body_statement.
  const call = statement?.type === 'body_statement' ? statement.lastNamedChild : statement;
  if (call && statement?.type === 'body_statement' &&
    !/^[ \t]*;[ \t\r\n]*$/.test(source.slice(call.endIndex, statement.endIndex))) {
    return null;
  }
  if (body?.type !== 'heredoc_body' || marker?.type !== 'heredoc_end' ||
    marker.startIndex !== source.length || marker.endIndex !== source.length ||
    call?.type !== 'call' || call.childForFieldName('receiver')) return null;
  const name = call.childForFieldName('method');
  const args = call.childForFieldName('arguments');
  const opener = args?.firstNamedChild;
  if (name?.type !== 'identifier' || name.startIndex !== call.startIndex ||
    args?.type !== 'argument_list' || opener?.type !== 'heredoc_beginning' ||
    !/^[ \t]+$/.test(source.slice(name.endIndex, opener.startIndex))) return null;
  const append = quotedAppendSpan(source, call, name, args, opener);
  if (!append) return null;

  // Preserve intact declarations already exposed before the apparent opener.
  // Other direct children can be fragments of the lost class or method.
  let visited = 0;
  for (const child of namedChildrenOf(root)) {
    if (child.startIndex >= append.start) break;
    if ((visited++ & 255) === 0 && Date.now() >= deadline) return null;
    const kind = child.type;
    if ((kind === 'class' || kind === 'module' || kind === 'method' || kind === 'singleton_method') &&
      !child.hasError) visibleSites.set(child.startIndex, kind);
  }
  return append;
}

type RubyWalkScope = 'file' | 'class' | 'method' | 'skipped';

// Use the body walker's exact statement and name filters. In particular,
// a do block has a body_statement, but a brace block has a block_body.
const RUBY_BARE_PARENTS = new Set([
  'body_statement', 'then', 'else', 'do', 'begin', 'rescue', 'ensure', 'when',
]);
const RUBY_BARE_SKIP = new Set([
  'true', 'false', 'nil', 'self', 'super', '__FILE__', '__LINE__', '__dir__',
]);

function rubyBareCallName(node: SyntaxNode, parent: string | undefined): string | undefined {
  if (!parent || !RUBY_BARE_PARENTS.has(parent)) return undefined;
  const name = node.text;
  if (!name || RUBY_BARE_SKIP.has(name)) return undefined;
  if (name.charCodeAt(0) >= 65 && name.charCodeAt(0) <= 90) return undefined;
  return name;
}

function rubyLocalBinding(node: SyntaxNode, parent: SyntaxNode | undefined): boolean {
  switch (parent?.type) {
    case 'method_parameters':
    case 'block_parameters':
    case 'lambda_parameters':
    case 'destructured_parameter':
      return true;
    case 'assignment':
    case 'operator_assignment':
      return parent.childForFieldName('left')?.id === node.id;
    case 'optional_parameter':
    case 'keyword_parameter':
    case 'splat_parameter':
    case 'hash_splat_parameter':
    case 'block_parameter':
      return parent.childForFieldName('name')?.id === node.id;
    default:
      return false;
  }
}

// In recovery, only actual parameter names prove a binding. In particular,
// do not visit keyword defaults or descend into blocks within those defaults.
function rubyRootAppendHasParameter(method: SyntaxNode, name: string, deadline: number): boolean {
  const parameters = method.childForFieldName('parameters');
  if (!parameters) return false;
  const cursor = parameters.walk();
  let visited = 0;
  try {
    for (;;) {
      if ((visited++ & 255) === 0 && Date.now() >= deadline) return false;
      const node = cursor.currentNode;
      if (node.type === 'method_parameters' || node.type === 'destructured_parameter') {
        if (cursor.gotoFirstChild()) continue;
      } else {
        const binding = node.type === 'identifier' ? node : rubyLocalBindingParameterName(node);
        if (binding?.type === 'identifier' && binding.text === name) return true;
      }
      while (!cursor.gotoNextSibling()) {
        if (!cursor.gotoParent()) return false;
      }
    }
  } finally {
    cursor.delete();
  }
}

function rubyLocalBindingParameterName(node: SyntaxNode): SyntaxNode | null {
  switch (node.type) {
    case 'optional_parameter':
    case 'keyword_parameter':
    case 'splat_parameter':
    case 'hash_splat_parameter':
    case 'block_parameter':
      return node.childForFieldName('name');
    default:
      return null;
  }
}

// A quoted heredoc after a bare name is ambiguous until Ruby knows the
// name is a local. Walk in source order and only use direct local bindings
// from the same body. Keep this in sync with codegraph-kernel/src/ruby.rs.
export function findRubyQuotedAppend(
  root: SyntaxNode, source: string, deadline: number, visibleSites: Map<number, string>, retry: boolean,
  rootErrorAppend?: RubyQuotedAppend,
): RubyQuotedAppend | null | false {
  const localsByBody = new Map<number, Set<string>>([[root.id, new Set()]]);
  // Only explicit parameters prove an append receiver in a block body.
  const blockParametersByBody = new Map<number, Set<string>>();
  const cursor = root.walk();
  const ancestors: SyntaxNode[] = [];
  let firstWords: Map<string, number> | undefined;
  const firstEscape = source.indexOf("\\");
  let visited = 0;
  let openHeredocs = 0;
  const scopes: RubyWalkScope[] = [];
  // A retry can reveal a parameter or assignment hidden by the first
  // parse. Track its lifetime separately from proof of an append receiver.
  const bindings: { node: SyntaxNode; until: Map<string, number> }[] = [];
  let headerEnd = 0;
  let candidate: RubyQuotedAppend | undefined;
  let verifiedRootAppend = rootErrorAppend === undefined;
  try {
    for (;;) {
      if ((visited++ & 255) === 0 && Date.now() >= deadline) return false;
      const node = cursor.currentNode;
      if (!candidate && (node.isError || node.isMissing)) return false;

      // After finding the first append, finish the original walk recording
      // sites extraction can see. A retry can move one into a skipped subtree.
      // Compare only sites still parsed as code, since a genuine heredoc may
      // turn a whole apparent definition into text.
      const kind = node.type;
      let scope: RubyWalkScope = node.startIndex < headerEnd ? 'skipped' : scopes.at(-1) ?? 'file';
      let visible = false;
      if (scope !== 'skipped') {
        if (kind === 'class' || kind === 'method' ||
          (scope !== 'method' && (kind === 'module' || kind === 'singleton_method'))) {
          visible = true;
          scope = kind === 'class' || kind === 'module' ? 'class' : 'method';
          // A bodiless class walks the whole header. Methods and modules
          // visit only their bodies, skipping receivers and default values.
          const body = node.childForFieldName('body');
          headerEnd = body?.startIndex ?? (kind === 'class' ? 0 : node.endIndex);
        } else if (kind === 'assignment' && scope !== 'method') {
          const left = node.childForFieldName('left')?.type;
          if (scope === 'file' || left === 'constant') {
            visible = left === 'identifier' || left === 'constant';
            scope = 'skipped';
          }
        } else if (kind === 'call' && scope !== 'method') {
          const method = node.childForFieldName('method')?.text;
          if ((method === 'include' || method === 'extend' || method === 'prepend') &&
            !node.childForFieldName('receiver') && node.childForFieldName('arguments')) {
            visible = true;
            scope = 'skipped'; // The mixin hook consumes the entire call.
          } else if (method === 'require' || method === 'require_relative') {
            visible = true;
          }
        }
      }
      // The body walker emits ordinary calls. Keep them distinct from
      // imports and mixins, which also parse as calls outside methods.
      // The append's own call is visited before its heredoc sets candidate.
      if (kind === 'call') {
        if (candidate && scope === 'method' && node.childForFieldName('method')?.text) {
          visibleSites.set(node.startIndex, 'body_call');
        } else if (retry && scope !== 'method' && visibleSites.get(node.startIndex) === 'body_call') {
          return false;
        }
      }
      if (kind === 'identifier' && (candidate || retry)) {
        const parent = ancestors.at(-1);
        const local = bindings.at(-1);
        if (local && rubyLocalBinding(node, parent)) {
          // A block captures outer names. A new name expires at its end.
          const name = node.text;
          local.until.set(name, Math.max(local.until.get(name) ?? 0, local.node.endIndex));
        }
        visible = scope === 'method' && !!rubyBareCallName(node, parent?.type);
      }
      if (candidate && visible) visibleSites.set(node.startIndex, kind);
      if (rootErrorAppend && visible && visibleSites.get(node.startIndex) === kind) visibleSites.delete(node.startIndex);
      if (retry && !visible && visibleSites.get(node.startIndex) === kind && node.isNamed) {
        // A shadowed identifier in the repaired tree is a variable read.
        if (kind !== 'identifier' || (bindings.at(-1)?.until.get(node.text) ?? 0) <= node.startIndex) return false;
      }

      if (!candidate) switch (kind) {
        case 'comment':
          // The scanner can end embedded documentation at an indented
          // =end or an =end prefix, exposing the rest as code.
          if (source[node.startIndex] === '=') return false;
          break;
        case 'argument_list': {
          const first = source[node.startIndex];
          if (first !== '/' && first !== '%') break;
          // Ruby whitespace on the right can make a literal an operator.
          if (RUBY_WHITESPACE.test(source[node.startIndex + 1] ?? '')) return false;
          const call = ancestors.at(-1);
          // Bare yield can be the left operand when the operator is adjacent.
          if (call?.type === 'yield' && call.startIndex + 'yield'.length === node.startIndex) return false;
          // A local name or an unseparated receiver call can be the left
          // operand of division or modulo, even if the parser sees a literal.
          if (call?.type === 'call') {
            const method = call.childForFieldName('method');
            if (!call.childForFieldName('receiver') || !method ||
              !/^[ \t]+$/.test(source.slice(method.endIndex, node.startIndex))) return false;
          }
          break;
        }
        case '<<':
          // The grammar can read a command heredoc as a binary shift.
          if (ancestors.at(-1)?.type === 'binary' &&
            RUBY_WHITESPACE.test(source[node.startIndex - 1] ?? '') &&
            !RUBY_WHITESPACE.test(source[node.endIndex] ?? '')) return false;
          break;
        case 'heredoc_end':
          if (node.startIndex === node.endIndex || openHeredocs === 0) return false;
          openHeredocs--;
          break;
        case 'uninterpreted': {
          // The node starts just after __END__, which must occupy its own line.
          const end = node.startIndex;
          if (node.startPosition.column !== '__END__'.length ||
            (end !== source.length && source[end] !== '\n' && !source.startsWith('\r\n', end))) return false;
          break;
        }
        case 'class':
        case 'module':
        case 'singleton_class':
        case 'method':
        case 'singleton_method':
        case 'block':
        case 'do_block': {
          const body = node.childForFieldName('body');
          if (!body) break;
          const locals = new Set<string>();
          const parameters = node.childForFieldName('parameters');
          for (const parameter of parameters?.namedChildren ?? []) {
            const name = parameter.type === 'optional_parameter' ? parameter.childForFieldName('name') : parameter;
            if (name?.type === 'identifier') locals.add(name.text);
          }
          if (kind === 'block' || kind === 'do_block') {
            if (locals.size > 0) blockParametersByBody.set(body.id, locals);
          } else {
            localsByBody.set(body.id, locals);
          }
          break;
        }
        case 'binary': {
          if (!rootErrorAppend || node.startIndex !== rootErrorAppend.start || node.endIndex !== rootErrorAppend.end) break;
          const body = ancestors.at(-1);
          const method = ancestors.at(-2);
          const owner = ancestors.at(-4);
          const name = node.childForFieldName('left')?.text;
          if (!body || !name || scope !== 'method' ||
            (owner?.type !== 'class' && owner?.type !== 'module') ||
            (method?.type !== 'method' && method?.type !== 'singleton_method') ||
            method.childForFieldName('body')?.id !== body.id ||
            (!localsByBody.get(body.id)?.has(name) && !rubyRootAppendHasParameter(method, name, deadline))) return false;
          verifiedRootAppend = true;
          break;
        }
        case 'assignment': {
          const parent = ancestors.at(-1);
          const locals = parent && localsByBody.get(parent.id);
          const left = node.childForFieldName('left');
          if (locals && left?.type === 'identifier') locals.add(left.text);
          break;
        }
        case 'heredoc_beginning': {
          openHeredocs++;
          const args = ancestors.at(-1);
          const operator = node.startIndex;
          let before = operator - 1;
          while (source[before] === ' ' || source[before] === '\t') before--;
          const separator = source[before];
          // A separator in an expression's operand position makes this a heredoc.
          if ((args?.type === 'argument_list' && (separator === '(' || separator === ',')) ||
            (args?.type === 'array' && (separator === '[' || separator === ',')) ||
            (args?.type === 'assignment' && separator === '=' && args.childForFieldName('right')?.id === node.id) ||
            (args?.type === 'optional_parameter' && separator === '=' && args.childForFieldName('value')?.id === node.id)) break;
          const call = ancestors.at(-2);
          if (args?.type !== 'argument_list' || call?.type !== 'call') return false;
          const name = call.childForFieldName('method');
          // A sigil or continuation can make a shift look like a command.
          if (name?.type !== 'identifier' || operator === before + 1 || name.endIndex !== before + 1) return false;
          if (call.childForFieldName('receiver')) break;
          if (name.startIndex !== call.startIndex) return false;

          const parent = ancestors.at(-3);
          const locals = parent && localsByBody.get(parent.id);
          const start = name.startIndex;
          const word = name.text;
          const lineStart = start - name.startPosition.column;
          const blockParameters = parent && blockParametersByBody.get(parent.id);
          if (!locals?.has(word) && !blockParameters?.has(word)) {
            // The command must be unbound to trust code past its heredoc.
            // A prior mention might be a binding outside the forms we track.
            if (!locals || !/^[ \t]*$/.test(source.slice(lineStart, start)) ||
              !/^[a-z_][A-Za-z_0-9]*$/.test(word) || word === 'it' || /^_[0-9]+$/.test(word) ||
              word === '__FILE__' || word === '__LINE__' || word === '__ENCODING__' ||
              (firstEscape >= 0 && firstEscape < start)) return false;
            if (!firstWords) {
              firstWords = new Map();
              for (const match of source.matchAll(/[A-Za-z_0-9]+/g)) {
                if (!firstWords.has(match[0])) firstWords.set(match[0], match.index);
              }
            }
            if (firstWords.get(word) === start) break;
            return false;
          }
          const span = quotedAppendSpan(source, call, name, args, node);
          if (!span) return false;
          candidate = span;
          if (retry) return candidate;
          break;
        }
      }

      if (cursor.gotoFirstChild()) {
        if (retry) {
          if (kind === 'method' || kind === 'singleton_method' || kind === 'singleton_class' ||
            kind === 'class' || kind === 'module') {
            bindings.push({ node, until: new Map() });
          } else if (kind === 'block' || kind === 'do_block' || kind === 'lambda') {
            const outer = bindings.at(-1);
            if (outer) bindings.push({ node, until: outer.until });
          }
        }
        ancestors.push(node);
        scopes.push(scope);
        continue;
      }
      while (!cursor.gotoNextSibling()) {
        // The scanner can lose a terminator without producing an error node.
        if (!cursor.gotoParent()) {
          return candidate ?? (verifiedRootAppend && openHeredocs === 0 &&
            (!rootErrorAppend || visibleSites.size === 0) ? null : false);
        }
        if (ancestors.pop() === bindings.at(-1)?.node) bindings.pop();
        scopes.pop();
      }
    }
  } finally {
    cursor.delete();
  }
}

export function rubyQuotedAppendIsShift(root: SyntaxNode, append: RubyQuotedAppend): boolean {
  const { start, operator, end } = append;
  const binary = root.namedDescendantForIndex(start, end);
  if (binary?.type !== 'binary' || binary.hasError || binary.startIndex !== start || binary.endIndex !== end) return false;
  const left = binary.childForFieldName('left');
  const op = binary.childForFieldName('operator');
  const right = binary.childForFieldName('right');
  return left?.type === 'identifier' && left.startIndex === start &&
    op?.type === '<<' && op.startIndex === operator - 1 &&
    right?.type === 'string' && right.startIndex === operator + 2 && right.endIndex === end;
}

type RubyVisibility = 'public' | 'private' | 'protected';

/**
 * Per tree, by a parent's id: the last method whose visibility was worked out
 * under it (where it starts) and what it was. See rubyExtractor.getVisibility.
 */
const RUBY_VISIBILITY_SEEN = new WeakMap<object, Map<number, { start: number; visibility: RubyVisibility }>>();

/**
 * A class method: `def self.x` or `def Widget.x` (a singleton_method), or a
 * `def` inside `class << self`. It shares its qualified name with an instance
 * method of the same name (`Widget::build` for both), so only this tells the
 * two apart.
 */
function isRubyClassMethod(node: SyntaxNode): boolean {
  if (node.type === 'singleton_method') return true;
  if (node.type !== 'method') return false;
  let parent = node.parent;
  if (parent?.type === 'body_statement') parent = parent.parent;
  return parent?.type === 'singleton_class';
}

// Recognize only unambiguous capture names. Skip simple character classes,
// stop at nested classes and complex escapes, and leave patterns with
// interpolation or possible comments alone. Never compile a user's regexp.
function rubyCaptureNames(binary: SyntaxNode): string[] | undefined {
  if (binary.childForFieldName('operator')?.type !== '=~' || binary.hasError) return;
  // Ruby 3.4 does not bind names when only the regexp is parenthesized.
  const literal = binary.childForFieldName('left');
  if (literal?.type !== 'regex') return;
  for (const part of namedChildrenOf(literal)) {
    if (part.type === 'interpolation') return;
  }
  const opener = literal.firstChild;
  if (!opener) return;
  // The closing token includes any flags. Only its # is safe to ignore:
  // even an escaped # in the body can start a comment in extended mode.
  let end = literal.endIndex;
  if (opener.text === '%r#') {
    const closer = literal.lastChild;
    if (closer?.type !== '/' || !/^#[imxounes]*$/.test(closer.text)) return;
    end = closer.startIndex;
  }
  const pattern = literal.text.slice(opener.endIndex - literal.startIndex, end - literal.startIndex);
  if (pattern.includes('#')) return;
  const names: string[] = [];
  const tokens = /\[[^[\]\\]+\]|\\[\\dDsSwWbBAzZG.]|[[\\]|\(\?<([a-z_]\w*)>|\(\?'([a-z_]\w*)'|\(\?[<']/g;
  for (const match of pattern.matchAll(tokens)) {
    const name = match[1] ?? match[2];
    if (name) names.push(name);
    // An unfamiliar group name can itself contain a capture-like substring.
    else if (match[0].startsWith('(?') || match[0] === '[' || match[0] === '[^]' || match[0] === '\\') break;
  }
  return names;
}

/** Track explicit block parameters and named captures on the body walk.
 * Counts retain outer bindings when a nested block exits. */
export class RubyBlockParameters {
  private active = new Map<string, number>();
  private readonly bindings: string[] = [];
  private readonly scopes = new WeakMap<SyntaxNode, { body?: number | null; locals: Map<string, number> }>();
  private parameterList?: number;

  has(name: string): boolean {
    return this.active.has(name);
  }

  private bind(name: string): void {
    this.bindings.push(name);
    this.active.set(name, (this.active.get(name) ?? 0) + 1);
  }

  bindCaptures(node: SyntaxNode): void {
    const names = rubyCaptureNames(node);
    if (!names) return;
    for (const name of names) this.bind(name);
  }

  enter(node: SyntaxNode, nodeType: string, parent?: SyntaxNode): (() => void) | undefined {
    if (nodeType === 'method' || nodeType === 'singleton_method' ||
      nodeType === 'class' || nodeType === 'singleton_class' || nodeType === 'module') {
      this.scopes.set(node, { locals: new Map() });
    }

    // Defaults and the body share locals. The receiver stays in the enclosing
    // scope. Check the body field first since an endless body can be a lambda.
    const scope = parent && this.scopes.get(parent);
    // The graph walk can hand off a method without visiting any children.
    if (parent && scope && scope.body === undefined) {
      scope.body = parent.childForFieldName('body')?.id ?? null;
    }
    if (scope && (nodeType === 'method_parameters' || scope.body === node.id)) {
      const outer = this.active;
      const start = this.bindings.length;
      this.active = scope.locals;
      return () => {
        this.bindings.length = start;
        this.active = outer;
      };
    }

    if (nodeType === 'block' || nodeType === 'do_block' || nodeType === 'lambda') {
      const outer = this.parameterList;
      const start = this.bindings.length;
      this.parameterList = nodeType === 'lambda' ? undefined : node.childForFieldName('parameters')?.id;
      return () => {
        while (this.bindings.length > start) {
          const name = this.bindings.pop()!;
          const count = this.active.get(name)!;
          if (count === 1) this.active.delete(name);
          else this.active.set(name, count - 1);
        }
        this.parameterList = outer;
      };
    }

    if (this.parameterList !== undefined && parent?.id === this.parameterList) {
      if (nodeType === 'destructured_parameter') {
        const outer = this.parameterList;
        this.parameterList = node.id;
        return () => { this.parameterList = outer; };
      }

      // Register the name before visiting its default, so the default and
      // the rest of the block can read the parameter.
      const name = nodeType === 'identifier' ? node : node.childForFieldName('name');
      if (name?.type === 'identifier') this.bind(name.text);
    }
    return undefined;
  }
}

/** The graph walk can skip method defaults, but a capture in a default
 * binds in the body. Classify reads separately in files that can bind
 * captures or use block parameters in heredocs. */
export function rubyBoundReads(root: SyntaxNode, source: string): Set<number> | undefined {
  const captures = source.includes('=~') && (source.includes('(?<') || source.includes("(?'"));
  const heredocs = source.includes('<<');
  if (!captures && !(heredocs && source.includes('|'))) return;

  const bodiesByOpener = new Map<number, SyntaxNode>();
  const pairedBodies = new Set<number>();
  // The scanner reads siblings in opening order. Nested heredocs get a separate
  // queue because their bodies are read before the outer body's siblings.
  const queues = [{ end: Infinity, openers: [] as number[], next: 0 }];
  const parts = heredocs ? root.descendantsOfType(['heredoc_beginning', 'heredoc_body']) : [];
  for (const node of parts) {
    if (!node) continue;
    while (node.startIndex >= queues[queues.length - 1]!.end) queues.pop();
    const queue = queues[queues.length - 1]!;
    if (node.type === 'heredoc_beginning') {
      queue.openers.push(node.id);
    } else {
      const opener = queue.openers[queue.next];
      if (opener !== undefined) {
        queue.next++;
        bodiesByOpener.set(opener, node);
        pairedBodies.add(node.id);
      }
      queues.push({ end: node.endIndex, openers: [], next: 0 });
    }
  }
  if (!captures && pairedBodies.size === 0) return;

  // Walk bindings separately so jumping to a heredoc body never changes graph
  // ownership, traversal order, or which parts of the Ruby tree emit calls.
  type Visit = { node: SyntaxNode; parent?: SyntaxNode };
  const pending: (Visit | (() => void))[] = [{ node: root }];
  const parameters = new RubyBlockParameters();
  const bindings = new Set<number>();
  while (pending.length > 0) {
    const step = pending.pop()!;
    if (typeof step === 'function') {
      step();
      continue;
    }
    const { node, parent } = step;
    const kind = node.type;
    if (parent && kind === 'heredoc_body' && pairedBodies.has(node.id)) continue;
    const leave = parameters.enter(node, kind, parent);
    if (leave) pending.push(leave);
    // The RHS is parsed before the captures become locals.
    if (captures && kind === 'binary') pending.push(() => parameters.bindCaptures(node));
    if (kind === 'identifier') {
      const name = rubyBareCallName(node, parent?.type);
      if (name && parameters.has(name)) bindings.add(node.id);
    }
    const body = kind === 'heredoc_beginning' ? bodiesByOpener.get(node.id) : undefined;
    if (body) pending.push({ node: body });
    const children = node.namedChildren;
    for (let i = children.length - 1; i >= 0; i--) {
      const child = children[i];
      if (child) pending.push({ node: child, parent: node });
    }
  }
  return bindings;
}

function rubyClassFactory(node: SyntaxNode) {
  const name = node.childForFieldName('left');
  const call = node.childForFieldName('right');
  if (name?.type !== 'constant' || call?.type !== 'call') return;
  const body = call.childForFieldName('block')?.childForFieldName('body');
  if (!body) return;
  const receiver = call.childForFieldName('receiver')?.text;
  const method = call.childForFieldName('method')?.text;
  if ((method === 'new' && (receiver === 'Struct' || receiver === 'Class')) ||
      (method === 'define' && receiver === 'Data')) {
    return { name, body };
  }
  return undefined;
}

export const rubyExtractor: LanguageExtractor = {
  functionTypes: ['method'],
  classTypes: ['class'],
  methodTypes: ['method', 'singleton_method'],
  interfaceTypes: [], // Ruby uses modules (handled via visitNode hook)
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: ['call'], // require/require_relative
  callTypes: ['call', 'method_call'],
  variableTypes: ['assignment'], // Ruby uses assignment like Python
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',
  visitNode: (node, ctx) => {
    // Ruby mixins: `include Mod`, `extend Mod`, `prepend Mod[, Other]` — the
    // primary composition mechanism (ActiveSupport concerns, Comparable, …).
    // These parse as a bare `call` to `include`/`extend`/`prepend` with the
    // module(s) as constant arguments, so without special handling they'd be
    // mis-extracted as a call to a method named "include" and the module would
    // record no dependent — even though it's mixed into a class. Emit an
    // `implements` edge (enclosing class/module → mixed-in module), so editing a
    // concern surfaces every class that includes it.
    if (node.type === 'call' && !node.childForFieldName('receiver')) {
      const method = node.childForFieldName('method');
      const mname = method?.text;
      if (mname === 'include' || mname === 'extend' || mname === 'prepend') {
        const parentId = ctx.nodeStack.length > 0 ? ctx.nodeStack[ctx.nodeStack.length - 1] : undefined;
        const args = node.childForFieldName('arguments')
          ?? node.namedChildren.find((c: SyntaxNode) => c.type === 'argument_list');
        if (parentId && args) {
          for (const arg of args.namedChildren) {
            // `Mod` is `constant`, `Foo::Bar` is `scope_resolution`. Skip
            // `extend self` / dynamic args (`include foo()`).
            if (arg && (arg.type === 'constant' || arg.type === 'scope_resolution')) {
              ctx.addUnresolvedReference({
                fromNodeId: parentId,
                referenceName: getNodeText(arg, ctx.source),
                referenceKind: 'implements',
                filePath: ctx.filePath,
                line: node.startPosition.row + 1,
                column: node.startPosition.column,
              });
            }
          }
          return true; // handled — don't also extract as a call to "include"
        }
      }
    }

    // A constant assigned a class factory owns the methods in its block.
    const factory = node.type === 'assignment' ? rubyClassFactory(node) : undefined;
    if (!factory && node.type !== 'module') return false;

    const nameNode = factory?.name ?? node.childForFieldName('name');
    if (!nameNode) return false;
    const owner = ctx.createNode(factory ? 'class' : 'module', nameNode.text, node);
    if (!owner) return false;

    ctx.pushScope(owner.id);
    const body = factory?.body ?? node.childForFieldName('body');
    if (body) {
      for (const child of body.namedChildren) {
        if (child) ctx.visitNode(child);
      }
    }
    ctx.popScope();
    return true; // handled
  },
  extractBareCall: (node, _source, parent) => {
    if (node.type !== 'identifier') return undefined;
    return rubyBareCallName(node, (parent ?? node.parent)?.type);
  },
  isStatic: isRubyClassMethod,
  getVisibility: (node) => {
    // Ruby visibility is based on preceding visibility modifiers. The walk
    // back stops at the method it last answered for under the same parent
    // and takes that answer: nothing between the two changed it. Without
    // that, every method walked back over every sibling before it, and a
    // class of seven thousand methods took twelve seconds over this alone.
    const tree = node.tree;
    let seen = RUBY_VISIBILITY_SEEN.get(tree);
    if (!seen) RUBY_VISIBILITY_SEEN.set(tree, (seen = new Map()));
    const parent = node.parent?.id ?? 0;
    const start = node.startIndex;
    const last = seen.get(parent);
    // Only a method further down than the remembered one may lean on it.
    const known = last && last.start < start ? last : undefined;
    let visibility: RubyVisibility = 'public';
    for (let sibling = node.previousNamedSibling; sibling; sibling = sibling.previousNamedSibling) {
      if (known && sibling.startIndex <= known.start) {
        visibility = known.visibility;
        break;
      }
      if (sibling.type === 'call') {
        const text = getChildByField(sibling, 'method')?.text;
        if (text === 'private' || text === 'protected' || text === 'public') {
          visibility = text;
          break;
        }
      }
    }
    if (!last || last.start < start) seen.set(parent, { start, visibility });
    return visibility;
  },
  extractImport: (node, source) => {
    const importText = source.substring(node.startIndex, node.endIndex).trim();

    // Check if this is a require/require_relative call
    const identifier = node.namedChildren.find((c: SyntaxNode) => c.type === 'identifier');
    if (!identifier) return null;
    const methodName = getNodeText(identifier, source);
    if (methodName !== 'require' && methodName !== 'require_relative') {
      return null; // Not an import, skip
    }

    // Find the argument (string)
    const argList = node.namedChildren.find((c: SyntaxNode) => c.type === 'argument_list');
    if (argList) {
      const stringNode = argList.namedChildren.find((c: SyntaxNode) => c.type === 'string');
      if (stringNode) {
        const stringContent = stringNode.namedChildren.find((c: SyntaxNode) => c.type === 'string_content');
        if (stringContent) {
          return { moduleName: getNodeText(stringContent, source), signature: importText };
        }
      }
    }
    return null;
  },
};
