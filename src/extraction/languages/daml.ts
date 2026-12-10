import { getNodeText, getChildByField, namedChildrenOf } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';
import type { Node as SyntaxNode } from 'web-tree-sitter';
import { haddockFor, haskellCallee, haskellExtractor, spineHead } from './haskell';

/**
 * Daml extraction (ProtasSemyon/tree-sitter-daml, MIT): Haskell's config plus
 * the ledger's constructs, on the grammar's fork of tree-sitter-haskell.
 *
 * Do NOT point `.daml` at the Haskell grammar instead: `template`/`choice`/
 * `with` are not valid Haskell, and over a real codebase it parses 6.5% of
 * files cleanly against this grammar's 91.4%.
 *
 * A template is a struct, a record with behaviour and authorization, and a
 * choice its method. Both are built in the hook, not through classTypes and
 * methodTypes, because each keeps its parts under several fields where the
 * declarative path walks one: a template's payload under `payload` and its
 * choices under `body`, a choice's arguments under `arguments` and its code
 * under `statement`, its `body` being only the `do` token.
 */

/** The parties who authorize, as `references`, so "who may exercise this choice" is answerable. */
const AUTHORIZATION_TYPES = new Set(['signatory', 'observer', 'controller']);

/** Ledger declarations that carry their members under a plain `body` field. */
const DAML_BODY_TYPES = new Set(['interface', 'interface_instance']);

function visitFields(node: SyntaxNode, fields: string[], ctx: ExtractorContext): void {
  for (const field of fields) {
    const child = getChildByField(node, field);
    if (!child) continue;
    for (const grand of namedChildrenOf(child)) ctx.visitNode(grand);
  }
}

/**
 * `signatory venue, beneficiary` -> one reference per party named. A choice's
 * own argument (`controller actor`, with `actor : Party` in its `with`) is
 * whoever the exercise passes, which no field is.
 */
function visitAuthorization(node: SyntaxNode, ctx: ExtractorContext, args: ReadonlySet<string> = new Set()): void {
  const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
  if (!fromNodeId) return;
  const seen = new Set<string>(args);
  const walk = (n: SyntaxNode): void => {
    if (n.type === 'variable' || n.type === 'qualified') {
      const name = getNodeText(n, ctx.source);
      if (!seen.has(name)) {
        seen.add(name);
        ctx.addUnresolvedReference({
          fromNodeId,
          referenceName: name,
          referenceKind: 'references',
          line: n.startPosition.row + 1,
          column: n.startPosition.column,
        });
      }
      return;
    }
    for (const child of namedChildrenOf(n)) walk(child);
  };
  walk(node);
}

/** `template T with <payload> where <body>` -> a struct owning both halves. */
function visitTemplate(node: SyntaxNode, ctx: ExtractorContext): void {
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return;
  const created = ctx.createNode('struct', getNodeText(nameNode, ctx.source), node, {
    docstring: haddockFor(node, ctx.source),
  });
  if (!created) return;
  ctx.pushScope(created.id);
  visitFields(node, ['payload', 'body'], ctx);
  ctx.popScope();
}

/** `choice C : R with <arguments> controller P do <statement>` -> a method. */
function visitChoice(node: SyntaxNode, ctx: ExtractorContext): void {
  const nameNode = getChildByField(node, 'name');
  if (!nameNode) return;
  const returnType = getChildByField(node, 'return_type');
  const args = getChildByField(node, 'arguments');
  const argText = args ? getNodeText(args, ctx.source).replace(/\s+/g, ' ').trim() : '';
  const retText = returnType
    ? getNodeText(returnType, ctx.source).replace(/\s+/g, ' ').trim()
    : '';
  const created = ctx.createNode('method', getNodeText(nameNode, ctx.source), node, {
    docstring: haddockFor(node, ctx.source),
    // Read as a callable: `(newSize : Int) -> ContractId Widget`.
    signature: [argText && `(${argText})`, retText && `-> ${retText}`]
      .filter(Boolean)
      .join(' ') || undefined,
  });
  if (!created) return;
  ctx.pushScope(created.id);
  const argNames = new Set<string>();
  for (const field of args ? namedChildrenOf(args) : []) {
    const variable = [...namedChildrenOf(field)].find((part) => part.type === 'variable');
    if (variable) argNames.add(getNodeText(variable, ctx.source));
  }
  // `controller` (and a choice's `observer`) is positional, not a field.
  for (const child of namedChildrenOf(node)) {
    if (AUTHORIZATION_TYPES.has(child.type)) visitAuthorization(child, ctx, argNames);
  }
  // The choice's code, walked as a function body so its calls are its own.
  // No node wraps the `do` block: each statement is a `statement` of its own.
  for (const statement of node.childrenForFieldName('statement')) {
    if (statement) ctx.visitFunctionBody(statement, created.id);
  }
  ctx.popScope();
}

