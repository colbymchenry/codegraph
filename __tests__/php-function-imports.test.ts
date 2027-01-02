import { expect, it } from 'vitest';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { CodeGraph } from '../src';

it('links PHP function calls through function imports and namespace prefixes (#4001)', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'php-functions-'));
  let cg: CodeGraph | undefined;
  try {
    for (const ns of ['Csv', 'Json']) {
      fs.writeFileSync(path.join(dir, ns + '.php'), `<?php
namespace App\\${ns};
function encode() {}
function pretty() {}
`);
    }
    fs.writeFileSync(path.join(dir, 'Page.php'), String.raw`<?php
namespace App;
use App\Json as J;
use function App\Csv\pretty as J;
use function App\Json\encode;
use function App\Json\pretty as nice;
use function App\Csv\{pretty as compactFormat};
use App\Json\{function pretty as indent, Options};
use function Vendor\missing as pretty;
class Page {
    function encode() {}
    function instance() { $this->encode(); }
    function imported() { encode(); }
    function aliased() { nice(); }
    function absolute() { \App\Json\pretty(); }
    function sameAlias() { J(); }
    function prefixed() { J\pretty(); }
    function relative() { Json\pretty(); }
    function grouped() { compactFormat(); }
    function mixed() { indent(); }
    function external() { pretty(); }
    function unknown() { \Vendor\pretty(); }
}
`);
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
    const calls = cg.getNodesInFile('Page.php').filter(n => n.kind === 'method').map(n => [
      n.name,
      cg!.getOutgoingEdgesFrom([n.id], ['calls']).map(e => cg!.getNode(e.target)?.qualifiedName),
    ]);
    expect(Object.fromEntries(calls)).toEqual({
      encode: [],
      instance: ['App::Page::encode'],
      imported: ['App\\Json::encode'],
      aliased: ['App\\Json::pretty'],
      absolute: ['App\\Json::pretty'],
      sameAlias: ['App\\Csv::pretty'],
      prefixed: ['App\\Json::pretty'],
      relative: ['App\\Json::pretty'],
      grouped: ['App\\Csv::pretty'],
      mixed: ['App\\Json::pretty'],
      external: [],
      unknown: [],
    });
  } finally {
    cg?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
