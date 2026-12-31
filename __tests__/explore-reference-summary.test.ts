import { afterAll, beforeAll, expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';

let dir: string;
let cg: CodeGraph | undefined;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-explore-reference-summary-'));
  const files = {
    'composer.json': '{"name":"drupal/kitchen","type":"drupal-module"}',
    'kitchen.info.yml': 'name: Kitchen\ntype: module\n',
    'kitchen.services.yml': [
      'services:',
      "  kitchen.first: { class: Drupal\\kitchen\\Oven, arguments: ['FixtureValueOne'] }",
      "  kitchen.second: { class: Drupal\\kitchen\\Oven, arguments: ['FixtureValueTwo'] }",
      "  kitchen.third: { class: Drupal\\kitchen\\Oven, arguments: ['FixtureValueThree'] }",
    ].join('\n'),
    'Oven.php': '<?php\nnamespace Drupal\\kitchen;\nclass Oven {}\nfunction heat() { return new Oven(); }\n',
    'pom.xml': [
      '<project><dependencies><dependency>',
      '<groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter</artifactId>',
      '</dependency></dependencies></project>',
    ].join(''),
    'application.properties': 'shop.receiptNumber=FixtureValueFour\n',
    'application.yml': 'audit:\n  receiptNumber: FixtureValueFive\n',
    'order.ts': [
      'export const receiptNumber = 321;',
      'export function placeOrder() { return receiptNumber; }',
      'export function plainlyUsed() { return 4; }',
      'export function usePlain() { return plainlyUsed(); }',
      'export function usedInTest() { return 5; }',
      'export function unusedHere() { return 6; }',
      'export function onlyImported() { return 7; }',
    ].join('\n'),
    'import-only.ts': "import { onlyImported } from './order';\n",
    'repeats.ts': [
      'export function repeatedlyUsed() { return 7; }',
      ...Array.from({ length: 45 }, (_, index) =>
        `export function caller${index}() { return repeatedlyUsed(); }`),
    ].join('\n'),
    'order.test.ts': [
      "import { usedInTest } from './order';",
      "it('returns five', () => {",
      '  expect(usedInTest()).toBe(5);',
      '});',
    ].join('\n'),
  };
  for (const [filePath, contents] of Object.entries(files)) {
    fs.writeFileSync(path.join(dir, filePath), contents);
  }
  cg = CodeGraph.initSync(dir);
  expect((await cg.indexAll()).success).toBe(true);
}, 120_000);

afterAll(() => {
  cg?.destroy();
  if (dir) fs.rmSync(dir, { recursive: true, force: true });
});

async function explore(query: string): Promise<string> {
  const result = await new ToolHandler(cg!).execute('codegraph_explore', { query });
  expect(result.isError ?? false).toBe(false);
  return result.content.map((entry) => entry.text).join('\n');
}

it('counts only shown excerpts when configuration references are location-only', async () => {
  const text = await explore('Oven');
  expect(text).toContain('defined at `Oven.php:3`');
  expect(text).toContain('`Oven.php:4`: `function heat() { return new Oven(); }`');
  for (const line of [2, 3, 4]) {
    expect(text).toContain(`\`kitchen.services.yml:${line}\`\n`);
  }
  expect(text).not.toContain('FixtureValue');
  expect(text).toContain('Source excerpts shown for 1 of 4 usage sites found for this definition.');
  expect(text).not.toMatch(/Read of every site|grep for the name/);
});

it('scopes each reference summary to its own same-named definition', async () => {
  const text = await explore('receiptNumber');
  expect(text).toContain('**3 definitions named `receiptNumber`**');
  const sections = text.split('\n---\n');
  expect(sections).toHaveLength(3);
  expect(sections[0]).toContain('`shop.receiptNumber`');
  expect(sections[1]).toContain('`audit.receiptNumber`');
  for (const section of sections.slice(0, 2)) {
    expect(section).toContain('no usage sites found for this definition.');
    expect(section).toContain('Configuration values withheld.');
  }
  expect(sections[2]).toContain('`order.ts:2`: `export function placeOrder() { return receiptNumber; }`');
  expect(sections[2]).toContain('Source excerpts shown for 1 of 1 usage site found for this definition.');
  expect(text).not.toMatch(/anywhere in the code|every place that depends|FixtureValue/);
});

it('keeps test locations without presenting them as source excerpts', async () => {
  const text = await explore('usedInTest');
  expect(text).toContain('**In tests** (1 site, 1 file)');
  expect(text).toContain('- `order.test.ts`: 3');
  expect(text).not.toContain('expect(usedInTest()).toBe(5);');
  expect(text).toContain('Source excerpts shown for 0 of 1 usage site found for this definition.');
});

it('counts a shown source excerpt for an ordinary code reference', async () => {
  const text = await explore('plainlyUsed');
  expect(text).toContain('**Called by** (1 site, 1 file)');
  expect(text).toContain('`order.ts:4`: `export function usePlain() { return plainlyUsed(); }`');
  expect(text).toContain('Source excerpts shown for 1 of 1 usage site found for this definition.');
});

it('reports a genuine absence of reference sites locally', async () => {
  const text = await explore('unusedHere');
  expect(text).toContain('defined at `order.ts:6`');
  expect(text).toContain('no usage sites found for this definition.');
});

it('preserves an import location for a definition with no usage sites', async () => {
  const text = await explore('onlyImported');
  expect(text).toContain('no usage sites found for this definition.');
  expect(text).toContain('**Imported or re-exported in** `import-only.ts:1`');
  expect(text).not.toContain('Source excerpts shown');
});

it('counts the excerpts shown after the site cap is applied', async () => {
  const text = await explore('repeatedlyUsed');
  expect(text).toContain('**Called by** (45 sites, 1 file)');
  expect(text).toContain('+5 more sites in 1 file');
  expect(text.match(/^-[^\n]+repeatedlyUsed\(\)/gm)).toHaveLength(40);
  expect(text).toContain('Source excerpts shown for 40 of 45 usage sites found for this definition.');
});
