import * as path from 'node:path';
import type { Node } from '../types';
import type { ResolutionContext, ResolvedRef, ReExport, UnresolvedRef } from './types';
import { importsBoundTo } from './import-lookup';
import { nodesNamed } from './nodes-around';

const TYPES = new Set<Node['kind']>(['component', 'class', 'interface', 'struct', 'enum']);
const IDENT = /^[A-Za-z_][A-Za-z0-9_-]*$/;

/** Slint's file imports are relative even without "./". Built-in widgets and
 * library aliases do not name a file in this project by that spelling. */
export function slintImportPath(source: string, fromFile: string, context: ResolutionContext): string | null {
  if (!source.endsWith('.slint') || source === 'std-widgets.slint' || source.startsWith('@')
      || source.includes('\\') || path.posix.isAbsolute(source) || /^[A-Za-z][\w+.-]*:/.test(source)) return null;
  const file = path.posix.normalize(path.posix.join(path.posix.dirname(fromFile), source));
  return file.startsWith('../') || file === '..' || !context.fileExists(file) ? null : file;
}

type NamedExport = Extract<ReExport, { kind: 'named' }>;
// The context gives us a fresh array when the file changes; never key by path
// alone or scan every alias of a wide barrel for every imported name.
const exportIndexes = new WeakMap<ReExport[], Map<string, NamedExport>>();
function reExportNamed(exports: ReExport[], name: string): NamedExport | undefined {
  let index = exportIndexes.get(exports);
  if (!index) {
    index = new Map();
    for (const entry of exports) if (entry.kind === 'named') index.set(entry.exportedName, entry);
    exportIndexes.set(exports, index);
  }
  return index.get(name);
}

function localType(file: string, name: string, context: ResolutionContext): Node | undefined {
  return nodesNamed(context, file, name).find((n) => n.name === name && n.language === 'slint' &&
    n.qualifiedName === n.name && TYPES.has(n.kind));
}

function boundType(file: string, name: string, context: ResolutionContext, visited: Set<string>): Node | undefined {
  const local = localType(file, name, context);
  if (local) return local;
  for (const binding of importsBoundTo(context.getImportMappings(file, 'slint'), name)) {
    const target = slintImportPath(binding.source, file, context);
    const found = target && exportedType(target, binding.exportedName, context, visited);
    if (found) return found;
  }
  return undefined;
}

function exportedType(file: string, name: string, context: ResolutionContext, visited: Set<string>): Node | undefined {
  const key = file + '\0' + name;
  if (visited.has(key) || visited.size >= 64) return undefined;
  visited.add(key);
  const local = localType(file, name, context);
  if (local?.isExported) return local;
  const forwarded = reExportNamed(context.getReExports?.(file, 'slint') ?? [], name);
  if (!forwarded) return undefined;
  if (!forwarded.source) return boundType(file, forwarded.originalName, context, visited);
  const target = slintImportPath(forwarded.source, file, context);
  return target ? exportedType(target, forwarded.originalName, context, visited) : undefined;
}

function resolved(ref: UnresolvedRef, node: Node | undefined, by: ResolvedRef['resolvedBy'] = 'import'): ResolvedRef | null {
  return node ? { original: ref, targetNodeId: node.id, confidence: 0.9, resolvedBy: by } : null;
}

function ownerMethod(owner: Node, name: string, context: ResolutionContext): Node | undefined {
  const visited = new Set<string>();
  const pending = [owner];
  for (let i = 0; i < pending.length && visited.size < 64; i++) {
    const type = pending[i]!;
    if (visited.has(type.id)) continue;
    visited.add(type.id);
    const method = context.getNodesByQualifiedName(type.qualifiedName + '::' + name)
      .find((n) => n.filePath === type.filePath && n.language === 'slint' && n.kind === 'method');
    if (method) return method;
    for (const base of context.getSuperclassNodes?.(type.id) ?? []) pending.push(base);
  }
  return undefined;
}

/** Resolve Slint names only in their lexical component/global or explicit
 * imports. A missing receiver or module must not select a project namesake. */
export function resolveSlintReference(ref: UnresolvedRef, context: ResolutionContext): ResolvedRef | null {
  const name = ref.referenceName;
  if (ref.referenceKind === 'imports') {
    if (name.endsWith('.slint')) {
      const file = slintImportPath(name, ref.filePath, context);
      return resolved(ref, file ? nodesNamed(context, file, path.posix.basename(file)).find((n) => n.kind === 'file') : undefined);
    }
    return resolved(ref, boundType(ref.filePath, name, context, new Set()) ??
      exportedType(ref.filePath, name, context, new Set()));
  }
  if (ref.referenceKind === 'calls') {
    const parts = name.split('.');
    if (parts.length > 2 || parts.some((part) => !IDENT.test(part))) return null;
    const [receiver, member] = parts.length === 2 ? parts : [undefined, parts[0]];
    const caller = context.getNodeById?.(ref.fromNodeId);
    if (!caller || !member) return null;
    const ownerName = caller.qualifiedName.split('::')[0]!;
    const enclosing = localType(ref.filePath, ownerName, context);
    // root is the enclosing component, even inside a child callback.
    // Other named receivers can be statically known global singletons;
    // do not guess a child id's type from a namesake elsewhere.
    const owner = receiver === undefined || receiver === 'root' || (receiver === 'self' && caller.kind === 'method')
      ? enclosing : boundType(ref.filePath, receiver, context, new Set());
    if (!owner || (receiver && receiver !== 'root' && receiver !== 'self' && owner.kind !== 'class')) return null;
    return resolved(ref, ownerMethod(owner, member, context), 'qualified-name');
  }
  if (ref.referenceKind === 'extends' || ref.referenceKind === 'implements' || ref.referenceKind === 'references') {
    return resolved(ref, boundType(ref.filePath, name, context, new Set()));
  }
  return null;
}
