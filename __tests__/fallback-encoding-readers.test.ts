/**
 * `codegraph.json` `fallbackEncoding`, at the places that SHOW a project's
 * source: the MCP tools, the context builder and the viewer's source API. A
 * file that is not valid UTF-8 is decoded with the named encoding; a UTF-8 file
 * beside it, and every file of a project without the key, reads as before.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as http from 'http';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';
import { clearProjectConfigCache } from '../src/project-config';
import { createGraphApi, startUiServer, type GraphApi, type UiServerHandle } from '../src/ui-server';
import { hasDriftedOnDisk, readFileShape, readIndexedFileText } from '../src/ui-server/api/source';
import { createSiteReader } from '../src/ui-server/api/when';

/** The windows-1250 bytes of the accented letters used here; ő and ű differ in windows-1252. */
const CP1250: Record<string, number> = { á: 0xe1, é: 0xe9, í: 0xed, ó: 0xf3, ö: 0xf6, ő: 0xf5, ú: 0xfa, ü: 0xfc, ű: 0xfb };

const cp1250 = (text: string): Buffer => Buffer.from([...text].map((c) => CP1250[c] ?? c.charCodeAt(0)));

const ANSI_TEXT = 'árvíztűrő tükörfúrógép';
const UTF8_TEXT = 'őszi űrhajó';

const ANSI_UNIT = [
  'unit Ansi;',
  'interface',
  'procedure AnsiHelper;',
  'procedure AnsiCaller;',
  'implementation',
  'procedure AnsiHelper;',
  'begin',
  `  WriteLn('${ANSI_TEXT}');`,
  'end;',
  'procedure AnsiCaller;',
  'begin',
  `  AnsiHelper; // ${ANSI_TEXT}`,
  'end;',
  'end.',
  '',
].join('\r\n');

const UTF8_UNIT = [
  'unit Unicode;',
  'interface',
  'procedure UnicodeHelper;',
  'implementation',
  'procedure UnicodeHelper;',
  'begin',
  `  WriteLn('${UTF8_TEXT}');`,
  'end;',
  'end.',
  '',
].join('\r\n');

interface Project {
  dir: string;
  cg: CodeGraph;
  tools: ToolHandler;
}

async function createProject(config: object | null): Promise<Project> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-encoding-'));
  fs.writeFileSync(path.join(dir, 'Ansi.pas'), cp1250(ANSI_UNIT));
  fs.writeFileSync(path.join(dir, 'Unicode.pas'), UTF8_UNIT, 'utf-8');
  if (config) fs.writeFileSync(path.join(dir, 'codegraph.json'), JSON.stringify(config));
  clearProjectConfigCache();
  const cg = CodeGraph.initSync(dir);
  await cg.indexAll();
  cg.resolveReferences();
  return { dir, cg, tools: new ToolHandler(cg) };
}

function destroy(project: Project | undefined): void {
  if (!project) return;
  project.cg.close();
  fs.rmSync(project.dir, { recursive: true, force: true });
}

async function call(project: Project, tool: string, args: Record<string, unknown>): Promise<string> {
  return (await project.tools.execute(tool, args)).content.map((c) => c.text).join('\n');
}

/** explore through the general renderer, which a one-symbol query otherwise skips. */
async function exploreGeneral(project: Project, query: string): Promise<string> {
  const before = process.env.CODEGRAPH_EXPLORE_ONE_SYMBOL;
  process.env.CODEGRAPH_EXPLORE_ONE_SYMBOL = '0';
  try {
    return await call(project, 'codegraph_explore', { query });
  } finally {
    if (before === undefined) delete process.env.CODEGRAPH_EXPLORE_ONE_SYMBOL;
    else process.env.CODEGRAPH_EXPLORE_ONE_SYMBOL = before;
  }
}

async function codeOf(project: Project, name: string): Promise<string> {
  const node = project.cg.getNodesByName(name).find((n) => n.kind !== 'file')!;
  return (await project.cg.getCode(node.id))!;
}

