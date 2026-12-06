/**
 * Inertia prop → consumer edges.
 *
 * The `inertia` framework resolver turns each server-side prop key into a node.
 * This pass closes the other half of the boundary: it finds the page component
 * the prop is rendered into and links the symbols there that actually READ it.
 *
 * WHICH SYMBOLS COUNT IS THE FEATURE.
 *
 * A naive scan reports a field as used the moment its name appears anywhere in
 * the page's file — which includes the `interface Props { … }` that declares it.
 * Every correctly typed field is then "used" by its own declaration, so nothing
 * is ever orphaned and the feature silently reports success while finding
 * nothing. Only sloppy, untyped fields would ever surface.
 *
 * The discriminator has to be per-SYMBOL, not per-file, because one module
 * routinely holds both halves: a shared client types module exports the payload
 * declarations AND runtime helpers over them, and is imported as a value
 * namespace by live code. Excluding the file loses every genuine consumer of
 * those helpers; including it re-commits the error above. A path- or
 * extension-based rule gets it wrong in one direction or the other, and both
 * directions are silent.
 *
 * So each occurrence is attributed to the INNERMOST symbol whose line range
 * contains it, and that symbol's kind decides (see `isPropConsumer`): a
 * `type`/`interface` declaration is not a consumer of the field it declares; a
 * function or value that reads it is.
 *
 * Test files are deliberately NOT excluded. A rendered-page test is sometimes
 * the only thing asserting a field's wording — content behind a portal never
 * reaches a server-rendered string, so the test calls the composer directly —
 * and excluding them would make a genuinely consumed export look dead.
 */

import type { Edge, Node } from '../types';
import type { ResolutionContext } from './types';
import type { MaybeYield } from './cooperative-yield';
import { INERTIA_PROP_MARKER, clientCandidates, inertiaResolver } from './frameworks/inertia';
import { nodesAroundLineIn } from './nodes-around';
import { isPropConsumer, isTypeDeclaration } from './inertia-props';

/** Backstop only. */
const FANOUT_CAP = 20000;

/** Client component extensions Inertia resolves a page name to, most likely first. */
const PAGE_EXTENSIONS = ['.tsx', '.jsx', '.vue', '.svelte', '.ts', '.js'];

/** Every `pages/` directory segment in a path, case-insensitively. */
const PAGES_SEGMENT = /(?:^|\/)pages\//gi;

/**
 * Every page component in the project, by the page name that renders it.
 *
 * Inertia resolves `"Reports/Index"` against a pages directory, by
 * convention, so a file's page name is its path below a `pages/` segment,
 * without its extension — `assets/js/Pages/`, `resources/js/Pages/`,
 * `app/javascript/Pages/` and anything else a project chose. Requiring the
 * segment keeps an unrelated same-named module from being mistaken for the
 * page component.
 *
 * Built once from the file list, so a page is found with one lookup instead
 * of a pass over every file for each of six extensions. Where two files
 * claim a name, the more likely extension wins, then the shorter path —
 * deeper paths are usually variants (a `__tests__` copy, a storybook story).
 * Keys are lower-cased: the old tail match was case-insensitive and a page
 * name's case is the server author's, not the file system's.
 */
export function pageIndex(files: Iterable<string>): Map<string, string> {
  const best = new Map<string, { file: string; rank: number }>();
  for (const file of files) {
    const dot = file.lastIndexOf('.');
    if (dot < 0) continue;
    const rank = PAGE_EXTENSIONS.indexOf(file.slice(dot).toLowerCase());
    if (rank < 0) continue;
    PAGES_SEGMENT.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = PAGES_SEGMENT.exec(file)) !== null) {
      const key = file.slice(m.index + m[0].length, dot).toLowerCase();
      if (key) {
        const held = best.get(key);
        if (!held || rank < held.rank || (rank === held.rank && file.length < held.file.length)) {
          best.set(key, { file, rank });
        }
      }
      // A `pages/` nested under another (`Pages/admin/pages/X`) names the file again.
      PAGES_SEGMENT.lastIndex = m.index + m[0].length - 1;
    }
  }
  const out = new Map<string, string>();
  for (const [key, { file }] of best) out.set(key, file);
  return out;
}

/** The index key a page name is looked up under. */
function pageKey(page: string): string {
  return page.replace(/\\/g, '/').replace(/^\/+/, '').toLowerCase();
}

/** The file a page name renders into, or null. One-off form of `pageIndex`. */
export function findPageFile(page: string, files: readonly string[]): string | null {
  return pageIndex(files).get(pageKey(page)) ?? null;
}

