/**
 * PHP interface dispatch (#3491) — real-index regression.
 *
 * The pass-level suite in `php-interface-dispatch.test.ts` proves the
 * synthesis pass itself over a stand-in graph. This suite indexes the
 * reviewer's fixture for real (temp directory, real SQLite — no DB
 * mocking, per AGENTS.md) and asserts what the CLI actually answers:
 * `callers` reaches an implementation through its interface, while a
 * change to one subclass's constructor — or one subclass's static method —
 * affects only that method, never its siblings.
 *
 * Fixture and expectations are @inth3shadows' review of #3585
 * (2026-12-10): on the pre-fix branch both `impact` queries listed 3
 * affected symbols; after the fix each lists 1.
 */

import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

let tempDir: string;
let cg: CodeGraph | null = null;

afterEach(() => {
  cg?.close();
  cg = null;
  if (tempDir) fs.rmSync(tempDir, { recursive: true, force: true });
});

async function indexFixture(): Promise<CodeGraph> {
  tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-3491-index-'));
  const files: Record<string, string> = {
    'src/Notify.php': `<?php
interface NotifierInterface { public function send(string $msg): void; }
final class EmailNotifier implements NotifierInterface { public function send(string $msg): void {} }
final class Thing {
  public function __construct(private NotifierInterface $notifier) {}
  public function run(): void { $this->notifier->send('hi'); }
}
`,
    'src/Plugins.php': `<?php
abstract class PluginBase {
  public function __construct(array $cfg) {}
}
class AlphaPlugin extends PluginBase {
  public function __construct(array $cfg) { parent::__construct($cfg); }
}
class BetaPlugin extends PluginBase {
  public function __construct(array $cfg) { parent::__construct($cfg); }
}
`,
    'src/Controllers.php': `<?php
abstract class ControllerBase {
  public static function create($container) { return new static(); }
}
class AlphaController extends ControllerBase {
  public static function create($container) { return parent::create($container); }
}
class BetaController extends ControllerBase {
  public static function create($container) { return parent::create($container); }
}
`,
    'src/Abstract.php': `<?php
interface Sender { public function deliver(): void; }
abstract class BaseSender implements Sender {}
class SmtpSender extends BaseSender { public function deliver(): void {} }
function useSender(Sender $s): void { $s->deliver(); }
`,
  };
  for (const [rel, content] of Object.entries(files)) {
    const p = path.join(tempDir, rel);
    fs.mkdirSync(path.dirname(p), { recursive: true });
    fs.writeFileSync(p, content);
  }
  cg = await CodeGraph.init(tempDir, { index: true });
  cg.resolveReferences();
  return cg;
}

function methodId(graph: CodeGraph, qualifiedName: string): string {
  const n = graph.getNodesByKind('method').find((m) => m.qualifiedName === qualifiedName);
  expect(n, `method ${qualifiedName} should be indexed`).toBeDefined();
  return n!.id;
}

describe('PHP interface dispatch on a real index (#3491)', () => {
  it('reaches the implementation through its interface', async () => {
    const graph = await indexFixture();
    const send = methodId(graph, 'EmailNotifier::send');
    const callers = graph.getCallers(send, 2).map((c) => c.node.qualifiedName ?? c.node.name);
    expect(callers).toContain('NotifierInterface::send');
    expect(callers).toContain('Thing::run');
  });

  it('a change to one subclass constructor affects only that constructor', async () => {
    const graph = await indexFixture();
    const beta = methodId(graph, 'BetaPlugin::__construct');
    const impact = graph.getImpactRadius(beta, 3);
    expect([...impact.nodes.values()].map((n) => n.qualifiedName ?? n.name)).toEqual([
      'BetaPlugin::__construct',
    ]);
  });

  it('a change to one subclass static affects only that static', async () => {
    const graph = await indexFixture();
    const beta = methodId(graph, 'BetaController::create');
    const impact = graph.getImpactRadius(beta, 3);
    expect([...impact.nodes.values()].map((n) => n.qualifiedName ?? n.name)).toEqual([
      'BetaController::create',
    ]);
  });

  it('an interface implemented through an abstract parent stays unlinked (known limit)', async () => {
    // `SmtpSender` implements `Sender` only via `abstract BaseSender`, which
    // declares no `deliver` of its own — the pass has no base method to
    // bridge from, so the call through `Sender` still finds nothing. This is
    // the documented limit of #3491, not a regression: a follow-up would
    // need to walk the supertype chain for the declaring interface.
    const graph = await indexFixture();
    const deliver = methodId(graph, 'SmtpSender::deliver');
    expect(graph.getCallers(deliver, 2)).toHaveLength(0);
  });
});
