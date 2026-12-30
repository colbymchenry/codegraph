import type { Node as SyntaxNode } from 'web-tree-sitter';
import type { ExtractionResult, Language, Node } from '../types';
import { makeLineAt } from '../resolution/synth-utils';
import { getParser } from './grammars';
import { mpxConfig } from './mpx-config';
import { foldScriptResult, sfcFileNode, sfcMarkupElements, sfcScriptLanguage, type SfcMarkupElement } from './sfc-script';
import { TreeSitterExtractor } from './tree-sitter';
import { generateNodeId } from './tree-sitter-helpers';

// Only the page/component options and their methods are instance members.
// A same-named import, nested callback or function in another file cannot
// satisfy a template event. Keep source ranges for calls on the same line.
function instanceMethods(code: string, language: Language, owner: Node, result: ExtractionResult): Map<string, Node> {
  const handlers = new Map<string, Node>();
  const tree = getParser(language)?.parse(code);
  if (!tree) return handlers;
  try {
    const statements = tree.rootNode.namedChildren;
    const factories = statements
      .filter(s => s.type === 'expression_statement')
      .map(s => s.firstNamedChild)
      .filter(s => s?.type === 'call_expression' && /^(?:create)?(App|Page|Component)$/.test(s.childForFieldName('function')?.text ?? ''));
    const options = factories[0]?.childForFieldName('arguments')?.namedChildren.find(n => n.type !== 'comment');
    if (factories.length !== 1 || options?.type !== 'object' || options.hasError) return handlers;
    // Native constructors are globals. An import or local declaration with
    // the same spelling belongs to the script, not to the template.
    const factoryName = factories[0]!.childForFieldName('function')!.text;
    if (!factoryName.startsWith('create') && result.unresolvedReferences.some(r =>
      r.referenceKind === 'imports' && r.referenceName === factoryName)) return handlers;
    for (const statement of statements) {
      const decl = statement.childForFieldName('declaration') ?? statement;
      if (decl.childForFieldName('name')?.text === factoryName) return handlers;
      if (decl.type !== 'lexical_declaration' && decl.type !== 'variable_declaration') continue;
      for (const item of decl.namedChildren) {
        const id = item.childForFieldName('name');
        if (id?.text === factoryName || id?.descendantsOfType(['identifier', 'shorthand_property_identifier_pattern'])
          .some(part => part.text === factoryName)) return handlers;
      }
    }
    let uncertain = /#(?:if|elif|else|endif)\b/.test(code);
    const seen = new Set<string>();
    const members = new Map<number, Node[]>();
    function visit(object: SyntaxNode, nested: boolean) {
      for (const item of object.namedChildren) {
        if (item.type === 'comment') continue;
        const key = item.childForFieldName('key') ?? item.childForFieldName('name');
        if (!key || !['property_identifier', 'string'].includes(key.type)) {
          uncertain = true;
          continue;
        }
        const name = key.type === 'string' ? key.text.slice(1, -1) : key.text;
        const value = item.childForFieldName('value');
        if (!nested && name === 'methods') {
          if (value?.type !== 'object' || seen.has(name)) uncertain = true;
          else visit(value, true);
          seen.add(name);
          continue;
        }
        const duplicate = seen.has(name);
        seen.add(name);
        if (duplicate) handlers.delete(name);
        if (item.type !== 'method_definition' && value?.type !== 'arrow_function' && value?.type !== 'function_expression') continue;
        if (/^(get|set)\s/.test(item.text)) continue;
        const startLine = item.startPosition.row + 1;
        const node: Node = {
          id: generateNodeId(owner.filePath, 'method', owner.name + '.' + name + '@' + item.startPosition.column, startLine),
          name, qualifiedName: owner.name + '::' + name, kind: 'method', language: 'mpx', filePath: owner.filePath,
          startLine, startColumn: item.startPosition.column, endLine: item.endPosition.row + 1,
          endColumn: item.endPosition.column, updatedAt: owner.updatedAt,
        };
        result.nodes.push(node);
        if (!duplicate) handlers.set(name, node);
        for (let i = startLine; i <= node.endLine; i++) {
          const row = members.get(i) ?? [];
          row.push(node);
          members.set(i, row);
        }
      }
    }
    visit(options, false);
    const at = (line: number, col: number) => members.get(line)?.find(n =>
      (line > n.startLine || col >= n.startColumn) && (line < n.endLine || col < n.endColumn));
    const file = 'file:' + owner.filePath;
    for (const ref of result.unresolvedReferences) {
      if (ref.fromNodeId === file) ref.fromNodeId = at(ref.line, ref.column)?.id ?? file;
    }
    for (const edge of result.edges) {
      if (edge.source === file && edge.kind !== 'contains' && edge.line) edge.source = at(edge.line, edge.column ?? 0)?.id ?? file;
    }
    if (uncertain) handlers.clear();
    return handlers;
  } finally {
    tree.delete();
  }
}

// Check uniqueness on the element before resolving handlers. A dynamic
// listener can conflict with a static one, even under another binding prefix.
export function mpxListeners<T>(attrs: Iterable<T>, nameOf: (attr: T) => string) {
  const listeners: { attr: T; event: string; binding: string; proxy: boolean; ambiguous: boolean }[] = [];
  const first = new Map<string, number>();
  for (const attr of attrs) {
    const match = /^((?:capture-)?(?:bind|catch)):?([\w-]+)(\.proxy)?$/.exec(nameOf(attr));
    if (!match) continue;
    const event = match[2]!;
    const prior = first.get(event);
    if (prior === undefined) first.set(event, listeners.length);
    else listeners[prior]!.ambiguous = true;
    listeners.push({ attr, event, binding: match[1]!, proxy: !!match[3], ambiguous: prior !== undefined });
  }
  return listeners;
}

