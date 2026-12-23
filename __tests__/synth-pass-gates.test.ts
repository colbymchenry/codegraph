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
    // Objective-C++ (.mm) files are recorded as `objc` in `files` but can emit
    // both `objc` and `cpp` method nodes, so `objc` alone stays open.
    expect(rnXPlat('typescript', 'objc')).toBe(true);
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
      expect(edges.map((e) => ({ kind: e.kind, line: e.line, metadata: e.metadata }))).toEqual([
        { kind: 'calls', line: 2, metadata: { synthesizedBy: 'jsx-render', via: 'Widget' } },
      ]);
    } finally {
      cg.close();
    }
  });

  it('jsxEdges honors custom codegraph.json extension overrides (custom ext and .ts -> tsx)', async () => {
    fs.writeFileSync(
      path.join(dir, 'codegraph.json'),
      JSON.stringify({ extensions: { '.component': 'tsx', '.ts': 'tsx' } })
    );
    fs.writeFileSync(
      path.join(dir, 'Badge.component'),
      'export function Badge() { return <span />; }\n'
    );
    fs.writeFileSync(
      path.join(dir, 'App.ts'),
      "import { Badge } from './Badge.component';\nexport function App() { return <Badge />; }\n"
    );
    fs.writeFileSync(
      path.join(dir, 'Screen.component'),
      "import { Badge } from './Badge.component';\nexport function Screen() { return <Badge />; }\n"
    );

    const cg = await CodeGraph.init(dir, { index: true });
    try {
      const db = (cg as any).db.db;
      const rows = db
        .prepare(
          `SELECT s.file_path AS sf, s.name AS sn, t.file_path AS tf, t.name AS tn,
                  e.kind, e.line, e.metadata
           FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE json_valid(e.metadata) AND json_extract(e.metadata, '$.synthesizedBy') = 'jsx-render'
           ORDER BY sf, sn`
        )
        .all();

      expect(rows).toEqual([
        {
          sf: 'App.ts',
          sn: 'App',
          tf: 'Badge.component',
          tn: 'Badge',
          kind: 'calls',
          line: 2,
          metadata: JSON.stringify({ synthesizedBy: 'jsx-render', via: 'Badge' }),
        },
        {
          sf: 'Screen.component',
          sn: 'Screen',
          tf: 'Badge.component',
          tn: 'Badge',
          kind: 'calls',
          line: 2,
          metadata: JSON.stringify({ synthesizedBy: 'jsx-render', via: 'Badge' }),
        },
      ]);
    } finally {
      cg.close();
    }
  });

  it('reduxThunkEdges and rtkQueryEdges still cover SFC script nodes in mixed projects', async () => {
    fs.writeFileSync(
      path.join(dir, 'actions.ts'),
      'export const fetchProfile = createAsyncThunk("profile/fetch", async () => 1);\n'
    );
    fs.writeFileSync(
      path.join(dir, 'Panel.vue'),
      `<template><div /></template>
<script setup lang="ts">
import { fetchProfile } from './actions';
const refreshAll = createAsyncThunk('panel/refresh', async (_, { dispatch }) => {
  dispatch(fetchProfile());
});
const api = createApi({
  endpoints: (builder) => ({
    getOrders: builder.query({ query: () => '/orders' }),
  }),
});
export const { useGetOrdersQuery } = api;
</script>
`
    );

    const cg = await CodeGraph.init(dir, { index: true });
    try {
      const db = (cg as any).db.db;
      const thunkRows = db
        .prepare(
          `SELECT s.file_path AS sf, s.name AS sn, s.language AS sl, t.name AS tn, e.metadata
           FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE json_valid(e.metadata) AND json_extract(e.metadata, '$.synthesizedBy') = 'redux-thunk'`
        )
        .all();
      expect(thunkRows).toEqual([
        {
          sf: 'Panel.vue',
          sn: 'refreshAll',
          sl: 'vue',
          tn: 'fetchProfile',
          metadata: JSON.stringify({ synthesizedBy: 'redux-thunk', via: 'fetchProfile', registeredAt: 'Panel.vue:5' }),
        },
      ]);

      const rtkRows = db
        .prepare(
          `SELECT s.file_path AS sf, s.name AS sn, s.language AS sl, t.name AS tn, e.metadata
           FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE json_valid(e.metadata) AND json_extract(e.metadata, '$.synthesizedBy') = 'rtk-query'`
        )
        .all();
      expect(rtkRows).toEqual([
        {
          sf: 'Panel.vue',
          sn: 'useGetOrdersQuery',
          sl: 'vue',
          tn: 'getOrders',
          metadata: JSON.stringify({ synthesizedBy: 'rtk-query', via: 'getOrders', registeredAt: 'Panel.vue:12' }),
        },
      ]);
    } finally {
      cg.close();
    }
  });

  it('rnXPlatEdges stays open for Objective-C++ (.mm) projects with only typescript and objc files', async () => {
    fs.writeFileSync(
      path.join(dir, 'package.json'),
      '{"name":"app","dependencies":{"react-native":"0.74.0"}}\n'
    );
    fs.writeFileSync(
      path.join(dir, 'Bridge.mm'),
      `class NativeHelper {
public:
  void syncToken() {}
};

@implementation BridgeModule
RCT_EXPORT_MODULE()
RCT_EXPORT_METHOD(syncToken:(NSDictionary *)opts) {}
- (void)syncToken:(NSDictionary *)opts {}
@end
`
    );
    fs.writeFileSync(
      path.join(dir, 'app.ts'),
      `import { NativeModules } from 'react-native';
export function run() {
  NativeModules.BridgeModule.syncToken();
}
`
    );

    const cg = await CodeGraph.init(dir, { index: true });
    try {
      const db = (cg as any).db.db;
      const fileLangs = (db.prepare('SELECT DISTINCT language FROM files ORDER BY language').all() as Array<{ language: string }>)
        .map((r) => r.language);
      expect(fileLangs).toEqual(['objc', 'typescript']);

      const nodeLangs = (db.prepare("SELECT DISTINCT language FROM nodes WHERE name IN ('syncToken', 'syncToken:') ORDER BY language").all() as Array<{ language: string }>)
        .map((r) => r.language);
      expect(nodeLangs).toEqual(['cpp', 'objc']);

      const xplatRows = db
        .prepare(
          `SELECT s.language AS sl, t.language AS tl, s.name AS sn, t.name AS tn, e.metadata
           FROM edges e
           JOIN nodes s ON s.id = e.source
           JOIN nodes t ON t.id = e.target
           WHERE json_valid(e.metadata) AND json_extract(e.metadata, '$.synthesizedBy') = 'rn-cross-platform'
           ORDER BY sl, tl`
        )
        .all();
      expect(xplatRows).toEqual([
        { sl: 'cpp', tl: 'objc', sn: 'syncToken', tn: 'syncToken', metadata: JSON.stringify({ synthesizedBy: 'rn-cross-platform', via: 'syncToken' }) },
        { sl: 'objc', tl: 'cpp', sn: 'syncToken', tn: 'syncToken', metadata: JSON.stringify({ synthesizedBy: 'rn-cross-platform', via: 'syncToken' }) },
      ]);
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
      expect(edges.map((e) => ({ kind: e.kind, metadata: e.metadata }))).toEqual([
        { kind: 'calls', metadata: { synthesizedBy: 'rn-event-channel', event: 'ping', registeredAt: 'listener.ts:2' } },
      ]);
    } finally {
      cg.close();
    }
  });
});