describe('fallbackEncoding: the source CodeGraph shows', () => {
  let project: Project;
  let viewerDir: string;
  let api: GraphApi;
  let server: UiServerHandle;

  beforeAll(async () => {
    project = await createProject({ fallbackEncoding: 'windows-1250' });
    viewerDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-encoding-viewer-'));
    fs.writeFileSync(path.join(viewerDir, 'index.html'), '<!doctype html><div id="app"></div>');
    api = createGraphApi({ projectRoot: project.dir });
    server = await startUiServer({ projectRoot: project.dir, viewerDir, port: 0, api: api.handler });
  }, 120_000);

  afterAll(async () => {
    api?.close();
    await server?.close();
    destroy(project);
    if (viewerDir) fs.rmSync(viewerDir, { recursive: true, force: true });
  });

  function get(url: string): Promise<any> {
    return new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: server.port, path: url }, (res) => {
          let body = '';
          res.setEncoding('utf-8');
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve(JSON.parse(body)));
        })
        .on('error', reject);
    });
  }

  it('codegraph_node shows a symbol with its accents', async () => {
    const out = await call(project, 'codegraph_node', { symbol: 'AnsiHelper', includeCode: true });
    expect(out).toContain(ANSI_TEXT);
    expect(out).not.toContain('\uFFFD');
  });

  it('codegraph_node shows a whole file with its accents', async () => {
    const out = await call(project, 'codegraph_node', { file: 'Ansi.pas' });
    expect(out).toContain(ANSI_TEXT);
    expect(out).not.toContain('\uFFFD');
  });

  it('codegraph_explore shows a one-symbol answer with its accents', async () => {
    const out = await call(project, 'codegraph_explore', { query: 'AnsiHelper' });
    expect(out).toContain(ANSI_TEXT);
    expect(out).not.toContain('\uFFFD');
  });

  it('codegraph_explore shows its general answer with the accents', async () => {
    const out = await exploreGeneral(project, 'AnsiHelper AnsiCaller');
    expect(out).toContain(ANSI_TEXT);
    expect(out).not.toContain('\uFFFD');
  });

  it('the context builder extracts code with its accents', async () => {
    expect(await codeOf(project, 'AnsiHelper')).toContain(ANSI_TEXT);
    const context = await project.cg.buildContext('AnsiHelper', { includeCode: true, format: 'markdown' });
    expect(context).toContain(ANSI_TEXT);
    expect(context).not.toContain('\uFFFD');
  });

  it('a UTF-8 file of the same project reads as before', async () => {
    expect(await call(project, 'codegraph_node', { file: 'Unicode.pas' })).toContain(UTF8_TEXT);
    expect(await codeOf(project, 'UnicodeHelper')).toContain(UTF8_TEXT);
    const body = await get('/api/source?file=Unicode.pas');
    expect(body.lines.join('\n')).toContain(UTF8_TEXT);
  });

  it('GET /api/source serves the lines with their accents', async () => {
    const body = await get('/api/source?file=Ansi.pas&ondrift=current');
    expect(body.lines.join('\n')).toContain(ANSI_TEXT);
    expect(body.lines.join('\n')).not.toContain('\uFFFD');
  });

  it('GET /api/flow shows the call site with its accents', async () => {
    const body = await get('/api/flow?from=AnsiCaller&to=AnsiHelper');
    const out = JSON.stringify(body);
    expect(out).toContain(ANSI_TEXT);
    expect(out).not.toContain('\uFFFD');
  });

  it('the viewer reads an indexed file with its accents', () => {
    expect(readIndexedFileText(project.cg, project.dir, 'Ansi.pas', 1024 * 1024)).toContain(ANSI_TEXT);
  });

  it('does not call a touched, unchanged file changed', async () => {
    const file = path.join(project.dir, 'Ansi.pas');
    const later = new Date(Date.now() + 60_000);
    fs.utimesSync(file, later, later);
    const record = project.cg.getFile('Ansi.pas')!;

    expect(hasDriftedOnDisk(project.dir, 'Ansi.pas', record)).toBe(false);
    expect(readFileShape(project.dir, 'Ansi.pas', record).drift).toBe(false);
    const body = await get('/api/source?file=Ansi.pas');
    expect(body.drift).toBe(false);
    expect(body.lines.join('\n')).toContain(ANSI_TEXT);

    // A handler of its own: the shared one remembers its drift checks for a while.
    const node = await call({ ...project, tools: new ToolHandler(project.cg) }, 'codegraph_node', {
      symbol: 'AnsiHelper',
      includeCode: true,
    });
    expect(node).not.toContain('changed on disk');
    expect(node).toContain(ANSI_TEXT);
  });
});

describe('without fallbackEncoding', () => {
  let project: Project;

  beforeAll(async () => {
    project = await createProject(null);
  }, 120_000);

  afterAll(() => destroy(project));

  it('reads every file as UTF-8, as before', async () => {
    for (const out of [
      await call(project, 'codegraph_node', { file: 'Ansi.pas' }),
      await call(project, 'codegraph_explore', { query: 'AnsiHelper' }),
      await codeOf(project, 'AnsiHelper'),
    ]) {
      expect(out).toContain('\uFFFD');
      expect(out).not.toContain(ANSI_TEXT);
    }
    expect(await call(project, 'codegraph_node', { file: 'Unicode.pas' })).toContain(UTF8_TEXT);
  });
});

