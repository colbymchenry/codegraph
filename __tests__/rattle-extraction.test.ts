/**
 * Rattle (.rt) Extraction Tests
 *
 * Modeled on the Rust Extraction block in extraction.test.ts, kept in its own
 * file while the rattle grammar (lane A) and extractor wiring (lane B) land
 * concurrently — extraction.test.ts is ~14.6k lines and a shared edit target.
 * The coordinator may fold this block into extraction.test.ts at integration;
 * the describe names already match the add-lang skill's convention.
 *
 * Samples are valid per the IVRZ tree-sitter-rattle grammar
 * (test/corpus/*.txt, tests/fixtures/{contracts,word_frequency}.rt) and the
 * shipped engine's dialect(Rust) style. Contract clauses (requires/ensures/
 * ghost/…) are opaque: they must mint no phantom symbols or call references.
 */

import { describe, it, expect, beforeAll, afterEach } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { detectLanguage, isLanguageSupported, isSourceFile, initGrammars, loadAllGrammars } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
});

describe('Rattle Language Detection', () => {
  it('should detect Rattle files', () => {
    expect(detectLanguage('engine.rt')).toBe('rattle');
    expect(detectLanguage('src/nested/sample.rt')).toBe('rattle');
  });

  it('should report rattle as a supported source language', () => {
    expect(isLanguageSupported('rattle')).toBe(true);
    expect(isSourceFile('engine.rt')).toBe(true);
  });
});

