import type { Node as SyntaxNode } from 'web-tree-sitter';
import { childrenOf, getChildByField, getNodeText, namedChildrenOf } from '../tree-sitter-helpers';
import type { ExtractorContext, LanguageExtractor } from '../tree-sitter-types';
import {
  blankLoneMacroLines,
  definingDeclaration,
  isConstDeclaration,
  OBJC_LONE_MACROS,
  rewriteFoundationEnumMacros,
  unnamedTypeVariableName,
} from './c-cpp';
import { rewriteRctExternShims } from './objc-rn-extern';

/** The innermost declarator binds the name: `f()` is a function, `(*f)()` is not. */
function functionPrototypeName(node: SyntaxNode, source: string): string | null {
  let head: SyntaxNode | null = node;
  let bindsFunction = false;
  while (head) {
    const type: string = head.type;
    if (type === 'identifier') return bindsFunction ? getNodeText(head, source) : null;
    if (type === 'init_declarator') return null;
    if (type === 'function_declarator') bindsFunction = true;
    else if (type === 'pointer_declarator' || type === 'block_pointer_declarator' ||
      type === 'array_declarator') bindsFunction = false;
    head = getChildByField(head, 'declarator') ??
      (type === 'parenthesized_declarator' ? head.namedChild(0) : null);
  }
  return null;
}

function findCompoundStatement(node: SyntaxNode): SyntaxNode | null {
  for (const child of namedChildrenOf(node)) {
    if (child?.type === 'compound_statement') {
      return child;
    }
  }
  return null;
}

/** Build ObjC selector: `greet`, `doThing:`, or `doThing:with:`. */
function extractObjcMethodName(node: SyntaxNode, source: string): string | undefined {
  if (node.type !== 'method_definition' && node.type !== 'method_declaration') {
    return undefined;
  }

  const identifiers = node.namedChildren.filter((c) => c.type === 'identifier');
  if (identifiers.length === 0) return undefined;

  const hasParameters = node.namedChildren.some((c) => c.type === 'method_parameter');
  const firstIdentifier = identifiers[0];
  if (!firstIdentifier) return undefined;
  if (!hasParameters) {
    return getNodeText(firstIdentifier, source);
  }

  return identifiers.map((id) => `${getNodeText(id, source)}:`).join('');
}

/** Nullability / ARC qualifiers that sit where a return type's first type
 *  identifier does (`(nonnull instancetype)`, `(nullable Bar *)`) — never the type. */
const OBJC_TYPE_QUALIFIERS = new Set([
  'nonnull', 'nullable', 'null_unspecified', 'null_resettable',
  '_Nonnull', '_Nullable', '_Null_unspecified', '__nonnull', '__nullable',
  'const', 'volatile', 'strong', 'weak', 'copy', 'assign', 'retain', 'oneway',
  '__strong', '__weak', '__unsafe_unretained', '__autoreleasing', '__kindof',
]);

/** Collect the type identifiers under a `method_type`, in document order. */
function collectTypeIdentifiers(node: SyntaxNode, source: string, out: string[]): void {
  if (node.type === 'type_identifier') out.push(getNodeText(node, source).trim());
  for (const child of node.namedChildren) {
    if (child) collectTypeIdentifiers(child, source, out);
  }
}

/**
 * Capture an ObjC method's declared return type as a bare class name, for the
 * chained static-factory call mechanism (#750). `+ (Bar *)create` yields `Bar`;
 * a nullability/ARC qualifier (`(nonnull instancetype)`, `(nullable Bar *)`) is
 * skipped to reach the real type. `void` / `id` / `instancetype` / primitives
 * yield undefined — for a class-message factory that means the receiver's type
 * is the class itself (handled in resolution), so `[[X alloc] init]` and
 * singleton chains still resolve.
 */
function extractObjcReturnType(node: SyntaxNode, source: string): string | undefined {
  if (node.type !== 'method_definition' && node.type !== 'method_declaration') return undefined;
  const methodType = node.namedChildren.find((c) => c.type === 'method_type');
  if (!methodType) return undefined;
  const ids: string[] = [];
  collectTypeIdentifiers(methodType, source, ids);
  const name = ids.find((n) => !OBJC_TYPE_QUALIFIERS.has(n));
  if (!name || !/^[A-Za-z_]\w*$/.test(name) || name === 'void' || name === 'id' || name === 'instancetype') {
    return undefined;
  }
  return name;
}

