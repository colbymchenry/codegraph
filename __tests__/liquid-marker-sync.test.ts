import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';
import { QueryBuilder } from '../src/db/queries';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const layout = 'layout/theme.liquid';
const schema = 'config/settings_schema.json';
const nested = 'themes/inner';
const deeper = `${nested}/examples/deeper`;
const template = 'templates/page.liquid';
const section = 'sections/menu.liquid';
const snippet = 'snippets/button.liquid';
const caller = `${nested}/${template}`;
const source = "{% section 'menu' %}\n{% render 'button' %}";
const markers = [
  { marker: layout, contents: '{{ content_for_layout }}' },
  { marker: schema, contents: '[]' },
];

const transitions = markers.flatMap(({ marker, contents }) => [
  { marker, contents, emptyMarker: 'missing' },
  { marker, contents, emptyMarker: 'directory' },
]);

describe('incremental Shopify theme ownership for Liquid callers', () => {
  let root: string;
  let graph: CodeGraph | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-liquid-marker-sync-')));
  });

  afterEach(() => {
    vi.restoreAllMocks();
    graph?.close();
    graph = undefined;
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(file: string, contents: string): void {
    const absolute = path.join(root, file);
    fs.mkdirSync(path.dirname(absolute), { recursive: true });
    fs.writeFileSync(absolute, contents);
  }

  function dependencies(file: string): string[] {
    return graph!.getFileDependencies(file).sort();
  }

  async function settle(): Promise<void> {
    const parsed: string[] = [];
    expect((await graph!.sync({ onProgress: ({ phase, currentFile }) => {
      if (phase === 'parsing' && currentFile) parsed.push(currentFile);
    } })).failedFilePaths).toBeUndefined();
    expect(parsed).not.toContain(caller);
    expect(parsed).not.toContain(`${deeper}/${template}`);
    const open = vi.spyOn(fs, 'openSync');
    try {
      expect(await graph!.sync()).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
      expect(open.mock.calls.some(([file]) => file === path.join(root, caller))).toBe(false);
    } finally {
      open.mockRestore();
    }
  }

  it('reuses recorded callers without looking up every unchanged template again', async () => {
    write(layout, '{{ content_for_layout }}');
    write(section, '<nav>Menu</nav>');
    write(snippet, '<button>Buy</button>');
    write(caller, source);
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
    expect(dependencies(caller)).toEqual([section, snippet]);

    graph.close();
    graph = CodeGraph.openSync(root);
    const lookup = vi.spyOn(QueryBuilder.prototype, 'getLiquidImportingFiles');
    expect(await graph.sync()).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(lookup.mock.calls.flatMap(([paths]) => paths)).not.toContain(caller);
    expect(dependencies(caller)).toEqual([section, snippet]);
  });

  it.each(['source', 'marker'])('evicts stale ownership left by an interrupted sync when the %s is unreadable', async (unreadable) => {
    const nestedMarker = `${nested}/${schema}`;
    write(layout, '{{ content_for_layout }}');
    write(section, '<nav>Outer</nav>');
    write(snippet, '<button>Outer</button>');
    write(caller, source);
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
    expect(dependencies(caller)).toEqual([section, snippet]);

    write(caller, '<p>No imports</p>');
    const interrupted = new Error('Interrupted before recording Shopify owners');
    const save = vi.spyOn(QueryBuilder.prototype, 'setShopifyJsonOwners').mockImplementationOnce(() => {
      throw interrupted;
    });
    await expect(graph.sync({ paths: [caller] })).rejects.toBe(interrupted);
    save.mockRestore();
    graph.close();
    graph = CodeGraph.openSync(root);
    expect(dependencies(caller)).toEqual([]);
    expect(graph['queries'].getShopifyJsonOwners().get(caller)).toBeNull();

    write(nestedMarker, '[]');
    const inaccessible = Object.assign(new Error('File unavailable'), { code: 'EACCES' });
    const open = fs.openSync;
    const stat = fs.statSync;
    if (unreadable === 'source') {
      vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
        if (file === path.join(root, caller)) throw inaccessible;
        return open(file, flags, mode);
      });
    } else {
      vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
        if (args[0] === path.join(root, nestedMarker)) throw inaccessible;
        return stat(...args);
      }) as typeof fs.statSync);
    }
    const result = await graph.sync({ paths: [caller] });
    expect(result.failedFilePaths).toBeUndefined();
    expect(result.permissionDeniedPaths).toBeUndefined();
    expect(graph['queries'].getShopifyJsonOwners().has(caller)).toBe(false);

    vi.restoreAllMocks();
    expect((await graph.sync({ paths: [caller] })).filesModified).toBe(0);
    expect(dependencies(caller)).toEqual([]);
    expect(graph['queries'].getShopifyJsonOwners().has(caller)).toBe(false);
  });

  it.each(transitions)('relinks an unchanged caller as its $marker goes from $emptyMarker to file and back', async ({ marker, contents, emptyMarker }) => {
    write(layout, '{{ content_for_layout }}');
    write(section, '<nav>Outer</nav>');
    write(snippet, '<button>Outer</button>');
    write(caller, source);
    write(`${nested}/${section}`, '<nav>Inner</nav>');
    write(`${deeper}/${layout}`, '{{ content_for_layout }}');
    write(`${deeper}/${template}`, source);
    write(`${deeper}/${section}`, '<nav>Deeper</nav>');
    write(`${deeper}/${snippet}`, '<button>Deeper</button>');

    const nestedMarker = `${nested}/${marker}`;
    const markerPath = path.join(root, nestedMarker);
    if (emptyMarker === 'directory') fs.mkdirSync(markerPath, { recursive: true });
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
    expect(dependencies(caller)).toEqual([section, snippet]);
    const deeperDependencies = [`${deeper}/${section}`, `${deeper}/${snippet}`];
    expect(dependencies(`${deeper}/${template}`)).toEqual(deeperDependencies);
    const mtime = fs.statSync(path.join(root, caller)).mtimeMs;

    if (emptyMarker === 'directory') fs.rmdirSync(markerPath);
    write(nestedMarker, contents);
    await settle();
    expect(dependencies(caller)).toEqual([`${nested}/${section}`]);
    expect(graph.getUnresolvedReferencesInFile(caller).map(({ referenceName }) => referenceName)).toContain(snippet);
    expect(dependencies(`${deeper}/${template}`)).toEqual(deeperDependencies);

    write(`${nested}/${snippet}`, '<button>Inner</button>');
    await settle();
    expect(dependencies(caller)).toEqual([`${nested}/${section}`, `${nested}/${snippet}`]);

    graph.close();
    graph = CodeGraph.openSync(root);
    fs.unlinkSync(markerPath);
    if (emptyMarker === 'directory') fs.mkdirSync(markerPath);
    await settle();
    expect(dependencies(caller)).toEqual([section, snippet]);
    expect(dependencies(`${deeper}/${template}`)).toEqual(deeperDependencies);
    expect(fs.statSync(path.join(root, caller)).mtimeMs).toBe(mtime);
  });

  it('defers a Liquid owner change outside the sync scope and while the caller is unreadable', async () => {
    const nestedMarker = `${nested}/${layout}`;
    const nestedSection = `${nested}/${section}`;
    const nestedSnippet = `${nested}/${snippet}`;
    write(layout, '{{ content_for_layout }}');
    write(nestedMarker, '{{ content_for_layout }}');
    write(section, '<nav>Outer</nav>');
    write(snippet, '<button>Outer</button>');
    write(nestedSection, '<nav>Inner</nav>');
    write(nestedSnippet, '<button>Inner</button>');
    write(caller, source);
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
    expect(dependencies(caller)).toEqual([nestedSection, nestedSnippet]);
    graph.close();
    graph = CodeGraph.openSync(root);

    fs.unlinkSync(path.join(root, nestedMarker));
    fs.unlinkSync(path.join(root, nestedSection));
    expect(await graph.sync({ paths: [nestedMarker, nestedSection] })).toMatchObject({ filesRemoved: 2 });
    expect(dependencies(caller)).toEqual([nestedSnippet]);

    const open = fs.openSync;
    const absoluteCaller = path.join(root, caller);
    const denied = vi.spyOn(fs, 'openSync').mockImplementation((file, flags, mode) => {
      if (file === absoluteCaller) throw Object.assign(new Error('caller unavailable'), { code: 'EACCES' });
      return open(file, flags, mode);
    });
    expect(await graph.sync({ paths: [caller] })).toMatchObject({
      failedFilePaths: [caller], permissionDeniedPaths: [caller], filesModified: 0,
    });
    expect(dependencies(caller)).toEqual([nestedSnippet]);
    denied.mockRestore();

    const recovered = await graph.sync({ paths: [caller] });
    expect(recovered.failedFilePaths).toBeUndefined();
    expect(recovered.filesModified).toBe(0);
    expect(dependencies(caller)).toEqual([section, snippet]);
    await settle();
    expect(dependencies(caller)).toEqual([section, snippet]);
  });
});