describe('Rattle Extraction', () => {
  it('should extract function declarations with visibility', () => {
    const code = `
#![dialect(Rust)]

pub fn process_data(input: &str) -> usize {
    input.len()
}

fn helper(x: u8) -> u8 {
    x + 1
}
`;
    const result = extractFromSource('engine.rt', code);

    const pub = result.nodes.find((n) => n.kind === 'function' && n.name === 'process_data');
    expect(pub).toBeDefined();
    expect(pub?.visibility).toBe('public');
    expect(pub?.language).toBe('rattle');

    const priv = result.nodes.find((n) => n.kind === 'function' && n.name === 'helper');
    expect(priv).toBeDefined();
    expect(priv?.visibility).toBe('private');
  });

  it('should extract asm fn declarations (bodiless, with contracts)', () => {
    // Shape from tree-sitter-rattle tests/fixtures/contracts.rt.
    const code = `
pub asm fn asm_add(x: u8, y: u8) -> u8
    requires { true }
    ensures { true };

pub safe fn cleared(x: u8) -> u8 {
    x
}
`;
    const result = extractFromSource('asm.rt', code);

    const asm = result.nodes.find((n) => n.kind === 'function' && n.name === 'asm_add');
    expect(asm).toBeDefined();
    expect(asm?.visibility).toBe('public');
    expect(result.nodes.find((n) => n.kind === 'function' && n.name === 'cleared')).toBeDefined();
  });

  it('should extract struct declarations and their fields', () => {
    const code = `
#[derive(Debug)]
pub struct WordCount {
    pub word: String,
    count: usize,
}

struct Unit;
struct Tuple(pub u32);
`;
    const result = extractFromSource('models.rt', code);

    const structNode = result.nodes.find((n) => n.kind === 'struct' && n.name === 'WordCount');
    expect(structNode).toBeDefined();
    expect(structNode?.visibility).toBe('public');

    const fields = result.nodes.filter((n) => n.kind === 'field');
    expect(fields.map((n) => n.name).sort()).toEqual(['count', 'word']);
    expect(fields.find((n) => n.name === 'word')?.visibility).toBe('public');
    expect(fields.find((n) => n.name === 'count')?.visibility).toBe('private');
    for (const field of fields) {
      expect(
        result.edges.some((e) => e.kind === 'contains' && e.source === structNode?.id && e.target === field.id)
      ).toBe(true);
    }

    // Unit/tuple structs are complete definitions, not forward declarations.
    const structs = result.nodes.filter((n) => n.kind === 'struct').map((n) => n.name).sort();
    expect(structs).toEqual(['Tuple', 'Unit', 'WordCount']);
  });

  it('should extract enum declarations and variants', () => {
    const code = `
pub enum EncError {
    InvalidByte(u8),
    UnexpectedEof,
    Overflow { at: usize },
}
`;
    const result = extractFromSource('errors.rt', code);

    const enumNode = result.nodes.find((n) => n.kind === 'enum' && n.name === 'EncError');
    expect(enumNode).toBeDefined();
    expect(enumNode?.visibility).toBe('public');

    const members = result.nodes.filter((n) => n.kind === 'enum_member');
    expect(members.map((n) => n.name).sort()).toEqual(['InvalidByte', 'Overflow', 'UnexpectedEof']);
    for (const member of members) {
      expect(
        result.edges.some((e) => e.kind === 'contains' && e.source === enumNode?.id && e.target === member.id)
      ).toBe(true);
    }
  });

  it('should extract const declarations as constant kind, not variable', () => {
    // The .rt->rust remap mislabelled every const as `variable`
    // (rt-remap-measurement.md); native rattle support must fix the kind.
    const code = `
pub const GGML_Q4_K: u32 = 12;
const TEXT: &str = "rain";
`;
    const result = extractFromSource('consts.rt', code);

    const pub = result.nodes.find((n) => n.name === 'GGML_Q4_K');
    expect(pub?.kind).toBe('constant');
    expect(pub?.visibility).toBe('public');
    expect(result.nodes.find((n) => n.name === 'TEXT')?.kind).toBe('constant');
    expect(result.nodes.filter((n) => n.kind === 'variable')).toEqual([]);
  });

  it('should extract use imports in simple, glob, grouped, and pub forms', () => {
    // Import recall was the remap's other loss (82% overall, 6/7 on the
    // shipped engine, whose glob `use std::simd::prelude::*;` was dropped).
    // Every use_declaration must mint exactly one import node.
    const code = `
use mapped::Mapped;
use std::simd::prelude::*;
use std::collections::{HashMap, HashSet};
pub use std::fs::File;
`;
    const result = extractFromSource('imports.rt', code);

    const imports = result.nodes.filter((n) => n.kind === 'import');
    expect(imports).toHaveLength(4);
    const signatures = imports.map((n) => n.signature ?? '').join('\n');
    expect(signatures).toContain('mapped::Mapped');
    expect(signatures).toContain('std::simd::prelude::*');
    expect(signatures).toContain('HashMap');
    expect(signatures).toContain('HashSet');
    expect(signatures).toContain('std::fs::File');
  });

  it('should qualify inherent impl methods by the implementing type', () => {
    const code = `
pub struct Encoder {
    pub n: usize,
}

impl Encoder {
    pub fn new() -> Self {
        Encoder { n: 0 }
    }

    fn reset(&mut self) {
        self.n = 0;
    }
}
`;
    const result = extractFromSource('encoder.rt', code);

    const methods = result.nodes.filter((n) => n.kind === 'method');
    expect(methods.map((n) => n.qualifiedName).sort()).toEqual(['Encoder::new', 'Encoder::reset']);
    expect(methods.find((n) => n.name === 'new')?.visibility).toBe('public');
    expect(methods.find((n) => n.name === 'reset')?.visibility).toBe('private');

    const encoder = result.nodes.find((n) => n.kind === 'struct' && n.name === 'Encoder');
    for (const method of methods) {
      expect(
        result.edges.some((e) => e.kind === 'contains' && e.source === encoder?.id && e.target === method.id)
      ).toBe(true);
    }
  });

  it('should extract trait declarations and their method signatures', () => {
    const code = `
pub trait Repository {
    fn find(&self, id: &str) -> Option<usize>;
    fn save(&mut self, value: usize) -> bool;
}
`;
    const result = extractFromSource('traits.rt', code);

    const traitNode = result.nodes.find((n) => n.kind === 'trait' && n.name === 'Repository');
    expect(traitNode).toBeDefined();
    expect(traitNode?.visibility).toBe('public');

    const methods = result.nodes.filter((n) => n.kind === 'method');
    expect(methods.map((n) => n.qualifiedName).sort()).toEqual(['Repository::find', 'Repository::save']);
  });

  it('should extract impl Trait for Type as implements, methods qualified by type', () => {
    const code = `
pub struct MyCache {
    pub n: usize,
}

pub trait Cache {
    fn get(&self, key: &str) -> Option<usize>;
}

impl Cache for MyCache {
    fn get(&self, key: &str) -> Option<usize> {
        None
    }
}
`;
    const result = extractFromSource('cache.rt', code);

    const myCache = result.nodes.find((n) => n.name === 'MyCache' && n.kind === 'struct');
    expect(myCache).toBeDefined();
    const implRef = result.unresolvedReferences.find(
      (r) => r.referenceKind === 'implements' && r.referenceName === 'Cache'
    );
    expect(implRef).toBeDefined();
    expect(implRef?.fromNodeId).toBe(myCache?.id);

    // The impl method is MyCache::get; Cache::get names only the declaration.
    expect(result.nodes.filter((n) => n.qualifiedName === 'MyCache::get')).toHaveLength(1);
    expect(result.nodes.filter((n) => n.qualifiedName === 'Cache::get')).toHaveLength(1);
  });

  it('should extract inline mod declarations and the items inside them', () => {
    const code = `
pub mod inner {
    pub fn helper(x: u8) -> u8 {
        x
    }
}
`;
    const result = extractFromSource('lib.rt', code);

    const mod = result.nodes.find((n) => n.kind === 'module' && n.name === 'inner');
    expect(mod).toBeDefined();
    expect(mod?.visibility).toBe('public');

    const helper = result.nodes.find((n) => n.kind === 'function' && n.name === 'helper');
    expect(helper).toBeDefined();
    expect(
      result.edges.some((e) => e.kind === 'contains' && e.source === mod?.id && e.target === helper?.id)
    ).toBe(true);
  });

  it('should extract a bodiless mod declaration as a module node', () => {
    const result = extractFromSource('lib.rt', 'pub mod declared;\nmod private_declared;\n');

    const mods = result.nodes.filter((n) => n.kind === 'module');
    expect(mods.map((n) => n.name).sort()).toEqual(['declared', 'private_declared']);
    expect(mods.find((n) => n.name === 'declared')?.visibility).toBe('public');
    expect(mods.find((n) => n.name === 'private_declared')?.visibility).toBe('private');
  });

  it('should treat contract clauses as opaque: no phantom symbols or calls', () => {
    // Names inside requires/ensures/ghost clauses (specs.larger, IsValid,
    // result, limit) are spec vocabulary, not definitions or call sites.
    const code = `
pub struct Even {
    n: u8,
    ghost even: { n % 2 ≡ 0 },
}

#[total]
pub fn max(x: u8, y: u8) -> u8
    requires { IsValid x }
    ensures { result ≡ specs.larger x y }
    ghost limit: { ℕ }
{
    if x < y { y } else { x }
}
`;
    const result = extractFromSource('contracts.rt', code);

    expect(result.nodes.find((n) => n.kind === 'function' && n.name === 'max')).toBeDefined();
    expect(result.nodes.find((n) => n.kind === 'struct' && n.name === 'Even')).toBeDefined();
    expect(result.nodes.filter((n) => n.kind === 'field').map((n) => n.name)).toEqual(['n']);

    const phantomNames = ['larger', 'IsValid', 'result', 'limit', 'even', 'specs'];
    expect(result.nodes.filter((n) => phantomNames.includes(n.name))).toEqual([]);
    const callRefs = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
    expect(callRefs.filter((r) => phantomNames.some((p) => r.referenceName.includes(p)))).toEqual([]);
  });

  it('should still extract body calls from a contracted function', () => {
    const code = `
fn helper(x: u8) -> u8 {
    x + 1
}

pub fn scaled(x: u8) -> u8
    requires { x > 0 }
    ensures { result >= x }
{
    helper(x)
}
`;
    const result = extractFromSource('scaled.rt', code);

    const scaled = result.nodes.find((n) => n.kind === 'function' && n.name === 'scaled');
    const call = result.unresolvedReferences.find(
      (r) => r.referenceKind === 'calls' && r.referenceName === 'helper'
    );
    expect(call).toBeDefined();
    expect(call?.fromNodeId).toBe(scaled?.id);
  });

  it('should extract free-function, associated, and method calls', () => {
    const code = `
pub struct Encoder {
    pub n: usize,
}

impl Encoder {
    pub fn new() -> Self {
        Encoder { n: 0 }
    }

    pub fn push(&mut self, value: usize) {
        self.n = value;
    }
}

fn sample_token(seed: usize) -> usize {
    seed
}

fn main() {
    let mut enc = Encoder::new();
    enc.push(1);
    let tok = sample_token(enc.n);
}
`;
    const result = extractFromSource('main.rt', code);

    const main = result.nodes.find((n) => n.kind === 'function' && n.name === 'main');
    const calls = result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls' && r.fromNodeId === main?.id)
      .map((r) => r.referenceName);
    expect(calls).toContain('sample_token');
    expect(calls.some((c) => c === 'Encoder::new' || c.endsWith('::new'))).toBe(true);
    expect(calls.some((c) => c === 'push' || c.endsWith('.push') || c.endsWith('::push'))).toBe(true);
  });

  it('should extract type aliases', () => {
    const code = `
pub type TokenId = u32;
type Alias = TokenId;
`;
    const result = extractFromSource('types.rt', code);

    const aliases = result.nodes.filter((n) => n.kind === 'type_alias');
    expect(aliases.map((n) => n.name).sort()).toEqual(['Alias', 'TokenId']);
    expect(aliases.find((n) => n.name === 'TokenId')?.visibility).toBe('public');
  });
});