export function extractMpx(filePath: string, source: string): ExtractionResult {
  const start = Date.now();
  const file = sfcFileNode(filePath, source, 'mpx');
  const name = file.name.replace(/\.mpx$/i, '');
  const owner: Node = { ...file, kind: 'component', name, qualifiedName: filePath + '::' + name,
    id: generateNodeId(filePath, 'component', name, 1), isExported: true };
  const result: ExtractionResult = { nodes: [file, owner], errors: [], unresolvedReferences: [], durationMs: 0,
    edges: [{ source: file.id, target: owner.id, kind: 'contains' }] };
  const line = makeLineAt(source, 1);
  const col = (i: number) => i - source.lastIndexOf('\n', i - 1) - 1;
  const registrations = new Map<string, Node>();
  // Use the brace-aware SFC scanner to skip comments and quoted markup.
  const blocks = sfcMarkupElements(source, 'svelte');
  const scripts = blocks.filter(b => b.tag === 'script');
  const config: Pick<SfcMarkupElement, 'attrs' | 'content' | 'contentIndex'>[] = scripts.filter(b => /\s(?:name\s*=\s*['"]json['"]|type\s*=\s*['"]application\/json5?['"])/.test(b.attrs));
  const code = scripts.filter(b => !config.includes(b) && !/\s(?:name|type)\s*=/.test(b.attrs));
  // Mask scripts, styles and comments without moving a single source offset.
  const blank = (s: string) => ' '.repeat(s.length);
  let cursor = 0;
  let markup = '';
  for (const b of blocks) {
    markup += source.slice(cursor, b.index) + ' '.repeat(b.end - b.index);
    cursor = b.end;
  }
  markup = (markup + source.slice(cursor)).replace(/<!--[\s\S]*?(?:-->|$)/g, blank);
  markup = markup.replace(/<json(\s[^>]*)?>([\s\S]*?)<\/json\s*>/g, (full, attrs = '', content, index) => {
    config.push({ attrs, content, contentIndex: index + 6 + attrs.length });
    return blank(full);
  });
  const platformTemplate = /<template\b[^>]*\s(?:mode|env)\s*=/.test(markup);
  const conditional = /<!--\s*#(?:if|else|elif|endif)/.test(source);
  const plain = (attrs: string) => !/\s(?:src|mode|env)\s*=/.test(attrs);
  let handlers = new Map<string, Node>();
  const script = code[0];
  if (code.length === 1 && script?.content && plain(script.attrs)) {
    const language = sfcScriptLanguage(script.attrs, 'mpx');
    // Pad the opening line so inline scripts keep their real columns.
    const body = ' '.repeat(col(script.contentIndex!)) + script.content;
    const parsed = new TreeSitterExtractor(filePath, body, language).extract();
    handlers = instanceMethods(body, language, owner, parsed);
    foldScriptResult(parsed, { filePath, componentNodeId: owner.id, lineOffset: line(script.contentIndex!) - 1,
      language: 'mpx', perInstance: false }, result);
  }
  const settings = config[0];
  if (!conditional && config.length === 1 && settings?.content && plain(settings.attrs)) {
    const configStart = settings.contentIndex!;
    const data = mpxConfig(settings.content, /\sname\s*=/.test(settings.attrs));
    function declare(kind: 'route' | 'property', key: string, path: string, offset: number) {
      const i = configStart + offset;
      const qualifiedName = filePath + (kind === 'route' ? '::pages::' : '::usingComponents::') + key;
      const node: Node = { ...file, id: generateNodeId(filePath, kind, qualifiedName, line(i)), kind, name: key,
        qualifiedName, signature: path, startLine: line(i), endLine: line(i), startColumn: col(i), endColumn: col(i) + path.length + 2 };
      result.nodes.push(node);
      result.edges.push({ source: owner.id, target: node.id, kind: 'contains' });
      if (kind === 'property') registrations.set(key, node);
    }
    for (const page of data.pages) declare('route', '/' + page.path.replace(/^(?:\.\/|\/)/, '').replace(/\.mpx$/, ''), page.path, page.offset);
    for (const entry of data.components) declare('property', entry.name, entry.path, entry.offset);
  }

  let depth = 0;
  for (const tag of markup.matchAll(/<\/template\s*>|<([\w-]+)((?:[^<>"']|"[^"]*"|'[^']*')*)>/g)) {
    if (!tag[1]) { depth--; continue; }
    if (tag[1] === 'template' && !tag[0].endsWith('/>')) { depth++; continue; }
    if (conditional || platformTemplate || depth <= 0 || /\S@\w+\s*=/.test(tag[2]!)) continue;
    const registration = registrations.get(tag[1]);
    if (registration) result.edges.push({ source: owner.id, target: registration.id, kind: 'references',
      line: line(tag.index), column: col(tag.index) });
    const attrs = tag[2]!.matchAll(/([^\s=/]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|[^\s>]+))?/g);
    for (const { attr, event, proxy, ambiguous } of mpxListeners(attrs, a => a[1]!)) {
      if (ambiguous || proxy) continue;
      const handler = handlers.get((attr[2] ?? attr[3] ?? '').trim());
      if (!handler || !/^[a-zA-Z_$][\w$]*$/.test(handler.name)) continue;
      const i = tag.index + 1 + tag[1].length + attr.index;
      result.edges.push({ source: owner.id, target: handler.id, kind: 'calls', line: line(i), column: col(i),
        metadata: { event, binding: attr[1] } });
    }
  }
  result.durationMs = Date.now() - start;
  return result;
}
