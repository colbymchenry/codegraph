import * as path from 'path';
import {
  Node,
  Edge,
  ExtractionResult,
  ExtractionError,
  UnresolvedReference,
  NodeKind,
} from '../types';
import { generateNodeId } from './tree-sitter-helpers';

/**
 * PrismioExtractor — structural extractor for Prismio (`.psm`) source files.
 *
 * Extracts top-level and nested declarations, doc comments, signatures,
 * visibility, imports, trait implementations, and function/method call
 * references without needing an external compiler subprocess so it runs fast
 * inside CodeGraph's per-file worker pool.
 */

const PRISMIO_KEYWORDS = new Set([
  'import', 'from', 'match', 'if', 'else', 'and', 'or', 'is', 'not',
  'true', 'false', 'break', 'continue', 'return', 'throw',
  'while', 'loop', 'for', 'in', 'repeat', 'step',
  'let', 'struct', 'impl', 'enum', 'trait', 'where', 'fn', 'extern',
  'mut', 'as', 'inout', 'sink', 'region', 'none', 'default', 'type',
  'public', 'private', 'internal', 'dyn', 'Self', 'spawn', 'pin',
  'unique', 'produce', 'borrow', 'alias', 'free', 'prop',
  'cold', 'hot', 'inline', 'noinline', 'noreturn', 'const',
  'async', 'await', 'scope', 'join', 'export', 'naked', 'section',
  'align', 'repr', 'packed', 'volatile', 'codeset', 'typelist',
  'workload', 'setup', 'measure', 'asm', 'module', 'prelude', 'part',
  'freestanding', 'runtime', 'unsafe', 'using', 'requires', 'ensures',
  'invariant', 'decreases', 'old', 'forall', 'exists', 'ghost', 'lemma',
  'prove',
]);

const BUILTIN_PRISMIO_TYPES = new Set([
  'Int', 'UInt', 'I8', 'I16', 'I32', 'I64', 'I128', 'Isize',
  'U8', 'U16', 'U32', 'U64', 'U128', 'Usize',
  'Float', 'F16', 'F32', 'F64', 'F128', 'BF16',
  'Bool', 'Char', 'String', 'Ptr', 'Void', 'Self', 'Fn',
]);

const CALL_IGNORED = new Set([
  ...PRISMIO_KEYWORDS,
  ...BUILTIN_PRISMIO_TYPES,
]);

type ScopeKind = 'struct' | 'enum' | 'trait' | 'impl' | 'function' | 'method' | 'other';

interface ScopeFrame {
  kind: ScopeKind;
  nodeId?: string;
  ownerName?: string;
  braceDepth: number;
}

/**
 * Replace comments, string literals, and char literals with spaces while
 * preserving newlines and byte/char offsets so line/column numbers stay exact.
 */
