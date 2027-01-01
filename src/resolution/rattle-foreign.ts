/**
 * Calls between Rust and Rattle. The two never share a path: each side
 * declares the other's function in an `extern` block and the linker, or the
 * Rattle compiler, binds it to the definition.
 *
 *   // Rust                                    // Rattle
 *   extern "C" {                               #[unsafe(no_mangle)]
 *       fn frame_len(data: *const u8) -> u8;   pub extern "C" fn frame_len(data: &u8) -> u8 { … }
 *   }
 *
 *   #[no_mangle]                               unsafe extern "C" {
 *   pub extern "C" fn now() -> u64 { … }           #[link_name = "now"] fn clock() -> u64;
 *                                              }
 *                                              #[rust_path = "shop::price"]
 *   pub fn total(x: u64) -> u64 { … }          extern "Rust" { fn total(x: u64) -> u64; }
 *
 * A call already resolves to the declaration its own language sees. Here it
 * gets an edge to the definition too, and so does the declaration. A symbol
 * is global to a program, and a repository can hold several programs: of
 * several definitions the one nearest the declaration counts, and if two are
 * equally near, none.
 */
import * as path from 'path';
import { isTestFile } from '../search/query-utils';
import type { QueryBuilder } from '../db/queries';
import type { Edge, Node } from '../types';
import { withoutContracts } from '../rattle/spec-text';
import { blankRustCode } from './rust-scopes';
import { rustPathTarget } from './name-matcher';
import { getCargoWorkspaceCrateMap } from './frameworks/cargo-workspace';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';

interface Foreign {
  node: Node;
  /** The linker's name of a C function, or the Rust path of an `extern "Rust"` one. */
  symbol: string;
  abi: 'Rust' | 'Rattle' | 'C';
  /** `#[link(name = "…")]`: the library that has it. */
  library?: string;
}

/** The attributes written right above `end` in `code`, as `source` has them: the code's strings are blank. */
function attributesBefore(code: string, source: string, end: number): string {
  let at = end;
  for (;;) {
    const before = code.slice(Math.max(0, at - 400), at);
    const attribute = /#!?\[[^\]]*\]\s*$/.exec(before);
    if (!attribute) return source.slice(at, end);
    at -= attribute[0].length;
  }
}
const named = (attributes: string, key: string): string | undefined =>
  new RegExp(`\\b${key}\\s*=\\s*"([^"\\n]+)"`).exec(attributes)?.[1];

/** What one file declares as defined elsewhere, and what it defines for others. */
function readForeign(file: string, text: string, ctx: ResolutionContext): { declared: Foreign[]; exported: Foreign[] } {
  const source = file.endsWith('.rt') ? withoutContracts(text) : text;
  const code = blankRustCode(source);
  const functions = new Map<string, Node>();
  for (const n of ctx.getNodesInFile(file)) if (n.kind === 'function') functions.set(`${n.startLine} ${n.name}`, n);
  let line = 1, counted = 0;
  const nodeAt = (offset: number, name: string): Node | undefined => {
    for (let i = code.indexOf('\n', counted); i >= 0 && i < offset; i = code.indexOf('\n', i + 1)) { line++; counted = i + 1; }
    return functions.get(`${line} ${name}`);
  };
  const declared: Foreign[] = [];
  const exported: Foreign[] = [];
  const item = /\bextern\s*(?:"[^"]*")?\s*(?:\{|fn\s+(?:r#)?(\w+))/g;
  for (let m = item.exec(code); m; m = item.exec(code)) {
    // "system", "win64" and the like are C's: which of them are one differs by machine.
    const abi = (/"(Rust|Rattle)\b/.exec(source.slice(m.index, item.lastIndex))?.[1] ?? 'C') as Foreign['abi'];
    if (m[1]) {
      // `pub unsafe extern "C" fn`: the attributes are above its first word.
      const words = /(?:\b(?:pub(?:\s*\([^)]*\))?|unsafe|safe|async|const|asm)\s+)*$/.exec(code.slice(Math.max(0, m.index - 80), m.index))![0];
      const attributes = attributesBefore(code, source, m.index - words.length);
      const symbol = named(attributes, 'export_name') ?? (/\bno_mangle\b/.test(attributes) ? m[1] : undefined);
      const node = symbol === undefined ? undefined : nodeAt(m.index, m[1]);
      if (node) exported.push({ node, symbol: symbol!, abi });
      continue;
    }
    const close = code.indexOf('}', item.lastIndex);
    const body = code.slice(item.lastIndex, close < 0 ? code.length : close);
    const block = attributesBefore(code, source, m.index - (/\bunsafe\s+$/.exec(code.slice(Math.max(0, m.index - 20), m.index))?.[0].length ?? 0));
    const from = named(block, 'rust_path');
    const library = named(block, 'name');
    if (abi !== 'Rust' || from !== undefined) {
      const declaration = /(?:\b(?:pub(?:\s*\([^)]*\))?|unsafe|safe)\s+)*\bfn\s+(?:r#)?(\w+)/g;
      for (let f = declaration.exec(body); f; f = declaration.exec(body)) {
        const start = item.lastIndex + f.index;
        const attributes = attributesBefore(code, source, start);
        const node = nodeAt(start, f[1]!);
        if (!node) continue;
        declared.push(abi === 'Rust'
          ? { node, symbol: `${from}::${named(attributes, 'rust_name') ?? f[1]}`, abi }
          : { node, symbol: named(attributes, 'link_name') ?? f[1]!, abi, library });
      }
    }
    item.lastIndex = close < 0 ? code.length : close;
  }
  return { declared, exported };
}

