import { execFileSync } from 'node:child_process';
import type { Edge, Node } from '../types';
import { isAssertionLine, sourceCases, testLanguageFamily, type SourceCase } from './test-cases';

export type SourceReader = (path: string) => string | undefined;
export type ChangedFile = {
  path: string;
  status: string;
  ranges: Array<{ start: number; count: number }>;
};

export function changedSince(projectPath: string, base: string, readSource: SourceReader) {
  const git = (...args: string[]) => execFileSync('git', ['--literal-pathspecs', '-C', projectPath, ...args], {
    encoding: 'utf8',
    maxBuffer: 8 * 1024 * 1024,
    windowsHide: true,
    env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
  });
  const sha = git('rev-parse', '--verify', '--end-of-options', base + '^{commit}').trim();
  const records = git('diff', '--name-status', '-z', '--relative', '--no-renames', sha, '--').split('\0');
  const untracked = git('ls-files', '--others', '--exclude-standard', '-z').split('\0').filter(Boolean);
  const files: Array<{ path: string; status: string }> = [];
  for (let i = 0; i + 1 < records.length; i += 2) {
    files.push({ status: records[i]!, path: records[i + 1]! });
  }
  files.push(...untracked.map(path => ({ path, status: '?' })));

  const changes = files.slice(0, 100).map(({ path, status }): ChangedFile => {
    if (status === 'D') return { path, status, ranges: [] };
    if (status === '?') {
      const source = readSource(path);
      return { path, status, ranges: source ? [{ start: 1, count: source.split('\n').length - Number(source.endsWith('\n')) }] : [] };
    }
    const patch = git('diff', '--no-color', '--no-ext-diff', '--no-textconv', '--relative', '--no-renames', '-U0', sha, '--', path);
    const ranges = [...patch.matchAll(/^@@ -\d+(?:,\d+)? \+(\d+)(?:,(\d+))? @@/gm)]
      .map(match => ({ start: Number(match[1]), count: Number(match[2] ?? 1) }));
    return { path, status, ranges };
  });
  return { base: sha, omittedFiles: files.length - changes.length, changes };
}

interface SelectionGraph {
  getFiles(): Array<{ path: string }>;
  getNodesInFile(path: string): Node[];
  getCallSites(id: string, direction: 'callers'): Array<{ node: Node; edges: Edge[] }>;
  getFileDependents(path: string, options: { skipTiers: boolean }): string[];
}

type Location = { path: string; line: number; name: string };
type Hop = Location & { callLine?: number };
type TestCandidate = Location & {
  granularity: 'case' | 'symbol' | 'file';
  reason: 'changed-test' | 'call-path' | 'source-match' | 'file-dependency';
  callPath?: Hop[];
  dependencyPath?: string[];
  matchedNames?: string[];
  assertionMentions?: number[];
  assertions: Array<{ line: number; text: string }>;
};

const eligibleKinds = new Set(['function', 'method', 'property', 'field', 'class', 'interface', 'struct', 'type_alias', 'enum', 'constant', 'variable', 'trait', 'protocol']);
const callableKinds = new Set(['function', 'method']);

function score(candidate: TestCandidate): number {
  return (candidate.granularity === 'case' ? 100 : candidate.granularity === 'symbol' ? 50 : 0)
    + (candidate.reason === 'changed-test' ? 25 : 0)
    + (candidate.reason === 'source-match' ? -25 + (candidate.matchedNames?.length ?? 0) : 0)
    + (candidate.assertions.length ? 5 : 0) + (candidate.assertionMentions?.length ? 10 : 0)
    - (candidate.callPath?.length ?? candidate.dependencyPath?.length ?? 0);
}

function location(node: Node): Location {
  return { path: node.filePath, line: node.startLine, name: node.name };
}

function changedNodes(nodes: Node[], ranges: ChangedFile['ranges']): Node[] {
  const candidates = nodes.filter(node => eligibleKinds.has(node.kind));
  const result = new Map<string, Node>();
  for (const { start, count } of ranges) {
    if (!count) {
      // The boundary can identify a surviving callable only when both sides
      // are inside its body. A deletion between declarations stays file-level.
      const owner = candidates.filter(node => callableKinds.has(node.kind) &&
        node.startLine < start && start + 1 < node.endLine)
        .sort((a, b) => (a.endLine - a.startLine) - (b.endLine - b.startLine))[0];
      if (owner) result.set(owner.id, owner);
      continue;
    }
    const end = start + count - 1;
    const hits = candidates.filter(node => node.startLine <= end && node.endLine >= start);
    for (const node of hits) {
      const enclosed = hits.some(other => other.id !== node.id && other.startLine >= node.startLine &&
        other.endLine <= node.endLine && (other.startLine !== node.startLine || other.endLine !== node.endLine));
      if (!enclosed || (node.startLine >= start && node.startLine <= end)) result.set(node.id, node);
    }
  }
  return [...result.values()].sort((a, b) => a.startLine - b.startLine || a.name.localeCompare(b.name));
}