function maskSource(source: string): string {
  const out: string[] = [];
  const len = source.length;
  let i = 0;

  while (i < len) {
    const ch = source.charAt(i);
    const next = i + 1 < len ? source.charAt(i + 1) : '';

    // Line comment
    if (ch === '/' && next === '/') {
      while (i < len && source.charAt(i) !== '\n') {
        out.push(' ');
        i++;
      }
      continue;
    }

    // Block comment (supports nesting)
    if (ch === '/' && next === '*') {
      let depth = 1;
      out.push(' ', ' ');
      i += 2;
      while (i < len && depth > 0) {
        if (source.charAt(i) === '/' && source.charAt(i + 1) === '*') {
          depth++;
          out.push(' ', ' ');
          i += 2;
        } else if (source.charAt(i) === '*' && source.charAt(i + 1) === '/') {
          depth--;
          out.push(' ', ' ');
          i += 2;
        } else {
          out.push(source.charAt(i) === '\n' ? '\n' : ' ');
          i++;
        }
      }
      continue;
    }

    // String literal (keeps ${...} interpolation expressions unmasked so calls inside are captured)
    if (ch === '"') {
      out.push(' ');
      i++;
      let interpDepth = 0;
      while (i < len) {
        const c = source.charAt(i);
        if (interpDepth === 0) {
          if (c === '\\' && i + 1 < len) {
            out.push(' ', source.charAt(i + 1) === '\n' ? '\n' : ' ');
            i += 2;
            continue;
          }
          if (c === '$' && i + 1 < len && source.charAt(i + 1) === '{') {
            out.push(' ', ' ');
            i += 2;
            interpDepth = 1;
            continue;
          }
          if (c === '"') {
            out.push(' ');
            i++;
            break;
          }
          out.push(c === '\n' ? '\n' : ' ');
          i++;
        } else {
          if (c === '{') {
            interpDepth++;
            out.push(c);
            i++;
          } else if (c === '}') {
            interpDepth--;
            out.push(interpDepth === 0 ? ' ' : c);
            i++;
          } else {
            out.push(c);
            i++;
          }
        }
      }
      continue;
    }

    // Char literal
    if (ch === "'") {
      out.push(' ');
      i++;
      while (i < len) {
        const c = source.charAt(i);
        if (c === '\\' && i + 1 < len) {
          out.push(' ', source.charAt(i + 1) === '\n' ? '\n' : ' ');
          i += 2;
          continue;
        }
        if (c === "'") {
          out.push(' ');
          i++;
          break;
        }
        if (c === '\n') {
          out.push('\n');
          i++;
          break;
        }
        out.push(' ');
        i++;
      }
      continue;
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

function findMatchingBraceLine(maskedLines: string[], startLineIdx: number): number {
  let depth = 0;
  let sawOpen = false;
  for (let i = startLineIdx; i < maskedLines.length; i++) {
    const line = maskedLines[i] ?? '';
    for (let j = 0; j < line.length; j++) {
      const c = line.charAt(j);
      if (c === '{') {
        depth++;
        sawOpen = true;
      } else if (c === '}') {
        depth--;
        if (sawOpen && depth <= 0) {
          return i + 1;
        }
      }
    }
  }
  return startLineIdx + 1;
}

function collectDocstring(rawLines: string[], declLineIdx: number): string | undefined {
  const comments: string[] = [];
  for (let i = declLineIdx - 1; i >= 0; i--) {
    const trimmed = (rawLines[i] ?? '').trim();
    if (trimmed.startsWith('//')) {
      comments.unshift(trimmed.slice(2).trim());
    } else if (trimmed === '' && comments.length > 0) {
      break;
    } else {
      break;
    }
  }
  const joined = comments.join('\n').trim();
  return joined.length > 0 ? joined : undefined;
}

function parseVisibility(prefix: string): 'public' | 'private' | 'internal' | undefined {
  const m = prefix.match(/\b(public|private|internal)\b/);
  if (!m) return undefined;
  return m[1] as 'public' | 'private' | 'internal';
}

function stripTypeParams(name: string): string {
  const lt = name.indexOf('<');
  return lt >= 0 ? name.slice(0, lt).trim() : name.trim();
}

export class PrismioExtractor {
  private filePath: string;
  private source: string;
  private nodes: Node[] = [];
  private edges: Edge[] = [];
  private unresolvedReferences: UnresolvedReference[] = [];
  private errors: ExtractionError[] = [];
  private seenRefs = new Set<string>();
  private seenNodeIds = new Set<string>();

  constructor(filePath: string, source: string) {
    this.filePath = filePath;
    this.source = source;
  }

  extract(): ExtractionResult {
    const startTime = Date.now();
    try {
      this.parse();
    } catch (error) {
      this.errors.push({
        message: `Prismio extraction error: ${error instanceof Error ? error.message : String(error)}`,
        severity: 'error',
        code: 'parse_error',
      });
    }
    return {
      nodes: this.nodes,
      edges: this.edges,
      unresolvedReferences: this.unresolvedReferences,
      errors: this.errors,
      durationMs: Date.now() - startTime,
    };
  }

  private addNode(node: Node): Node {
    let id = node.id;
    let suffix = 1;
    while (this.seenNodeIds.has(id)) {
      id = `${node.id}_${suffix++}`;
    }
    this.seenNodeIds.add(id);
    const stored = id === node.id ? node : { ...node, id };
    this.nodes.push(stored);
    return stored;
  }

  private addContains(parentId: string, childId: string, line: number): void {
    this.edges.push({
      source: parentId,
      target: childId,
      kind: 'contains',
      line,
      provenance: 'tree-sitter',
    });
  }

  private addRef(
    fromNodeId: string,
    referenceName: string,
    referenceKind: UnresolvedReference['referenceKind'],
    line: number,
    column: number
  ): void {
    const key = `${fromNodeId}|${referenceKind}|${referenceName}`;
    if (this.seenRefs.has(key)) return;
    this.seenRefs.add(key);
    this.unresolvedReferences.push({
      fromNodeId,
      referenceName,
      referenceKind,
      line,
      column,
      filePath: this.filePath,
      language: 'prismio',
    });
  }

  private parse(): void {
    const rawLines = this.source.split('\n');
    const masked = maskSource(this.source);
    const maskedLines = masked.split('\n');
    const now = Date.now();

    const fileNode = this.addNode({
      id: generateNodeId(this.filePath, 'file', path.basename(this.filePath), 1),
      kind: 'file',
      name: path.basename(this.filePath),
      qualifiedName: this.filePath,
      filePath: this.filePath,
      language: 'prismio',
      startLine: 1,
      endLine: rawLines.length,
      startColumn: 0,
      endColumn: rawLines[rawLines.length - 1]?.length ?? 0,
      updatedAt: now,
    });

    const stack: ScopeFrame[] = [];
    let braceDepth = 0;

    const currentContainer = (): ScopeFrame | undefined => {
      for (let i = stack.length - 1; i >= 0; i--) {
        const frame = stack[i];
        if (frame && frame.kind !== 'other') return frame;
      }
      return undefined;
    };

    const currentCallable = (): ScopeFrame | undefined => {
      for (let i = stack.length - 1; i >= 0; i--) {
        const frame = stack[i];
        if (frame && (frame.kind === 'function' || frame.kind === 'method')) return frame;
      }
      return undefined;
    };

    const currentTypeScope = (): ScopeFrame | undefined => {
      for (let i = stack.length - 1; i >= 0; i--) {
        const frame = stack[i];
        if (frame && (frame.kind === 'struct' || frame.kind === 'enum' || frame.kind === 'trait' || frame.kind === 'impl')) {
          return frame;
        }
      }
      return undefined;
    };

    const popClosedScopes = (): void => {
      while (stack.length > 0) {
        const top = stack[stack.length - 1];
        if (!top || braceDepth >= top.braceDepth) break;
        stack.pop();
      }
    };

    for (let idx = 0; idx < maskedLines.length; idx++) {
      const lineNum = idx + 1;
      const maskedLine = maskedLines[idx] ?? '';
      const rawLine = rawLines[idx] ?? '';
      const trimmed = maskedLine.trim();
      const rawTrimmed = rawLine.trim();

      if (trimmed.length > 0) {
        const indent = rawLine.search(/\S/);
        const startCol = indent >= 0 ? indent : 0;

        // 1. Imports
        const importFromMatch = rawTrimmed.match(/^from\s+([A-Za-z_][A-Za-z0-9_.]*)\s+import\s+(.+)$/);
        if (importFromMatch && importFromMatch[1] && importFromMatch[2]) {
          const pkg = importFromMatch[1];
          const items = importFromMatch[2].replace(/[{}]/g, '').split(',').map((s) => s.trim()).filter(Boolean);
          for (const item of items) {
            const fullPath = `${pkg}.${item}`;
            const node = this.addNode({
              id: generateNodeId(this.filePath, 'import', fullPath, lineNum),
              kind: 'import',
              name: fullPath,
              qualifiedName: `${this.filePath}::import:${fullPath}`,
              filePath: this.filePath,
              language: 'prismio',
              startLine: lineNum,
              endLine: lineNum,
              startColumn: startCol,
              endColumn: startCol + rawTrimmed.length,
              updatedAt: now,
            });
            this.addContains(fileNode.id, node.id, lineNum);
            this.addRef(fileNode.id, fullPath, 'imports', lineNum, startCol);
          }
          continue;
        }

        const importBracedMatch = rawTrimmed.match(/^import\s+\{([^}]+)\}\s+from\s+([A-Za-z_][A-Za-z0-9_.]*)$/);
        if (importBracedMatch && importBracedMatch[1] && importBracedMatch[2]) {
          const pkg = importBracedMatch[2];
          const items = importBracedMatch[1].split(',').map((s) => s.trim()).filter(Boolean);
          for (const item of items) {
            const fullPath = `${pkg}.${item}`;
            const node = this.addNode({
              id: generateNodeId(this.filePath, 'import', fullPath, lineNum),
              kind: 'import',
              name: fullPath,
              qualifiedName: `${this.filePath}::import:${fullPath}`,
              filePath: this.filePath,
              language: 'prismio',
              startLine: lineNum,
              endLine: lineNum,
              startColumn: startCol,
              endColumn: startCol + rawTrimmed.length,
              updatedAt: now,
            });
            this.addContains(fileNode.id, node.id, lineNum);
            this.addRef(fileNode.id, fullPath, 'imports', lineNum, startCol);
          }
          continue;
        }

        const importSimpleMatch = rawTrimmed.match(/^import\s+([A-Za-z_][A-Za-z0-9_.]*)$/);
        if (importSimpleMatch && importSimpleMatch[1]) {
          const modPath = importSimpleMatch[1];
          const node = this.addNode({
            id: generateNodeId(this.filePath, 'import', modPath, lineNum),
            kind: 'import',
            name: modPath,
            qualifiedName: `${this.filePath}::import:${modPath}`,
            filePath: this.filePath,
            language: 'prismio',
            startLine: lineNum,
            endLine: lineNum,
            startColumn: startCol,
            endColumn: startCol + rawTrimmed.length,
            updatedAt: now,
          });
          this.addContains(fileNode.id, node.id, lineNum);
          this.addRef(fileNode.id, modPath, 'imports', lineNum, startCol);
          continue;
        }

        // 2. Function / method declarations
        const fnMatch = trimmed.match(
          /^((?:(?:public|private|internal|extern|async|const|inline(?:\([^)]*\))?|noinline|cold|hot|noreturn|export|naked|ghost|lemma|produce(?:\([^)]*\))?|borrow|alias|section\([^)]*\)|align\([^)]*\))\s+)*)fn\s+([A-Za-z_][A-Za-z0-9_]*)\s*(<[^>]*>)?\s*\(/
        );
        if (fnMatch && fnMatch[2]) {
          const modifiers = fnMatch[1] ?? '';
          const name = fnMatch[2];
          const visibility = parseVisibility(modifiers);
          const isExported = visibility === 'public' || /\bexport\b/.test(modifiers);
          const isAsync = /\basync\b/.test(modifiers);
          const typeScope = currentTypeScope();
          const hasOpenBrace = trimmed.includes('{');
          const isMethod = typeScope !== undefined && typeScope.kind !== 'enum';
          const kind: NodeKind = isMethod ? 'method' : 'function';
          const ownerName = isMethod ? typeScope?.ownerName : undefined;
          const qualifiedName = ownerName
            ? `${this.filePath}::${ownerName}.${name}`
            : `${this.filePath}::${name}`;
          const endLine = hasOpenBrace ? findMatchingBraceLine(maskedLines, idx) : lineNum;

          const sigEnd = rawTrimmed.indexOf('{');
          const signature = (sigEnd >= 0 ? rawTrimmed.slice(0, sigEnd) : rawTrimmed).trim();

          const retMatch = signature.match(/->\s*([A-Za-z_][A-Za-z0-9_]*)/);
          const returnType = retMatch?.[1];

          const node = this.addNode({
            id: generateNodeId(this.filePath, kind, ownerName ? `${ownerName}.${name}` : name, lineNum),
            kind,
            name,
            qualifiedName,
            filePath: this.filePath,
            language: 'prismio',
            startLine: lineNum,
            endLine,
            startColumn: startCol,
            endColumn: startCol + rawTrimmed.length,
            docstring: collectDocstring(rawLines, idx),
            signature,
            visibility,
            isExported,
            isAsync: isAsync || undefined,
            returnType,
            updatedAt: now,
          });

          const parentId = isMethod && typeScope?.nodeId ? typeScope.nodeId : fileNode.id;
          this.addContains(parentId, node.id, lineNum);

          if (returnType && !BUILTIN_PRISMIO_TYPES.has(returnType)) {
            this.addRef(node.id, returnType, 'references', lineNum, startCol);
          }

          if (hasOpenBrace) {
            const opens = (maskedLine.match(/\{/g) || []).length;
            const closes = (maskedLine.match(/\}/g) || []).length;
            const delta = opens - closes;
            if (delta > 0) {
              stack.push({ kind, nodeId: node.id, ownerName: name, braceDepth: braceDepth + 1 });
            }
            braceDepth += delta;
            popClosedScopes();
          }
          continue;
        }

        // 3. Struct declaration
        const structMatch = trimmed.match(
          /^((?:(?:public|private|internal|repr\([^)]*\)|packed)\s+)*)struct\s+([A-Za-z_][A-Za-z0-9_]*)\s*(<[^>]*>)?/
        );
        if (structMatch && structMatch[2] && braceDepth === 0) {
          const modifiers = structMatch[1] ?? '';
          const name = structMatch[2];
          const visibility = parseVisibility(modifiers);
          const hasOpenBrace = trimmed.includes('{');
          const endLine = hasOpenBrace ? findMatchingBraceLine(maskedLines, idx) : lineNum;
          const node = this.addNode({
            id: generateNodeId(this.filePath, 'struct', name, lineNum),
            kind: 'struct',
            name,
            qualifiedName: `${this.filePath}::${name}`,
            filePath: this.filePath,
            language: 'prismio',
            startLine: lineNum,
            endLine,
            startColumn: startCol,
            endColumn: startCol + rawTrimmed.length,
            docstring: collectDocstring(rawLines, idx),
            visibility,
            isExported: visibility === 'public',
            updatedAt: now,
          });
          this.addContains(fileNode.id, node.id, lineNum);

          const opens = (maskedLine.match(/\{/g) || []).length;
          const closes = (maskedLine.match(/\}/g) || []).length;
          const delta = opens - closes;
          if (delta > 0) {
            stack.push({ kind: 'struct', nodeId: node.id, ownerName: name, braceDepth: braceDepth + 1 });
          }
          braceDepth += delta;
          continue;
        }

        // 4. Enum declaration
        const enumMatch = trimmed.match(
          /^((?:(?:public|private|internal|repr\([^)]*\))\s+)*)enum\s+([A-Za-z_][A-Za-z0-9_]*)\s*(<[^>]*>)?/
        );
        if (enumMatch && enumMatch[2] && braceDepth === 0) {
          const modifiers = enumMatch[1] ?? '';
          const name = enumMatch[2];
          const visibility = parseVisibility(modifiers);
          const hasOpenBrace = trimmed.includes('{');
          const endLine = hasOpenBrace ? findMatchingBraceLine(maskedLines, idx) : lineNum;
          const node = this.addNode({
            id: generateNodeId(this.filePath, 'enum', name, lineNum),
            kind: 'enum',
            name,
            qualifiedName: `${this.filePath}::${name}`,
            filePath: this.filePath,
            language: 'prismio',
            startLine: lineNum,
            endLine,
            startColumn: startCol,
            endColumn: startCol + rawTrimmed.length,
            docstring: collectDocstring(rawLines, idx),
            visibility,
            isExported: visibility === 'public',
            updatedAt: now,
          });
          this.addContains(fileNode.id, node.id, lineNum);

          const opens = (maskedLine.match(/\{/g) || []).length;
          const closes = (maskedLine.match(/\}/g) || []).length;
          const delta = opens - closes;
          if (delta > 0) {
            stack.push({ kind: 'enum', nodeId: node.id, ownerName: name, braceDepth: braceDepth + 1 });
          }
          braceDepth += delta;
          continue;
        }

        // 5. Trait declaration
        const traitMatch = trimmed.match(
          /^((?:(?:public|private|internal)\s+)*)trait\s+([A-Za-z_][A-Za-z0-9_]*)\s*(<[^>]*>)?/
        );
        if (traitMatch && traitMatch[2] && braceDepth === 0) {
          const modifiers = traitMatch[1] ?? '';
          const name = traitMatch[2];
          const visibility = parseVisibility(modifiers);
          const hasOpenBrace = trimmed.includes('{');
          const endLine = hasOpenBrace ? findMatchingBraceLine(maskedLines, idx) : lineNum;
          const node = this.addNode({
            id: generateNodeId(this.filePath, 'trait', name, lineNum),
            kind: 'trait',
            name,
            qualifiedName: `${this.filePath}::${name}`,
            filePath: this.filePath,
            language: 'prismio',
            startLine: lineNum,
            endLine,
            startColumn: startCol,
            endColumn: startCol + rawTrimmed.length,
            docstring: collectDocstring(rawLines, idx),
            visibility,
            isExported: visibility === 'public',
            updatedAt: now,
          });
          this.addContains(fileNode.id, node.id, lineNum);

          const opens = (maskedLine.match(/\{/g) || []).length;
          const closes = (maskedLine.match(/\}/g) || []).length;
          const delta = opens - closes;
          if (delta > 0) {
            stack.push({ kind: 'trait', nodeId: node.id, ownerName: name, braceDepth: braceDepth + 1 });
          }
          braceDepth += delta;
          continue;
        }

        // 6. Impl block: `impl Trait for Target` or `impl Target`
        const implMatch = trimmed.match(
          /^impl(?:\s*<[^>]*>)?\s+([A-Za-z_][A-Za-z0-9_<>]*)(?:\s+for\s+([A-Za-z_][A-Za-z0-9_<>]*))?/
        );
        if (implMatch && implMatch[1] && braceDepth === 0) {
          const first = stripTypeParams(implMatch[1]);
          const second = implMatch[2] ? stripTypeParams(implMatch[2]) : undefined;
          const targetName = second ?? first;
          const traitName = second ? first : undefined;

          if (traitName) {
            this.addRef(fileNode.id, traitName, 'implements', lineNum, startCol);
          }
          this.addRef(fileNode.id, targetName, 'references', lineNum, startCol);

          const opens = (maskedLine.match(/\{/g) || []).length;
          const closes = (maskedLine.match(/\}/g) || []).length;
          const delta = opens - closes;
          if (delta > 0) {
            stack.push({ kind: 'impl', nodeId: fileNode.id, ownerName: targetName, braceDepth: braceDepth + 1 });
          }
          braceDepth += delta;
          continue;
        }

        // 7. Type alias / codeset / typelist
        const typeMatch = trimmed.match(
          /^((?:(?:public|private|internal)\s+)*)(type|codeset|typelist)\s+([A-Za-z_][A-Za-z0-9_]*)/
        );
        if (typeMatch && typeMatch[3] && (braceDepth === 0 || currentTypeScope()?.kind === 'trait' || currentTypeScope()?.kind === 'impl')) {
          const modifiers = typeMatch[1] ?? '';
          const name = typeMatch[3];
          const visibility = parseVisibility(modifiers);
          const owner = currentTypeScope();
          const qualifiedName = owner?.ownerName
            ? `${this.filePath}::${owner.ownerName}.${name}`
            : `${this.filePath}::${name}`;
          const node = this.addNode({
            id: generateNodeId(this.filePath, 'type_alias', owner?.ownerName ? `${owner.ownerName}.${name}` : name, lineNum),
            kind: 'type_alias',
            name,
            qualifiedName,
            filePath: this.filePath,
            language: 'prismio',
            startLine: lineNum,
            endLine: lineNum,
            startColumn: startCol,
            endColumn: startCol + rawTrimmed.length,
            docstring: collectDocstring(rawLines, idx),
            signature: rawTrimmed,
            visibility,
            isExported: visibility === 'public',
            updatedAt: now,
          });
          this.addContains(owner?.nodeId ?? fileNode.id, node.id, lineNum);
        }

        // 8. Property inside struct / trait / impl
        const propMatch = trimmed.match(/^((?:(?:public|private|internal)\s+)*)prop\s+([A-Za-z_][A-Za-z0-9_]*)/);
        if (propMatch && propMatch[2] && currentTypeScope()) {
          const owner = currentTypeScope()!;
          const name = propMatch[2];
          const visibility = parseVisibility(propMatch[1] ?? '');
          const node = this.addNode({
            id: generateNodeId(this.filePath, 'property', owner.ownerName ? `${owner.ownerName}.${name}` : name, lineNum),
            kind: 'property',
            name,
            qualifiedName: owner.ownerName ? `${this.filePath}::${owner.ownerName}.${name}` : `${this.filePath}::${name}`,
            filePath: this.filePath,
            language: 'prismio',
            startLine: lineNum,
            endLine: lineNum,
            startColumn: startCol,
            endColumn: startCol + rawTrimmed.length,
            docstring: collectDocstring(rawLines, idx),
            visibility,
            isExported: visibility === 'public',
            updatedAt: now,
          });
          this.addContains(owner.nodeId ?? fileNode.id, node.id, lineNum);
        }

        // 9. Top-level let / const (both `let const X = ...` and bare `const X = ...`)
        const letMatch = trimmed.match(
          /^((?:(?:public|private|internal|const)\s+)*)let\s+(?:(const|mut)\s+)?([A-Za-z_][A-Za-z0-9_]*)/
        );
        const bareConstMatch = !letMatch
          ? trimmed.match(/^((?:(?:public|private|internal)\s+)*)const\s+([A-Za-z_][A-Za-z0-9_]*)\s*(?::|=)/)
          : null;
        if (bareConstMatch && bareConstMatch[2] && braceDepth === 0) {
          const modifiers = bareConstMatch[1] ?? '';
          const name = bareConstMatch[2];
          const visibility = parseVisibility(modifiers);
          const node = this.addNode({
            id: generateNodeId(this.filePath, 'constant', name, lineNum),
            kind: 'constant',
            name,
            qualifiedName: `${this.filePath}::${name}`,
            filePath: this.filePath,
            language: 'prismio',
            startLine: lineNum,
            endLine: lineNum,
            startColumn: startCol,
            endColumn: startCol + rawTrimmed.length,
            docstring: collectDocstring(rawLines, idx),
            signature: rawTrimmed,
            visibility,
            isExported: visibility === 'public',
            updatedAt: now,
          });
          this.addContains(fileNode.id, node.id, lineNum);
        } else if (letMatch && letMatch[3] && braceDepth === 0) {
          const modifiers = letMatch[1] ?? '';
          const mutKind = letMatch[2] ?? '';
          const name = letMatch[3];
          const visibility = parseVisibility(modifiers);
          const isConst = /\bconst\b/.test(modifiers) || mutKind === 'const';
          const kind: NodeKind = isConst ? 'constant' : 'variable';
          const node = this.addNode({
            id: generateNodeId(this.filePath, kind, name, lineNum),
            kind,
            name,
            qualifiedName: `${this.filePath}::${name}`,
            filePath: this.filePath,
            language: 'prismio',
            startLine: lineNum,
            endLine: lineNum,
            startColumn: startCol,
            endColumn: startCol + rawTrimmed.length,
            docstring: collectDocstring(rawLines, idx),
            visibility,
            isExported: visibility === 'public',
            updatedAt: now,
          });
          this.addContains(fileNode.id, node.id, lineNum);
        }

        // 10. Struct fields and enum variants (at exact depth of their owner)
        const activeContainer = currentContainer();
        if (activeContainer && activeContainer.braceDepth === braceDepth && activeContainer.nodeId) {
          if (activeContainer.kind === 'struct') {
            const fieldMatch = trimmed.match(
              /^(?:(?:public|private|internal|borrow|mut)\s+)*([A-Za-z_][A-Za-z0-9_]*)\s*:\s*([A-Za-z_][A-Za-z0-9_]*)/
            );
            if (fieldMatch && fieldMatch[1] && fieldMatch[2] && !PRISMIO_KEYWORDS.has(fieldMatch[1])) {
              const fieldName = fieldMatch[1];
              const fieldType = fieldMatch[2];
              const node = this.addNode({
                id: generateNodeId(this.filePath, 'field', `${activeContainer.ownerName}.${fieldName}`, lineNum),
                kind: 'field',
                name: fieldName,
                qualifiedName: `${this.filePath}::${activeContainer.ownerName}.${fieldName}`,
                filePath: this.filePath,
                language: 'prismio',
                startLine: lineNum,
                endLine: lineNum,
                startColumn: startCol,
                endColumn: startCol + rawTrimmed.length,
                visibility: parseVisibility(trimmed),
                updatedAt: now,
              });
              this.addContains(activeContainer.nodeId, node.id, lineNum);
              if (!BUILTIN_PRISMIO_TYPES.has(fieldType)) {
                this.addRef(node.id, fieldType, 'references', lineNum, startCol);
              }
            }
          } else if (activeContainer.kind === 'enum') {
            const variantMatch = trimmed.match(/^([A-Za-z_][A-Za-z0-9_]*)\s*(?:,|\(|$)/);
            if (variantMatch && variantMatch[1] && !PRISMIO_KEYWORDS.has(variantMatch[1])) {
              const variantName = variantMatch[1];
              const node = this.addNode({
                id: generateNodeId(this.filePath, 'enum_member', `${activeContainer.ownerName}.${variantName}`, lineNum),
                kind: 'enum_member',
                name: variantName,
                qualifiedName: `${this.filePath}::${activeContainer.ownerName}.${variantName}`,
                filePath: this.filePath,
                language: 'prismio',
                startLine: lineNum,
                endLine: lineNum,
                startColumn: startCol,
                endColumn: startCol + rawTrimmed.length,
                updatedAt: now,
              });
              this.addContains(activeContainer.nodeId, node.id, lineNum);
            }
          }
        }

        // 11. Call references inside function/method bodies
        const callable = currentCallable();
        if (callable?.nodeId) {
          const callRe = /\b([A-Za-z_][A-Za-z0-9_]*)\s*\(/g;
          let cm: RegExpExecArray | null;
          while ((cm = callRe.exec(maskedLine)) !== null) {
            const callee = cm[1];
            if (callee && !CALL_IGNORED.has(callee)) {
              this.addRef(callable.nodeId, callee, 'calls', lineNum, cm.index);
            }
          }
        }
      }

      // Update brace depth and pop closed scopes
      const opens = (maskedLine.match(/\{/g) || []).length;
      const closes = (maskedLine.match(/\}/g) || []).length;
      braceDepth = Math.max(0, braceDepth + opens - closes);
      popClosedScopes();
    }
  }
}
