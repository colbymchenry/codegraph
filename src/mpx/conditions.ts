import type { Node as SyntaxNode, Tree } from 'web-tree-sitter';
import type { Analysis, MpxProfile, Unit } from './types';

type Ast = SyntaxNode;
export const field = (node: Ast | null, name: string) => node?.childForFieldName(name) ?? null;
export const literal = (node: Ast | null) => node?.type === 'string' && !node.text.includes('\\')
  ? node.text.slice(1, -1) : undefined;

// A runtime condition permits either arm. A missing build define cannot be
// used to claim a runtime relation. Keep these two cases separate.
export const missing = Symbol('missing define');
type Value = string | number | boolean | undefined | typeof missing;

// A node id is local to a tree. Do not share lexical scopes between
// re-parses, profiles or different uses of an external script.
const declarations = new WeakMap<Tree, Map<number, Map<string, Ast>>>();

const lexicalScope = /^(?:program|statement_block|for_in_statement|for_statement|catch_clause|function_expression|function_declaration|arrow_function|method_definition|generator_function|generator_function_declaration)$/;

// Keep identifiers introduced by a pattern separate from names merely
// referenced by its defaults, computed keys or TypeScript annotations.
export function lexicalBindings(scope: Ast): ReadonlyMap<string, Ast> | undefined {
  if (!lexicalScope.test(scope.type)) return;
  let scopes = declarations.get(scope.tree);
  if (!scopes) declarations.set(scope.tree, scopes = new Map());
  const cached = scopes.get(scope.id);
  if (cached) return cached;
  const names = new Map<string, Ast>();
  scopes.set(scope.id, names);

  function pattern(node: Ast | null, decl: Ast) {
    if (!node) return;
    switch (node.type) {
      case 'identifier':
      case 'shorthand_property_identifier_pattern':
        if (!names.has(node.text)) names.set(node.text, decl);
        break;
      case 'pair_pattern': pattern(field(node, 'value'), decl); break;
      case 'required_parameter':
      case 'optional_parameter': pattern(field(node, 'pattern'), decl); break;
      case 'object_assignment_pattern':
      case 'assignment_pattern': pattern(field(node, 'left'), decl); break;
      case 'object_pattern':
      case 'array_pattern':
      case 'rest_pattern':
      case 'formal_parameters':
        for (const child of node.namedChildren) pattern(child, decl);
    }
  }
  if (scope.type === 'program' || scope.type === 'statement_block' || scope.type === 'for_statement') {
    for (const item of scope.namedChildren) {
      const statement = field(item, 'declaration') ?? item;
      if (statement.type === 'lexical_declaration' || statement.type === 'variable_declaration') {
        for (const decl of statement.namedChildren) pattern(field(decl, 'name'), decl);
      } else pattern(field(statement, 'name'), statement);
    }
  } else if (scope.type === 'for_in_statement') {
    if (scope.children.some(c => ['let', 'const', 'var'].includes(c.type))) pattern(field(scope, 'left'), scope);
  } else {
    const params = field(scope, 'parameters') ?? field(scope, 'parameter');
    if (params) pattern(params, params);
    if (scope.type === 'function_expression' || scope.type === 'generator_function') pattern(field(scope, 'name'), scope);
  }
  return names;
}

export function declaration(node: Ast, name: string): Ast | undefined {
  for (let scope = node.parent; scope; scope = scope.parent) {
    const match = lexicalBindings(scope)?.get(name);
    if (match) return match;
  }
  return;
}

