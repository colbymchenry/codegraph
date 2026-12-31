import type { Node as SyntaxNode } from 'web-tree-sitter';
import { getChildByField, getNodeText } from '../tree-sitter-helpers';
import type { LanguageExtractor } from '../tree-sitter-types';

function slintSignature(node: SyntaxNode, source: string): string | undefined {
  const args: string[] = [];
  for (const child of node.childrenForFieldName('arguments')) {
    if (child?.isNamed) args.push(getNodeText(child, source));
  }
  const returnType = getChildByField(node, 'return_type');
  const params = `(${args.join(', ')})`;
  return returnType ? `${params} -> ${getNodeText(returnType, source)}` : params;
}

function slintVisibility(node: SyntaxNode): 'public' | 'private' | 'protected' | undefined {
  const visibility = getChildByField(node, 'visibility');
  if (!visibility) {
    for (const child of node.namedChildren) {
      if (child.type === 'function_visibility') {
        const text = child.text;
        if (text === 'public' || text === 'private' || text === 'protected') return text;
      }
    }
    return undefined;
  }

  const text = visibility.text.replace('_', '-');
  if (text === 'private') return 'private';
  return 'public';
}

function slintIsExported(node: SyntaxNode): boolean {
  let current = node.parent;
  while (current) {
    if (current.type === 'exported_definition') return true;
    if (current.type === 'rust_attr') {
      current = current.parent;
      continue;
    }
    current = current.parent;
  }
  return false;
}

function slintImportModule(node: SyntaxNode, source: string): string | null {
  const stringNode = node.namedChildren.find((c) => c.type === 'string_value');
  if (!stringNode) return null;
  return getNodeText(stringNode, source).replace(/^"|"$/g, '');
}

function slintReExportInfo(node: SyntaxNode, source: string): { moduleName: string; names: SyntaxNode[] } | null {
  const moduleName = slintImportModule(node, source);
  if (!moduleName) return null;
  const names = node.namedChildren
    .filter((c) => c.type === 'export_type')
    .map((c) => getChildByField(c, 'export_name') ?? getChildByField(c, 'local_name') ?? c.namedChildren.find((n) => n.type === 'user_type_identifier'))
    .filter((c): c is SyntaxNode => !!c);
  return names.length > 0 ? { moduleName, names } : null;
}

