import * as fs from 'fs';
import { execFileSync } from 'node:child_process';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const layout = 'layout/theme.liquid';
const outerSection = 'sections/menu.liquid';
const nestedRoot = 'templates/catalog';
const nestedTemplate = `${nestedRoot}/templates/item.json`;
const nestedSection = `${nestedRoot}/sections/menu.liquid`;
const nestedMarker = `${nestedRoot}/config/settings_schema.json`;
const otherSection = 'example/sections/banner.liquid';
const explicitTemplate = 'templates/page.json';
const unrelated = 'tools/util.ts';

type Files = Record<string, string>;

function write(root: string, file: string, content: string): void {
  const fullPath = path.join(root, file);
  fs.mkdirSync(path.dirname(fullPath), { recursive: true });
  fs.writeFileSync(fullPath, content);
}

function templateWithSection(section: string): string {
  return JSON.stringify({ sections: { main: { type: section } }, order: ['main'] });
}

function snapshot(graph: CodeGraph, file: string) {
  const nodes = graph.getNodesInFile(file)
    .map(({ id, kind, name, startLine, startColumn }) => ({ id, kind, name, startLine, startColumn }));
  return {
    language: graph.getFile(file)?.language,
    nodes,
    references: graph.getOutgoingEdgesFrom(nodes.map(({ id }) => id), ['references'])
      .map(({ source, target, line, column }) => ({ source, target, line, column })),
    unresolved: graph.getUnresolvedReferencesInFile(file)
      .map(({ referenceName, referenceKind, line, column }) => ({ referenceName, referenceKind, line, column })),
  };
}

