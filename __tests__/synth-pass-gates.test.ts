import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import type { ResolutionContext } from '../src/resolution/types';

function gateOf(name: string) {
  const pass = SYNTH_PASSES.find((p) => p.name === name);
  if (!pass) throw new Error(`Missing SYNTH_PASSES entry: ${name}`);
  return (...present: string[]) => {
    const set = new Set(present);
    return pass.gate((...wanted) => wanted.some((l) => set.has(l)));
  };
}

describe('SYNTH_PASSES language gates and file-extension pre-filters', () => {
  let dir: string;

  beforeEach(() => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-synth-gates-'));
  });

  afterEach(() => {
    fs.rmSync(dir, { recursive: true, force: true });
  });

  it('gates language-specific passes out when required languages are absent', () => {
    const pascal = gateOf('pascalEdges');
    expect(pascal('rust', 'typescript')).toBe(false);
    expect(pascal('pascal')).toBe(true);

    const registry = gateOf('registryEdges');
    expect(registry('rust', 'python', 'go')).toBe(false);
    expect(registry('typescript')).toBe(true);
    expect(registry('javascript')).toBe(true);

    const rnEvent = gateOf('rnEventEdgesList');
    expect(rnEvent('rust', 'typescript')).toBe(false);
    expect(rnEvent('typescript', 'cpp')).toBe(false);
    expect(rnEvent('swift', 'kotlin')).toBe(false);
    expect(rnEvent('typescript', 'objc')).toBe(true);
    expect(rnEvent('javascript', 'swift')).toBe(true);
    expect(rnEvent('tsx', 'kotlin')).toBe(true);
    expect(rnEvent('jsx', 'java')).toBe(true);

    const fabric = gateOf('fabricNativeEdges');
    expect(fabric('typescript', 'rust', 'python')).toBe(false);
    expect(fabric('objc')).toBe(true);
    expect(fabric('kotlin')).toBe(true);
    expect(fabric('java')).toBe(true);
    expect(fabric('cpp')).toBe(true);

    const rnXPlat = gateOf('rnXPlatEdges');
    expect(rnXPlat('typescript')).toBe(false);
    expect(rnXPlat('typescript', 'cpp')).toBe(false);
    expect(rnXPlat('typescript', 'kotlin')).toBe(false);
    expect(rnXPlat('objc', 'kotlin')).toBe(false);
    expect(rnXPlat('typescript', 'objc', 'kotlin')).toBe(true);
    expect(rnXPlat('javascript', 'java', 'cpp')).toBe(true);
  });

  it('jsxEdges skips reading non-JS files and skips tag scans on plain .ts files', async () => {
    fs.writeFileSync(path.join(dir, 'lib.rs'), 'pub fn html() -> &str { "<Widget />" }\n');
    fs.writeFileSync(path.join(dir, 'util.py'), 'def render():\n    return "<Widget />"\n');
    fs.writeFileSync(path.join(dir, 'plain.ts'), 'export const tpl = "<Widget />";\n');
    fs.writeFileSync(
      path.join(dir, 'Widget.tsx'),
      'export function Widget() { return <div />; }\nexport function App() { return <Widget />; }\n'
    );

    const cg = await CodeGraph.init(dir, { index: true });
    try {
      const queries = (cg as any).queries;
      const baseCtx = (cg as any).resolver.context as ResolutionContext;
      const readFiles: string[] = [];
      const queriedNodes: string[] = [];
      const spyCtx: ResolutionContext = {
        ...baseCtx,
        readFile: (filePath: string) => {
          readFiles.push(filePath);
          return baseCtx.readFile(filePath);
        },
        getNodesInFile: (filePath: string) => {
          queriedNodes.push(filePath);
          return baseCtx.getNodesInFile(filePath);
        },
      };

      const jsxPass = SYNTH_PASSES.find((p) => p.name === 'jsxEdges')!;
      const edges = await jsxPass.run(queries, spyCtx, () => undefined);

      expect(readFiles).not.toContain('lib.rs');
      expect(readFiles).not.toContain('util.py');
      expect(queriedNodes).not.toContain('plain.ts');
      expect(edges.some((e) => e.metadata?.synthesizedBy === 'jsx-render')).toBe(true);
    } finally {
      cg.close();
    }
  });

  it('rnEventEdges skips non-RN files and avoids node lookups on unrelated files', async () => {
    fs.writeFileSync(path.join(dir, 'lib.rs'), 'pub fn ping() { let _ = "sendEvent"; }\n');
    fs.writeFileSync(path.join(dir, 'util.py'), 'def sendEvent(): pass\n');
    fs.writeFileSync(path.join(dir, 'helper.ts'), 'export function add(a: number, b: number) { return a + b; }\n');
    fs.writeFileSync(path.join(dir, 'Plain.swift'), 'class Plain { func hello() {} }\n');
    fs.writeFileSync(
      path.join(dir, 'Emitter.swift'),
      'class Emitter {\n  func fire() {\n    sendEvent(withName: "ping", body: nil)\n  }\n}\n'
    );
    fs.writeFileSync(
      path.join(dir, 'listener.ts'),
      'function onPing() {}\nemitter.addListener("ping", onPing);\n'
    );

    const cg = await CodeGraph.init(dir, { index: true });
    try {
      const queries = (cg as any).queries;
      const baseCtx = (cg as any).resolver.context as ResolutionContext;
      const readFiles: string[] = [];
      const queriedNodes: string[] = [];
      const spyCtx: ResolutionContext = {
        ...baseCtx,
        readFile: (filePath: string) => {
          readFiles.push(filePath);
          return baseCtx.readFile(filePath);
        },
        getNodesInFile: (filePath: string) => {
          queriedNodes.push(filePath);
          return baseCtx.getNodesInFile(filePath);
        },
      };

      const rnPass = SYNTH_PASSES.find((p) => p.name === 'rnEventEdgesList')!;
      const edges = await rnPass.run(queries, spyCtx, () => undefined);

      expect(readFiles).not.toContain('lib.rs');
      expect(readFiles).not.toContain('util.py');
      expect(queriedNodes).not.toContain('helper.ts');
      expect(queriedNodes).not.toContain('Plain.swift');
      expect(edges.some((e) => e.metadata?.synthesizedBy === 'rn-event-channel' && e.metadata?.event === 'ping')).toBe(true);
    } finally {
      cg.close();
    }
  });
});
