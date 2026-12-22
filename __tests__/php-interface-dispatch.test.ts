/**
 * PHP interface dispatch (#3491).
 *
 * A call on an interface-typed receiver (`$this->notifier->send('hi')`,
 * `NotifierInterface $notifier`) resolves to the interface method, so the
 * flow stops at the interface and the class that implements it looks unused:
 * `codegraph callers EmailNotifier::send` returns nothing. The shared
 * interface-impl synthesis pass (Phase 5.5) already bridges this for Java,
 * Kotlin, C#, TS/JS, Swift, Scala, Go, Rust and C++ — PHP was simply not in
 * its language set, although PHP extraction already emits the `implements`
 * edges it reads (kernel `class_interface_clause`).
 *
 * These tests run the real `ifaceEdges` pass from `SYNTH_PASSES` against a
 * small in-memory graph (a structural `QueryBuilder` stand-in — no engine,
 * no SQLite), so they prove the pass itself, and that the graph it produces
 * makes the implementation's callers discoverable through the standard
 * `GraphTraverser` (`getCallSites` / `getCallers`), the same reads the CLI
 * and MCP `callers` use.
 *
 * Precision is the point: an edge is made ONLY where a real `implements` /
 * `extends` edge names the interface. A class that merely happens to have a
 * method of the same name gets no edge, and an interface with no
 * implementations fabricates none.
 */
import { describe, it, expect } from 'vitest';
import { SYNTH_PASSES } from '../src/resolution/callback-synthesizer';
import { GraphTraverser } from '../src/graph/traversal';
import type { QueryBuilder } from '../src/db/queries';
import type { ResolutionContext } from '../src/resolution/types';
import type { Edge, Node } from '../src/types';

