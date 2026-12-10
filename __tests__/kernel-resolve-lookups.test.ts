/**
 * The lookup leaves of resolution in the native kernel (codegraph-kernel/src/resolve/:
 * nodes_around.rs, synth_utils.rs, import_lookup.rs, object_members.rs, js_builtins.rs)
 * against their TypeScript references, which are the definition of correct:
 * the same answers, in the same order, the very list where the reference
 * returns the very list, at the reference's cost.
 *
 * Each answer is compared as text: `L` for the very list a lookup was asked
 * of, else the places of the nodes (imports) it returned, in order, so both
 * identity and order are compared. A node list crosses as the route writes it
 * (`writeNodes`). The long proof is `scripts/resolve-lookups-proof.mjs`
 * (random, real projects, growth); a bounded run of it is here too.
 * See docs/design/kernel-resolution.md, "The lookup leaves".
 */
import { describe, it, expect } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import { spawnSync } from 'child_process';
import { getKernel } from '../src/extraction/kernel/loader';
import { writeNodes } from '../src/resolution/kernel-route';
import { nodesAroundLineIn, nodesNamedIn, nodesUnder, nodesNamedLower } from '../src/resolution/nodes-around';
import { enclosingFn, enclosingValue, firstIndexOfEach, lineAt, linesOf, makeLineAt } from '../src/resolution/synth-utils';
import { importsBoundTo, importsFrom, importsReadBy, pythonMemberImports } from '../src/resolution/import-lookup';
import { isObjectDataMember } from '../src/resolution/object-members';
import * as builtins from '../src/resolution/js-builtins';
import type { ImportMapping, ResolutionContext } from '../src/resolution/types';
import type { Node } from '../src/types';
// @ts-expect-error: a JavaScript module without declarations.
import { renderJsBuiltins, OUT as BUILTINS_RS } from '../scripts/gen-js-builtins.mjs';

const REPO = path.resolve(__dirname, '..');
const KERNEL_PATH = path.join(REPO, 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node');
const kernelBuilt = fs.existsSync(KERNEL_PATH) || process.env.CODEGRAPH_KERNEL_EXPECT === '1';
const DIST = path.join(REPO, 'dist');

const k = () => getKernel()!;
const lookup = (name: string, data: Buffer, arg: string): string => k().debugResolveLookup!(name, data, arg);

/** A small repeatable generator, so a failure names inputs that can be run again. */
function random(seed: number): () => number {
  let state = seed >>> 0;
  return () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return state / 0x100000000;
  };
}

/** A number as the kernel reads it back (`String` loses -0). */
const num = (x: number): string => (Object.is(x, -0) ? '-0' : String(x));

function node(i: number, startLine: number, endLine: number, kind = 'function', name = `n${i}`, qualifiedName = name, language = 'typescript'): Node {
  return { id: `n${i}`, kind, name, qualifiedName, filePath: 'f.ts', language, startLine, endLine, startColumn: 0, endColumn: 0, updatedAt: 0 } as Node;
}

let handle = 900_000;
const LINE_STEPS = new Set(['nodesAroundLineIn', 'enclosingFn', 'enclosingValue']);

/** The reference's answers to `queries` on `nodes`, and the kernel's, as text. */
function bothOnNodes(nodes: Node[], queries: Array<[string, unknown]>): { reference: string[]; port: string[] } {
  const place = new Map(nodes.map((n, i) => [n, i]));
  const ctx = { getNodesInFile: () => nodes } as unknown as ResolutionContext;
  const picked = (r: readonly Node[]): string => (r === nodes ? 'L' : r.map((n) => place.get(n)).join(','));
  const at = (n: Node | null): string => (n === null ? 'null' : String(place.get(n)));
  const reference = queries.map(([step, q]) => {
    switch (step) {
      case 'nodesAroundLineIn': return picked(nodesAroundLineIn(nodes, q as number));
      case 'nodesNamedIn': return picked(nodesNamedIn(nodes, q as string | null));
      case 'nodesUnder': return picked(nodesUnder(ctx, 'f', q as string));
      case 'nodesNamedLower': return picked(nodesNamedLower(ctx, 'f', q as string));
      case 'enclosingFn': return at(enclosingFn(nodes, q as number));
      case 'enclosingValue': return at(enclosingValue(nodes, q as number));
      case 'isObjectDataMember': return nodes.map((n, i) => (isObjectDataMember(n) ? i : -1)).filter((i) => i >= 0).join(',');
    }
    throw new Error(step);
  });
  const arg = queries.map(([step, q]) => `${step}\t${LINE_STEPS.has(step) ? num(q as number) : step === 'isObjectDataMember' ? '' : JSON.stringify(q)}`).join('\n');
  const port = queries.length ? lookup('nodeSteps', writeNodes(nodes, ++handle), arg).split('\n') : [];
  return { reference, port };
}

