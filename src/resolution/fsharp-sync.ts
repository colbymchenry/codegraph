/**
 * What F# needs of an index beyond one file and one reference: what a
 * `type A = B` declares, and what an F# name means, rest on declarations
 * anywhere in the project, so an edit moves both in files it never touched.
 */

import { createHash } from 'crypto';
import type { QueryBuilder } from '../db/queries';
import type { Edge, ExtractionResult, Language, Node } from '../types';
import {
  DOTNET_NAMING_LANGUAGES,
  FSHARP_NAMING_LANGUAGES,
  keepFileFacts,
  readOutlines,
  settle,
  unsettled,
  type FilesHeld,
} from '../extraction/languages/fsharp-store';
import { loneCaseReadings } from './fsharp-scope';
import { groupedBy } from './grouped';
import { resurrectRefFromDroppedEdge } from './resurrect-ref';
import type { ResolutionContext } from './types';

/**
 * Keep what `result`, the extraction of `file`, has for F#'s own store, before
 * the file is stored: nothing reads the file ahead of it. Each `type A = B` is
 * given as the union it was in `before`, what the index held of the file, and
 * else as another name of a type, which has no case: the file alone tells no
 * more (see `declareLoneCases`).
 */
export function keepFsharpFacts(root: string, file: string, result: ExtractionResult, before: readonly Node[]): void {
  const facts = result.fsharpFacts;
  if (!facts) return;
  const unions = new Set(before.filter((n) => n.kind === 'union').map((n) => n.name));
  const lone = groupedBy(facts.loneCases, (l) => l.type);
  const aliased = new Set<string>();
  for (const node of lone.size > 0 ? result.nodes : []) {
    const cases = lone.get(node.id) ?? [];
    if (cases.length > 0 && unions.has(node.name)) node.kind = 'union';
    else for (const one of cases) aliased.add(one.case.id);
  }
  if (aliased.size > 0) result.nodes = result.nodes.filter((n) => !aliased.has(n.id));
  keepFileFacts(root, file, facts);
}

/**
 * Declare each `type A = B` of the project as F# reads it: another name of the
 * type `B`, or where no type of the name is in scope the union of the case `B`.
 * The files must be stored, and no reference resolved since. Whether anything
 * in the index changed.
 */
export function declareLoneCases(queries: QueryBuilder, context: ResolutionContext): boolean {
  const moved = loneCaseReadings(context).filter(({ type, namesType }) => (type.kind === 'type_alias') !== namesType);
  if (moved.length === 0) return false;
  queries.runInTransaction(() => {
    const gone = new Set(moved.flatMap(({ cases, namesType }) => (namesType ? cases.map((n) => n.id) : [])));
    reopen(queries, FSHARP_NAMING_LANGUAGES.flatMap((language) => queries.getResolutionEdgesBySourceLanguage(language)).filter((e) => gone.has(e.target)));
    for (const { type, cases, namesType } of moved) {
      queries.updateNode({ ...type, kind: namesType ? 'type_alias' : 'union' });
      for (const one of cases) {
        if (namesType) queries.deleteNode(one.id);
        else queries.insertNode(one);
      }
      if (!namesType) queries.insertEdges(cases.map((one) => ({ source: type.id, target: one.id, kind: 'contains' })));
      const file = queries.getFileByPath(type.filePath);
      if (file) queries.upsertFile({ ...file, nodeCount: file.nodeCount + (namesType ? -cases.length : cases.length) });
    }
  });
  return true;
}

/**
 * Re-open the references an edit can have moved, or null when the files hold
 * what such references were last resolved for. What a name of F# means rests
 * on what is opened, on the order of the files, and on what the types of the
 * values around it are and inherit, which any F# or C# file can say: so these
 * are all of F#'s references; and every reference of C# and Razor that means an
 * F# declaration or, by its name, may, which rests on the `using`s of other
 * files besides. The function returned is to be called once the re-opened are
 * resolved: until it is, the next sync re-opens the same.
 */
export function reopenMovedReferences(queries: QueryBuilder, context: ResolutionContext): (() => void) | null {
  const root = context.getProjectRoot();
  const { held, fsharp } = filesNow(queries, root);
  const pending = unsettled(root, held, fsharp);
  if (pending === null) return null;
  if (pending.inFsharp) {
    reopen(queries, queries.getResolutionEdgesBySourceLanguage('fsharp'));
    queries.requeueFailedReferencesByLanguage('fsharp');
  }
  const mayBeMeant = (context.fsharpRules ?? []).flatMap((rule) => rule.fromOtherLanguages?.mayMean(context) ?? []);
  const mayMean = (name: string, file: string): boolean => mayBeMeant.some((may) => may(name, file));
  for (const language of DOTNET_NAMING_LANGUAGES) {
    reopen(queries, queries.getResolutionEdgesBySourceLanguage(language), (name, file, target) =>
      mayMean(name, file) || context.getNodeById?.(target)?.language === 'fsharp');
    queries.requeueFailedReferences(language, mayMean);
  }
  return () => settle(root, held);
}

/** Every F# reference is resolved for what the files hold now: a full index has just resolved them all. */
export function settleReferences(queries: QueryBuilder, root: string): void {
  const { held, fsharp } = filesNow(queries, root);
  if (fsharp.size > 0 && unsettled(root, held, fsharp) !== null) settle(root, held);
}

/** Make the references behind `edges`, those `wanted` tells by its name, its file and its target, unresolved again. */
function reopen(
  queries: QueryBuilder,
  edges: Array<Edge & { edgeId: number; sourceFilePath: string; sourceLanguage: Language }>,
  wanted: (name: string, file: string, target: string) => boolean = () => true,
): void {
  const reopened = edges.flatMap((edge) => {
    const ref = resurrectRefFromDroppedEdge(edge);
    return ref && wanted(ref.referenceName, edge.sourceFilePath, edge.target) ? [{ id: edge.edgeId, ref }] : [];
  });
  if (reopened.length > 0) queries.replaceResolutionEdgesWithUnresolvedRefs(reopened.map((r) => r.id), reopened.map((r) => r.ref));
}

/** The project's F# files, and what the files that declare or name what F# reads hold now. */
function filesNow(queries: QueryBuilder, root: string): { held: FilesHeld; fsharp: Set<string> } {
  const declaring = createHash('sha256');
  const pages = createHash('sha256');
  const fsharp = new Set<string>();
  const outlines = readOutlines(root);
  for (const file of queries.getAllFiles()) {
    const naming = FSHARP_NAMING_LANGUAGES.find((language) => language === file.language);
    if (naming === undefined) continue;
    if (naming === 'fsharp') fsharp.add(file.path);
    // A file that was not read whole keeps the outline of what was read of it before.
    const says = file.errors === undefined ? outlines.get(file.path) : undefined;
    (naming === 'razor' ? pages : declaring).update(`${file.path}\0${says ?? file.contentHash}\n`);
  }
  return { held: { declaring: declaring.digest('hex'), pages: pages.digest('hex') }, fsharp };
}