/**
 * The functions that run a choice handed its constructor: the ledger's,
 * Daml Script's, and daml-finance's `exerciseInterfaceByKey`, which every
 * daml-finance project calls. Matched whole: `exercisePrice` and
 * `exercised` run nothing.
 */
const EXERCISE_FUNCTIONS = new Set([
  'exercise', 'exerciseByKey',
  'exerciseCmd', 'exerciseByKeyCmd', 'exerciseExactCmd', 'exerciseByKeyExactCmd',
  'createAndExerciseCmd', 'createAndExerciseExactCmd', 'createAndExerciseWithCidCmd', 'createAndExerciseWithCidExactCmd',
  'exerciseInterfaceByKey',
]);

function isExerciseFunction(n: SyntaxNode | null, source: string): boolean {
  const name = n && haskellCallee(n, source)?.name;
  return !!name && EXERCISE_FUNCTIONS.has(name.split('.').at(-1)!);
}

/**
 * Whether `unit` (a choice's constructor, perhaps qualified) is the choice an
 * exercise runs: an argument of `exercise cid C`, in parens or heading its own
 * `C with …` record, or the operand of a `` (`exercise` C with …) `` section.
 */
function isExercised(unit: SyntaxNode, source: string): boolean {
  let at = unit;
  let parent = at.parent;
  if (parent?.type === 'with' && parent.firstNamedChild?.id === at.id) [at, parent] = [parent, parent.parent];
  while (parent?.type === 'parens') [at, parent] = [parent, parent.parent];
  if (parent?.type === 'apply' && getChildByField(parent, 'argument')?.id === at.id) {
    return isExerciseFunction(spineHead(parent), source);
  }
  if (parent?.type === 'right_section') {
    const operator = parent.firstNamedChild;
    return operator?.id !== at.id && isExerciseFunction(operator, source);
  }
  return false;
}

/**
 * `owner : Party` -> a field of its template or record, typed. Its parts are
 * positional, `variable`/`:`/`name`, and the child TYPED `name` is the TYPE.
 */
function visitField(node: SyntaxNode, ctx: ExtractorContext): void {
  // A choice's `with` declares its arguments, which its signature names.
  if (node.parent?.parent?.type === 'choice') return;
  const parts = [...namedChildrenOf(node)];
  const name = parts.find((part) => part.type === 'variable');
  if (!name) return;
  const type = parts[parts.length - 1];
  ctx.createNode('field', getNodeText(name, ctx.source), node, {
    docstring: haddockFor(node, ctx.source),
    signature: type && type !== name ? getNodeText(type, ctx.source).replace(/\s+/g, ' ').trim() : undefined,
  });
}

export const damlExtractor: LanguageExtractor = {
  ...haskellExtractor,

  // An `interface instance` holds its interface's methods for one template.
  classTypes: ['instance', 'interface_instance'],
  methodTypes: ['interface_method'],
  interfaceTypes: ['class', 'interface'],
  // The fork predates tree-sitter-haskell 0.24's fix of this misspelling.
  typeAliasTypes: ['type_synomym'],

  resolveBody: (node, bodyField) =>
    DAML_BODY_TYPES.has(node.type)
      ? getChildByField(node, 'body')
      : (haskellExtractor.resolveBody?.(node, bodyField) ?? null),

  // A choice is run by passing its constructor to a ledger function, never by
  // applying it, so the call is read off the constructor: running a choice
  // runs its body, as a call does.
  extractBareCall: (node, source) => {
    if (node.type !== 'constructor') return haskellExtractor.extractBareCall?.(node, source);
    const unit = node.parent?.type === 'qualified' ? node.parent : node;
    return isExercised(unit, source) ? getNodeText(unit, source) : undefined;
  },

  resolveName: (node, source) => {
    if (node.type === 'interface') {
      const nameNode = getChildByField(node, 'name');
      return nameNode ? getNodeText(nameNode, source) : undefined;
    }
    if (node.type === 'interface_instance') {
      // `Batch.I for Batch`, as a Haskell instance is named for its class and type.
      const [iface, template] = ['interface', 'template'].map((field) => getChildByField(node, field));
      return iface && template ? `${getNodeText(iface, source)} for ${getNodeText(template, source)}` : undefined;
    }
    return haskellExtractor.resolveName?.(node, source);
  },

  visitNode: (node, ctx) => {
    // Also bare keyword tokens of the same name; childless.
    if (node.childCount === 0 && (node.type === 'template' || node.type === 'choice')) {
      return true;
    }
    if (node.type === 'template') {
      visitTemplate(node, ctx);
      return true;
    }
    if (node.type === 'choice') {
      visitChoice(node, ctx);
      return true;
    }
    // NOT `with_field`: that is record-UPDATE syntax (`with size = newSize`).
    if (node.type === 'daml_field') {
      visitField(node, ctx);
      return true;
    }
    if (AUTHORIZATION_TYPES.has(node.type)) {
      visitAuthorization(node, ctx);
      return true;
    }
    return haskellExtractor.visitNode?.(node, ctx) ?? false;
  },
};