function extractObjcPropertyName(node: SyntaxNode, source: string): string | null {
  if (node.type !== 'property_declaration') return null;

  const structDecl = node.namedChildren.find((c) => c.type === 'struct_declaration');
  if (!structDecl) return null;

  const structDeclarator = structDecl.namedChildren.find((c) => c.type === 'struct_declarator');
  if (!structDeclarator) return null;

  let current: SyntaxNode | null = structDeclarator;
  while (current) {
    const inner: SyntaxNode | undefined =
      getChildByField(current, 'declarator') ||
      current.namedChildren.find((c) => c.type === 'identifier' || c.type === 'pointer_declarator');
    if (!inner) break;
    if (inner.type === 'identifier') {
      return getNodeText(inner, source);
    }
    current = inner;
  }

  return null;
}

/**
 * Whether `node` is what the parser left of an Objective-C++ file's
 * `@implementation` it gave up on. C++ in one method's body can leave the
 * block, or the whole file, an ERROR node with the `@implementation` keyword,
 * the class's name and its method definitions as children, instead of a
 * `class_implementation`. Read as the implementation it is
 * ({@link visitBrokenImplementations}), its methods are the class's;
 * otherwise each was a function with no owner.
 */
function holdsBrokenImplementation(node: SyntaxNode, filePath: string): boolean {
  if (node.type !== 'ERROR' || !/\.mm$/i.test(filePath)) return false;
  for (const child of childrenOf(node)) {
    if (child.type === '@implementation') return true;
  }
  return false;
}

/**
 * Walk an ERROR node that holds one or more `@implementation`s (see
 * {@link holdsBrokenImplementation}): each method definition between an
 * `@implementation Name` and its `@end` is that class's, and everything else
 * recovery left there is walked as it was, in the scope the ERROR node is in.
 */
function visitBrokenImplementations(node: SyntaxNode, ctx: ExtractorContext): void {
  const children = node.children.filter((child): child is SyntaxNode => child !== null);
  let classId: string | null = null;
  for (let k = 0; k < children.length; k++) {
    const child = children[k]!;
    if (child.type === '@implementation') {
      classId = null;
      const name = children[k + 1];
      if (name?.type !== 'identifier') continue;
      k++;
      const className = getNodeText(name, ctx.source);
      // The class ends at its `@end`, or where the last definition before the next block does.
      let last = name;
      for (let j = k + 1; j < children.length; j++) {
        const type = children[j]!.type;
        if (type === '@implementation') break;
        if (type === 'implementation_definition' || type === '@end') last = children[j]!;
        if (type === '@end') break;
      }
      const classNode =
        ctx.nodes.find((n) => n.name === className && n.filePath === ctx.filePath && n.kind === 'class') ??
        ctx.createNode('class', className, child, { endLine: last.endPosition.row + 1, endColumn: last.endPosition.column });
      classId = classNode?.id ?? null;
    } else if (child.type === '@end') {
      classId = null;
    } else if (!child.isNamed) {
      continue;
    } else if (classId !== null && child.type === 'implementation_definition') {
      // Only a method is given to the class: recovery can put the rest of the
      // file, the next class with it, under one definition.
      for (const implChild of child.namedChildren) {
        if (!implChild) continue;
        if (implChild.type !== 'method_definition') {
          ctx.visitNode(implChild);
          continue;
        }
        ctx.pushScope(classId);
        ctx.visitNode(implChild);
        ctx.popScope();
      }
    } else if (classId === null || child.type !== 'instance_variables') {
      ctx.visitNode(child);
    }
  }
}

