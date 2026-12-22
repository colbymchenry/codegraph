import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { LanguageExtractor } from '../tree-sitter-types';

/**
 * `<cfquery>` SQL bodies: `#hash#` expressions inside the SQL text are real
 * CFML expressions (tree-sitter-cfml's `cfquery` grammar parses them
 * structurally — `call_expression`/`member_expression`, same shape as
 * cfscript's), so a call like `#getCurrentUser().getId()#` embedded in a
 * WHERE clause is a genuine call edge, and a `<cfinclude template="…">`
 * inside the SQL (e.g. a shared WHERE fragment, #3817) is a real template
 * include. Surrounding SQL keywords/identifiers aren't symbols CodeGraph
 * models.
 */
export const cfqueryExtractor: LanguageExtractor = {
  functionTypes: [],
  classTypes: [],
  methodTypes: [],
  interfaceTypes: [],
  structTypes: [],
  enumTypes: [],
  typeAliasTypes: [],
  importTypes: ['cf_selfclose_tag'],
  callTypes: ['call_expression'],
  variableTypes: [],
  nameField: 'name',
  bodyField: 'body',
  paramsField: 'parameters',
  extractImport: (node, source) => {
    const tagMatch = /^<cf([A-Za-z_]\w*)/i.exec(source.slice(node.startIndex, node.startIndex + 64));
    if (tagMatch?.[1]?.toLowerCase() !== 'include') return null;

    const attrs: SyntaxNode[] = [];
    for (const child of node.namedChildren) {
      if (!child) continue;
      if (child.type === 'cf_attribute') attrs.push(child);
      else if (child.type === 'cf_tag_attributes') {
        for (const inner of child.namedChildren) {
          if (inner?.type === 'cf_attribute') attrs.push(inner);
        }
      }
    }
    for (const attr of attrs) {
      const nameNode = attr.namedChildren.find((c: SyntaxNode) => c.type === 'cf_attribute_name');
      if (!nameNode) continue;
      if (source.substring(nameNode.startIndex, nameNode.endIndex).toLowerCase() !== 'template') continue;
      const valueWrapper = attr.namedChildren.find(
        (c: SyntaxNode) => c.type === 'quoted_cf_attribute_value' || c.type === 'cf_attribute_value'
      );
      if (valueWrapper?.namedChildCount !== 1) return null;
      const valueNode = valueWrapper.namedChildren.find((c: SyntaxNode) => c.type === 'attribute_value');
      if (!valueNode) return null;
      const template = source.substring(valueNode.startIndex, valueNode.endIndex).trim();
      if (!template) return null;
      return {
        moduleName: template,
        signature: source.substring(node.startIndex, node.endIndex).trim(),
      };
    }
    return null;
  },
};