/** How many folders two files share from the root. */
function sharedFolders(a: string, b: string): number {
  const x = path.posix.dirname(a).split('/'), y = path.posix.dirname(b).split('/');
  let n = 0;
  while (n < x.length && x[n] === y[n]) n++;
  return n;
}

/** Whether a file can be of the library a block names: kernel32 and libc are no folder here. */
const isIn = (filePath: string, library: string | undefined): boolean =>
  library === undefined || filePath.replace(/\.r[st]$/, '').split('/').some((part) => part.replace(/-/g, '_') === library.replace(/-/g, '_'));

function nearest(definitions: readonly Foreign[], declaration: Foreign): Foreign | null {
  let best: Foreign | null = null, most = -1, tied = false;
  for (const definition of definitions) {
    const file = definition.node.filePath;
    if (definition.abi !== declaration.abi || !isIn(file, declaration.library)) continue;
    if (isTestFile(file) && !isTestFile(declaration.node.filePath)) continue;
    const shared = sharedFolders(file, declaration.node.filePath);
    if (shared > most) { best = definition; most = shared; tied = false; }
    else if (shared === most) tied = true;
  }
  return tied ? null : best;
}

/** The function of one of the project's Rust crates that `rust_path` and `rust_name` name. */
function rustFunction(declaration: Foreign, crates: Map<string, string>, ctx: ResolutionContext): Node | null {
  const [crate, ...rest] = declaration.symbol.split('::');
  const dir = crates.get(crate!);
  if (dir === undefined || rest.length === 0) return null;
  const root = [`${dir}/src/lib.rs`, `${dir}/src/main.rs`].map((file) => path.posix.normalize(file)).find((file) => ctx.fileExists(file));
  const caller = root === undefined ? undefined : ctx.getNodesInFile(root).find((n) => n.kind === 'file');
  if (!caller) return null;
  const target = rustPathTarget({
    fromNodeId: caller.id, referenceName: ['crate', ...rest].join('::'), referenceKind: 'calls',
    line: 1, column: 0, filePath: caller.filePath, language: 'rust',
  }, ctx);
  return target && (target.kind === 'function' || target.kind === 'method') ? target : null;
}

export async function rattleForeignEdges(queries: QueryBuilder, ctx: ResolutionContext, onYield: MaybeYield): Promise<Edge[]> {
  const declared: Foreign[] = [];
  const exports = new Map<string, Foreign[]>();
  let scanned = 0;
  for (const file of ctx.getAllFiles()) {
    if (!/\.r[st]$/.test(file)) continue;
    if ((++scanned & 63) === 0) await onYield();
    const text = ctx.scanFile ? ctx.scanFile(file) : ctx.readFile(file);
    if (!text || !/\bextern\b/.test(text)) continue;
    const found = readForeign(file, text, ctx);
    declared.push(...found.declared);
    for (const definition of found.exported) {
      const same = exports.get(definition.symbol);
      if (same) same.push(definition);
      else exports.set(definition.symbol, [definition]);
    }
  }
  const crates = declared.some((d) => d.abi === 'Rust') ? getCargoWorkspaceCrateMap(ctx) : new Map<string, string>();
  const edges: Edge[] = [];
  for (const declaration of declared) {
    const candidates = exports.get(declaration.symbol) ?? [];
    const rust = declaration.abi === 'Rust';
    const definition = rust ? null : nearest(candidates, declaration);
    const target = rust ? rustFunction(declaration, crates, ctx) : definition?.node;
    // Rust's own foreign functions are Rust's affair.
    if (!target || (target.language !== 'rattle' && declaration.node.language !== 'rattle')) continue;
    const link = (source: string, kind: Edge['kind'], line: number, column?: number): void => {
      edges.push({
        source, target: target.id, kind, line, column, provenance: 'heuristic',
        metadata: {
          synthesizedBy: 'foreign-function', symbol: declaration.symbol,
          registeredAt: `${declaration.node.filePath}:${declaration.node.startLine}`,
          confidence: rust || candidates.length === 1 ? 0.95 : 0.7,
        },
      });
    };
    link(declaration.node.id, 'references', declaration.node.startLine);
    for (const call of queries.getIncomingEdges(declaration.node.id, ['calls'])) link(call.source, 'calls', call.line ?? declaration.node.startLine, call.column);
  }
  return edges;
}