export const slintExtractor: LanguageExtractor = {
  functionTypes: ['function_definition', 'function_declaration'],
  classTypes: ['global_definition'],
  methodTypes: ['function_definition', 'function_declaration', 'callback'],
  interfaceTypes: ['interface_definition'],
  structTypes: ['struct_definition'],
  enumTypes: ['enum_definition'],
  enumMemberTypes: ['user_type_identifier'],
  typeAliasTypes: [],
  importTypes: ['import_statement'],
  callTypes: ['function_call', 'member_access'],
  variableTypes: [],
  propertyTypes: ['property', 'binding_alias'],
  fieldTypes: ['struct_field_definition'],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'arguments',
  returnField: 'return_type',
  visitNode: (node, ctx) => {
    if (node.type === 'import_statement') {
      const moduleName = slintImportModule(node, ctx.source);
      if (!moduleName) return false;
      ctx.createNode('import', moduleName, node, { signature: getNodeText(node, ctx.source).trim() });
      const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
      if (!fromNodeId) return true;
      ctx.addUnresolvedReference({
        fromNodeId, referenceName: moduleName, referenceKind: 'imports',
        line: node.startPosition.row + 1, column: node.startPosition.column,
      });
      for (const child of node.namedChildren) {
        if (child.type !== 'import_type') continue;
        const binding = getChildByField(child, 'local_name') ?? getChildByField(child, 'import_name');
        if (binding) ctx.addUnresolvedReference({
          fromNodeId, referenceName: getNodeText(binding, ctx.source), referenceKind: 'imports',
          line: binding.startPosition.row + 1, column: binding.startPosition.column,
        });
      }
      return true;
    }

    if (node.type === 'export_statement') {
      const reExport = slintReExportInfo(node, ctx.source);
      if (!reExport) return false;

      const importNode = ctx.createNode('import', reExport.moduleName, node, {
        signature: getNodeText(node, ctx.source).trim(),
      });
      const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1] ?? importNode?.id;
      if (!fromNodeId) return true;

      for (const nameNode of reExport.names) {
        ctx.addUnresolvedReference({
          fromNodeId,
          referenceName: getNodeText(nameNode, ctx.source),
          referenceKind: 'imports',
          line: nameNode.startPosition.row + 1,
          column: nameNode.startPosition.column,
        });
      }
      return true;
    }

    if (node.type === 'component_definition') {
      const nameNode = getChildByField(node, 'name');
      if (!nameNode) return false;

      const component = ctx.createNode('component', getNodeText(nameNode, ctx.source), node, {
        isExported: slintIsExported(node),
      });
      if (!component) return true;

      // The legacy declaration has base_type directly on the component;
      // modern declarations wrap it in a component_modifier.
      const bases = [getChildByField(node, 'base_type'), ...node.namedChildren
        .filter((child) => child.type === 'component_modifier')
        .map((modifier) => getChildByField(modifier, 'base_type'))];
      for (const base of bases) {
        if (!base) continue;
        ctx.addUnresolvedReference({
          fromNodeId: component.id,
          referenceName: getNodeText(base, ctx.source),
          referenceKind: 'extends',
          line: base.startPosition.row + 1,
          column: base.startPosition.column,
        });
      }

      ctx.pushScope(component.id);
      const body = getChildByField(node, 'body') ?? node.namedChildren.find((c) => c.type === 'block');
      if (body) {
        for (const child of body.namedChildren) ctx.visitNode(child);
      }
      ctx.popScope();
      return true;
    }

    // Slint interfaces are implemented inside a component body. The target
    // may be self or a child id; it is not the interface's name.
    if (node.type === 'implement_statement') {
      const iface = getChildByField(node, 'interface');
      const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
      if (iface && fromNodeId) {
        ctx.addUnresolvedReference({
          fromNodeId,
          referenceName: getNodeText(iface, ctx.source),
          referenceKind: 'implements',
          line: iface.startPosition.row + 1,
          column: iface.startPosition.column,
        });
      }
      return true;
    }

    if (node.type === 'component') {
      const typeNode = getChildByField(node, 'type');
      const fromNodeId = ctx.nodeStack[ctx.nodeStack.length - 1];
      if (typeNode && fromNodeId) {
        ctx.addUnresolvedReference({
          fromNodeId,
          referenceName: getNodeText(typeNode, ctx.source),
          referenceKind: 'references',
          line: typeNode.startPosition.row + 1,
          column: typeNode.startPosition.column,
        });
      }
      for (const child of node.namedChildren) {
        if (child.type !== 'user_type_identifier') ctx.visitNode(child);
      }
      return true;
    }

    return false;
  },
  resolveName: (node, source) => {
    if (node.type === 'callback' || node.type === 'property' || node.type === 'binding_alias') {
      const name = getChildByField(node, 'name');
      return name ? getNodeText(name, source) : undefined;
    }
    return undefined;
  },
  resolveBody: (node, bodyField) => {
    const standard = getChildByField(node, bodyField);
    if (standard) return standard;
    if (node.type === 'global_definition') {
      return node.namedChildren.find((c) => c.type === 'global_block') ?? null;
    }
    if (node.type === 'interface_definition') {
      return node.namedChildren.find((c) => c.type === 'interface_block') ?? null;
    }
    if (node.type === 'struct_definition') {
      return node.namedChildren.find((c) => c.type === 'struct_block') ?? null;
    }
    if (node.type === 'enum_definition') {
      return node.namedChildren.find((c) => c.type === 'enum_block') ?? null;
    }
    if (node.type === 'function_definition') {
      return node.namedChildren.find((c) => c.type === 'imperative_block') ?? null;
    }
    return null;
  },
  getSignature: slintSignature,
  getVisibility: slintVisibility,
  isExported: slintIsExported,
  extractPropertyName: (node, source) => {
    const name = getChildByField(node, 'name');
    return name ? getNodeText(name, source) : null;
  },
};
