import * as fs from 'fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CodeGraph } from '../src';

vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>() }));

const layout = 'layout/theme.liquid';
const schema = 'config/settings_schema.json';
const template = 'templates/page.json';
const section = 'sections/menu.liquid';
const nestedRoot = 'templates/catalog';
const nestedTemplate = `${nestedRoot}/${template}`;
const nestedSection = `${nestedRoot}/${section}`;
const markers = [
  { marker: layout, contents: '{{ content_for_layout }}' },
  { marker: schema, contents: '[]' },
];
const templateContents = JSON.stringify({
  sections: { main: { type: 'menu' } },
  order: ['main'],
});

describe('Shopify theme markers require regular files', () => {
  let root: string;
  let graph: CodeGraph | undefined;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cg-shopify-marker-file-')));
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

  function makeDirectory(file: string): void {
    fs.mkdirSync(path.join(root, file), { recursive: true });
  }

  function replaceWithDirectory(file: string): void {
    fs.unlinkSync(path.join(root, file));
    makeDirectory(file);
  }

  async function index(): Promise<CodeGraph> {
    graph = CodeGraph.initSync(root);
    expect((await graph.indexAll()).success).toBe(true);
    return graph;
  }

  it.each(markers)('does not classify JSON as Liquid on a fresh index with a $marker directory', async ({ marker }) => {
    makeDirectory(marker);
    write(template, templateContents);
    const indexed = await index();

    expect(indexed.getFile(template)).toBeFalsy();
  });

  it.each(markers)('drops unchanged template JSON after sync replaces the $marker file with a directory', async ({ marker, contents }) => {
    write(marker, contents);
    write(template, templateContents);
    write(section, '<nav>Menu</nav>');
    const indexed = await index();
    expect(indexed.getFile(template)?.language).toBe('liquid');
    expect(indexed.getFileDependencies(template)).toEqual([section]);

    replaceWithDirectory(marker);
    await indexed.sync();

    expect(indexed.getFile(template)).toBeFalsy();
    expect(indexed.getFileDependents(section)).not.toContain(template);
  });

  it('uses the outer theme on a fresh index with a directory at the inner layout marker', async () => {
    write(layout, '{{ content_for_layout }}');
    write(section, '<nav>Outer</nav>');
    write(nestedSection, '<nav>Inner</nav>');
    write(nestedTemplate, templateContents);
    makeDirectory(`${nestedRoot}/${layout}`);
    const indexed = await index();

    expect(indexed.getFileDependencies(nestedTemplate)).toEqual([section]);
  });

  it('retargets the unchanged nested template after sync replaces its layout marker with a directory', async () => {
    const nestedLayout = `${nestedRoot}/${layout}`;
    write(layout, '{{ content_for_layout }}');
    write(nestedLayout, '{{ content_for_layout }}');
    write(section, '<nav>Outer</nav>');
    write(nestedSection, '<nav>Inner</nav>');
    write(nestedTemplate, templateContents);
    const indexed = await index();
    expect(indexed.getFileDependencies(nestedTemplate)).toEqual([nestedSection]);

    replaceWithDirectory(nestedLayout);
    expect((await indexed.sync()).failedFilePaths).toBeUndefined();

    expect(indexed.getFile(nestedTemplate)?.language).toBe('liquid');
    expect(indexed.getFileDependencies(nestedTemplate)).toEqual([section]);
    expect(indexed.getFileDependents(nestedSection)).not.toContain(nestedTemplate);
  });

  it.each([nestedTemplate, `${nestedRoot}/sections/header-group.json`])(
    'uses the outer theme for %s when the inner layout is inaccessible and the schema is a directory',
    async (file) => {
      write(schema, '[]');
      write(section, '<nav>Outer</nav>');
      write(nestedSection, '<nav>Inner</nav>');
      write(file, templateContents);
      makeDirectory(`${nestedRoot}/${schema}`);

      const innerLayout = path.join(root, nestedRoot, layout);
      const stat = fs.statSync;
      vi.spyOn(fs, 'statSync').mockImplementation(((...args: Parameters<typeof fs.statSync>) => {
        if (args[0] === innerLayout) throw Object.assign(new Error('marker unavailable'), { code: 'EACCES' });
        return stat(...args);
      }) as typeof fs.statSync);

      const indexed = await index();
      expect(indexed.getFile(file)?.language).toBe('liquid');
      expect(indexed.getFileDependencies(file)).toEqual([section]);
      expect(await indexed.sync({ paths: [file] })).toMatchObject({
        failedFilePaths: [file],
        permissionDeniedPaths: [file],
      });
      expect(indexed.getFileDependencies(file)).toEqual([section]);
    },
  );

  it.each(markers)('resolves a Liquid template to the outer theme when the inner $marker is a directory', async ({ marker }) => {
    const file = `${nestedRoot}/templates/page.liquid`;
    write(layout, '{{ content_for_layout }}');
    write(section, '<nav>Outer</nav>');
    write(nestedSection, '<nav>Inner</nav>');
    write(file, "{% section 'menu' %}");
    makeDirectory(`${nestedRoot}/${marker}`);

    const indexed = await index();
    expect(indexed.getFileDependencies(file)).toEqual([section]);
  });

  it.each([
    { first: 'production', production: 'a', mocks: 'z/__mocks__' },
    { first: 'mock', production: 'z', mocks: 'a/__mocks__' },
  ])('uses each Liquid template’s own theme when the $first template resolves first', async ({ production, mocks }) => {
    const file = 'templates/feature.liquid';
    const nav = 'sections/nav.liquid';
    const button = 'snippets/button.liquid';
    for (const theme of [production, mocks]) {
      write(`${theme}/${layout}`, '{{ content_for_layout }}');
      write(`${theme}/${nav}`, '<nav>Menu</nav>');
      write(`${theme}/${button}`, '<button>Open</button>');
      write(`${theme}/${file}`, "{% section 'nav' %}\n{% render 'button' %}");
    }

    const indexed = await index();
    for (const theme of [production, mocks]) {
      expect(indexed.getFileDependencies(`${theme}/${file}`).sort()).toEqual([
        `${theme}/${nav}`,
        `${theme}/${button}`,
      ]);
    }
  });

  it('accepts the settings schema file alongside a layout marker directory', async () => {
    makeDirectory(layout);
    write(schema, '[]');
    write(template, templateContents);
    write(section, '<nav>Menu</nav>');
    const indexed = await index();

    expect(indexed.getFile(template)?.language).toBe('liquid');
    expect(indexed.getFileDependencies(template)).toEqual([section]);
  });

  it.skipIf(process.platform === 'win32')('accepts a marker symlink to a regular file', async () => {
    write('theme.txt', '{{ content_for_layout }}');
    makeDirectory('layout');
    fs.symlinkSync('../theme.txt', path.join(root, layout));
    write(template, templateContents);
    write(section, '<nav>Menu</nav>');
    const indexed = await index();

    expect(indexed.getFile(template)?.language).toBe('liquid');
    expect(indexed.getFileDependencies(template)).toEqual([section]);
    expect(await indexed.sync()).toMatchObject({ filesAdded: 0, filesModified: 0, filesRemoved: 0 });
    expect(indexed.getFileDependencies(template)).toEqual([section]);
  });
});
