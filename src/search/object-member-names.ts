/**
 * The names of an object literal's members, as they are listed for search
 * (#3408).
 *
 * A member of a named object literal has a node of its own only when somebody
 * wrote a comment above it: a node for every key of every settings file was
 * measured at seventeen times the index. The rest are listed on the
 * declaration the literal initializes, as two strings, and that list is what a
 * search by name reads. Thirty bytes a member where a node is a thousand.
 *
 *   names  `api.Base.Url retries db { host pool { max } } #flags { beta }`
 *   lines  `c 1 1+9 1 1+2 1 3+4 1`
 *
 * `names` holds one token for each member, in source order. A name is written
 * with a `.` between its words (`apiBaseUrl` is `api.Base.Url`): the text
 * index splits at anything that is not a letter or a digit, so it holds each
 * word and `base` finds the member. `{` and `}` enclose the members of the
 * literal that the name before them holds. `#` marks a name that has a node: a
 * documented member, or one that holds one. It is listed all the same, since
 * the text index keeps a node's name as one word and this keeps its words.
 *
 * `lines` holds one entry for each name: how many lines it starts after the
 * name before it (the first, its line), in base 36, then `+` and how many
 * lines it runs past its first when it runs past it. A file's list takes its
 * values in the order the walk comes to them, so a step can be back: `-2`.
 *
 * The owner is the declaration a literal initializes (`const SETTINGS = {…}`,
 * `const useCart = defineStore('cart', {…})`, a class property), or the file
 * for a value no declaration holds (`export default {…}`,
 * `export default defineConfig({…})`, `module.exports = {…}`). A file keeps
 * one list for all of those.
 *
 * Written by both extractors (tree-sitter.ts listObjectMember, the kernel's
 * tsjs/extractors.rs list_object_member), which must agree to the byte.
 */

/** A member found in a list: what a `field` node for it would say. */
export interface ListedMember {
  name: string;
  /** The members that hold it, outermost first. */
  path: string[];
  startLine: number;
  endLine: number;
  /** 3 when the words are the whole name, 2 when the name begins with them, 1 when it holds them. */
  match: 1 | 2 | 3;
  /** Whether the member has a `field` node of its own, which says more of it than the list does. */
  hasNode: boolean;
}

/** The beginning of the id a listed member is shown under. */
const LISTED_MEMBER_ID = 'field:listed:';

/**
 * The id of the `field` node a listed member is shown as. It begins with its
 * kind, as every node id does, and is no hash: nothing is stored under it, and
 * it says where the member is read from, which is how one is read back
 * (parseListedMemberId).
 */
export function listedMemberId(ownerId: string, member: Pick<ListedMember, 'name' | 'path' | 'startLine'>): string {
  return `${LISTED_MEMBER_ID}${member.startLine}:${[...member.path, member.name].join('.')}@${ownerId}`;
}

/** What a listed member's id says: its line, the names that hold it with its own last, and its owner's id. Null for any other id. */
export function parseListedMemberId(id: string): { line: number; path: string[]; owner: string } | null {
  if (!id.startsWith(LISTED_MEMBER_ID)) return null;
  const colon = id.indexOf(':', LISTED_MEMBER_ID.length);
  const at = id.indexOf('@', colon);
  if (colon === -1 || at === -1) return null;
  const line = Number(id.slice(LISTED_MEMBER_ID.length, colon));
  const path = id.slice(colon + 1, at).split('.');
  if (!Number.isInteger(line) || path.some((name) => name.length === 0)) return null;
  return { line, path, owner: id.slice(at + 1) };
}

/** The id of the declaration that lists the member `id` names; null when `id` is a stored node's. */
export function listedMemberOwnerId(id: string): string | null {
  if (!id.startsWith(LISTED_MEMBER_ID)) return null;
  return id.slice(id.indexOf('@') + 1);
}

/** `name` as the list writes it: a `.` before each word a capital begins. */
export function indexedMemberName(name: string): string {
  let out = '';
  let from = 0;
  for (let i = 1; i < name.length; i++) {
    const c = name.charCodeAt(i);
    if (c < 65 || c > 90) continue;
    const before = name.charCodeAt(i - 1);
    const after = name.charCodeAt(i + 1);
    const afterLowerOrDigit = (before >= 97 && before <= 122) || (before >= 48 && before <= 57);
    // The last capital of a run begins the word a small letter continues: `HTMLParser` is `HTML.Parser`.
    const endsRun = before >= 65 && before <= 90 && after >= 97 && after <= 122;
    if (afterLowerOrDigit || endsRun) {
      out += `${name.slice(from, i)}.`;
      from = i;
    }
  }
  return from === 0 ? name : out + name.slice(from);
}

/**
 * The words of a search term as the text index holds a listed name's: split
 * where the list splits a name, and at anything but a letter or a digit, in
 * small letters. Empty for a term with a letter the list never holds (a name
 * in it is ASCII).
 */