/**
 * The symbol that reads a name on `line`: the innermost node holding the
 * line, or null when any node holding it is a type-level declaration. A
 * TypeScript interface's members are nodes of their own, so the innermost
 * node of `neverDrawn: string` inside `interface Props` is the member — a
 * `property`, which would count as a consumer — and the declaration would
 * make every typed prop look read. Being inside the declaration at all is
 * what decides.
 */
function consumerAt(nodes: readonly Node[], line: number): Node | null {
  let best: Node | null = null;
  for (const node of nodesAroundLineIn(nodes, line)) {
    if (node.kind === 'file') continue;
    const end = node.endLine ?? node.startLine;
    if (node.startLine > line || end < line) continue;
    if (isTypeDeclaration(node.kind)) return null;
    if (!best) { best = node; continue; }
    const bestSpan = (best.endLine ?? best.startLine) - best.startLine;
    if (end - node.startLine < bestSpan) best = node;
  }
  return best && isPropConsumer(best.kind) ? best : null;
}

/**
 * The 1-based lines each identifier of a page's source occurs on, read in
 * one pass. A page is asked about each of its props, in both spellings, so
 * reading the source again per name made a page cost its props times its
 * length.
 */
function identifierLines(source: string): Map<string, number[]> {
  const out = new Map<string, number[]>();
  const re = /[A-Za-z_$][\w$]*/g;
  let line = 1;
  let last = 0;
  let m: RegExpExecArray | null;
  while ((m = re.exec(source)) !== null) {
    for (let i = source.indexOf('\n', last); i !== -1 && i < m.index; i = source.indexOf('\n', i + 1)) line++;
    last = m.index;
    const lines = out.get(m[0]);
    if (!lines) out.set(m[0], [line]);
    else if (lines[lines.length - 1] !== line) lines.push(line);
  }
  return out;
}

export async function inertiaPropEdges(
  ctx: ResolutionContext,
  onYield: MaybeYield
): Promise<Edge[]> {
  // Only a project that declares Inertia gets the pass at all; everything
  // below reads the graph and the file list.
  if (!inertiaResolver.detect(ctx)) return [];

  const props: Node[] = [];
  let scanned = 0;
  for (const node of ctx.iterateNodesByKind?.('property') ?? ctx.getNodesByKind('property')) {
    if ((++scanned & 63) === 0) await onYield();
    if (node.decorators?.includes(INERTIA_PROP_MARKER)) props.push(node);
  }
  if (props.length === 0) return [];

  const pages = pageIndex(ctx.getAllFiles());
  const pageCache = new Map<string, { file: string; nodes: readonly Node[]; idents: Map<string, number[]> } | null>();
  const edges: Edge[] = [];
  const seen = new Set<string>();

  for (const prop of props) {
    await onYield();
    const page = prop.decorators?.find((d) => d.startsWith('page='))?.slice(5);
    if (!page) continue;

    let entry = pageCache.get(page);
    if (entry === undefined) {
      const file = pages.get(pageKey(page));
      const source = file ? ctx.readFile(file) : null;
      entry = file && source ? { file, nodes: ctx.getNodesInFile(file), idents: identifierLines(source) } : null;
      pageCache.set(page, entry);
    }
    if (!entry) continue;
    const preserved = prop.decorators?.includes('preserve_case') ?? false;

    for (const candidate of clientCandidates(prop.name, preserved)) {
      for (const line of entry.idents.get(candidate) ?? []) {
        const owner = consumerAt(entry.nodes, line);
        // An occurrence outside every symbol (a bare import line, module-level
        // JSX) has no consumer to attribute — counting it would reintroduce the
        // "named somewhere in the file" fallacy this pass exists to avoid.
        if (!owner) continue;
        const key = `${owner.id}>${prop.id}`;
        if (seen.has(key) || edges.length >= FANOUT_CAP) continue;
        seen.add(key);
        edges.push({
          // The consumer depends on the prop, so impact on a prop lists what
          // reads it — and a prop with no incoming edge is a dead prop.
          source: owner.id,
          target: prop.id,
          kind: 'references',
          line,
          provenance: 'heuristic',
          metadata: {
            synthesizedBy: 'inertia-prop',
            page,
            serverKey: prop.name,
            // Which spelling actually matched, so a camelizing project and a
            // verbatim one are distinguishable without knowing the setting.
            clientKey: candidate,
            registeredAt: `${entry.file}:${line}`,
          },
        });
      }
    }
  }

  return edges;
}
