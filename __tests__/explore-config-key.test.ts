import { afterAll, beforeAll, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { ToolHandler } from '../src/mcp/tools';

let dir: string;
let cg: CodeGraph | undefined;
const applicationYaml = [
  'demo:',
  '  yamlToken: ExampleMarker04',
  '  yamlNeighbor: ExampleMarker05',
].join('\n');
const configReferences = [
  ['shop.services.yml', 'yaml', 2],
  ['shop.prefs', 'yaml', 2],
  ['shop.vars', 'properties', 1],
] as const;

beforeAll(async () => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-explore-config-key-'));
  fs.writeFileSync(path.join(dir, 'pom.xml'), [
    '<project><dependencies><dependency>',
    '<groupId>org.springframework.boot</groupId><artifactId>spring-boot-starter</artifactId>',
    '</dependency></dependencies></project>',
  ].join(''));
  fs.writeFileSync(path.join(dir, 'application.properties'), [
    'demo.token=ExampleMarker01',
    'demo.mixedSetting=ExampleMarker02',
    'demo.neighbor=ExampleMarker03',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'application.yml'), applicationYaml);
  fs.writeFileSync(path.join(dir, 'settings.ts'), [
    "export const mixedSetting = 'code default';",
    'export function readDefaultSetting() { return mixedSetting; }',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'Config.java'), [
    'import org.springframework.beans.factory.annotation.Value;',
    'public class Config {',
    '  @Value("${demo.token}") private String token;',
    '  public String showConfig() { return token; }',
    '}',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'composer.json'), '{"name":"drupal/shop","type":"drupal-module"}');
  fs.writeFileSync(path.join(dir, 'shop.info.yml'), 'name: Shop\ntype: module\n');
  fs.writeFileSync(path.join(dir, 'shop.services.yml'), [
    'services:',
    "  shop.cart: { class: Drupal\\shop\\Cart, arguments: ['ExampleMarker06'] }",
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'Cart.php'), '<?php\nnamespace Drupal\\shop;\nclass Cart {}\n');
  fs.writeFileSync(path.join(dir, 'codegraph.json'), '{"extensions":{".prefs":"yaml",".vars":"properties"}}');
  fs.writeFileSync(path.join(dir, 'shop.prefs'), 'shop:\n  cart: ExampleMarker07\n');
  fs.writeFileSync(path.join(dir, 'shop.vars'), 'shop.cart=ExampleMarker08\n');
  fs.mkdirSync(path.join(dir, 'conf'));
  fs.writeFileSync(path.join(dir, 'conf', 'routes'), 'GET /config controllers.Config.showConfig()\n');
  cg = CodeGraph.initSync(dir);
  await cg.indexAll();

  // Config aliases are indexed as data. Link synthetic nodes in those files
  // to the class, alongside the reference the Drupal resolver already emits.
  const cart = cg.getNodesByName('Cart').find((node) => node.kind === 'class')!;
  const db = cg['db'].getDb();
  const insertNode = db.prepare(`
    INSERT INTO nodes (id, kind, name, qualified_name, file_path, language,
                       start_line, end_line, start_column, end_column, updated_at)
    VALUES (?, 'constant', 'cart', 'shop.cart', ?, ?, ?, ?, 0, 0, 0)
  `);
  const insertReference = db.prepare("INSERT INTO edges (source, target, kind, line, col) VALUES (?, ?, 'references', ?, 0)");
  for (const [file, language, line] of configReferences.slice(1)) {
    const id = `fixture:${file}`;
    insertNode.run(id, file, language, line, line);
    insertReference.run(id, cart.id, line);
  }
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

async function withoutFileRecords(files: readonly string[], check: () => Promise<void>): Promise<void> {
  const db = cg!['db'].getDb();
  db.exec('SAVEPOINT missing_file_records');
  try {
    const deleteFile = db.prepare('DELETE FROM files WHERE path = ?');
    for (const file of files) {
      expect(deleteFile.run(file).changes).toBe(1);
      expect(cg!.getFile(file)).toBeNull();
    }
    await check();
  } finally {
    db.exec('ROLLBACK TO missing_file_records');
    db.exec('RELEASE missing_file_records');
  }
}

it.each([
  ['demo.token', 'application.properties:1'],
  ['demo.yamlToken', 'application.yml:2'],
])('shows the key and location for %s without its value or nearby values', async (key, location) => {
  const text = await explore(key);
  expect(text).toContain(`\`${key}\``);
  expect(text).toContain(location);
  expect(text).not.toMatch(/ExampleMarker0[1-6]/);
});

it('labels the original line as indexed when a config key moves after indexing', async () => {
  const file = path.join(dir, 'application.yml');
  fs.writeFileSync(file, '# Added after indexing\n' + applicationYaml);
  try {
    const text = await explore('demo.yamlToken');
    expect(text).toContain('`demo.yamlToken`');
    expect(text).toContain('indexed at `application.yml:2`');
    expect(text).not.toContain('defined at `application.yml:2`');
    expect(text).not.toMatch(/ExampleMarker0[45]/);
  } finally {
    fs.writeFileSync(file, applicationYaml);
  }
});

it('shows the key and the code when a config key and code share a name', async () => {
  const text = await explore('mixedSetting');
  expect(text).toContain('`demo.mixedSetting`');
  expect(text).toContain('application.properties:2');
  expect(text).toContain("export const mixedSetting = 'code default';");
  expect(text).not.toMatch(/ExampleMarker0[1-6]/);
});

it('shows where a config file refers to code without quoting the config line', async () => {
  const text = await explore('Cart');
  expect(text).toContain('defined at `Cart.php:3`');
  expect(text).toContain('`shop.services.yml:2`');
  expect(text).not.toMatch(/ExampleMarker0[1-8]/);
});

it('withholds configuration reference excerpts when indexed file metadata is missing', async () => {
  const checkReferences = async () => {
    const text = await explore('Cart');
    expect(text).toContain('defined at `Cart.php:3`');
    for (const [file, , line] of configReferences) expect(text).toContain(`\`${file}:${line}\``);
    expect(text).not.toMatch(/ExampleMarker0[6-8]/);
  };
  await withoutFileRecords(configReferences.map(([file]) => file), checkReferences);
  for (const [file, language] of configReferences) expect(cg!.getFile(file)?.language).toBe(language);
  await checkReferences();
});

it('still shows an ordinary definition when its file metadata is missing', async () => {
  await withoutFileRecords(['settings.ts'], async () => {
    const text = await explore('readDefaultSetting');
    expect(text).toContain('**`readDefaultSetting`** (function) — defined at `settings.ts:2`');
    expect(text).toContain('2\texport function readDefaultSetting() { return mixedSetting; }');
  });
});

it('still shows the source for an ordinary symbol', async () => {
  const text = await explore('readDefaultSetting');
  expect(text).toContain('**`readDefaultSetting`** (function) — defined at `settings.ts:2`');
  expect(text).toContain('2\texport function readDefaultSetting() { return mixedSetting; }');
  expect(text).not.toMatch(/ExampleMarker0[1-6]/);
});

it('still quotes Play routes, which are indexed through the YAML parser path', async () => {
  const text = await explore('Config.showConfig');
  expect(text).toContain('defined at `Config.java:4`');
  expect(text).toContain('`conf/routes:1`: `GET /config controllers.Config.showConfig()`');
});