export function memberNameWords(term: string): string[] {
  if (!/^[\x20-\x7e]+$/.test(term)) return [];
  const words: string[] = [];
  for (const run of term.match(/[A-Za-z0-9]+/g) ?? []) {
    for (const word of indexedMemberName(run).split('.')) words.push(word.toLowerCase());
  }
  return words;
}

const SPACE = 32;
const HASH = 35;
const OPEN = 123;
const CLOSE = 125;

function isWordChar(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 48 && c <= 57);
}

/**
 * Each place `words` stand one after another in a name of the list: every word
 * but the last whole, the last as the start of a word, with whatever the name
 * writes between them (`.`, `_`, `$`). `visit` is given where the name's token
 * starts and how close the match is, and stops the scan by returning false.
 *
 * The list is searched for the longest of the words, which the fewest names
 * hold, and the others are read around each place it stands: `get` or `is`
 * begins a tenth of the names of a list, and `getSessionTimeout` one.
 */
function scanListedNames(
  lower: string,
  words: readonly string[],
  visit: (start: number, match: 1 | 2 | 3) => boolean,
  wanted: (match: 1 | 2 | 3) => boolean = () => true,
): void {
  let anchor = 0;
  for (let w = 1; w < words.length; w++) if (words[w]!.length > words[anchor]!.length) anchor = w;
  const sought = words[anchor]!;
  for (let found = lower.indexOf(sought); found !== -1; found = lower.indexOf(sought, found + 1)) {
    // The words before it, last to first: each whole, and something between it and the next.
    let at = found;
    let inRow = true;
    for (let w = anchor - 1; w >= 0; w--) {
      let before = at;
      while (before > 0 && !isWordChar(lower.charCodeAt(before - 1)) && lower.charCodeAt(before - 1) !== SPACE) before--;
      const word = words[w]!;
      if (before === at || before < word.length || !lower.startsWith(word, before - word.length)) { inRow = false; break; }
      at = before - word.length;
    }
    // The first word begins a word of the name.
    if (!inRow || (at > 0 && isWordChar(lower.charCodeAt(at - 1)))) continue;
    // The words after it, each whole but the last.
    let end = found + sought.length;
    for (let w = anchor + 1; w < words.length; w++) {
      if (isWordChar(lower.charCodeAt(end))) { inRow = false; break; }
      while (end < lower.length && !isWordChar(lower.charCodeAt(end)) && lower.charCodeAt(end) !== SPACE) end++;
      if (!lower.startsWith(words[w]!, end)) { inRow = false; break; }
      end += words[w]!.length;
    }
    if (!inRow) continue;
    // How close, from the few characters around the match: what stands before
    // a name's first word and after its last is no word (`_private`,
    // `value$`). A word in every name of a long list is then told from the
    // ones that are wanted before anything else is read of it.
    let before = at;
    while (before > 0 && !isWordChar(lower.charCodeAt(before - 1)) && lower.charCodeAt(before - 1) !== SPACE) before--;
    // (`#` before a name is the list's mark, and is passed over with the rest.)
    const begins = before === 0 || lower.charCodeAt(before - 1) === SPACE;
    let after = end;
    while (after < lower.length && !isWordChar(lower.charCodeAt(after)) && lower.charCodeAt(after) !== SPACE) after++;
    const match = !begins ? 1 : after === lower.length || lower.charCodeAt(after) === SPACE ? 3 : 2;
    if (!wanted(match)) continue;
    if (!visit(lower.lastIndexOf(' ', at) + 1, match)) return;
  }
}

/**
 * The members whose tokens start at the keys of `chosen`, each with where it
 * is: the names before it give its place in `lines` and the names that hold
 * it. One pass, as far as the last of them, that copies nothing but the names
 * it reports and the names that hold them.
 */
function locateListedMembers(names: string, lines: string, chosen: ReadonlyMap<number, 1 | 2 | 3>): Array<{ at: number; member: ListedMember }> {
  if (chosen.size === 0) return [];
  let last = 0;
  for (const start of chosen.keys()) if (start > last) last = start;
  const out: Array<{ at: number; member: ListedMember }> = [];
  const nameAt = (from: number, to: number): string =>
    names.slice(names.charCodeAt(from) === HASH ? from + 1 : from, to).replace(/\./g, '');
  const path: string[] = [];
  // The name before this token, by its ends: the one a `{` says holds what follows.
  let previousFrom = 0;
  let previousTo = 0;
  let line = 0;
  let lineAt = 0;
  // The next `+` in `lines` at or after `lineAt`; found again only once passed.
  let plus = lines.indexOf('+');
  for (let at = 0; at <= last; ) {
    let end = names.indexOf(' ', at);
    if (end === -1) end = names.length;
    const c = names.charCodeAt(at);
    if (c === OPEN) {
      path.push(nameAt(previousFrom, previousTo));
    } else if (c === CLOSE) {
      path.pop();
    } else {
      let entryEnd = lines.indexOf(' ', lineAt);
      if (entryEnd === -1) entryEnd = lines.length;
      if (plus !== -1 && plus < lineAt) plus = lines.indexOf('+', lineAt);
      const runsOn = plus !== -1 && plus < entryEnd;
      line += parseInt(lines.slice(lineAt, runsOn ? plus : entryEnd), 36);
      const match = chosen.get(at);
      if (match !== undefined) {
        const more = runsOn ? parseInt(lines.slice(plus + 1, entryEnd), 36) : 0;
        // A list whose two strings disagree gives no line: nothing is reported from there on.
        if (Number.isFinite(line) && Number.isFinite(more)) {
          out.push({ at, member: { name: nameAt(at, end), path: [...path], startLine: line, endLine: line + more, match, hasNode: c === HASH } });
        }
      }
      lineAt = entryEnd + 1;
      previousFrom = at;
      previousTo = end;
    }
    at = end + 1;
  }
  return out;
}

