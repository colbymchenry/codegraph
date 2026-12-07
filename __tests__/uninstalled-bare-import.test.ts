import { afterEach, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

async function callTargets(files: Record<string, string>): Promise<string[]> {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-uninstalled-import-'));
  roots.push(root);
  for (const [name, content] of Object.entries(files)) {
    const file = path.join(root, name);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, content);
  }
  const graph = await CodeGraph.init(root, { index: true });
  try {
    const entry = graph.getNodesInFile('src/main.ts').find((node) => node.name === 'entry');
    expect(entry).toBeDefined();
    return graph.getOutgoingEdgesFrom([entry!.id])
      .filter((edge) => edge.kind === 'calls')
      .map((edge) => graph.getNode(edge.target)?.filePath ?? '')
      .sort();
  } finally {
    graph.close();
  }
}

describe('bare imports without installed packages', () => {
  it.each([true, false])('does not link an unrelated namesake (manifest present: %s)', async (manifest) => {
    const files: Record<string, string> = {
      'src/main.ts': "import { useForm } from 'react-hook-form';\nexport function entry() { return useForm(); }\n",
      'src/decoy.ts': 'export function useForm() { return 42; }\n',
    };
    if (manifest) files['package.json'] = JSON.stringify({ name: 'app', dependencies: { react: '^18.0.0' } });
    expect(await callTargets(files)).not.toContain('src/decoy.ts');
  });

  it('still links a bare alias that resolves to an indexed file', async () => {
    expect(await callTargets({
      'tsconfig.json': JSON.stringify({ compilerOptions: { baseUrl: '.', paths: { 'helpers/*': ['src/helpers/*'] } } }),
      'src/main.ts': "import { useForm } from 'helpers/forms';\nexport function entry() { return useForm(); }\n",
      'src/helpers/forms.ts': 'export function useForm() { return 1; }\n',
      'src/decoy.ts': 'export function useForm() { return 42; }\n',
    })).toContain('src/helpers/forms.ts');
  });

  it.each([
    ['Deno import map', 'deno.json', JSON.stringify({ imports: { helpers: './src/helpers/forms.ts' } })],
    ['Webpack alias', 'webpack.config.js', "module.exports = { resolve: { alias: { helpers: require('path').resolve(__dirname, 'src/helpers/forms.ts') } } };\n"],
    ['Webpack path binding', 'webpack.config.js', "const path = require('path');\nmodule.exports = { resolve: { alias: { helpers: path.resolve(__dirname, 'src/helpers/forms.ts') } } };\n"],
  ])('follows %s rather than a same-named decoy', async (_name, config, contents) => {
    expect(await callTargets({
      [config]: contents,
      'src/main.ts': "import { useForm } from 'helpers';\nexport function entry() { return useForm(); }\n",
      'src/helpers/forms.ts': 'export function useForm() { return 1; }\n',
      'src/decoy.ts': 'export function useForm() { return 42; }\n',
    })).toEqual(['src/helpers/forms.ts']);
  });

  it('uses the longest Deno import-map prefix, including JSONC comments', async () => {
    expect(await callTargets({
      'deno.jsonc': '{\n // nearest mapping wins\n "imports": {"helpers/": "./src/wrong/", "helpers/forms/": "./src/right/",},\n}',
      'src/main.ts': "import { useForm } from 'helpers/forms/field.ts';\nexport function entry() { return useForm(); }\n",
      'src/right/field.ts': 'export function useForm() { return 1; }\n',
      'src/wrong/forms/field.ts': 'export function useForm() { return 42; }\n',
      'src/decoy.ts': 'export function useForm() { return 0; }\n',
    })).toEqual(['src/right/field.ts']);
  });

  it('honors a Deno config import key without a trailing slash for a subpath', async () => {
    expect(await callTargets({
      'deno.json': JSON.stringify({ imports: { helpers: './src/helpers' } }),
      'src/main.ts': "import { useForm } from 'helpers/forms.ts';\nexport function entry() { return useForm(); }\n",
      'src/helpers/forms.ts': 'export function useForm() { return 1; }\n',
      'src/decoy.ts': 'export function useForm() { return 42; }\n',
    })).toEqual(['src/helpers/forms.ts']);
  });

  it('uses the matching Deno scope before a global import', async () => {
    expect(await callTargets({
      'deno.json': JSON.stringify({
        imports: { helpers: './global/forms.ts' },
        scopes: { './src/': { helpers: './scoped/forms.ts' } },
      }),
      'src/main.ts': "import { useForm } from 'helpers';\nexport function entry() { return useForm(); }\n",
      'global/forms.ts': 'export function useForm() { return 1; }\n',
      'scoped/forms.ts': 'export function useForm() { return 2; }\n',
    })).toEqual(['scoped/forms.ts']);
  });

  it('does not fall back to a global local mapping when a Deno scope maps the name externally', async () => {
    expect(await callTargets({
      'deno.json': JSON.stringify({
        imports: { helpers: './global/forms.ts' },
        scopes: { './src/': { helpers: 'npm:some-remote-package' } },
      }),
      'src/main.ts': "import { useForm } from 'helpers';\nexport function entry() { return useForm(); }\n",
      'global/forms.ts': 'export function useForm() { return 1; }\n',
    })).toEqual([]);
  });

  it('does not treat a scoped external Deno alias as a local project import', async () => {
    expect(await callTargets({
      'deno.json': JSON.stringify({
        imports: { '@/': './global/' },
        scopes: { './src/': { '@/': 'npm:some-remote-package/' } },
      }),
      'src/main.ts': "import { useForm } from '@/forms.ts';\nexport function entry() { return useForm(); }\n",
      'global/forms.ts': 'export function useForm() { return 1; }\n',
    })).toEqual([]);
  });

  it.each([
    "module.exports = { resolve: { alias: { helpers: require('path').resolve(__dirname, 'src/helpers/forms.ts'), helpers: process.env.TARGET } } };",
    "module.exports = { resolve: { alias: { helpers: require('path').resolve(__dirname, 'src/helpers/forms.ts'), ...other } } };",
    "module.exports = { resolve: { alias: { helpers: require('path').resolve(__dirname, 'src/helpers/forms.ts') } } }; module.exports.resolve.alias.helpers = other;",
  ])('does not guess a Webpack alias that can be overwritten', async (config) => {
    expect(await callTargets({
      'webpack.config.js': config,
      'src/main.ts': "import { useForm } from 'helpers';\nexport function entry() { return useForm(); }\n",
      'src/helpers/forms.ts': 'export function useForm() { return 1; }\n',
      'src/decoy.ts': 'export function useForm() { return 42; }\n',
    })).toEqual([]);
  });
});