describe('Rattle Indexing (real SQLite, temp dir)', () => {
  let dir: string | undefined;
  let cg: CodeGraph | undefined;

  afterEach(() => {
    cg?.destroy();
    cg = undefined;
    if (dir && fs.existsSync(dir)) {
      fs.rmSync(dir, { recursive: true, force: true });
    }
    dir = undefined;
  });

  it('indexes .rt files via the default include glob and resolves callers', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-rattle-test-'));
    fs.writeFileSync(
      path.join(dir, 'engine.rt'),
      [
        '#![dialect(Rust)]',
        '',
        'pub const LIMIT: usize = 4;',
        '',
        'fn sample_token(seed: usize) -> usize {',
        '    seed % LIMIT',
        '}',
        '',
        'fn main() {',
        '    let tok = sample_token(7);',
        '}',
        '',
      ].join('\n')
    );

    // No explicit include config: DEFAULT_CONFIG must carry **/*.rt or the
    // scan finds 0 files even with detection/extraction wired.
    cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    cg.resolveReferences();

    const nodes = cg.getNodesInFile('engine.rt');
    expect(nodes.length).toBeGreaterThan(0);
    expect(nodes.every((n) => n.language === 'rattle')).toBe(true);
    expect(nodes.find((n) => n.name === 'LIMIT')?.kind).toBe('constant');

    const sample = nodes.find((n) => n.kind === 'function' && n.name === 'sample_token');
    expect(sample).toBeDefined();
    expect(cg.getCallers(sample!.id).map((c) => c.node.name)).toContain('main');
  });
});