function caseAt(cases: readonly SourceCase[], line: number): SourceCase | undefined {
  // The graph can attribute a call to a local value within a test callback.
  // Its call-site line still identifies the innermost named case.
  return cases.filter(test => line >= test.start && line <= test.end).at(-1);
}

function assertionsIn(lines: string[], start: number, end: number, family: string | undefined) {
  const assertions: TestCandidate['assertions'] = [];
  for (let i = start - 1; i < Math.min(end, lines.length); i++) {
    const text = lines[i]!.trim();
    if (isAssertionLine(text, family)) assertions.push({ line: i + 1, text: text.slice(0, 240) });
  }
  return assertions.length > 7 ? [assertions[0]!, ...assertions.slice(-6)] : assertions;
}

function identifierWords(text: string): string[] {
  return text.replace(/([a-z0-9])([A-Z])/g, '$1 $2').toLowerCase().match(/[a-z][a-z0-9]{4,}/g) ?? [];
}

export function selectTests(
  graph: SelectionGraph,
  changes: ChangedFile[],
  options: {
    depth: number;
    limit: number;
    readSource: SourceReader;
    isTest: (node: Node) => boolean;
    isTestPath: (path: string) => boolean;
    isCurrent: (path: string, content: string) => boolean;
  },
) {
  const source = new Map<string, { lines: string[]; cases: SourceCase[]; current: boolean; family: string | undefined } | null>();
  const unavailable = new Set<string>();
  function readFile(path: string) {
    if (!source.has(path)) {
      const text = options.readSource(path);
      const lines = text?.split(/\r?\n/);
      source.set(path, text !== undefined && lines ? {
        lines, cases: sourceCases(lines, path, options.isTestPath(path)), family: testLanguageFamily(path),
        current: options.isCurrent(path, text),
      } : null);
    }
    return source.get(path);
  }
  function indexedFile(path: string) {
    const file = readFile(path);
    if (file?.current) return file;
    unavailable.add(path);
    return undefined;
  }

  const candidates = new Map<string, TestCandidate>();
  function record(candidate: TestCandidate) {
    const key = JSON.stringify([candidate.path, candidate.line, candidate.name, candidate.granularity]);
    const prior = candidates.get(key);
    if (!prior || (prior.reason !== 'changed-test' &&
      (candidate.reason === 'changed-test' || score(candidate) > score(prior)))) {
      candidates.set(key, candidate);
    }
  }

  function recordSymbols(node: Node, reason: 'changed-test' | 'call-path', path?: Hop[], callLines: number[] = []) {
    const file = indexedFile(node.filePath);
    if (!file) return;
    const { lines, cases, family } = file;
    for (const callLine of callLines.length ? callLines : [undefined]) {
      const test = caseAt(cases, callLine ?? node.startLine);
      const start = test?.start ?? node.startLine;
      const end = test?.end ?? (callableKinds.has(node.kind) ? node.endLine : start);
      const assertions = assertionsIn(lines, start, end, family);
      const target = path?.at(-1)?.name;
      const assertionMentions = target ? assertions.filter(item =>
        item.text.match(/\b\w+\b/g)?.some(word => word === target)).map(item => item.line) : [];
      record({
        ...location(node),
        line: start,
        name: test?.name ?? node.name,
        granularity: test ? 'case' : 'symbol',
        reason,
        callPath: path ? [{ ...path[0]!, callLine }, ...path.slice(1)] : undefined,
        assertions,
        assertionMentions: assertionMentions.length ? assertionMentions : undefined,
      });
    }
  }

  const changed: Array<ChangedFile & { symbols: Location[] }> = [];
  let traversalLimited = false;
  for (const change of changes) {
    const nodes = change.ranges.length && indexedFile(change.path) ? changedNodes(graph.getNodesInFile(change.path), change.ranges) : [];
    const roots = nodes.slice(0, 32);
    if (roots.length < nodes.length) traversalLimited = true;
    changed.push({ ...change, symbols: roots.map(location) });

    const file = change.status === 'D' ? undefined : readFile(change.path);
    if (options.isTestPath(change.path) && change.status !== 'D') {
      record({ path: change.path, line: 1, name: change.path, granularity: 'file', reason: 'changed-test', assertions: [] });
    }
    if (file) for (const test of file.cases) {
      if (!change.ranges.some(({ start, count }) => count
        ? start <= test.end && start + count - 1 >= test.start
        : test.start <= start && start < test.end)) continue;
      record({ path: change.path, line: test.start, name: test.name, granularity: 'case', reason: 'changed-test',
        assertions: assertionsIn(file.lines, test.start, test.end, file.family) });
    }
    const queue = roots.map(node => ({ node, path: [location(node)] as Hop[] }));
    const visited = new Set(roots.map(node => node.id));
    for (let i = 0; i < queue.length; i++) {
      const { node, path } = queue[i]!;
      if (path.length === 1 && options.isTest(node)) {
        const directLines = change.ranges.filter(range => range.start <= node.endLine &&
          range.start + Math.max(1, range.count) - 1 >= node.startLine).map(range => Math.max(node.startLine, range.start));
        recordSymbols(node, 'changed-test', undefined, directLines);
      }
      if (path.length > options.depth) continue;
      for (const { node: caller, edges } of graph.getCallSites(node.id, 'callers')) {
        const sites = [...new Set(edges.flatMap(edge => edge.line === undefined ? [] : [edge.line]))].slice(0, 20);
        const callerFile = indexedFile(caller.filePath);
        if (!callerFile) continue;
        if (options.isTest(caller) || (sites.length ? sites : [caller.startLine]).some(line => caseAt(callerFile.cases, line))) {
          recordSymbols(caller, 'call-path', [location(caller), ...path], sites);
        }
        if (visited.has(caller.id)) continue;
        if (queue.length >= 250) {
          traversalLimited = true;
          break;
        }
        visited.add(caller.id);
        queue.push({ node: caller, path: [{ ...location(caller), callLine: sites[0] }, ...path] });
      }
    }

    const files = [[change.path]];
    const seen = new Set([change.path]);
    for (let i = 0; i < files.length; i++) {
      const path = files[i]!;
      if (path.length > options.depth) continue;
      for (const dependent of graph.getFileDependents(path[0]!, { skipTiers: true })) {
        if (seen.has(dependent)) continue;
        if (seen.size >= 300) {
          traversalLimited = true;
          break;
        }
        seen.add(dependent);
        const next = [dependent, ...path];
        if (options.isTestPath(dependent)) {
          record({ path: dependent, line: 1, name: dependent, granularity: 'file',
            reason: 'file-dependency', dependencyPath: next, assertions: [] });
        } else {
          files.push(next);
        }
      }
    }
  }

  const relevant = changed.filter(file => !options.isTestPath(file.path));
  const names = new Set(relevant.flatMap(file => file.symbols.map(symbol => symbol.name)).filter(name => /^\w{4,}$/.test(name)));
  const topics = new Set(relevant.flatMap(file => [
    ...identifierWords(file.path.split('/').at(-1)?.replace(/\.[^.]+$/, '') ?? ''),
    ...file.symbols.flatMap(symbol => identifierWords(symbol.name)),
  ]));
  const families = new Set(relevant.map(file => testLanguageFamily(file.path)).filter(family => family !== undefined));
  if (families.size && (names.size || topics.size)) {
    const testFiles = graph.getFiles().map(file => file.path).filter(path =>
      families.has(testLanguageFamily(path) ?? '') && options.isTestPath(path),
    ).sort((a, b) => Number(candidates.has(JSON.stringify([b, 1, b, 'file']))) -
      Number(candidates.has(JSON.stringify([a, 1, a, 'file']))) || a.localeCompare(b));
    if (testFiles.length > 100) traversalLimited = true;
    for (const path of testFiles.slice(0, 100)) {
      const file = readFile(path);
      if (!file) continue;
      const { lines, cases, family } = file;
      for (const { name, start, end } of cases) {
        const words = new Set(lines.slice(start, end).join('\n').match(/\b\w+\b/g) ?? []);
        const matches = [...names].filter(symbol => words.has(symbol));
        matches.push(...identifierWords(name).filter(word => topics.has(word)));
        if (matches.length) record({
          path, line: start, name, granularity: 'case', reason: 'source-match',
          matchedNames: [...new Set(matches)].slice(0, 5), assertions: assertionsIn(lines, start, end, family),
        });
      }
    }
  }

  const sorted = [...candidates.values()].sort((a, b) => score(b) - score(a) || a.path.localeCompare(b.path) || a.line - b.line || a.name.localeCompare(b.name));
  const represented = new Set(sorted.filter(item => item.granularity !== 'file').map(item => item.path));
  const ranked = sorted.filter(item => item.granularity !== 'file' || !represented.has(item.path));
  return {
    changed,
    candidates: ranked.slice(0, options.limit),
    omittedCandidates: Math.max(0, ranked.length - options.limit),
    unavailableSymbolEvidence: [...unavailable].sort(),
    traversalLimited,
  };
}
