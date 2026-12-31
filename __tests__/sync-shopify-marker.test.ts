import { execFileSync } from 'node:child_process';
import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const template = 'templates/customers/home.json';
const group = 'sections/header-group.json';
const section = 'sections/hero.liquid';
const layout = 'layout/theme.liquid';
const schema = 'config/settings_schema.json';
const nested = 'example/templates/home.json';
const unrelated = 'tools/templates/home.json';
const json = '{\n  "sections": { "main": { "type": "hero" }, "extra": { "type": "missing" } }\n}\n';

describe('sync after Shopify theme markers change', () => {
  let temp: string;
  let graphs: CodeGraph[];

  beforeEach(() => {
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-shopify-sync-')));
    graphs = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const graph of graphs) graph.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  function write(root: string, file: string, content: string): void {
    const fullPath = path.join(root, file);
    fs.mkdirSync(path.dirname(fullPath), { recursive: true });
    fs.writeFileSync(fullPath, content);
  }

  function config(root: string, extensions = {}, exclude = [layout, schema, 'codegraph.json']): void {
    write(root, 'codegraph.json', JSON.stringify({ extensions, exclude }));
  }

  function fixture(name: string, marker?: string, extensions: Record<string, string> = { '.json': 'yaml' }): string {
    const root = path.join(temp, name);
    config(root, extensions);
    for (const p of [template, group, nested, unrelated, 'tools/data.json']) write(root, p, json);
    write(root, section, '<div>Hero</div>\n');
    write(root, 'example/config/settings_schema.json', '[]');
    write(root, 'tools/layout/other.liquid', '{{ content_for_layout }}\n');
    if (marker) write(root, marker, marker === layout ? '{{ content_for_layout }}\n' : '[]');
    return root;
  }

  async function index(root: string, git = false): Promise<CodeGraph> {
    if (git) {
      execFileSync('git', ['init', '-q'], { cwd: root, stdio: 'pipe', windowsHide: true });
      execFileSync('git', ['add', '-A'], { cwd: root, stdio: 'pipe', windowsHide: true });
    }
    const graph = CodeGraph.initSync(root);
    graphs.push(graph);
    expect((await graph.indexAll()).success).toBe(true);
    return graph;
  }

  function fileGraph(graph: CodeGraph, file: string) {
    const nodes = graph.getNodesInFile(file).map(({ id, name, kind, language, startLine, startColumn }) =>
      ({ id, name, kind, language, startLine, startColumn }));
    const references = graph.getOutgoingEdgesFrom(nodes.map((n) => n.id), ['references'])
      .map(({ source, target, line, column }) => ({ source, target, line, column }));
    const unresolved = graph.getUnresolvedReferencesInFile(file)
      .map(({ referenceName, referenceKind, line, column }) => ({ referenceName, referenceKind, line, column }));
    return { language: graph.getFile(file)?.language, nodes, references, unresolved };
  }

  it.each([
    { git: false, scoped: false, add: true, marker: layout },
    { git: false, scoped: false, add: false, marker: schema },
    { git: false, scoped: true, add: true, marker: schema },
    { git: false, scoped: true, add: false, marker: layout },
    { git: true, scoped: false, add: true, marker: schema },
    { git: true, scoped: false, add: false, marker: layout },
    { git: true, scoped: true, add: true, marker: layout },
    { git: true, scoped: true, add: false, marker: schema },
  ])('reclassifies unchanged templates and section groups (git=$git, scoped=$scoped, add=$add, $marker)', async ({ git, scoped, add, marker }) => {
    const root = fixture('live', add ? undefined : marker);
    const live = await index(root, git);
    const cold = await index(fixture('cold', add ? marker : undefined), git);
    for (const file of [template, group]) {
      expect(live.getFile(file)?.language).toBe(add ? 'yaml' : 'liquid');
      expect(cold.getFile(file)?.language).toBe(add ? 'liquid' : 'yaml');
      const liquid = add ? cold : live;
      expect(liquid.getFileDependents(section)).toContain(file);
      expect(fileGraph(liquid, file).unresolved).toContainEqual(expect.objectContaining({ referenceName: 'sections/missing.liquid' }));
    }
    if (add) write(root, marker, marker === layout ? '{{ content_for_layout }}\n' : '[]');
    else fs.unlinkSync(path.join(root, marker));

    if (scoped) {
      await live.sync({ paths: [marker] });
      expect(live.getFile(template)?.language).toBe(add ? 'yaml' : 'liquid');
      expect(live.getFile(group)?.language).toBe(add ? 'yaml' : 'liquid');
    }
    const scope = scoped ? { paths: [template, group, nested, unrelated] } : {};
    const mtime = fs.statSync(path.join(root, template)).mtimeMs;
    await live.sync(scope);
    expect(fs.statSync(path.join(root, template)).mtimeMs).toBe(mtime);
    for (const file of [template, group, nested, unrelated, 'tools/data.json']) {
      expect(fileGraph(live, file), file).toEqual(fileGraph(cold, file));
    }
    expect(live.getFile(nested)?.language).toBe('liquid');
    expect(live.getFile(unrelated)?.language).toBe('yaml');
    expect(live.getFile('tools/data.json')?.language).toBe('yaml');
    expect(live.getFileDependents(section).sort()).toEqual(cold.getFileDependents(section).sort());

    const onProgress = vi.fn();
    const second = await live.sync({ ...scope, onProgress });
    expect(second).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(onProgress.mock.calls.some(([progress]) => progress.phase === 'parsing')).toBe(false);
  });

  it('adds and removes template JSON when there is no extension override', async () => {
    const root = fixture('live', undefined, {});
    const live = await index(root);
    expect(live.getFile(template)).toBeFalsy();
    write(root, layout, '{{ content_for_layout }}\n');
    expect((await live.sync()).filesAdded).toBe(2);
    expect(live.getFile(template)?.language).toBe('liquid');
    expect(live.getFile(group)?.language).toBe('liquid');
    fs.unlinkSync(path.join(root, layout));
    expect((await live.sync()).filesRemoved).toBe(2);
    expect(live.getFile(template)).toBeFalsy();
    expect(live.getFile(group)).toBeFalsy();
  });

  it('keeps an explicit Liquid override when the last marker is removed', async () => {
    const override = { '.json': 'liquid' };
    const root = fixture('live', layout, override);
    const live = await index(root);
    const cold = await index(fixture('cold', undefined, override));
    fs.unlinkSync(path.join(root, layout));
    expect((await live.sync()).filesModified).toBe(0);
    for (const file of [template, group]) expect(fileGraph(live, file)).toEqual(fileGraph(cold, file));
  });

  it('retries an unchanged template that could not be read during a marker change', async () => {
    const root = fixture('live');
    const live = await index(root);
    const cold = await index(fixture('cold', layout));
    const before = fileGraph(live, template);
    write(root, layout, '{{ content_for_layout }}\n');
    const templatePath = path.join(root, template);
    const mtime = fs.statSync(templatePath).mtimeMs;
    const openSync = fs.openSync;
    const denied = vi.spyOn(fs, 'openSync').mockImplementation((...args) => {
      if (args[0] === templatePath) throw Object.assign(new Error('template read denied'), { code: 'EACCES' });
      return openSync(...args);
    });
    const scope = { paths: [template] };
    expect((await live.sync(scope)).failedFilePaths).toEqual([template]);
    expect(fileGraph(live, template)).toEqual(before);
    denied.mockRestore();
    live.close();
    graphs.splice(graphs.indexOf(live), 1);

    const reopened = CodeGraph.openSync(root);
    graphs.push(reopened);
    expect((await reopened.sync(scope)).filesModified).toBe(1);
    expect(fs.statSync(templatePath).mtimeMs).toBe(mtime);
    expect(fileGraph(reopened, template)).toEqual(fileGraph(cold, template));
    expect((await reopened.sync(scope)).filesModified).toBe(0);
  });

  it('detects the fallback language from the source when the last marker is removed', async () => {
    const override = { '.json': 'javascript' };
    const root = fixture('live', layout, override);
    const final = fixture('cold', undefined, override);
    for (const dir of [root, final]) write(dir, template, `// @flow\n${json}`);
    const live = await index(root);
    const cold = await index(final);
    expect(live.getFile(template)?.language).toBe('liquid');
    expect(cold.getFile(template)?.language).toBe('tsx');
    fs.unlinkSync(path.join(root, layout));
    await live.sync({ paths: [template] });
    expect(fileGraph(live, template)).toEqual(fileGraph(cold, template));
    expect((await live.sync({ paths: [template] })).filesModified).toBe(0);
  });

  it('shares marker lookups across templates and checks again on the next sync', async () => {
    const root = fixture('live', layout);
    for (let i = 0; i < 40; i++) write(root, `templates/customers/page-${i}.json`, json);
    const live = await index(root);
    const stat = vi.spyOn(fs, 'statSync');
    const layoutFile = path.join(root, layout);
    const schemaFile = path.join(root, schema);
    const count = (file: string) => stat.mock.calls.filter(([p]) => p === file).length;

    expect((await live.sync()).filesModified).toBe(0);
    expect(count(layoutFile)).toBe(1);
    expect(count(schemaFile)).toBe(0);

    stat.mockClear();
    fs.unlinkSync(layoutFile);
    expect((await live.sync()).filesModified).toBe(42);
    expect(count(layoutFile)).toBe(1);
    expect(count(schemaFile)).toBe(1);
    expect(live.getFile('templates/customers/page-39.json')?.language).toBe('yaml');
  });

  it.each(['EACCES', 'EIO'])('keeps indexed JSON when a marker lookup returns %s, then applies confirmed changes', async (code) => {
    const root = fixture('live', layout, {});
    const live = await index(root);
    const before = fileGraph(live, template);
    const marker = path.join(root, layout);
    const stat = fs.statSync;
    const exists = fs.existsSync;
    vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === marker) throw Object.assign(new Error('marker lookup failed'), { code });
      return stat(...args);
    }) as typeof fs.statSync);
    vi.spyOn(fs, 'existsSync').mockImplementation((p) => p === marker ? false : exists(p));

    const incomplete = await live.sync();
    expect(incomplete.failedFilePaths).toEqual(expect.arrayContaining([template, group]));
    expect((incomplete.permissionDeniedPaths ?? []).sort()).toEqual(code === 'EACCES' ? [group, template] : []);
    expect(fileGraph(live, template)).toEqual(before);

    // A known alternate marker is sufficient even when the layout probe fails.
    write(root, schema, '[]');
    const alternate = await live.sync({ paths: [template, group] });
    expect(alternate.failedFilePaths).toBeUndefined();
    expect(fileGraph(live, template)).toEqual(before);
    fs.unlinkSync(path.join(root, schema));

    // A denied marker does not override a real deletion or explicit exclusion.
    fs.unlinkSync(path.join(root, group));
    expect((await live.sync({ paths: [group] })).filesRemoved).toBe(1);
    config(root, {}, [layout, schema, 'codegraph.json', template]);
    const future = new Date(Date.now() + 2000);
    fs.utimesSync(path.join(root, 'codegraph.json'), future, future);
    expect((await live.sync()).filesRemoved).toBe(1);
    expect(live.getFile(template)).toBeFalsy();
  });
});