function expectSameOnNodes(nodes: Node[], queries: Array<[string, unknown]>): void {
  const { reference, port } = bothOnNodes(nodes, queries);
  for (let i = 0; i < queries.length; i++) expect(port[i], `${queries[i]![0]} ${String(queries[i]![1])} on ${nodes.length} nodes`).toBe(reference[i]);
}

/** A file's nodes as a parser leaves them (the shape of large-file-lookups.test.ts). */
function fileNodes(count: number, seed: number): Node[] {
  const next = random(seed);
  const nodes: Node[] = [node(0, 1, count * 4 + 10, 'file')];
  let line = 2;
  while (nodes.length < count) {
    const span = Math.floor(next() * 400);
    nodes.push(node(nodes.length, line, line + span, 'class'));
    let inner = line + 1;
    while (inner < line + span && nodes.length < count) {
      const length = Math.floor(next() * 6);
      nodes.push(node(nodes.length, inner, Math.min(line + span, inner + length), next() < 0.5 ? 'method' : 'function'));
      if (next() < 0.2) nodes.push(node(nodes.length, inner, inner, next() < 0.5 ? 'variable' : 'constant'));
      inner += next() < 0.3 ? length : length + 1 + Math.floor(next() * 3);
    }
    line += span + (next() < 0.5 ? 0 : 1 + Math.floor(next() * 80));
  }
  return nodes;
}

const lineQueries = (lines: number[]): Array<[string, unknown]> => lines.flatMap((l) => [['nodesAroundLineIn', l], ['enclosingFn', l], ['enclosingValue', l]] as Array<[string, unknown]>);