const GUARDED_TS = [
  "export function AnsiEntry(): void { AnsiGuarded('x'); }",
  'export function AnsiSink(label: string): void {}',
  'export function AnsiGuarded(mode: string): void {',
  "  if (mode === 'tűrő') {",
  "    AnsiSink('gépő');",
  '  }',
  '}',
  '',
].join('\n');

const CONDITION = "mode === 'tűrő'";

describe('fallbackEncoding: conditions and arguments read at request time', () => {
  let dir: string;
  let cg: CodeGraph;
  let api: GraphApi;
  let server: UiServerHandle;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-encoding-guards-'));
    fs.writeFileSync(path.join(dir, 'guarded.ts'), cp1250(GUARDED_TS));
    fs.writeFileSync(path.join(dir, 'codegraph.json'), JSON.stringify({ fallbackEncoding: 'windows-1250' }));
    fs.writeFileSync(path.join(dir, 'index.html'), '<!doctype html><div id="app"></div>');
    clearProjectConfigCache();
    cg = CodeGraph.initSync(dir);
    await cg.indexAll();
    cg.resolveReferences();
    api = createGraphApi({ projectRoot: dir });
    server = await startUiServer({ projectRoot: dir, viewerDir: dir, port: 0, api: api.handler });
  }, 120_000);

  afterAll(async () => {
    api?.close();
    await server?.close();
    cg?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  const node = (name: string) => cg.getNodesByName(name).find((n) => n.kind === 'function')!;

  function get(url: string): Promise<string> {
    return new Promise((resolve, reject) => {
      http
        .get({ host: '127.0.0.1', port: server.port, path: url }, (res) => {
          let body = '';
          res.setEncoding('utf-8');
          res.on('data', (chunk) => (body += chunk));
          res.on('end', () => resolve(body));
        })
        .on('error', reject);
    });
  }

  it('the site reader of the Screens and Steps views reads them with their accents', async () => {
    const caller = node('AnsiGuarded');
    const call = cg.getOutgoingEdges(caller.id).find((e) => e.kind === 'calls')!;
    const reader = createSiteReader(cg, dir);
    const site = { line: call.line, column: call.column };
    expect(await reader.when(caller, site)).toBe(CONDITION);
    expect(JSON.stringify(await reader.args(caller, site))).toContain('gépő');
  });

  it('GET /api/flow labels the connector with the accented condition', async () => {
    const out = await get('/api/flow?from=AnsiGuarded&to=AnsiSink');
    expect(out).toContain(`"when":"${CONDITION}"`);
  });

  it('GET /api/node labels the rail with the accented condition', async () => {
    const out = await get(`/api/node/${encodeURIComponent(node('AnsiGuarded').id)}`);
    expect(out).toContain(`"when":"${CONDITION}"`);
  });

  it('codegraph_explore labels the flow hop with the accented condition', async () => {
    const tools = new ToolHandler(cg);
    const result = await tools.execute('codegraph_explore', { query: 'AnsiEntry AnsiGuarded AnsiSink' });
    expect(result.content.map((c) => c.text).join('\n')).toContain(`(when ${CONDITION})`);
  });
});

describe('fallbackEncoding: a sync reads an edited object literal', () => {
  let dir: string;
  let cg: CodeGraph;

  afterAll(() => {
    cg?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('re-links a call to a member with an accented name (#3015)', async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-encoding-members-'));
    const api = (members: string) =>
      cp1250(['export function alap(): void {}', `export const api = { ${members} };`, ''].join('\n'));
    fs.writeFileSync(path.join(dir, 'api.ts'), api('alap'));
    fs.writeFileSync(
      path.join(dir, 'use.ts'),
      cp1250("import { api } from './api';\nexport function AnsiUser(): void {\n  api.bővít();\n}\n"),
    );
    fs.writeFileSync(path.join(dir, 'codegraph.json'), JSON.stringify({ fallbackEncoding: 'windows-1250' }));
    clearProjectConfigCache();
    cg = await CodeGraph.init(dir, { index: true });

    const called = () => {
      const user = cg.getNodesByName('AnsiUser')[0]!;
      return cg.getOutgoingEdges(user.id).filter((e) => e.kind === 'calls').map((e) => cg.getNode(e.target)!.name);
    };
    expect(called()).toEqual(['api']);

    fs.writeFileSync(path.join(dir, 'api.ts'), api("alap, 'bővít': alap"));
    await cg.sync();
    expect(called()).toEqual(['alap']);
  }, 120_000);
});