/**
 * The members of one list whose names hold `words` (see scanListedNames). At
 * most `limit`, the closest matches first and in source order among equals.
 *
 * One pass over the names for the matches and one for where they are, however
 * long the list.
 */
export function findListedMembers(names: string, lines: string, words: readonly string[], limit: number, lower = names.toLowerCase()): ListedMember[] {
  if (words.length === 0 || limit <= 0) return [];
  // Where a matching name's token starts → how close the match is. As many of
  // each closeness as could be returned are kept, so a list where a word is
  // in every name costs the scan and no more.
  const found = new Map<number, 1 | 2 | 3>();
  const kept = [0, 0, 0, 0];
  scanListedNames(lower, words, (start, match) => {
    const had = found.get(start);
    if (had === undefined || had < match) {
      found.set(start, match);
      kept[match]!++;
    }
    return kept[3]! < limit;
  }, (match) => kept[match]! < limit);
  const chosen = new Map([...found].sort((a, b) => b[1] - a[1] || a[0] - b[0]).slice(0, limit));
  return locateListedMembers(names, lines, chosen).map((found) => found.member).sort((a, b) => b.match - a.match || a.startLine - b.startLine);
}

/**
 * As many names of one list as findListedMembersHoldingTwo keeps while it
 * looks for the ones that hold two terms: the first to hold any. A list where
 * more names than this hold one of a question's words is a table of data, and
 * the first of them are as good an answer as the rest.
 */
const HELD_NAMES_PER_LIST = 4096;

/**
 * The members of one list whose names hold two or more of `terms`, each a
 * term's words as findListedMembers reads them. At most `limit`: those that
 * hold the most terms first, then the closest, then in source order. `match`
 * is the closest of a member's.
 */
export function findListedMembersHoldingTwo(
  names: string,
  lines: string,
  terms: ReadonlyArray<readonly string[]>,
  limit: number,
  lower = names.toLowerCase(),
): ListedMember[] {
  if (limit <= 0) return [];
  // The terms with the longest word first: the fewest names hold those.
  const longest = (words: readonly string[]): number => Math.max(...words.map((word) => word.length));
  const ordered = terms.filter((words) => words.length > 0).sort((a, b) => longest(b) - longest(a));
  if (ordered.length < 2) return [];
  const held = new Map<number, { terms: number; match: 1 | 2 | 3 }>();
  ordered.forEach((words, k) => {
    if (k === ordered.length - 1) {
      // The last term is the one most names hold, `id` or `get` or `is`. A
      // name it is the second term of was found by another, so it is asked
      // of those names alone and the list is not read again for it.
      for (const [start, had] of held) {
        let end = lower.indexOf(' ', start);
        if (end === -1) end = lower.length;
        let best = 0;
        scanListedNames(lower.slice(start, end), words, (_, match) => { if (match > best) best = match; return true; });
        if (best > 0) { had.terms++; if (best > had.match) had.match = best as 1 | 2 | 3; }
      }
      return;
    }
    const seen = new Set<number>();
    scanListedNames(lower, words, (start, match) => {
      if (!seen.has(start)) {
        seen.add(start);
        const had = held.get(start);
        if (had) { had.terms++; if (match > had.match) had.match = match; }
        else if (held.size < HELD_NAMES_PER_LIST) held.set(start, { terms: 1, match });
      }
      return true;
    });
  });
  const ranked = [...held].filter(([, h]) => h.terms >= 2)
    .sort((a, b) => b[1].terms - a[1].terms || b[1].match - a[1].match || a[0] - b[0]).slice(0, limit);
  const rank = new Map(ranked.map(([start], i) => [start, i]));
  return locateListedMembers(names, lines, new Map(ranked.map(([start, h]) => [start, h.match])))
    .sort((a, b) => rank.get(a.at)! - rank.get(b.at)!)
    .map((found) => found.member);
}
