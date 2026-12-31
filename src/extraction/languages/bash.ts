import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { Node } from '../../types';
import { emitFileImport, getChildByField, getNodeText, getPrecedingDocstring, initSignature } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';

/** The literal text of a word or quoted string — null when it is built at run time. */
function getLiteralText(argNode: SyntaxNode, source: string): string | null {
  let value: string;
  if (argNode.type === 'word') {
    value = getNodeText(argNode, source);
  } else if (argNode.type === 'string') {
    // Quoted text is static only when every child is literal text — an
    // expansion or command substitution makes it dynamic.
    if (argNode.namedChildren.some((child) => child.type !== 'string_content')) return null;
    value = getNodeText(argNode, source).slice(1, -1);
  } else if (argNode.type === 'raw_string') {
    value = getNodeText(argNode, source).slice(1, -1);
  } else {
    return null;
  }

  return value;
}

/** A sourced path relative to the script: no absolute, `~`, glob, expansion or escape. */
function getStaticImportPath(argNode: SyntaxNode, source: string): string | null {
  const value = getLiteralText(argNode, source);
  return value && !/^[/~]|[*?[\]{}$`\\\n]/.test(value) ? value : null;
}

/** A command's name when it is literal — not an expansion or substitution. */
function getStaticCommandName(nameNode: SyntaxNode | null, source: string): string | null {
  if (!nameNode || nameNode.namedChildCount !== 1) return null;
  const child = nameNode.namedChild(0);
  return (child && getLiteralText(child, source)?.trim()) || null;
}

/**
 * Names a bare `export A` / `readonly A` marked, applied once the whole file is
 * read: the assignments may come before or after, and going back over them per
 * declaration is the square of a repeated name. Keyed on the extraction's node
 * array (one per file).
 */
const declaredNames = new WeakMap<readonly Node[], { exported: Set<string>; constant: Set<string> }>();

function applyDeclaredNames(nodes: readonly Node[]): void {
  const names = declaredNames.get(nodes);
  if (!names) return;
  for (const node of nodes) {
    if (node.kind !== 'variable' && node.kind !== 'constant') continue;
    if (names.constant.has(node.name)) node.kind = 'constant';
    if (names.exported.has(node.name)) node.isExported = true;
  }
}

function emitAssignment(
  ctx: ExtractorContext,
  assignment: SyntaxNode,
  kind: 'variable' | 'constant',
  isExported: boolean
): void {
  const nameNode = getChildByField(assignment, 'name');
  // `M[key]=v` sets an element, not a symbol of its own.
  if (nameNode?.type !== 'variable_name') return;
  const name = getNodeText(nameNode, ctx.source);
  const valueNode = getChildByField(assignment, 'value');
  ctx.createNode(kind, name, assignment, {
    signature: initSignature(valueNode ? getNodeText(valueNode, ctx.source) : undefined),
    isExported,
  });
}

/**
 * Whether `A=1` only sets the environment of the command after it. The grammar
 * also folds `A=1 B=2` into the next line's command, so they must share a line.
 */
function isCommandPrefix(assignment: SyntaxNode, source: string): boolean {
  const name = assignment.parent?.type === 'command' ? assignment.parent.childForFieldName('name') : null;
  if (!name) return false;
  // Rows first: searching for the newline from each prefix on a long line is its square.
  if (name.startPosition.row === assignment.endPosition.row) return true;
  return source[source.indexOf('\n', assignment.endIndex) - 1] === '\\';
}

/** `readonly`, `export`, `declare` and `typeset` at top level. */
function emitDeclaration(ctx: ExtractorContext, node: SyntaxNode): void {
  const keyword = node.child(0)?.type ?? '';
  const isDeclare = keyword === 'declare' || keyword === 'typeset';
  if (!isDeclare && keyword !== 'readonly' && keyword !== 'export') return;

  // Letters of every `-` flag, so `-rx` and `-r -x` read alike (`+x` unsets).
  let flags = '';
  for (const child of node.namedChildren) {
    if (child.type !== 'word') continue;
    const text = getNodeText(child, ctx.source);
    if (/^-[A-Za-z]+$/.test(text)) flags += text.slice(1);
  }
  const isReadonly = keyword === 'readonly' || (isDeclare && flags.includes('r'));
  const isExported =
    keyword === 'export' ? !flags.includes('n') : isDeclare && flags.includes('x');

  for (const child of node.namedChildren) {
    if (child.type === 'variable_assignment') {
      emitAssignment(ctx, child, isReadonly ? 'constant' : 'variable', isExported);
    } else if (child.type === 'variable_name' && !/[fF]/.test(flags)) {
      // A bare name changes what its assignments make (`-f` names functions).
      let names = declaredNames.get(ctx.nodes);
      if (!names) declaredNames.set(ctx.nodes, (names = { exported: new Set(), constant: new Set() }));
      const name = getNodeText(child, ctx.source);
      if (isReadonly) names.constant.add(name);
      if (isExported) names.exported.add(name);
    }
  }
}

/**
 * Bash: all three declaration forms (`name() {}`, `function name {}`,
 * `function name() {}`) parse as `function_definition` with `name` and `body`.
 * Top-level assignments parse as `variable_assignment`; `readonly`, `declare`,
 * `typeset`, `export` and `local` all parse as `declaration_command` and are split on the
 * leading keyword child. `source x.sh` / `. x.sh` are `command` nodes whose
 * first argument is a static literal path or a dynamic expression.
 */
export const bashExtractor: LanguageExtractor = {
  functionTypes: ['function_definition'],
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
  paramsField: '',

  visitNode: (node, ctx) => {
    const { source } = ctx;
    // Only the file node is on the stack at top level; inside a function the
    // function node is pushed too (ordinary locals are not symbols).
    const isTopLevel = ctx.nodeStack.length === 1;

    // The whole file, so the bare-name declarations can be applied at its end.
    if (node.type === 'program' || (node.type === 'ERROR' && !node.parent)) {
      for (const child of node.namedChildren) ctx.visitNode(child);
      applyDeclaredNames(ctx.nodes);
      return true;
    }

    // Walk the body through the hook rather than the generic body walker, so
    // commands (and nested functions) inside functions are seen here.
    if (node.type === 'function_definition') {
      const nameNode = getChildByField(node, 'name');
      const name = nameNode ? getNodeText(nameNode, source).trim() : '';
      if (!name) return true;
      let docstring = getPrecedingDocstring(node, source);
      // The shebang is a comment node too, but documents no function.
      if (docstring && source.startsWith('#!')) {
        const shebang = source.slice(1, source.indexOf('\n')).trim();
        if (docstring.startsWith(shebang)) docstring = docstring.slice(shebang.length).trim() || undefined;
      }
      const funcNode = ctx.createNode('function', name, node, { docstring });
      if (funcNode) {
        ctx.pushScope(funcNode.id);
        const body = getChildByField(node, 'body');
        if (body) {
          for (const child of body.namedChildren) ctx.visitNode(child);
        }
        // `f() { …; } > "$(log_file)"` calls log_file each time f runs.
        for (const redirect of node.childrenForFieldName('redirect')) {
          if (redirect) ctx.visitNode(redirect);
        }
        ctx.popScope();
      }
      return true;
    }

    if (node.type === 'command') {
      const nameNode = node.childForFieldName('name');
      const rawName = nameNode ? getNodeText(nameNode, source).trim() : '';
      if (rawName === 'source' || rawName === '.') {
        const argNode = node.childForFieldName('argument');
        const importPath = argNode ? getStaticImportPath(argNode, source) : null;
        if (importPath) emitFileImport(ctx, importPath, node, source);
        // Keep walking: `source "$(find_lib)"` calls find_lib.
        return false;
      }

      const commandName = getStaticCommandName(nameNode, source);
      if (commandName && ctx.nodeStack.length > 0) {
        const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
        if (fromNodeId) {
          ctx.addUnresolvedReference({
            fromNodeId,
            referenceName: commandName,
            referenceKind: 'calls',
            line: node.startPosition.row + 1,
            column: node.startPosition.column,
          });
        }
      }
      return false;
    }

    if (node.type === 'variable_assignment') {
      // `declaration_command` assignments are emitted by the keyword branch.
      if (isTopLevel && node.parent?.type !== 'declaration_command' && !isCommandPrefix(node, source)) {
        emitAssignment(ctx, node, 'variable', false);
      }
      return false;
    }

    if (node.type === 'declaration_command') {
      if (isTopLevel) emitDeclaration(ctx, node);
      // Descend normally: nested variable_assignment children skip emitting
      // (parent is declaration_command) but their value subtrees still get walked.
      return false;
    }

    return false;
  },
};