describe.skipIf(!kernelBuilt)('the lookup leaves of resolution in the native kernel', () => {
  describe('nodes-around: the nodes of a file that hold a line', () => {
    for (const count of [10, 63, 64, 500, 5000]) {
      it(`answers as the reference does, in the file's order (${count} nodes)`, () => {
        const nodes = fileNodes(count, count);
        const last = nodes[0]!.endLine;
        const next = random(count + 1);
        const lines = [0, 1, 2, 63, 64, 65, 127, 128, last - 1, last, last + 1, last + 500, -1, -0, NaN, Infinity, -Infinity, 0.5, 63.5, 64.25, 1e300,
          ...Array.from({ length: 300 }, () => Math.floor(next() * (last + 20)))];
        expectSameOnNodes(nodes, lineQueries(lines));
      });
    }

    it('gives every node when one has no lines to go by (it ends before it starts), or the line is none', () => {
      const nodes = fileNodes(200, 5);
      const withOdd = [...nodes.slice(0, 100), node(900, 40, 12), ...nodes.slice(100)];
      expectSameOnNodes(withOdd, lineQueries([45, 0, 64, 300]));
      expect(bothOnNodes(withOdd, [['nodesAroundLineIn', 45]]).port).toEqual(['L']);
      expect(bothOnNodes(nodes, [['nodesAroundLineIn', -1], ['nodesAroundLineIn', NaN]]).port).toEqual(['L', 'L']);
    });

    it('refuses a list it cannot hold exactly, never answers it', () => {
      const nodes = fileNodes(100, 9);
      for (const odd of [node(901, NaN, 50), node(902, 30, undefined as unknown as number), node(903, -2, 4), node(904, 3, 7.5), node(905, 1, 2, 'function', 'a\ud800')]) {
        const list = [...nodes.slice(0, 50), odd, ...nodes.slice(50)];
        expect(() => lookup('nodeSteps', writeNodes(list, ++handle), 'nodesAroundLineIn\t45')).toThrow(/cannot read exactly/);
      }
    });

    it('answers lines past a billion, and at four billion, from blocks far apart', () => {
      const nodes = [...fileNodes(80, 3), node(500, 4_294_967_000, 4_294_967_294), node(501, 2 ** 31 - 3, 2 ** 31 + 70)];
      expectSameOnNodes(nodes, lineQueries([4_294_967_000, 4_294_967_294, 4_294_967_295, 2 ** 31, 2 ** 31 + 64, 2 ** 31 - 64, 3, 2 ** 32, 1e12]));
    });
  });

  describe('nodes-around: the nodes of a file by name, by owner, by name in any case', () => {
    function named(count: number, seed: number): Node[] {
      const next = random(seed);
      const names = ['index', 'Index', 'INDEX', 'show', 'x1', 'x10', 'constructor', '__proto__', 'toString', '', 'ΣΑΣ', 'σας', 'İ', 'ß'];
      const owners = ['App', 'App::Users', 'App::Users::Admin', 'Other', 'app', 'App::User', 'a:', ''];
      return Array.from({ length: count }, (_, i) => {
        const name = next() < 0.6 ? names[Math.floor(next() * names.length)]! : `x${i}`;
        const owner = owners[Math.floor(next() * owners.length)]!;
        const sep = next() < 0.1 ? ':::' : '::';
        return node(i, i + 1, i + 1, next() < 0.5 ? 'method' : 'class', name, owner ? `${owner}${sep}${name}` : name);
      });
    }
    const asked = ['index', 'Index', 'show', 'x1', 'x10', 'x3', 'x30', 'constructor', '__proto__', 'toString', 'hasOwnProperty', '', 'nothing', 'ΣΑΣ', 'σας', 'σασ', 'i̇', 'ß', 'ss'];

    for (const count of [0, 10, 63, 64, 500, 5000]) {
      it(`answers as the reference does (${count} nodes)`, () => {
        const nodes = named(count, count + 2);
        const q: Array<[string, unknown]> = [['nodesNamedIn', null]];
        for (const name of asked) q.push(['nodesNamedIn', name], ['nodesNamedLower', name], ['nodesNamedLower', name.toLowerCase()]);
        for (const owner of ['App', 'App::Users', 'App::Users::Admin', 'App::User', 'Other', 'app', 'App::', '', 'Nothing', 'a', 'a:', 'App:']) q.push(['nodesUnder', owner]);
        q.push(['isObjectDataMember', null]);
        expectSameOnNodes(nodes, q);
      });
    }

    it('folds a name outside ASCII with the Unicode version\'s tables, and refuses one it holds none for', () => {
      // U+A7CE lowercases to U+A7CF under Unicode 17.0, and to itself under 16.0. The version is asked
      // for explicitly (`nodesNamedLower@<version>`): the process's own version is never changed.
      for (const count of [10, 100]) {
        const nodes = [...named(count, 3), node(count, 1, 1, 'method', '\ua7ce', 'q::\ua7ce')];
        const ask = (version: string, q: string): string => lookup('nodeSteps', writeNodes(nodes, ++handle), `nodesNamedLower@${version}\t${JSON.stringify(q)}`);
        expect(ask('17.0', '\ua7cf'), `${count}`).toBe(String(count));
        expect(ask('16.0', '\ua7cf'), `${count}`).toBe('');
        expect(ask('16.0', '\ua7ce'), `${count}`).toBe(String(count));
        // A version the kernel holds no table for: not exact, whatever the name asked.
        expect(ask('15.1', 'index'), `${count}`).toBe('!');
        expect(ask('15.1', '\ua7cf'), `${count}`).toBe('!');
        // A list all in ASCII needs no table.
        const ascii = named(count, 4).filter((n) => /^[\x00-\x7f]*$/.test(n.name));
        expect(lookup('nodeSteps', writeNodes(ascii, ++handle), 'nodesNamedLower@15.1\t"index"')).not.toBe('!');
      }
      // The running Node's own version is held: the route answers with it.
      expect(bothOnNodes(named(300, 5), [['nodesNamedLower', 'σας']]).port[0]).not.toBe('!');
    });

    it('answers the very list below sixty-four nodes, or for no name', () => {
      expect(bothOnNodes(named(63, 1), [['nodesNamedIn', 'index']]).port).toEqual(['L']);
      expect(bothOnNodes(named(300, 1), [['nodesNamedIn', null]]).port).toEqual(['L']);
      expect(bothOnNodes(named(300, 1), [['nodesNamedIn', 'index']]).port[0]).not.toBe('L');
    });

    it('builds each index once for a list, whatever it is asked and in what order, and frees it with the list', () => {
      const nodes = fileNodes(3000, 4);
      const queries: string[] = [];
      for (let i = 0; i < 50; i++) {
        queries.push(`nodesAroundLineIn\t${i * 37}`, `nodesNamedIn\t"n${i}"`, `nodesUnder\t"n${i}"`, `nodesNamedLower\t"n${i}"`, `enclosingFn\t${i * 11}`, `enclosingValue\t${i * 13}`);
      }
      const before = Number(lookup('indexBytes', Buffer.alloc(0), ''));
      const [builds, bytes] = lookup('nodeIndexBuilds', writeNodes(nodes, ++handle), queries.join('\n')).split(' ').map(Number);
      expect(builds).toBe(4);
      expect(bytes).toBeGreaterThan(3000 * 4);
      expect(Number(lookup('indexBytes', Buffer.alloc(0), ''))).toBe(before);
      const [fewBuilds, fewBytes] = lookup('nodeIndexBuilds', writeNodes(fileNodes(40, 4), ++handle), queries.join('\n')).split(' ').map(Number);
      expect([fewBuilds, fewBytes]).toEqual([0, 0]);
    });
  });

  describe('synth-utils: the function and the value a line is in', () => {
    for (const [count, lines] of [[5, 40], [63, 200], [64, 200], [900, 1], [900, 3], [4000, 5000]] as const) {
      it(`is the reference's, asked once or again (${count} nodes on ${lines} lines)`, () => {
        const next = random(count + lines);
        const kinds = ['function', 'method', 'constant', 'variable', 'class', 'component'];
        const nodes = Array.from({ length: count }, (_, i) => {
          const start = 1 + Math.floor(next() * lines);
          return node(i, start, start + Math.floor(next() * 12), kinds[i % kinds.length]);
        });
        const asks: number[] = [];
        for (let ask = 0; ask < 400; ask++) asks.push(ask % 2 ? 1 + Math.floor(next() * (lines + 14)) : 1 + (ask % 7));
        expectSameOnNodes(nodes, asks.flatMap((l) => [['enclosingFn', l], ['enclosingValue', l]] as Array<[string, unknown]>));
      });
    }
  });

  describe('synth-utils: the line of an offset, a text\'s lines, where names first occur', () => {
    function textInput(text: string, names?: string[]): Buffer {
      const parts: Buffer[] = [];
      const u32 = (n: number): void => {
        const b = Buffer.alloc(4);
        b.writeUInt32LE(n);
        parts.push(b);
      };
      const units = (s: string): void => {
        const b = Buffer.alloc(s.length * 2);
        for (let i = 0; i < s.length; i++) b.writeUInt16LE(s.charCodeAt(i), i * 2);
        parts.push(b);
      };
      u32(text.length);
      units(text);
      if (names) {
        u32(names.length);
        for (const n of names) {
          u32(n.length);
          units(n);
        }
      }
      return Buffer.concat(parts);
    }
    const portLineAt = (text: string, idx: number[]): string[] => lookup('lineAt', textInput(text), idx.map(num).join(',')).split(',');

    it('is lineAt\'s answer at every kind of index, in a short text and a long one', () => {
      const next = random(7);
      for (const lines of [0, 1, 3, 40, 400, 4000]) {
        // CRLF line ends, a lone CR inside a line, U+2028: only \n ends a line for either engine.
        const text = Array.from({ length: lines }, (_, i) => 'x'.repeat(Math.floor(next() * 12)) + (i % 5 === 0 ? 'a\rb' : '') + (i % 7 === 0 ? '\r' : '') + (i % 11 === 0 ? '\u2028' : '')).join('\n');
        const idx = [0, 1, -0, text.length - 1, text.length, text.length + 5, -1, -40, -text.length - 3, NaN, Infinity, -Infinity, 0.5, 2.25, 1e21, -1e21,
          ...Array.from({ length: 80 }, () => Math.floor(next() * (text.length + 1))), ...Array.from({ length: 40 }, () => next() * text.length)];
        // Every newline, the index past it, and halfway past it (where the two paths of lineAt differ).
        for (let i = text.indexOf('\n'); i >= 0 && i < 4000; i = text.indexOf('\n', i + 1)) idx.push(i, i + 1, i + 0.5, i - 0.5);
        expect(portLineAt(text, idx), `${lines} lines`).toEqual(idx.map((x) => String(lineAt(text, x))));
      }
    });

    it('keeps the long path\'s reading of a fraction just past a newline', () => {
      const text = `${'a'.repeat(3000)}\n${'b'.repeat(10)}`;
      expect(lineAt(text, 3000.5)).toBe(2);
      expect(text.slice(0, 3000.5).split('\n').length).toBe(1);
      expect(portLineAt(text, [3000.5, 3000, 3001])).toEqual(['2', '1', '2']);
      expect(portLineAt('aaaa\nbbbb', [4.5])).toEqual(['1']);
    });

    it('is makeLineAt\'s answer from any base line', () => {
      const text = Array.from({ length: 300 }, (_, i) => `line ${i}`).join('\n');
      for (const base of [1, 0, -5, 2.5, NaN]) {
        const idx = [0, 5, 6, 7, -1, NaN, 2000.5, text.length, text.length + 9];
        const at = makeLineAt(text, base);
        expect(lookup('makeLineAt', textInput(text), `${num(base)};${idx.map(num).join(',')}`).split(','), `base ${base}`).toEqual(idx.map((x) => String(at(x))));
      }
    });

    it('is linesOf\'s split, kept for a long text and made afresh for a short one', () => {
      for (const text of ['', '\n', 'a', 'a\r\nb\u2028c\rd\n\n', '\ud800\n\udc00', `${'x\n'.repeat(1500)}y`]) {
        expect(lookup('linesOf', textInput(text), '')).toBe(JSON.stringify(linesOf(text)));
        expect(lookup('linesOf', textInput(text), 'twice')).toBe(linesOf(text) === linesOf(text) ? 'kept' : 'split');
      }
    });

    it('is firstIndexOfEach\'s map, in its order, for names that are starts, ends and middles of one another', () => {
      const cases: Array<[string, string[]]> = [
        ['  disabledOnPress?: boolean;\n  onPress?: () => void;\n  on: string;\n  press: Press;\n', ['on', 'onPress', 'Press', 'ress', 'nP', 'disabledOnPress', 'o', 'press', 'string', 'missing', 'OnPresses', ';\n', '']],
        ['größe: 日本語 😀 naïve größer 😀😀 end', ['größe', 'größer', 'ö', '日本', '本語', '😀', '😀😀', '\ud83d', 'end', 'nd', 'g', 'ende', ' ']],
        ['abc', ['x', '', 'b', '', 'abc', 'b']],
        ['', ['a', '']],
        ['a\r\nb\rc\u2028d\r\n', ['\r\n', '\r', '\n', 'b\rc', '\u2028', 'd\r', 'c\u2028d']],
      ];
      for (const [text, names] of cases) expect(lookup('firstIndexOfEach', textInput(text, names), '')).toBe(JSON.stringify([...firstIndexOfEach(text, names)]));
    });
  });

  describe('import-lookup: the imports of a file a name reads', () => {
    function imports(count: number, seed: number): ImportMapping[] {
      const next = random(seed);
      const names = ['a', 'b', 'a.b', 'pkg', 'pkg.mod', 'mod', '', 'x1', 'x10', 'React', '$', '.', 'a.'];
      const sources = ['pkg', 'pkg.mod', './a', './b', 'react', 'pkg.mod.deep', 'a'];
      return Array.from({ length: count }, (_, i) => {
        const local = next() < 0.5 ? names[Math.floor(next() * names.length)]! : `name${i}`;
        const source = next() < 0.5 ? sources[Math.floor(next() * sources.length)]! : `./mod${i}`;
        return { localName: local, exportedName: next() < 0.3 ? 'default' : local, source, isDefault: next() < 0.2, isNamespace: next() < 0.3 };
      });
    }
    const asked = ['a', 'b', 'a.b', 'a.b.c', 'pkg.mod.func', 'pkg.mod.deep.x', 'mod', '.hidden', '', 'x1', 'x10.y', 'name3', 'name3.field', 'name30', 'React.useState', '$.get', 'nothing', 'pkg', 'a..b', '.'];

    for (const count of [0, 5, 15, 16, 40, 400]) {
      it(`answers as the reference does, in the imports' order (${count} imports)`, () => {
        const all = imports(count, count + 1);
        const place = new Map(all.map((m, i) => [m, i]));
        const picked = (r: ImportMapping[]): string => (r === all ? 'L' : r.map((m) => place.get(m)).join(','));
        const json = Buffer.from(JSON.stringify(all));
        const one = (step: string, q: string[][]): string[] => lookup(step, json, q.map((a) => JSON.stringify(a)).join('\n')).split('\n');
        expect(one('importsBoundTo', asked.map((n) => [n]))).toEqual(asked.map((n) => picked(importsBoundTo(all, n))));
        expect(one('importsFrom', asked.map((n) => [n]))).toEqual(asked.map((n) => picked(importsFrom(all, n))));
        expect(one('importsReadBy', asked.map((n) => [n]))).toEqual(asked.map((n) => picked(importsReadBy(all, n))));
        const py = asked.map((n) => [n.includes('.') ? n.slice(0, n.lastIndexOf('.')) : n, n]);
        expect(one('pythonMemberImports', py)).toEqual(py.map(([r, n]) => picked(pythonMemberImports(all, r!, n!))));
      });
    }

    it('builds each of the two indexes once for a list', () => {
      const all = imports(400, 3);
      const q = asked.flatMap((n) => [`importsBoundTo\t${JSON.stringify([n])}`, `importsReadBy\t${JSON.stringify([n])}`, `importsFrom\t${JSON.stringify([n])}`, `pythonMemberImports\t${JSON.stringify([n, n])}`]);
      const [builds, bytes] = lookup('importIndexBuilds', Buffer.from(JSON.stringify(all)), q.join('\n')).split(' ').map(Number);
      expect(builds).toBe(2);
      expect(bytes).toBeGreaterThan(400 * 4);
    });
  });

  describe('js-builtins: the six tables', () => {
    it('the Rust file is what the generator writes from the TypeScript module', () => {
      // Compared with its line ends made `\n`: a CRLF checkout holds the same file.
      expect(fs.readFileSync(BUILTINS_RS, 'utf8').replace(/\r\n/g, '\n')).toBe(renderJsBuiltins());
    });

    it('the binary holds every table as the module\'s set holds it, in order, and answers has() as the set does', () => {
      const sets: Record<string, Set<string>> = {
        JS_BUILT_INS: builtins.JS_BUILT_INS, JS_BROWSER_HOST_GLOBALS: builtins.JS_BROWSER_HOST_GLOBALS, JS_BUILTIN_METHODS: builtins.JS_BUILTIN_METHODS,
        JS_ARRAY_METHODS: builtins.JS_ARRAY_METHODS, JS_STANDARD_GLOBALS: builtins.JS_STANDARD_GLOBALS, TS_PRIMITIVE_TYPES: builtins.TS_PRIMITIVE_TYPES,
      };
      expect(Object.keys(builtins).sort()).toEqual(Object.keys(sets).sort());
      const tables = JSON.parse(lookup('jsBuiltins', Buffer.alloc(0), ''));
      expect(Object.keys(tables)).toEqual(Object.keys(sets));
      for (const [t, set] of Object.entries(sets)) expect(tables[t], t).toEqual([...set]);
      const every = [...new Set(Object.values(sets).flatMap((s) => [...s]))];
      const probes = [...every, ...every.map((n) => n.toUpperCase()), ...every.map((n) => `${n}x`), '', 'nothing', 'hasOwnProperty', '__proto__', 'constructor'];
      for (const [t, set] of Object.entries(sets)) {
        expect(lookup('jsBuiltinHas', Buffer.alloc(0), probes.map((p) => `${t}\t${p}`).join('\n')).split('\n'), t).toEqual(probes.map((p) => String(set.has(p))));
      }
    });
  });

  describe('object-members', () => {
    it('isObjectDataMember on every node of a list', () => {
      const kinds = ['field', 'property', 'method', 'variable'];
      const langs = ['typescript', 'tsx', 'javascript', 'jsx', 'java', 'csharp', 'python'];
      const nodes = Array.from({ length: 200 }, (_, i) => node(i, i, i, kinds[i % kinds.length], `n${i}`, `n${i}`, langs[i % langs.length]));
      expect(lookup('isObjectDataMember', writeNodes(nodes, ++handle), '')).toBe(nodes.map((n, i) => (isObjectDataMember(n) ? i : -1)).filter((i) => i >= 0).join(','));
    });
  });

  describe('the cost of a lookup does not grow with the file', () => {
    it('answers 300,000 lookups in a list of 40,000 nodes as quickly as an index allows, and answers them right', () => {
      const nodes = fileNodes(40_000, 11);
      const buf = writeNodes(nodes, ++handle);
      const next = random(5);
      const last = nodes[0]!.endLine;
      const lines = Array.from({ length: 100_000 }, () => Math.floor(next() * last));
      const names = Array.from({ length: 100_000 }, () => nodes[Math.floor(next() * nodes.length)]!.name);
      // A pass over all of the list for each of them would be 40,000 nodes times 300,000 lookups.
      for (const [step, qs] of [['nodesAroundLineIn', lines.map(String)], ['enclosingFn', lines.map(String)], ['nodesNamedIn', names.map((n) => JSON.stringify(n))]] as const) {
        const t0 = Date.now();
        const [, , ran] = lookup('nodeLookupTimes', buf, [step, '3', ...qs].join('\n')).split(' ').map(Number);
        expect(Date.now() - t0, step).toBeLessThan(3000);
        expect(ran).toBe(300_000);
      }
      // And what the faster path could get wrong: the answers, on a sample of those lines and names.
      expectSameOnNodes(nodes, [...lineQueries(lines.slice(0, 1500)), ...names.slice(0, 1500).map((n) => ['nodesNamedIn', n] as [string, unknown])]);
    });

    it('answers 400,000 lines of a text of four megabytes as quickly as an index allows, and answers them right', () => {
      const text = Array.from({ length: 120_000 }, (_, i) => `  const value${i} = call(${i}); // ${'é'.repeat(i % 7)}`).join('\n');
      expect(text.length).toBeGreaterThan(4_000_000);
      const next = random(6);
      const idx = Array.from({ length: 200_000 }, () => Math.floor(next() * text.length));
      const parts = [Buffer.alloc(4)];
      parts[0]!.writeUInt32LE(text.length);
      parts.push(Buffer.from(text, 'utf16le'));
      const input = Buffer.concat(parts);
      // The idiom it replaced reads the text up to the index again for each: 200,000 times two megabytes on average.
      const t0 = Date.now();
      const [, , ran] = lookup('lineAtTimes', input, `2;${idx.join(',')}`).split(' ').map(Number);
      expect(Date.now() - t0).toBeLessThan(3000);
      expect(ran).toBe(400_000);
      const sample = idx.slice(0, 3000);
      expect(lookup('lineAt', input, sample.join(',')).split(',')).toEqual(sample.map((x) => String(lineAt(text, x))));
    });
  });

  // The long proof's own script, on a few thousand lists, texts and import lists.
  it.skipIf(!fs.existsSync(path.join(DIST, 'resolution', 'nodes-around.js')))('the proof script finds no difference on a bounded random run', () => {
    const run = spawnSync(process.execPath, [path.join(REPO, 'scripts', 'resolve-lookups-proof.mjs'), 'random', '--seed', '11', '--lists', '3000', '--imports', '3000', '--texts', '200'], {
      encoding: 'utf8',
      maxBuffer: 1 << 26,
    });
    const out = JSON.parse(run.stdout);
    expect(out.differences, JSON.stringify(out.firstDifferences)).toBe(0);
    expect(run.status).toBe(0);
    expect(out.counts.nodesAroundLineIn.queries).toBeGreaterThan(100_000);
    expect(out.counts.importsReadBy.queries).toBeGreaterThan(50_000);
    expect(out.counts.lineAt.queries).toBeGreaterThan(30_000);
    expect(out.counts['unreadable lists'].refused).toBeGreaterThan(5);
    expect(out.counts['node lists']['without a block index']).toBeGreaterThan(50);
  }, 120_000);
});
