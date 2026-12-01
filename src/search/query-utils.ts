/**
 * Search Query Utilities
 *
 * Shared module for search term extraction and scoring.
 */

import * as path from 'path';
import { readRegularFileSync } from '../file-limits';
import { Node } from '../types';

/** Normalize a name to a comparable token: lowercase, alphanumerics only. */
export function normalizeNameToken(raw: string): string {
  return raw.toLowerCase().replace(/[^a-z0-9]/g, '');
}

/**
 * Tokens that name the PROJECT as a whole — its `go.mod` module, `package.json`
 * name, or repo root directory — rather than any specific symbol. A user
 * naturally puts the project name in a query as context ("MyApp backend
 * routes"), but it carries no discriminative signal: when it's also a substring
 * of a symbol or path on one stack (a `MyAppFrontend/` dir, a `MyAppApp` class)
 * it lexically inflates that stack and buries the rest (#720).
 *
 * Returned normalized (lowercase, alphanumerics only) so a query word can be
 * compared by its normalized form. Only names ≥5 chars are kept — short ones
 * (`api`, `app`, `core`, `web`) collide with real query terms too often to
 * safely down-weight.
 */
export function deriveProjectNameTokens(projectRoot: string): Set<string> {
  const tokens = new Set<string>();
  const add = (raw: string | undefined | null): void => {
    if (!raw) return;
    const norm = normalizeNameToken(raw);
    if (norm.length >= 5) tokens.add(norm);
  };

  // go.mod module last segment (the most reliable signal for Go repos).
  try {
    const gomod = readRegularFileSync(path.join(projectRoot, 'go.mod'), 'utf-8');
    const m = gomod.match(/^\s*module\s+(\S+)/m);
    if (m && m[1]) add(m[1].split('/').pop());
  } catch { /* no go.mod */ }

  // package.json name (strip an `@scope/` prefix).
  try {
    const pkg = JSON.parse(readRegularFileSync(path.join(projectRoot, 'package.json'), 'utf-8'));
    if (typeof pkg.name === 'string') add(pkg.name.replace(/^@[^/]+\//, ''));
  } catch { /* no / invalid package.json */ }

  // Repo root directory name — a fallback when neither manifest names the project.
  add(path.basename(path.resolve(projectRoot)));

  return tokens;
}

/**
 * Common stop words to filter from search queries.
 * Includes generic English + code-specific noise words.
 */
export const STOP_WORDS = new Set([
  // English
  'the', 'a', 'an', 'and', 'or', 'but', 'in', 'on', 'at', 'to', 'for',
  'of', 'with', 'by', 'from', 'is', 'it', 'that', 'this', 'are', 'was',
  'be', 'has', 'had', 'have', 'do', 'does', 'did', 'will', 'would', 'could',
  'should', 'may', 'might', 'can', 'shall', 'not', 'no', 'all', 'each',
  'every', 'how', 'what', 'where', 'when', 'who', 'which', 'why',
  'i', 'me', 'my', 'we', 'our', 'you', 'your', 'he', 'she', 'they',
  'show', 'give', 'tell',
  'been', 'done', 'made', 'used', 'using', 'work', 'works', 'found',
  'also', 'into', 'then', 'than', 'just', 'more', 'some', 'such',
  'over', 'only', 'out', 'its', 'so', 'up', 'as', 'if',
  'look', 'need', 'needs', 'want', 'happen', 'happens',
  'affect', 'affected', 'break', 'breaks', 'failing',
  'implemented', 'implement',
  // Code-specific noise (avoid filtering common symbol names like get/set/add/build/find/list)
  'code', 'file', 'files', 'function', 'method', 'class', 'type',
  'fix', 'bug', 'called',
]);

/**
 * Generate stem variants of a search term by removing common English suffixes.
 * Used for FTS query expansion so "caching" also finds "cache", "eviction" finds "evict", etc.
 * Stems are used as PREFIX matches in FTS, so they don't need to be perfect English words.
 */
export function getStemVariants(term: string): string[] {
  const variants = new Set<string>();
  const t = term.toLowerCase();

  // -ing: caching→cach/cache, handling→handl/handle, running→run
  if (t.endsWith('ing') && t.length > 5) {
    const base = t.slice(0, -3);
    variants.add(base);
    variants.add(base + 'e');
    if (base.length >= 2 && base[base.length - 1] === base[base.length - 2]) {
      variants.add(base.slice(0, -1));
    }
  }

  // -tion/-sion: eviction→evict, expression→express
  if ((t.endsWith('tion') || t.endsWith('sion')) && t.length > 5) {
    variants.add(t.slice(0, -3));
  }

  // -ment: management→manage
  if (t.endsWith('ment') && t.length > 6) {
    variants.add(t.slice(0, -4));
  }

  // -ies: entries→entry
  if (t.endsWith('ies') && t.length > 4) {
    variants.add(t.slice(0, -3) + 'y');
  }
  // -es: processes→process, classes→class
  else if (t.endsWith('es') && t.length > 4) {
    variants.add(t.slice(0, -2));
  }
  // -s: errors→error (skip -ss endings like "class")
  else if (t.endsWith('s') && !t.endsWith('ss') && t.length > 4) {
    variants.add(t.slice(0, -1));
  }

  // -ed: handled→handle, propagated→propagate, carried→carry
  if (t.endsWith('ed') && !t.endsWith('eed') && t.length > 4) {
    variants.add(t.slice(0, -1));
    variants.add(t.slice(0, -2));
    if (t.endsWith('ied') && t.length > 5) {
      variants.add(t.slice(0, -3) + 'y');
    }
  }

  // -er: builder→build/builde, handler→handl/handle, getter→get
  if (t.endsWith('er') && t.length > 4) {
    const base = t.slice(0, -2);
    variants.add(base);
    variants.add(base + 'e');
    if (base.length >= 2 && base[base.length - 1] === base[base.length - 2]) {
      variants.add(base.slice(0, -1));
    }
  }

  return [...variants].filter(v => v.length >= 3 && v !== t);
}

/**
 * A Han, Hiragana, Katakana or Hangul character: scripts that write a word in
 * one or two characters and put no space between words. By script extension,
 * so the marks they share, like Japanese's prolonged sound mark `ー` and the
 * iteration mark `々`, count with the word they sit in.
 */
const CJK_CHAR = /[\p{Script_Extensions=Han}\p{Script_Extensions=Hiragana}\p{Script_Extensions=Katakana}\p{Script_Extensions=Hangul}]/u;
const LETTER_OR_DIGIT = /[\p{L}\p{N}]/u;
const COMBINING_MARK = /\p{M}/u;
const NON_ASCII = /[^\x00-\x7F]/;

/** Does `text` hold a Han, kana or Hangul character? */
export function hasCjk(text: string): boolean {
  return CJK_CHAR.test(text);
}

/**
 * `text` cut where a Han, kana or Hangul letter meets a letter or digit of
 * another script: `NavMeshAgent类型` → `NavMeshAgent`, `类型` (#1262). Chinese
 * and Japanese put no space between a name and the words around it, so the
 * script switch is the only boundary such a query has; read as one word, it
 * searched for `agent类型`, which nothing is called. Any other character, like
 * `.`, `::` or `_`, ends a run without a cut, so `寻路服务.计算路径` stays whole.
 */
export function splitAtCjkSwitches(text: string): string[] {
  if (!hasCjk(text)) return [text];
  const parts: string[] = [];
  let start = 0;
  let offset = 0;
  let prevCjk: boolean | null = null;
  for (const ch of text) {
    if (LETTER_OR_DIGIT.test(ch)) {
      const cjk = CJK_CHAR.test(ch);
      if (prevCjk !== null && cjk !== prevCjk) {
        parts.push(text.slice(start, offset));
        start = offset;
      }
      prevCjk = cjk;
    } else if (!COMBINING_MARK.test(ch)) {
      prevCjk = null;
    }
    offset += ch.length;
  }
  parts.push(text.slice(start));
  return parts.filter((part) => part.length > 0);
}

/**
 * Is `word` long enough to search for? Two characters in Han, kana or Hangul,
 * where one or two make a word (`入口`, `寻路`, `로그`); three in any other
 * script, so short words like English `is` or Russian `на` and `из` stay out.
 */
export function meetsQueryWordFloor(word: string): boolean {
  return hasCjk(word) ? [...word].length >= 2 : word.length >= 3;
}

/**
 * Is `token` written like a name, in any script: `Session.request`, `pkg::run`,
 * `로그인`, `寻路服务`, `寻路服务.计算路径`, `état`? Meets the word floor, so two
 * characters do in Han, kana or Hangul and three elsewhere (#516, #1262). An
 * ASCII token reads exactly as the ASCII-only test this replaces read it.
 */
export function isQueryNameToken(token: string): boolean {
  return meetsQueryWordFloor(token)
    && /^[\p{L}\p{Nl}_$][\p{L}\p{N}\p{M}_$]*(?:(?:::|\.)[\p{L}\p{N}\p{M}_$]+)*$/u.test(token);
}

/**
 * `text` with every word that has a non-ASCII letter but no Han, kana or
 * Hangul blanked to spaces, for the patterns that only know ASCII letters:
 * their `\b` reads `é` as a gap, so `état` gave `tat` and `ÉtatMachine` gave
 * `tatMachine`. Such words are taken whole instead. Han, kana and Hangul stay,
 * as no ASCII pattern matches inside them and their edge rightly ends the
 * ASCII name beside them (`NavMeshAgent类型`).
 */
export function blankNonAsciiWords(text: string): string {
  if (!NON_ASCII.test(text)) return text;
  return text.replace(/[\p{L}\p{N}\p{M}]+/gu, (run) =>
    splitAtCjkSwitches(run)
      .map((part) => (NON_ASCII.test(part) && !hasCjk(part) ? ' '.repeat(part.length) : part))
      .join(''),
  );
}

/**
 * Extract meaningful search terms from a natural language query.
 * Splits camelCase, PascalCase, snake_case, SCREAMING_SNAKE, and dot.notation
 * into individual tokens before filtering.
 *
 * Preserves original compound identifiers (e.g., "scrapeLoop") alongside
 * their split parts so that FTS can match both the full symbol name and
 * individual words within it.
 *
 * Also generates stem variants (e.g., "caching"→"cache", "eviction"→"evict")
 * so FTS prefix matching can find related code symbols.
 *
 * Words in any script are kept whole, as FTS stores a name: `로그인`, `寻路服务`,
 * `état` (#516, #1262). A word in Han, kana or Hangul counts from two
 * characters, and a run that switches between those and another script is cut
 * at the switch (see {@link splitAtCjkSwitches}). An ASCII query's terms are
 * exactly what they were.
 */
export function extractSearchTerms(query: string, options?: { stems?: boolean }): string[] {
  const includeStems = options?.stems !== false;
  const tokens = new Set<string>();
  const asciiView = blankNonAsciiWords(query);

  // First, extract and preserve compound identifiers before splitting
  // CamelCase: scrapeLoop, UserService, getCallGraph
  const compoundPattern = /\b([a-zA-Z][a-zA-Z0-9]*(?:[A-Z][a-z]+)+|[A-Z][a-z]+(?:[A-Z][a-z]*)+)\b/g;
  let match;
  while ((match = compoundPattern.exec(asciiView)) !== null) {
    if (match[1] && match[1].length >= 3) {
      tokens.add(match[1].toLowerCase()); // preserve full compound: "scrapeloop"
    }
  }

  // snake_case: scrape_loop, user_service
  const snakePattern = /\b([a-zA-Z][a-zA-Z0-9]*(?:_[a-zA-Z0-9]+)+)\b/g;
  while ((match = snakePattern.exec(asciiView)) !== null) {
    if (match[1] && match[1].length >= 3) {
      tokens.add(match[1].toLowerCase());
    }
  }

  // Split camelCase / PascalCase: "getUserName" → "get User Name"
  const camelSplit = query
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .replace(/([A-Z]+)([A-Z][a-z])/g, '$1 $2');

  // Replace underscores and dots with spaces (snake_case, dot.notation)
  const normalised = camelSplit.replace(/[_.]+/g, ' ');

  // Split on anything but a letter, digit or combining mark, in any script,
  // then where Han, kana or Hangul meets another script.
  const words = normalised.split(/[^\p{L}\p{N}\p{M}]+/u).filter(Boolean).flatMap(splitAtCjkSwitches);

  for (const word of words) {
    const lower = word.toLowerCase();
    if (!meetsQueryWordFloor(lower)) continue;
    if (STOP_WORDS.has(lower)) continue;
    tokens.add(lower);
  }

  // Generate stem variants for broader FTS matching.
  // "caching" → "cache" finds CacheBuilder; "eviction" → "evict" finds evictEntries.
  // Also enables co-occurrence dampening by increasing term count above 1.
  // Stems are skipped when scoring path relevance (stems inflate path scores).
  if (includeStems) {
    const stems = new Set<string>();
    for (const token of tokens) {
      for (const variant of getStemVariants(token)) {
        if (!tokens.has(variant) && !STOP_WORDS.has(variant)) {
          stems.add(variant);
        }
      }
    }
    for (const stem of stems) {
      tokens.add(stem);
    }
  }

  return [...tokens];
}

/**
 * The query half of {@link scorePathRelevance}: the sub-tokens of each query
 * word that is scored, with how many times the word occurs, and whether the
 * query is about tests.
 */
interface PathRelevanceQuery {
  projectNameTokens: Set<string> | undefined;
  /** No words at all: every path scores 0. */
  empty: boolean;
  words: Array<{ subtokens: string[]; count: number }>;
  isTestQuery: boolean;
}

/**
 * The few most recent queries' halves. A search scores every candidate path
 * against one query, and re-splitting every word of it for each path was
 * most of the scoring time on a long query: a pasted page is hundreds of
 * words, and explore scores thousands of paths (#2620).
 */
const pathRelevanceQueries = new Map<string, PathRelevanceQuery>();
const PATH_RELEVANCE_QUERY_CACHE = 8;

function pathRelevanceQuery(query: string, projectNameTokens: Set<string> | undefined): PathRelevanceQuery {
  const cached = pathRelevanceQueries.get(query);
  if (cached && cached.projectNameTokens === projectNameTokens) return cached;

  // Score per original query WORD, not per sub-token. A single PascalCase word
  // splits into many sub-tokens (a project name "SuperBizAgent" →
  // superbizagent / super / biz / agent) that all match the SAME path segment,
  // so summing per sub-token boosted that path 4× for one concept — enough to
  // bury the rest of the query's stack (#720). A word matches a path level if
  // ANY of its sub-tokens do, and counts ONCE; distinct words still each add.
  // Split the ORIGINAL-case query into words; extractSearchTerms does the
  // camelCase/snake split per word (so `getUserName` still matches a
  // `get_user_name` path) — we just attribute each word's matches once.
  const allWords = query.split(/\s+/).filter((w) => w.length > 0);

  // A query word that just names the PROJECT (its go.mod / package.json / repo
  // name) carries no discriminative path signal — drop it so the rest of the
  // query decides the ranking, instead of every file under a `<ProjectName>…/`
  // tree winning on the project name alone (#720). Only when OTHER words remain,
  // so a bare project-name query still scores on its path.
  const kept =
    projectNameTokens && projectNameTokens.size > 0
      ? allWords.filter((w) => !projectNameTokens.has(normalizeNameToken(w)))
      : allWords;
  const scored = kept.length > 0 ? kept : allWords;

  // A word that occurs twice adds its score twice; words with the same
  // sub-tokens score alike, so each such group is matched once and counted.
  const groups = new Map<string, { subtokens: string[]; count: number }>();
  for (const word of scored) {
    // Use base terms only — stem variants inflate path scores by generating
    // many near-duplicate terms that all match the same path segments.
    const subtokens = extractSearchTerms(word, { stems: false });
    if (subtokens.length === 0) continue;
    const key = subtokens.join('\u0000');
    const group = groups.get(key);
    if (group) group.count++;
    else groups.set(key, { subtokens, count: 1 });
  }

  const queryLower = query.toLowerCase();
  const prepared: PathRelevanceQuery = {
    projectNameTokens,
    empty: allWords.length === 0,
    words: [...groups.values()],
    isTestQuery: queryLower.includes('test') || queryLower.includes('spec'),
  };
  pathRelevanceQueries.delete(query);
  pathRelevanceQueries.set(query, prepared);
  if (pathRelevanceQueries.size > PATH_RELEVANCE_QUERY_CACHE) {
    pathRelevanceQueries.delete(pathRelevanceQueries.keys().next().value!);
  }
  return prepared;
}

/**
 * Score path relevance to a query
 * Higher score = more relevant path
 */
export function scorePathRelevance(
  filePath: string,
  query: string,
  projectNameTokens?: Set<string>,
  isDeprioritized?: boolean,
): number {
  const prepared = pathRelevanceQuery(query, projectNameTokens);
  if (prepared.empty) return 0;

  const pathLower = filePath.toLowerCase();
  const fileName = path.basename(filePath).toLowerCase();
  const dirName = path.dirname(filePath).toLowerCase();
  let score = 0;

  for (const { subtokens, count } of prepared.words) {
    // Exact filename match (strongest)
    if (subtokens.some((t) => fileName.includes(t))) score += 10 * count;
    // Directory match
    if (subtokens.some((t) => dirName.includes(t))) score += 5 * count;
    // General path match
    else if (subtokens.some((t) => pathLower.includes(t))) score += 3 * count;
  }

  // Deprioritize test files unless the query is explicitly about tests, and
  // apply the same -15 to a path the project declared peripheral (#982).
  //
  // Two deliberate asymmetries, both pinned by tests:
  //  - the built-in test/fixture penalty is waived for a test-y query, because
  //    the tool inferred that classification; a `deprioritize` pattern is a
  //    standing statement by the project, so it is NOT waived. The name-bonus
  //    damping at the call site is what keeps such a tree findable.
  //  - a path that is both is docked ONCE, not twice.
  const offTarget = (!prepared.isTestQuery && isTestFile(filePath)) || isDeprioritized === true;
  if (offTarget) {
    score -= 15;
  }

  return score;
}

/**
 * Check if a file path looks like a test file
 *
 * "Test" here is the wide reading: anything that is not production code,
 * including examples, samples, benchmarks and fixtures. That is the right
 * default for ranking — none of them are what a search is looking for — but it
 * is the wrong set to put under a heading that says "Tests". A caller that
 * means literally a test suite wants {@link isTestPath}.
 */
export function isTestFile(filePath: string): boolean {
  // Non-production directories: examples, samples, benchmarks, fixtures, demos.
  // Check both mid-path (/integration/) and start-of-path (integration/) since
  // file paths may be stored as relative paths without a leading slash.
  return isTestPath(filePath) || matchesNonProductionDir(filePath.toLowerCase());
}

/**
 * Check if a file path names a TEST — a suite that exercises other code.
 *
 * The narrow half of {@link isTestFile}: the filename and directory
 * conventions every ecosystem uses for its test suites, and nothing else. An
 * example, a benchmark or a fixture is not a test, and a list headed "Tests"
 * that contains them is telling the reader something untrue.
 */
export function isTestPath(filePath: string): boolean {
  let known = TEST_PATHS.get(filePath);
  if (known === undefined) {
    known = readsAsTestPath(filePath);
    if (TEST_PATHS.size >= TEST_PATHS_KEEP) TEST_PATHS.clear();
    TEST_PATHS.set(filePath, known);
  }
  return known;
}

/** Resolving asks about the same paths for every reference and candidate, and the answer takes seven patterns. */
const TEST_PATHS = new Map<string, boolean>();
const TEST_PATHS_KEEP = 100_000;

function readsAsTestPath(filePath: string): boolean {
  const lower = filePath.toLowerCase();
  const fileName = path.basename(filePath);   // original case — needed for camelCase boundaries
  const lowerName = fileName.toLowerCase();

  // --- Filename patterns ---
  if (
    lowerName.startsWith('test_') ||                              // python: test_foo.py
    lowerName.startsWith('test.') ||
    // separator-delimited: foo_test.go, foo.test.ts, foo-spec.rb, bar_spec.py,
    // and Google's C++ foo_unittest.cc (protobuf, Chromium). A bare
    // `unittest.go` is no test: promtool's is the code that runs rule tests.
    /[._-](test|tests|unittest|unittests|spec|specs)\.[a-z0-9]+$/.test(lowerName) ||
    // CamelCase suffix (Java/Kotlin/Swift/C#/Scala): FooTest.kt, BarTests.swift,
    // BazSpec.scala, QuxTestCase.java. Capital-led so "latest.kt"/"manifest.kt"
    // (lowercase "test") are NOT matched.
    /(?:Test|Tests|TestCase|Tester|Spec|Specs)\.[A-Za-z0-9]+$/.test(fileName)
  ) {
    return true;
  }

  // --- Directory patterns ---
  if (
    lower.includes('/tests/') || lower.includes('/test/') ||
    lower.includes('/__tests__/') || lower.includes('/spec/') ||
    lower.includes('/specs/') || lower.includes('/testlib/') ||
    lower.includes('/testing/') || lower.includes('/e2e/') ||
    lower.startsWith('test/') || lower.startsWith('tests/') ||
    lower.startsWith('spec/') || lower.startsWith('specs/') ||
    lower.startsWith('e2e/') ||
    // CamelCase test source-set dirs (Kotlin Multiplatform / Gradle / Xcode):
    // jvmTest/, commonTest/, androidTest/, iosTest/, integrationTest/. Capital-led
    // so "latest/" / "manifest/" are not matched.
    /(?:^|\/)[A-Za-z0-9]*(?:Test|Tests|Spec)\//.test(filePath) ||
    // Test-support modules and doubles by directory name: Gradle's
    // `core/data-test/`, `core/datastore-test/`, `:testing`; Go's `testdata/`;
    // `testutil(s)/`, `test-utils/`, `fakes/`, `mocks/`, `__mocks__/`.
    /(?:^|\/)(?:[\w.]+[-_]test(?:s|ing)?|testdata|testutils?|test[-_]utils?|fakes?|mocks?|__mocks__|stubs)\//.test(lower) ||
    // Unit-test trees: LLVM's and Breakpad's `unittests/`, glog's
    // `dcheck_unittest/`. Not a bare `unittest/`: CPython's `Lib/unittest/` is
    // the framework itself.
    /(?:^|\/)(?:unittests|[\w.]+[-_]unittests?)\//.test(lower)
  ) {
    return true;
  }

  return false;
}

/**
 * Check if a path is in a non-production directory (integration, sample, example, etc.)
 * Handles both absolute paths (/foo/integration/bar) and relative paths (integration/bar).
 */
function matchesNonProductionDir(lowerPath: string): boolean {
  const dirs = [
    'integration', 'sample', 'samples', 'example', 'examples',
    'fixture', 'fixtures', 'benchmark', 'benchmarks', 'demo', 'demos',
  ];
  // Only the project layout above a `src/` counts, never the package path
  // below it: `core/data/src/main/kotlin/com/google/samples/apps/…` is a
  // Google sample by name and production code by layout.
  const src = lowerPath.indexOf('/src/');
  const scope = src >= 0 ? lowerPath.slice(0, src + 1) : lowerPath.startsWith('src/') ? '' : lowerPath;
  for (const dir of dirs) {
    if (scope.includes('/' + dir + '/') || scope.startsWith(dir + '/')) {
      return true;
    }
  }
  return false;
}

/**
 * Bonus when a node's name matches the search query.
 * Exact matches get the largest boost; prefix matches get smaller boosts.
 * Multi-word queries also check individual term matches against the name.
 */
export function nameMatchBonus(nodeName: string, query: string): number {
  const nameLower = nodeName.toLowerCase();

  // Split query into word-level terms (handles "CacheBuilder build" → ["cache","builder","build"])
  const rawTerms = query
    .replace(/([a-z])([A-Z])/g, '$1 $2')
    .split(/[\s_.\-]+/)
    .map(t => t.toLowerCase())
    .filter(t => t.length >= 2);

  // Also keep original space-separated tokens for exact-term matching
  const queryTokens = query.split(/\s+/).map(t => t.toLowerCase()).filter(t => t.length >= 2);

  // Full query as a single token (for compound identifiers like "CacheBuilder")
  const queryLower = query.replace(/[\s]+/g, '').toLowerCase();

  // Exact match: query exactly equals the node name
  if (nameLower === queryLower) return 80;

  // Exact match on a query token: "CacheBuilder build" and node name is "build"
  if (queryTokens.length > 1 && queryTokens.includes(nameLower)) return 60;

  // Name starts with query — scale by length ratio so "Pod"→"Pod" (exact, handled above)
  // scores much higher than "Pod"→"PodGCControllerOptions" (ratio 0.125).
  if (nameLower.startsWith(queryLower)) {
    const ratio = queryLower.length / nameLower.length;
    return Math.round(10 + 30 * ratio);
  }

  // All camelCase-split terms appear in the name
  if (rawTerms.length > 1) {
    const allMatch = rawTerms.every(t => nameLower.includes(t));
    if (allMatch) return 15;
  }

  // Name contains the full query as substring
  if (nameLower.includes(queryLower)) return 10;

  return 0;
}

/**
 * Kind-based bonus for search ranking
 * Functions and classes are typically more relevant than variables/imports
 */
export function kindBonus(kind: Node['kind']): number {
  const bonuses: Record<string, number> = {
    function: 10,
    method: 10,
    class: 8,
    interface: 9,
    type_alias: 6,
    struct: 6,
    union: 6,
    trait: 9,
    enum: 5,
    component: 8,
    route: 9,
    module: 4,
    property: 3,
    field: 3,
    variable: 2,
    constant: 3,
    import: 1,
    export: 1,
    parameter: 0,
    namespace: 4,
    file: 0,
    protocol: 9,
    event: 9,
    enum_member: 3,
  };
  return bonuses[kind] ?? 0;
}

/**
 * Whether a query token looks like a code identifier the user deliberately typed
 * (camelCase / PascalCase-with-internal-caps / snake_case / has a digit) rather
 * than a plain dictionary word ("flat", "object", "screen").
 *
 * Used to decide whether an EXACT name match earns the "the user named this
 * symbol" exemption from single-term dampening. A common English word that
 * happens to exact-match an unrelated symbol — the query "flat object" matching
 * a constant named `FLAT` — must NOT get that exemption, or the +exact-name
 * bonus floats it to the top of a prose query on its own.
 *
 * Classifies the token AS THE USER TYPED IT, not the matched symbol's name:
 * "flat" (lowercase, descriptive) is non-distinctive even though it matches
 * `FLAT`. A leading-capital-only word ("Screen", "Zustand") is also treated as
 * a plain word — sentence-start capitalization and proper nouns aren't reliable
 * identifier signals.
 *
 * A name in Han, kana or Hangul (`寻路服务`, `ユーザー取得`, `로그인`) has no case
 * or underscore to show it is one, and Chinese and Japanese prose has no
 * spaces to set a word apart, so such a token, set apart, counts as a name the
 * user chose (#516, #1262).
 */
export function isDistinctiveIdentifier(token: string): boolean {
  if (!token) return false;
  if (hasCjk(token)) return true;
  // snake_case / SCREAMING_SNAKE, or an embedded digit → a deliberate identifier.
  if (/[_0-9]/.test(token)) return true;
  // An uppercase letter anywhere AFTER the first char → a camelCase/PascalCase
  // boundary (setLastEmail, OrgUserStore) or an acronym (REST, HTTP).
  if (/[A-Z]/.test(token.slice(1))) return true;
  return false;
}