describe('PHP interface dispatch (#3491)', () => {
  const FILE_IFACE = 'src/NotifierInterface.php';
  const FILE_EMAIL = 'src/EmailNotifier.php';
  const FILE_SMS = 'src/SmsNotifier.php';
  const FILE_THING = 'src/Thing.php';
  const FILE_UNRELATED = 'src/Unrelated.php';
  const FILE_ORPHAN = 'src/OrphanInterface.php';
  const FILE_BASE = 'src/BaseNotifier.php';
  const FILE_CHILD = 'src/ChildNotifier.php';
  const FILE_PLUGIN = 'src/Plugins.php';
  const FILE_CTRL = 'src/Controllers.php';

  /** The issue's fixture, plus a second implementation, a same-name outsider,
   *  an implementation-less interface, and an abstract-base `extends` pair. */
  const node = (
    id: string,
    kind: Node['kind'],
    name: string,
    qualifiedName: string,
    filePath: string,
    startLine: number,
    isStatic = false
  ): Node => ({
    id,
    kind,
    name,
    qualifiedName,
    filePath,
    language: 'php',
    startLine,
    endLine: startLine,
    startColumn: 0,
    endColumn: 1,
    updatedAt: 0,
    ...(isStatic ? { isStatic: true } : {}),
  });

  const nodes: Node[] = [
    node('interface:NotifierInterface', 'interface', 'NotifierInterface', 'NotifierInterface', FILE_IFACE, 1),
    node('method:NotifierInterface::send', 'method', 'send', 'NotifierInterface::send', FILE_IFACE, 2),
    node('class:EmailNotifier', 'class', 'EmailNotifier', 'EmailNotifier', FILE_EMAIL, 3),
    node('method:EmailNotifier::send', 'method', 'send', 'EmailNotifier::send', FILE_EMAIL, 4),
    node('class:SmsNotifier', 'class', 'SmsNotifier', 'SmsNotifier', FILE_SMS, 3),
    node('method:SmsNotifier::send', 'method', 'send', 'SmsNotifier::send', FILE_SMS, 4),
    node('class:Thing', 'class', 'Thing', 'Thing', FILE_THING, 3),
    node('method:Thing::run', 'method', 'run', 'Thing::run', FILE_THING, 6),
    node('class:Unrelated', 'class', 'Unrelated', 'Unrelated', FILE_UNRELATED, 3),
    node('method:Unrelated::send', 'method', 'send', 'Unrelated::send', FILE_UNRELATED, 4),
    node('interface:OrphanInterface', 'interface', 'OrphanInterface', 'OrphanInterface', FILE_ORPHAN, 1),
    node('method:OrphanInterface::ping', 'method', 'ping', 'OrphanInterface::ping', FILE_ORPHAN, 2),
    node('class:BaseNotifier', 'class', 'BaseNotifier', 'BaseNotifier', FILE_BASE, 3),
    node('method:BaseNotifier::send', 'method', 'send', 'BaseNotifier::send', FILE_BASE, 4),
    node('class:ChildNotifier', 'class', 'ChildNotifier', 'ChildNotifier', FILE_CHILD, 3),
    node('method:ChildNotifier::send', 'method', 'send', 'ChildNotifier::send', FILE_CHILD, 4),
    // Constructors and statics through an abstract parent (#3491 follow-up):
    // `parent::__construct()` / `parent::create()` resolve statically, so
    // bridging them would link every subclass to every other.
    node('class:PluginBase', 'class', 'PluginBase', 'PluginBase', FILE_PLUGIN, 2),
    node('method:PluginBase::__construct', 'method', '__construct', 'PluginBase::__construct', FILE_PLUGIN, 3),
    node('class:AlphaPlugin', 'class', 'AlphaPlugin', 'AlphaPlugin', FILE_PLUGIN, 5),
    node('method:AlphaPlugin::__construct', 'method', '__construct', 'AlphaPlugin::__construct', FILE_PLUGIN, 6),
    node('class:BetaPlugin', 'class', 'BetaPlugin', 'BetaPlugin', FILE_PLUGIN, 8),
    node('method:BetaPlugin::__construct', 'method', '__construct', 'BetaPlugin::__construct', FILE_PLUGIN, 9),
    node('class:ControllerBase', 'class', 'ControllerBase', 'ControllerBase', FILE_CTRL, 2),
    node('method:ControllerBase::create', 'method', 'create', 'ControllerBase::create', FILE_CTRL, 3, true),
    node('class:AlphaController', 'class', 'AlphaController', 'AlphaController', FILE_CTRL, 5),
    node('method:AlphaController::create', 'method', 'create', 'AlphaController::create', FILE_CTRL, 6, true),
    node('class:BetaController', 'class', 'BetaController', 'BetaController', FILE_CTRL, 8),
    node('method:BetaController::create', 'method', 'create', 'BetaController::create', FILE_CTRL, 9, true),
  ];

  const contains = (source: string, target: string): Edge => ({ source, target, kind: 'contains', provenance: 'tree-sitter' });

  // The committed graph, as extraction + resolution leave it: `contains`
  // edges, the `implements` / `extends` edges the kernel emits, and the one
  // resolved call — `Thing::run` on the interface method. Nothing yet links
  // the interface method to any implementation.
  const baseEdges: Edge[] = [
    contains('interface:NotifierInterface', 'method:NotifierInterface::send'),
    contains('class:EmailNotifier', 'method:EmailNotifier::send'),
    contains('class:SmsNotifier', 'method:SmsNotifier::send'),
    contains('class:Thing', 'method:Thing::run'),
    contains('class:Unrelated', 'method:Unrelated::send'),
    contains('interface:OrphanInterface', 'method:OrphanInterface::ping'),
    contains('class:BaseNotifier', 'method:BaseNotifier::send'),
    contains('class:ChildNotifier', 'method:ChildNotifier::send'),
    contains('class:PluginBase', 'method:PluginBase::__construct'),
    contains('class:AlphaPlugin', 'method:AlphaPlugin::__construct'),
    contains('class:BetaPlugin', 'method:BetaPlugin::__construct'),
    contains('class:ControllerBase', 'method:ControllerBase::create'),
    contains('class:AlphaController', 'method:AlphaController::create'),
    contains('class:BetaController', 'method:BetaController::create'),
    { source: 'class:EmailNotifier', target: 'interface:NotifierInterface', kind: 'implements', line: 3, provenance: 'tree-sitter' },
    { source: 'class:SmsNotifier', target: 'interface:NotifierInterface', kind: 'implements', line: 3, provenance: 'tree-sitter' },
    { source: 'class:ChildNotifier', target: 'class:BaseNotifier', kind: 'extends', line: 3, provenance: 'tree-sitter' },
    { source: 'class:AlphaPlugin', target: 'class:PluginBase', kind: 'extends', line: 5, provenance: 'tree-sitter' },
    { source: 'class:BetaPlugin', target: 'class:PluginBase', kind: 'extends', line: 8, provenance: 'tree-sitter' },
    { source: 'class:AlphaController', target: 'class:ControllerBase', kind: 'extends', line: 5, provenance: 'tree-sitter' },
    { source: 'class:BetaController', target: 'class:ControllerBase', kind: 'extends', line: 8, provenance: 'tree-sitter' },
    // `$this->notifier->send('hi')` in `Thing::run`, resolved to the interface.
    { source: 'method:Thing::run', target: 'method:NotifierInterface::send', kind: 'calls', line: 7, provenance: 'tree-sitter' },
  ];

  /** The only `QueryBuilder` / `ResolutionContext` surface the pass and the
   *  traverser read, over the in-memory node/edge lists above. */
  function fakeGraph(extraEdges: Edge[] = []) {
    const edges = [...baseEdges, ...extraEdges];
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const queries = {
      *iterateNodesByKind(kind: Node['kind']): IterableIterator<Node> {
        for (const n of nodes) if (n.kind === kind) yield n;
      },
      *iterateNodesByKindIn(
        kind: Node['kind'] | readonly Node['kind'][],
        languages: readonly string[]
      ): IterableIterator<Node> {
        const kinds = Array.isArray(kind) ? kind : [kind];
        for (const n of nodes) {
          if (kinds.includes(n.kind) && languages.includes(n.language)) yield n;
        }
      },
      getOutgoingEdges(sourceId: string, kinds?: readonly Edge['kind'][]): Edge[] {
        return edges.filter((e) => e.source === sourceId && (!kinds || kinds.includes(e.kind)));
      },
      getIncomingEdges(targetId: string, kinds?: readonly Edge['kind'][]): Edge[] {
        return edges.filter((e) => e.target === targetId && (!kinds || kinds.includes(e.kind)));
      },
      getNodeById(id: string): Node | null {
        return byId.get(id) ?? null;
      },
      getNodesByIds(ids: readonly string[]): Map<string, Node> {
        const out = new Map<string, Node>();
        for (const id of ids) {
          const n = byId.get(id);
          if (n) out.set(id, n);
        }
        return out;
      },
      getNodesByName(name: string): Node[] {
        return nodes.filter((n) => n.name === name);
      },
      insertEdges(more: Edge[]): void {
        edges.push(...more);
      },
    };
    const ctx = {
      getAllFiles: () => [FILE_IFACE, FILE_EMAIL, FILE_SMS, FILE_THING, FILE_UNRELATED, FILE_ORPHAN, FILE_BASE, FILE_CHILD, FILE_PLUGIN, FILE_CTRL],
      readFile: () => null,
      getNodesInFile: (filePath: string) => nodes.filter((n) => n.filePath === filePath),
      getNodeById: (id: string) => byId.get(id) ?? null,
    };
    return { queries: queries as unknown as QueryBuilder, ctx: ctx as unknown as ResolutionContext, edges };
  }

  const ifacePass = () => {
    const pass = SYNTH_PASSES.find((p) => p.name === 'ifaceEdges');
    expect(pass, 'ifaceEdges pass should be registered').toBeDefined();
    return pass!;
  };

  it('gates the ifaceEdges pass in for a PHP project', () => {
    const pass = ifacePass();
    const hasPhp = (...ls: string[]) => ls.some((l) => new Set(['php']).has(l));
    expect(pass.gate(hasPhp)).toBe(true);
    const hasNoPhp = (...ls: string[]) => ls.some((l) => new Set(['python']).has(l));
    expect(pass.gate(hasNoPhp)).toBe(false);
  });

  it('bridges the interface method to every implementing class (the issue fixture)', async () => {
    const { queries, ctx } = fakeGraph();
    const edges = await ifacePass().run(queries, ctx, async () => {});

    const to = (target: string) => edges.filter((e) => e.target === target);
    expect(to('method:EmailNotifier::send')).toHaveLength(1);
    expect(to('method:SmsNotifier::send')).toHaveLength(1);

    for (const e of [...to('method:EmailNotifier::send'), ...to('method:SmsNotifier::send')]) {
      expect(e.source).toBe('method:NotifierInterface::send');
      expect(e.kind).toBe('calls');
      expect(e.provenance).toBe('heuristic');
      expect((e.metadata as { synthesizedBy?: string } | undefined)?.synthesizedBy).toBe('interface-impl');
      expect((e.metadata as { via?: string } | undefined)?.via).toBe('send');
    }
    // The wiring site is the implementing method's own file and line.
    expect(
      (to('method:EmailNotifier::send')[0]!.metadata as { registeredAt?: string }).registeredAt
    ).toBe(`${FILE_EMAIL}:4`);

    // An abstract base reached through `extends` bridges the same way.
    expect(to('method:ChildNotifier::send')).toHaveLength(1);
    expect(to('method:ChildNotifier::send')[0]!.source).toBe('method:BaseNotifier::send');
  });

  it('does not bridge PHP constructors or static methods through a parent', async () => {
    // `parent::__construct()` and `parent::create()` resolve statically, so
    // a call through the parent never runs another subclass's method — but
    // the pass used to link the parent's method to every subclass's, so a
    // change to one constructor looked like it affected them all (#3491
    // follow-up, reported by @inth3shadows).
    const { queries, ctx } = fakeGraph();
    const edges = await ifacePass().run(queries, ctx, async () => {});

    for (const target of [
      'method:PluginBase::__construct',
      'method:AlphaPlugin::__construct',
      'method:BetaPlugin::__construct',
      'method:ControllerBase::create',
      'method:AlphaController::create',
      'method:BetaController::create',
    ]) {
      expect(edges.filter((e) => e.target === target)).toHaveLength(0);
      expect(edges.filter((e) => e.source === target)).toHaveLength(0);
    }

    // The pass still bridges the real dispatch case in the same run.
    expect(edges.filter((e) => e.target === 'method:EmailNotifier::send')).toHaveLength(1);
    expect(edges.filter((e) => e.target === 'method:ChildNotifier::send')).toHaveLength(1);
  });

  it('creates no edge for a same-name method with no implements edge', async () => {
    const { queries, ctx } = fakeGraph();
    const edges = await ifacePass().run(queries, ctx, async () => {});
    expect(edges.filter((e) => e.target === 'method:Unrelated::send')).toHaveLength(0);
    // And no edge out of an interface nobody implements.
    expect(edges.filter((e) => e.source === 'method:OrphanInterface::ping')).toHaveLength(0);
    // Every edge the pass makes is interface/base → real implementation.
    for (const e of edges) {
      expect(e.target).not.toBe('method:Unrelated::send');
    }
  });

  it('makes the implementation discoverable as called by the issue fixture', async () => {
    const { queries, ctx, edges } = fakeGraph();
    const traverser = new GraphTraverser(queries);

    // Before synthesis: `EmailNotifier::send` has no callers at all.
    expect(traverser.getCallers('method:EmailNotifier::send', 2)).toHaveLength(0);

    const synth = await ifacePass().run(queries, ctx, async () => {});
    expect(synth.length).toBeGreaterThan(0);
    // What synthesis persists: the merged edges go into the graph.
    (queries as unknown as { insertEdges(edges: Edge[]): void }).insertEdges(synth);

    // Direct callers (what `codegraph callers` lists): the interface method,
    // reached through the synthesized `interface → impl` hop.
    const direct = traverser.getCallSites('method:EmailNotifier::send', 'callers');
    expect(direct.map((r) => r.node.id)).toEqual(['method:NotifierInterface::send']);

    // One hop further, the call the issue reports: `run` reaches the
    // implementation through the interface method.
    const callers = traverser.getCallers('method:EmailNotifier::send', 2).map((c) => c.node.id);
    expect(callers).toContain('method:NotifierInterface::send');
    expect(callers).toContain('method:Thing::run');

    // The second implementation shares the same caller.
    expect(
      traverser.getCallers('method:SmsNotifier::send', 2).map((c) => c.node.id)
    ).toContain('method:Thing::run');

    // The unrelated namesake stays uncalled.
    expect(traverser.getCallers('method:Unrelated::send', 2)).toHaveLength(0);
    // No `calls` edge targets it — the one edge it has is its own `contains`
    // edge from its class, which is not a call.
    expect(edges.filter((e) => e.target === 'method:Unrelated::send' && e.kind === 'calls')).toHaveLength(0);
  });
});