export function evaluate(node: Ast | null, profile: MpxProfile, locals?: Set<string>, depth = 0, unknown?: (name: string) => void): Value {
  if (!node || depth > 24) return;
  const read = (n: Ast | null) => evaluate(n, profile, locals, depth + 1, unknown);
  switch (node.type) {
    case 'true': return true;
    case 'false': return false;
    case 'string': return literal(node);
    case 'number': return Number(node.text);
    case 'parenthesized_expression': return read(node.firstNamedChild);
    case 'identifier': {
      const name = node.text;
      if (locals?.has(name)) return;
      const decl = locals ? undefined : declaration(node, name);
      if (decl) {
        if (decl.type !== 'variable_declarator' || decl.parent?.firstChild?.text !== 'const'
          || decl.endIndex > node.startIndex || field(decl, 'name')?.text !== name) return;
        return read(field(decl, 'value'));
      }
      if (name === '__mpx_mode__') return profile.mode ?? missing;
      if (name === '__mpx_env__') return profile.env ?? missing;
      if (profile.defines && Object.hasOwn(profile.defines, name)) return profile.defines[name];
      if (/^__\w+__$/.test(name)) { unknown?.(name); return missing; }
      return;
    }
    case 'unary_expression': {
      if (node.firstChild?.type !== '!') return;
      const arg = read(field(node, 'argument'));
      return arg === missing || arg === undefined ? arg : !arg;
    }
    case 'binary_expression': {
      const op = field(node, 'operator')?.text;
      const a = read(field(node, 'left'));
      if (a === missing) return missing;
      // Logical expressions return the selected operand, including in comparisons.
      if (a !== undefined && ((op === '&&' && !a) || (op === '||' && a))) return a;
      const b = read(field(node, 'right'));
      if (b === missing) return missing;
      if (a === undefined || b === undefined) return;
      if (op === '&&' || op === '||') return b;
      if (op === '===' || (op === '==' && typeof a === typeof b)) return a === b;
      if (op === '!==' || (op === '!=' && typeof a === typeof b)) return a !== b;
    }
  }
  return;
}

const scriptTrees = new WeakMap<Tree, Unit>();
export function registerScriptTree(tree: Tree, unit: Unit) {
  scriptTrees.set(tree, unit);
}

function buildSwitch(profile: MpxProfile, node: Ast, depth = 0): boolean {
  if (depth > 16) return false;
  return node.descendantsOfType('identifier').some(id => {
    const decl = declaration(id, id.text);
    if (!decl) return /^__\w+__$/.test(id.text) || Object.hasOwn(profile.defines ?? {}, id.text);
    const init = field(decl, 'value');
    return decl.type === 'variable_declarator' && decl.parent?.firstChild?.text === 'const' && !!init
      && decl.endIndex < node.startIndex && buildSwitch(profile, init, depth + 1);
  });
}

// Without a build profile, the extractor can tell which calls must wait
// for project resolution. Ordinary runtime conditions permit both arms.
export function isActive(ctx: Analysis | undefined, node: Ast): boolean {
  const profile = ctx?.profile ?? {};
  // A parent lookup crosses the WASM boundary. Keep it once per level.
  let parent = node.parent;
  for (let child = node; parent; child = parent, parent = child.parent) {
    let condition: Ast | null = null;
    let positive = true;
    if (parent.type === 'switch_statement') {
      condition = field(parent, 'value');
      if (!condition || condition.equals(child) || !buildSwitch(profile, condition)) continue;
    } else if (parent.type === 'if_statement' || parent.type === 'ternary_expression') {
      condition = field(parent, 'condition');
      if (condition?.equals(child)) continue;
      positive = !!field(parent, 'consequence')?.equals(child);
    } else if (parent.type === 'binary_expression' && field(parent, 'right')?.equals(child)) {
      const op = field(parent, 'operator')?.text;
      if (op !== '&&' && op !== '||') continue;
      condition = field(parent, 'left');
      positive = op === '&&';
    }
    if (!condition) continue;
    const value = evaluate(condition, profile);
    if (value === missing || parent.type === 'switch_statement') {
      const unit = scriptTrees.get(node.tree);
      const { row, column } = condition.startPosition;
      if (unit) ctx?.issue('unknown_build_condition', { path: unit.scriptPath ?? unit.path, line: row + 1, column });
      return false;
    }
    if (ctx && value !== undefined && !!value !== positive) return false;
  }
  return true;
}