export const objcExtractor: LanguageExtractor = {
  // A macro alone on its line, like `NS_ASSUME_NONNULL_BEGIN` or
  // `RCT_EXTERN_C_BEGIN`, reads to the parser as the start of a declaration:
  // it swallowed the `typedef` below it, and an `@interface` below it lost
  // its class to error recovery. Blanked as in C, offsets kept. A
  // `typedef NS_ENUM(NSInteger, Name) {` is rewritten as `enum Name {`, and
  // React Native's shim for a Swift module, `@interface
  // RCT_EXTERN_MODULE(Name, Super)` and the macros under it, as the
  // implementation of `Name` it expands to (objc-rn-extern.ts).
  preParse: (source) =>
    blankLoneMacroLines(rewriteFoundationEnumMacros(rewriteRctExternShims(source)), OBJC_LONE_MACROS),
  functionTypes: ['function_definition'],
  // Only @interface emits a class node; @implementation reuses it via visitNode.
  classTypes: ['class_interface'],
  methodTypes: ['method_definition'],
  interfaceTypes: ['protocol_declaration'],
  interfaceKind: 'protocol',
  structTypes: ['struct_specifier'],
  // Objective-C is a C superset: union declarations preserve their own kind.
  unionTypes: ['union_specifier'],
  enumTypes: ['enum_specifier'],
  enumMemberTypes: ['enumerator'],
  typeAliasTypes: ['type_definition'],
  importTypes: ['preproc_include'],
  callTypes: ['call_expression', 'message_expression'],
  variableTypes: ['declaration'],
  propertyTypes: ['property_declaration'],
  nameField: 'declarator',
  bodyField: 'body',
  paramsField: 'parameters',
  getReturnType: extractObjcReturnType,
  // `static const NSInteger kMaxRetries = 3;` is a constant, as in C.
  isConst: isConstDeclaration,
  // A method is named by its selector. An unnamed struct, union or enum
  // defined in a declaration's type takes the first variable's name, as in C:
  // `static struct { … } placeholder;` is the struct `placeholder`.
  resolveName: (node, source) =>
    extractObjcMethodName(node, source) ?? unnamedTypeVariableName(node, source),
  // A struct, union or enum defined in a declaration's type is documented by
  // the comment above the declaration.
  getDeclarationWrapper: (node) => definingDeclaration(node) ?? undefined,
  extractPropertyName: extractObjcPropertyName,
  resolveBody: (node, bodyField) => {
    const fromField = getChildByField(node, bodyField);
    if (fromField) {
      return fromField;
    }
    return findCompoundStatement(node);
  },
  resolveTypeAliasKind: (node, _source) => {
    for (const child of namedChildrenOf(node)) {
      if (!child) continue;
      if (child.type === 'enum_specifier' && getChildByField(child, 'body')) return 'enum';
      if (child.type === 'struct_specifier' && getChildByField(child, 'body'))
        return 'struct';
      if (child.type === 'union_specifier' && getChildByField(child, 'body')) return 'union';
    }
    return undefined;
  },
  isStatic: (node) => node.type === 'function_definition'
    ? node.namedChildren.some(child => child?.type === 'storage_class_specifier' && child.text === 'static')
    : /^\s*\+/.test(node.text),
  visitNode: (node, ctx: ExtractorContext) => {
    // Prototypes are not variables. Read only the declaration's own declarators,
    // never callback parameters, typedefs, fields or declarations inside a body.
    // The file scope check also keeps method-local externs out of the API graph.
    if (node.type === 'declaration' && ctx.nodeStack.length === 1) {
      const type = getChildByField(node, 'type');
      const prefix = type ? getNodeText(type, ctx.source) : '';
      const children = node.namedChildren;
      const isStatic = children.some(child => child?.type === 'storage_class_specifier' &&
        getNodeText(child, ctx.source) === 'static');
      for (const child of children) {
        if (!child) continue;
        const name = functionPrototypeName(child, ctx.source);
        if (name) ctx.createNode('function', name, child, {
          signature: `${prefix} ${getNodeText(child, ctx.source)}`.trim() + ';',
          isStatic,
        });
      }
      // Preserve normal extraction of other declarators in the same statement.
      return false;
    }
    if (node.type !== 'class_implementation') {
      if (!holdsBrokenImplementation(node, ctx.filePath)) return false;
      visitBrokenImplementations(node, ctx);
      return true;
    }

    const classNameNode = node.namedChildren.find((c) => c.type === 'identifier');
    if (!classNameNode) return true;

    const className = getNodeText(classNameNode, ctx.source);
    const classNode =
      ctx.nodes.find(
        (n) => n.name === className && n.filePath === ctx.filePath && n.kind === 'class'
      ) ?? ctx.createNode('class', className, node, {});
    if (!classNode) return true;

    ctx.pushScope(classNode.id);
    for (const child of node.namedChildren) {
      if (child?.type === 'implementation_definition') {
        for (const implChild of child.namedChildren) {
          if (implChild) ctx.visitNode(implChild);
        }
      }
    }
    ctx.popScope();
    return true;
  },
  extractImport: (node, source) => {
    const importText = source.substring(node.startIndex, node.endIndex).trim();
    const systemLib = node.namedChildren.find((c: SyntaxNode) => c.type === 'system_lib_string');
    if (systemLib) {
      return { moduleName: getNodeText(systemLib, source).replace(/^<|>$/g, ''), signature: importText };
    }
    const stringLiteral = node.namedChildren.find((c: SyntaxNode) => c.type === 'string_literal');
    if (stringLiteral) {
      const stringContent = stringLiteral.namedChildren.find((c: SyntaxNode) => c.type === 'string_content');
      if (stringContent) {
        return { moduleName: getNodeText(stringContent, source), signature: importText };
      }
    }
    return null;
  },
};