describe('sync after Shopify theme ownership changes', () => {
  let temp: string;
  let graphs: CodeGraph[];

  beforeEach(() => {
    temp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-shopify-owner-')));
    graphs = [];
  });

  afterEach(() => {
    vi.restoreAllMocks();
    for (const graph of graphs) graph.close();
    fs.rmSync(temp, { recursive: true, force: true });
  });

  async function index(dir: string, files: Files): Promise<CodeGraph> {
    const root = path.join(temp, dir);
    for (const [file, content] of Object.entries(files)) write(root, file, content);
    const graph = CodeGraph.initSync(root);
    graphs.push(graph);
    expect((await graph.indexAll()).success).toBe(true);
    return graph;
  }

  it.each([
    'full', 'denied', 'io-error', 'missing', 'denied-override', 'denied-outer', 'scoped', 'scoped-missing',
    'directory', 'denied-directory', 'denied-override-directory',
  ])('clears a deleted template owner left by an older index without a file row (%s)', async (mode) => {
    const root = path.join(temp, 'live');
    const template = path.join(root, nestedTemplate);
    const marker = path.join(root, nestedMarker);
    const options = mode.startsWith('scoped') ? { paths: [nestedTemplate] } : undefined;
    const directory = mode.endsWith('directory');
    const content = templateWithSection('menu');
    let live = await index('live', {
      'codegraph.json': JSON.stringify({
        exclude: ['codegraph.json', nestedMarker],
        extensions: mode.startsWith('denied-override') ? { '.json': 'liquid' } : {},
      }),
      ...(mode === 'denied-outer' ? { [layout]: '{{ content_for_layout }}' } : {}),
      [nestedMarker]: '[]',
      [nestedSection]: '<nav>Menu</nav>',
      [nestedTemplate]: content,
    });
    execFileSync('git', ['init', '-q'], { cwd: root });
    execFileSync('git', ['add', '--', nestedTemplate], { cwd: root });
    expect(live.getFileDependents(nestedSection)).toContain(nestedTemplate);

    // Older syncs could delete the file row but leave its owner on disk.
    live['queries'].deleteFile(nestedTemplate);
    const reopen = () => {
      live.close();
      graphs.pop();
      live = CodeGraph.openSync(root);
      graphs.push(live);
    };
    reopen();
    const owner = () => live['queries'].getShopifyJsonOwners().get(nestedTemplate);
    expect(live.getFile(nestedTemplate)).toBeNull();
    expect(owner()).toBe(nestedRoot);

    // A failed read alone must not discard the saved owner.
    const stat = fs.statSync;
    const denied = vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
      if (args[0] === template) throw Object.assign(new Error('template unavailable'), { code: 'EACCES' });
      return stat(...args);
    }) as typeof fs.statSync);
    expect((await live.sync(options)).failedFilePaths).toEqual([nestedTemplate]);
    expect(owner()).toBe(nestedRoot);
    denied.mockRestore();

    if (mode.endsWith('missing')) {
      fs.unlinkSync(marker);
      // A missing marker alone doesn't establish that a template is gone.
      await live.sync(options);
      expect(owner()).toBe(nestedRoot);
    } else if (mode.startsWith('denied') || mode === 'io-error') {
      const code = mode === 'io-error' ? 'EIO' : mode === 'denied-override-directory' ? 'EPERM' : 'EACCES';
      vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
        if (args[0] === marker) throw Object.assign(new Error('marker unavailable'), { code });
        return stat(...args);
      }) as typeof fs.statSync);
    }
    fs.unlinkSync(template);
    if (directory) {
      fs.mkdirSync(template);
      const cached = execFileSync('git', ['ls-files', '-z', '--cached'], { cwd: root, encoding: 'utf8' });
      expect(cached.split('\0')).toContain(nestedTemplate);
    }
    await live.sync({ paths: [nestedSection] });
    expect(owner()).toBe(nestedRoot);
    for (let i = 0; i < 2; i++) {
      const result = await live.sync(options);
      reopen();
      expect(result.failedFilePaths ?? []).toEqual([]);
      expect(result.permissionDeniedPaths ?? []).toEqual([]);
      expect(result.filesRemoved).toBe(0);
      expect(live.getFile(nestedTemplate)).toBeNull();
      expect(live.getFileDependents(nestedSection)).not.toContain(nestedTemplate);
      expect.soft(owner()).toBeUndefined();
    }

    vi.restoreAllMocks();
    if (directory) fs.rmdirSync(template);
    if (mode.endsWith('missing')) write(root, nestedMarker, '[]');
    write(root, nestedTemplate, content);
    expect((await live.sync()).filesAdded).toBe(1);
    expect(owner()).toBe(nestedRoot);
    expect(live.getFileDependents(nestedSection)).toContain(nestedTemplate);
  });

  it('uses the outer theme after a repeat full index rewrites a template and its nearer marker is gone', async () => {
    const marker = `${nestedRoot}/${layout}`;
    const sections = {
      [layout]: '{{ content_for_layout }}',
      [outerSection]: '<nav>Outer</nav>',
      [nestedSection]: '<nav>Nested</nav>',
    };
    let live = await index('live', { ...sections, [marker]: sections[layout], [nestedTemplate]: templateWithSection('before') });
    const root = path.join(temp, 'live');
    fs.unlinkSync(path.join(root, marker));
    write(root, nestedTemplate, templateWithSection('menu'));
    expect((await live.indexAll()).success).toBe(true);
    live.close();
    graphs.splice(graphs.indexOf(live), 1);
    live = CodeGraph.openSync(root);
    graphs.push(live);
    const fresh = await index('fresh', { ...sections, [nestedTemplate]: templateWithSection('menu') });
    expect(fresh.getFileDependencies(nestedTemplate)).toEqual([outerSection]);
    for (let i = 0; i < 2; i++) {
      await live.sync();
      expect(live.getFileDependencies(nestedTemplate)).toEqual([outerSection]);
    }
  });

  it.each([false, true])('retargets a freshly indexed template when its nearer marker disappears (interrupted: %s)', async (interrupted) => {
    const marker = `${nestedRoot}/${layout}`;
    const files = {
      [layout]: '{{ content_for_layout }}',
      [outerSection]: '<nav>Outer</nav>',
      [nestedSection]: '<nav>Nested</nav>',
      [nestedTemplate]: templateWithSection('menu'),
    };
    const fresh = await index('fresh', files);
    expect(fresh.getFileDependencies(nestedTemplate)).toEqual([outerSection]);

    const root = path.join(temp, 'live');
    for (const [file, content] of Object.entries({ ...files, [marker]: files[layout] })) write(root, file, content);
    let live = CodeGraph.initSync(root);
    graphs.push(live);
    let removed = false;
    const interruption = new Error('Index interrupted before resolving references');
    const indexing = live.indexAll({
      onProgress: ({ phase, current, total, currentFile }) => {
        if (interrupted && phase === 'resolving') throw interruption;
        if (removed || phase !== 'parsing' || current !== total || total === 0 || currentFile) return;
        fs.unlinkSync(path.join(root, marker));
        removed = true;
      },
    });
    if (interrupted) {
      await expect(indexing).rejects.toBe(interruption);
      expect(live.getIndexState()).toBe('indexing');
      expect(live.getPendingReferenceCount()).toBeGreaterThan(0);
    } else {
      expect((await indexing).success).toBe(true);
    }
    expect(removed).toBe(true);
    expect(live.getFile(marker)).not.toBeNull();
    const indexed = snapshot(live, nestedTemplate);

    live.close();
    graphs.splice(graphs.indexOf(live), 1);
    live = CodeGraph.openSync(root);
    graphs.push(live);
    expect(await live.sync()).toMatchObject({ filesRemoved: 1 });
    const synced = snapshot(live, nestedTemplate);
    expect(await live.sync()).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(live.getPendingReferenceCount()).toBe(0);
    const expected = snapshot(fresh, nestedTemplate);
    expect(snapshot(live, nestedTemplate)).toEqual(expected);
    expect(live.getFileDependencies(nestedTemplate)).toEqual([outerSection]);
    expect(synced).toEqual(expected);
    if (!interrupted) expect(indexed).toEqual(expected);
  });

  it.each(['indexAll', 'indexFiles'] as const)('uses the new owner after %s updates an existing template', async (method) => {
    const marker = `${nestedRoot}/${layout}`;
    const initial = {
      [layout]: '{{ content_for_layout }}',
      [outerSection]: '<nav>Outer</nav>',
      [nestedTemplate]: templateWithSection('before'),
    };
    const updated = { [marker]: '{{ content_for_layout }}', [nestedTemplate]: templateWithSection('menu') };
    const local = '<nav>Local</nav>';
    const fresh = await index('fresh', { ...initial, ...updated, [nestedSection]: local });
    expect(fresh.getFileDependencies(nestedTemplate)).toEqual([nestedSection]);

    let live = await index('live', initial);
    const root = path.join(temp, 'live');
    for (const [file, content] of Object.entries(updated)) write(root, file, content);
    const result = method === 'indexAll' ? await live.indexAll() : await live.indexFiles([marker, nestedTemplate]);
    expect(result.success).toBe(true);
    expect(live.getFileDependencies(nestedTemplate)).toEqual([]);
    live.close();
    graphs.splice(graphs.indexOf(live), 1);
    live = CodeGraph.openSync(root);
    graphs.push(live);

    write(root, nestedSection, local);
    for (let i = 0; i < 2; i++) {
      await live.sync({ paths: [nestedSection] });
      expect(live.getFileDependencies(nestedTemplate)).toEqual([nestedSection]);
    }
  });

  it.each([
    {
      name: 'retargets a nested template when a nearer theme appears',
      file: nestedTemplate,
      marker: nestedMarker,
      markerContent: '[]',
      extensions: { '.json': 'yaml' },
      files: {
        [layout]: '{{ content_for_layout }}',
        [outerSection]: '<div>Outer menu</div>',
        [nestedSection]: '<div>Local menu</div>',
        [nestedTemplate]: templateWithSection('menu'),
      } as Files,
      before: [outerSection],
      after: [nestedSection],
      paths: undefined,
    },
    {
      name: 'clears a cross-theme link when an explicit Liquid template gains a theme',
      file: explicitTemplate,
      marker: layout,
      markerContent: '{{ content_for_layout }}',
      extensions: { '.json': 'liquid' },
      files: {
        'example/config/settings_schema.json': '[]',
        [otherSection]: '<div>Banner</div>',
        [explicitTemplate]: templateWithSection('banner'),
      } as Files,
      before: [otherSection],
      after: [],
      paths: [explicitTemplate, unrelated],
    },
  ])('$name', async ({ file, marker, markerContent, extensions, files, before, after, paths }) => {
    const initial: Files = {
      ...files,
      'codegraph.json': JSON.stringify({ extensions, exclude: ['codegraph.json', layout, nestedMarker] }),
      [unrelated]: 'export const indexValue = 1;',
    };
    let live = await index('live', initial);
    const withMarker = await index('with-marker', { ...initial, [marker]: markerContent });
    const withoutMarker = await index('without-marker', initial);
    const root = path.join(temp, 'live');
    const templatePath = path.join(root, file);
    const mtime = fs.statSync(templatePath).mtimeMs;
    expect(snapshot(live, file).language).toBe('liquid');
    expect(snapshot(withMarker, file).language).toBe('liquid');
    expect(live.getFileDependencies(file).sort()).toEqual(before);
    expect(withMarker.getFileDependencies(file).sort()).toEqual(after);

    const parsed: Array<string | undefined> = [];
    const syncOptions: NonNullable<Parameters<CodeGraph['sync']>[0]> = {
      paths,
      onProgress: ({ phase, currentFile }) => {
        if (phase === 'parsing') parsed.push(currentFile);
      },
    };

    write(root, marker, markerContent);
    if (marker === nestedMarker) {
      const markerPath = path.join(root, marker);
      const stat = fs.statSync;
      const denied = vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
        if (args[0] === markerPath) throw Object.assign(new Error('marker unavailable'), { code: 'EACCES' });
        return stat(...args);
      }) as typeof fs.statSync);
      const result = await live.sync(syncOptions);
      expect(result.failedFilePaths).toEqual([file]);
      expect(result.permissionDeniedPaths).toEqual([file]);
      expect(snapshot(live, file)).toEqual(snapshot(withoutMarker, file));
      denied.mockRestore();
    }
    expect((await live.sync(syncOptions)).failedFilePaths).toBeUndefined();
    expect(snapshot(live, file)).toEqual(snapshot(withMarker, file));
    expect(live.getFileDependencies(file).sort()).toEqual(after);
    expect(parsed).toEqual([]);

    parsed.length = 0;
    expect(await live.sync(syncOptions)).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(parsed).toEqual([]);

    // A new process must compare against the last indexed owner.
    live.close();
    graphs.splice(graphs.indexOf(live), 1);
    live = CodeGraph.openSync(root);
    graphs.push(live);
    fs.unlinkSync(path.join(root, marker));
    expect((await live.sync(syncOptions)).failedFilePaths).toBeUndefined();
    expect(snapshot(live, file)).toEqual(snapshot(withoutMarker, file));
    expect(live.getFileDependencies(file).sort()).toEqual(before);
    expect(parsed).toEqual([]);
    expect(fs.statSync(templatePath).mtimeMs).toBe(mtime);

    parsed.length = 0;
    expect(await live.sync(syncOptions)).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(parsed).toEqual([]);
  });

  it.each([false, true])('reads a removed marker from disk during scoped sync (content restored during parsing: %s)', async (restored) => {
    const group = 'sections/header-group.json';
    const files = {
      'codegraph.json': JSON.stringify({ extensions: { '.json': 'liquid' }, exclude: ['codegraph.json'] }),
      [group]: templateWithSection('banner'),
      [otherSection]: '<div>Banner</div>',
      'example/config/settings_schema.json': '[]',
    };
    const cold = await index('cold', files);
    const live = await index('live', { ...files, [layout]: '{{ content_for_layout }}' });
    expect(live.getFile(layout)?.language).toBe('liquid');
    expect(live.getFileDependencies(group)).toEqual([]);
    expect(cold.getFileDependencies(group)).toEqual([otherSection]);

    const root = path.join(temp, 'live');
    fs.unlinkSync(path.join(root, layout));
    if (restored) write(root, group, `${files[group]}\n`);
    const result = await live.sync({
      paths: [group],
      onProgress: ({ phase }) => {
        if (restored && phase === 'parsing') write(root, group, files[group]);
      },
    });
    expect(result.filesModified).toBe(restored ? 1 : 0);
    expect(result.failedFilePaths).toBeUndefined();
    expect(snapshot(live, group)).toEqual(snapshot(cold, group));
    expect(live.getFileDependencies(group)).toEqual([otherSection]);
  });

  it.each(['scoped-out', 'scoped-out-excluded', 'scoped-denied', 'full-denied'])('keeps the indexed theme while a section is removed (%s)', async (mode) => {
    const group = `${nestedRoot}/sections/group.json`;
    const marker = `${nestedRoot}/${layout}`;
    const scopedOut = mode.startsWith('scoped-out');
    const files = {
      'codegraph.json': JSON.stringify({ exclude: mode === 'scoped-out-excluded' ? [marker] : [] }),
      [layout]: '{{ content_for_layout }}',
      [marker]: '{{ content_for_layout }}',
      [group]: templateWithSection('menu'),
      [outerSection]: '<div>Outside</div>',
    };
    const cold = await index('cold', files);
    let live = await index('live', { ...files, [nestedSection]: '<div>Inside</div>' });
    const root = path.join(temp, 'live');
    const markerPath = path.join(root, marker);
    expect(live.getFileDependencies(group)).toEqual([nestedSection]);
    expect(cold.getFileDependencies(group)).toEqual([]);

    fs.unlinkSync(path.join(root, nestedSection));
    const stat = fs.statSync;
    const exists = fs.existsSync;
    if (scopedOut) fs.unlinkSync(markerPath);
    else {
      vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
        if (args[0] === markerPath || args[0] === path.dirname(markerPath)) {
          throw Object.assign(new Error('marker unavailable'), { code: 'EACCES' });
        }
        return stat(...args);
      }) as typeof fs.statSync);
      vi.spyOn(fs, 'existsSync').mockImplementation((file) => file === markerPath ? false : exists(file));
    }
    const paths = scopedOut ? [nestedSection] : mode === 'scoped-denied' ? [nestedSection, group] : undefined;
    await live.sync({ paths });
    const during = snapshot(live, group);
    vi.restoreAllMocks();
    if (scopedOut) write(root, marker, files[marker]);

    live.close();
    graphs.splice(graphs.indexOf(live), 1);
    live = CodeGraph.openSync(root);
    graphs.push(live);
    await live.sync();
    expect(snapshot(live, group)).toEqual(snapshot(cold, group));
    expect(during).toEqual(snapshot(cold, group));
    expect(await live.sync()).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(live.getFileDependencies(group)).toEqual([]);
  });
});
