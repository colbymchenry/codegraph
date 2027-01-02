/**
 * A Rust `use` statement longer than 2,000 characters binds its items the same
 * way the same imports written one per line do (#3858). Both scanners capped
 * the tree between `use` and `;` at 2,000 characters, so a grouped `use` with
 * dozens of imports silently bound nothing and every call through those names
 * was left without an edge; a `use` inside an inline module has to stay
 * scoped to that module as well. The grouped tree must also not make scanning
 * a file with no `;` quadratic.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const ITEM_COUNT = 45;
const moduleName = (i: number): string => `component_module_${String(i).padStart(2, '0')}_long_identifier_name`;
const helperName = (i: number): string => `helper_function_${String(i).padStart(2, '0')}_long_identifier_name`;

/** One grouped `use crate::items::{ … };` whose tree is well over 2,000 characters. */
function groupedUse(indent = ''): string {
  const lines = Array.from({ length: ITEM_COUNT }, (_, i) => `${indent}    ${moduleName(i)}::${helperName(i)},`);
  return `${indent}use crate::items::{\n${lines.join('\n')}\n${indent}};`;
}

/** The same imports written one per line. */
function splitUses(indent = ''): string {
  return Array.from({ length: ITEM_COUNT }, (_, i) => `${indent}use crate::items::${moduleName(i)}::${helperName(i)};`).join('\n');
}

/** Writes `files` into a fresh temp dir and indexes it. */
async function indexProject(prefix: string, files: Record<string, string>): Promise<{ root: string; cg: CodeGraph }> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  return { root, cg: await CodeGraph.init(root, { index: true }) };
}

/** What `from` calls, as `file@line` of each target, sorted. */
const callsOf = (cg: CodeGraph, file: string, from: string): string[] => {
  const out: string[] = [];
  for (const node of cg.getNodesInFile(file)) {
    if (node.name !== from) continue;
    for (const edge of cg.getOutgoingEdges(node.id)) {
      if (edge.kind !== 'calls') continue;
      const target = cg.getNode(edge.target);
      if (target) out.push(`${target.filePath}@${target.startLine}`);
    }
  }
  return [...new Set(out)].sort();
};

describe('a Rust use statement longer than 2,000 characters', () => {
  let root = '';
  let cg: CodeGraph;

  beforeAll(async () => {
    const files: Record<string, string> = {
      'Cargo.toml': '[package]\nname = "repro"\nversion = "0.1.0"\nedition = "2021"\n',
      'src/lib.rs': 'pub mod items;\nmod split;\nmod grouped;\nmod nested;\n',
      'src/items/mod.rs': Array.from({ length: ITEM_COUNT }, (_, i) => `pub mod ${moduleName(i)};`).join('\n') + '\n',
    };
    for (let i = 0; i < ITEM_COUNT; i++) {
      files[`src/items/${moduleName(i)}.rs`] = `pub fn ${helperName(i)}() -> usize {\n    ${i}\n}\n`;
    }
    const grouped = groupedUse();
    const split = splitUses();
    expect(grouped.length).toBeGreaterThan(2000);
    expect(split.length).toBeGreaterThan(2000);
    files['src/split.rs'] = `${split}\n\npub fn split_run() -> usize {\n    ${helperName(0)}() + ${helperName(ITEM_COUNT - 1)}()\n}\n`;
    files['src/grouped.rs'] = `${grouped}\n\npub fn grouped_run() -> usize {\n    ${helperName(0)}() + ${helperName(ITEM_COUNT - 1)}()\n}\n`;
    files['src/nested.rs'] = [
      'pub mod inner {',
      groupedUse('    '),
      '',
      `    pub fn inner_run() -> usize {`,
      `        ${helperName(0)}() + ${helperName(ITEM_COUNT - 1)}()`,
      '    }',
      '}',
      '',
      'pub fn root_run() -> usize {',
      '    inner::inner_run()',
      '}',
      '',
    ].join('\n');
    ({ root, cg } = await indexProject('cg-rust-long-use-', files));
  });

  afterAll(() => {
    cg?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
  });

  const expected = (): string[] => [
    `src/items/${moduleName(0)}.rs@1`,
    `src/items/${moduleName(ITEM_COUNT - 1)}.rs@1`,
  ].sort();

  it('split imports under 2,000 characters each link both calls', () => {
    expect(callsOf(cg, 'src/split.rs', 'split_run')).toEqual(expected());
  });

  it('a grouped use over 2,000 characters links both calls', () => {
    expect(callsOf(cg, 'src/grouped.rs', 'grouped_run')).toEqual(expected());
  });

  it('a grouped use over 2,000 characters inside an inline module binds there', () => {
    expect(callsOf(cg, 'src/nested.rs', 'inner_run')).toEqual(expected());
    const innerLine = cg.getNodesInFile('src/nested.rs').find((n) => n.name === 'inner_run')!.startLine;
    expect(callsOf(cg, 'src/nested.rs', 'root_run')).toEqual([`src/nested.rs@${innerLine}`]);
  });
});
