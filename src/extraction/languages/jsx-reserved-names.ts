/**
 * JSX names the JavaScript grammar refuses, given a name it reads.
 *
 * JSX takes any word as an attribute's name or as a link of an element's
 * name: `<div class="title">`, `<label for="name">`, `<NotFound default />`,
 * `<this.props.component />`, `<Icons.default />`. tree-sitter-javascript
 * 0.25 reserves the language's keywords everywhere but in a property's
 * position, and a JSX name is not one to it, so each of those is an error:
 * the statement around the element is lost with what it declares and calls,
 * and the native kernel hands the file to the wasm parser, which reads it the
 * same way (#3498). The TSX grammar is an older one and reads them all.
 *
 * {@link renameReservedJsxNames} is the JavaScript extractor's `preParse`: it
 * returns the source with each such word replaced by a stand-in of the same
 * length, so every offset, line and column survives and both engines parse an
 * ordinary name. What the graph stores is still read from the file as it is
 * written (`LanguageExtractor.readAsWritten`), so no stand-in reaches it.
 */

/**
 * The words tree-sitter-javascript 0.25.0 refuses as a JSX name: the ones its
 * grammar reserves. `__tests__/jsx-reserved-names.test.ts` tries every word
 * of the language against the bundled grammar, so a grammar bump that changes
 * the list fails there.
 */
export const JSX_RESERVED_WORDS: ReadonlySet<string> = new Set([
  'break', 'case', 'catch', 'class', 'const', 'continue', 'debugger', 'default', 'delete', 'do',
  'else', 'export', 'extends', 'false', 'finally', 'for', 'function', 'if', 'import', 'in',
  'instanceof', 'new', 'null', 'return', 'super', 'switch', 'this', 'throw', 'true', 'try',
  'typeof', 'var', 'void', 'while', 'with',
]);

/** The longest and the shortest of {@link JSX_RESERVED_WORDS}. */
const LONGEST_RESERVED = 10;
const SHORTEST_RESERVED = 2;

/**
 * What every stand-in ends with. A name that ends this way is not one a JSX
 * file is likely to write, which is all {@link holdsJsxStandIn} relies on.
 */
const STAND_IN_TAIL = '_$';

/** The stand-in for a reserved word of `length` letters: `_$`, `$_$`, `$__$`, … */
function standIn(length: number): string {
  return length === 2 ? STAND_IN_TAIL : `$${'_'.repeat(length - 3)}${STAND_IN_TAIL}`;
}

/**
 * Whether text the kernel stored for a file may hold a stand-in, given every
 * string of its tables. The kernel reads the bytes it parsed, so a renamed
 * word that reaches a stored string (an attribute in the first hundred
 * characters of a constant's value, `const banner = <div class="b">`) would
 * be kept as its stand-in. Such a file is read by the wasm extractor instead,
 * which reads the file as written; a name of the file's own that ends the
 * same way sends it there too, which costs only the kernel's speed.
 */
export function holdsJsxStandIn(stored: Buffer): boolean {
  return stored.includes(STAND_IN_TAIL);
}

// The scanner's frames. Code is JavaScript; the other three are the places
// JavaScript's own tokens do not apply.
const CODE = 0;
const TEMPLATE = 1; // the text of a template literal
const TAG = 2; // an opening element, after its name: its attributes
const CHILDREN = 3; // between an element's opening and closing tags

/** More nesting than any file written by hand or by a bundler; past it the scan gives up. */
const MAX_FRAMES = 4000;

/** A JSX file closes an element somewhere; a file with neither has no JSX to read. */
function mayHoldJsx(source: string): boolean {
  return source.includes('</') || source.includes('/>');
}

/**
 * `source` with each reserved word that stands as a JSX attribute's name, or
 * as a link of an element's name, replaced by a stand-in of the same length.
 * Returns `source` itself when there is none, which is nearly every file.
 *
 * The positions are found by reading the file as JavaScript with JSX: strings,
 * comments, template text, regular expressions and JSX text are passed over,
 * so a word is renamed only where a JSX name stands. `class Foo {}`, `{ class:
 * 1 }`, `` html`<div class="x">` `` and a `class="x"` in a string or a comment
 * keep their text. The reading is a tokenizer's, not a parser's, and it stops
 * and renames nothing at the first thing it cannot place (an unclosed string,
 * template or element, something that is not an attribute inside a tag): such
 * a file is left to the grammar as it is.
 *
 * One pass over the file, with no work per name that reads more than the name.
 */
export function renameReservedJsxNames(source: string): string {
  if (!mayHoldJsx(source)) return source;
  const spans = reservedJsxNameSpans(source);
  if (spans === null || spans.length === 0) return source;
  let out = '';
  let at = 0;
  for (let s = 0; s < spans.length; s += 2) {
    const start = spans[s]!;
    const end = spans[s + 1]!;
    out += source.slice(at, start) + standIn(end - start);
    at = end;
  }
  return out + source.slice(at);
}

/** A character a JavaScript name starts with (a letter, `_`, `$`, or beyond ASCII). */
function isNameStart(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || c === 95 || c === 36 || c > 127;
}

/** A character a JavaScript name goes on with. */
function isNamePart(c: number): boolean {
  return (c >= 97 && c <= 122) || (c >= 65 && c <= 90) || (c >= 48 && c <= 57) || c === 95 || c === 36 || c > 127;
}

/**
 * Whether the word at `[start, end)` is a keyword an expression follows, so
 * that a `<` after it opens an element and a `/` after it a regular
 * expression: `return <div />`, `case /x/.test(s):`.
 */
function expressionFollows(source: string, start: number, end: number): boolean {
  switch (end - start) {
    case 2:
      return source.startsWith('do', start) || source.startsWith('in', start) || source.startsWith('of', start);
    case 3:
      return source.startsWith('new', start);
    case 4:
      return source.startsWith('case', start) || source.startsWith('else', start) || source.startsWith('void', start);
    case 5:
      return source.startsWith('throw', start) || source.startsWith('yield', start) || source.startsWith('await', start);
    case 6:
      return source.startsWith('return', start) || source.startsWith('typeof', start) || source.startsWith('delete', start);
    case 7:
      return source.startsWith('default', start);
    case 10:
      return source.startsWith('instanceof', start);
    default:
      return false;
  }
}

/**
 * Reads a JSX name at `at`: links joined by `.` or `:`, each a word that may
 * hold dashes. Adds the reserved links to `spans` and returns the name's end,
 * or -1 when no name starts there.
 */
function readJsxName(source: string, at: number, spans: number[]): number {
  let j = at;
  for (;;) {
    const start = j;
    if (!isNameStart(source.charCodeAt(j))) return -1;
    j++;
    let dashed = false;
    for (;;) {
      const c = source.charCodeAt(j);
      if (c === 45) dashed = true;
      else if (!isNamePart(c)) break;
      j++;
    }
    const length = j - start;
    if (!dashed && length >= SHORTEST_RESERVED && length <= LONGEST_RESERVED && JSX_RESERVED_WORDS.has(source.slice(start, j))) {
      spans.push(start, j);
    }
    const joint = source.charCodeAt(j);
    if ((joint !== 46 && joint !== 58) || !isNameStart(source.charCodeAt(j + 1))) return j;
    j++;
  }
}

/** No frame to enter. */
const NONE = -1;

// The stretches nothing happens in, each read by one native step: code up to
// a quote, a backtick, a slash, a `<` or a brace; template text up to its end,
// an escape or a `$`; JSX text up to an expression or a tag. The loop below
// then runs once a stretch, not once a character, which is what keeps a first
// reading quick in a worker that has not compiled it yet.
const CODE_RUN = /[^"'`/<{}]+/y;
const TEMPLATE_RUN = /[^`\\$]+/y;
const TEXT_RUN = /[^<{]+/y;

/** Where the run that `pattern` matches at `at` ends: `at` itself when none starts there. */
function runEnd(pattern: RegExp, source: string, at: number): number {
  pattern.lastIndex = at;
  return pattern.test(source) ? pattern.lastIndex : at;
}

/**
 * Whether the code in `[from, to)`, a stretch with no string, comment or
 * brace in it, ends on a value (a name, a number, `)`, `]`, a postfix `++`),
 * so that a `<` after it is less-than and a `/` after it division. `carried`
 * answers for a stretch that is empty or blank: what stood before it.
 */
function endsOnValue(source: string, from: number, to: number, carried: boolean): boolean {
  let k = to - 1;
  while (k >= from && source.charCodeAt(k) <= 32) k--;
  if (k < from) return carried;
  const c = source.charCodeAt(k);
  if (c === 41 || c === 93) return true; // ) ]
  if (isNamePart(c)) {
    let start = k;
    while (start > from && isNamePart(source.charCodeAt(start - 1))) start--;
    // A member's name is never a keyword (`mod.default < 3`); a spread's is (`...yield`).
    if (start > from && source.charCodeAt(start - 1) === 46 && !(start - 2 >= from && source.charCodeAt(start - 2) === 46)) return true;
    return !expressionFollows(source, start, k + 1);
  }
  // `a++ < b`: a postfix operator leaves what was read a value.
  return (c === 43 || c === 45) && k > from && source.charCodeAt(k - 1) === c;
}

/**
 * The reserved words in JSX name positions of `source`, as a flat list of
 * `start, end` offsets in order, or null when the reading had to stop.
 *
 * The loop keeps its place in plain locals and changes frame in one spot at
 * its top (`entering`, `opening`, `leaving`).
 */
function reservedJsxNameSpans(source: string): number[] | null {
  const n = source.length;
  const spans: number[] = [];
  const frames: number[] = [CODE];
  // The brace depth of each code frame, kept while a frame inside it is read.
  const depths: number[] = [0];
  let frame = CODE;
  let depth = 0;
  // In code: whether what was last read, before the stretch being read now,
  // ends an expression (a string, a template, an element, a regular
  // expression), so that `<` is less-than and `/` is division.
  let value = false;
  // The first line break at or after the last string that looked for one.
  let lineBreak = -2;
  // What the step just read asks for: a frame to enter, an element to open
  // at `i` (its `<`), or the frame to leave.
  let entering = NONE;
  let opening = false;
  let leaving = false;
  let i = 0;

  for (;;) {
    if (opening) {
      opening = false;
      if (source.charCodeAt(i + 1) === 62) {
        i += 2;
        entering = CHILDREN;
      } else {
        const end = readJsxName(source, i + 1, spans);
        if (end < 0) return null;
        i = end;
        entering = TAG;
      }
    }
    if (entering !== NONE) {
      if (frames.length >= MAX_FRAMES) return null;
      depths[depths.length - 1] = depth;
      frames.push(entering);
      depths.push(0);
      frame = entering;
      depth = 0;
      value = false;
      entering = NONE;
    } else if (leaving) {
      // Code it returns to has just read a value: a template or an element.
      leaving = false;
      frames.pop();
      depths.pop();
      frame = frames[frames.length - 1]!;
      depth = depths[depths.length - 1]!;
      value = true;
    }
    if (i >= n) break;

    if (frame === CODE) {
      const from = i;
      i = runEnd(CODE_RUN, source, from);
      if (i >= n) break;
      const c = source.charCodeAt(i);
      if (c === 123) { // {
        depth++;
        value = false;
        i++;
        continue;
      }
      if (c === 125) { // }
        i++;
        if (depth > 0) {
          depth--;
          value = false;
          continue;
        }
        // The `}` that ends `${…}` or a JSX `{…}`; at the file's own level, a stray one.
        if (frames.length === 1) return null;
        leaving = true;
        continue;
      }
      if (c === 34 || c === 39) { // " '
        // To the closing quote: the next one an even number of backslashes stands before.
        const quote = c === 34 ? '"' : "'";
        let close = i;
        for (;;) {
          close = source.indexOf(quote, close + 1);
          if (close < 0) return null;
          let slashes = close - 1;
          while (slashes > i && source.charCodeAt(slashes) === 92) slashes--;
          if (((close - 1 - slashes) & 1) === 0) break;
        }
        // A string ends on its line, unless the line break is escaped: one
        // that runs on is a quote this reading took for a string's.
        if (lineBreak < i) {
          lineBreak = source.indexOf('\n', i);
          if (lineBreak < 0) lineBreak = n;
        }
        for (let at = lineBreak; at < close; ) {
          let before = at - 1;
          if (source.charCodeAt(before) === 13) before--;
          if (source.charCodeAt(before) !== 92) return null;
          at = source.indexOf('\n', at + 1);
          if (at < 0) break;
        }
        value = true;
        i = close + 1;
        continue;
      }
      if (c === 96) { // `
        i++;
        entering = TEMPLATE;
        continue;
      }
      // A `/` or a `<`: what it is depends on what stands before it.
      const afterValue = endsOnValue(source, from, i, value);
      if (c === 47) { // /
        const d = source.charCodeAt(i + 1);
        if (d === 47) {
          // A comment says nothing of what stands before the code after it.
          value = afterValue;
          const eol = source.indexOf('\n', i + 2);
          i = eol < 0 ? n : eol + 1;
          continue;
        }
        if (d === 42) {
          value = afterValue;
          const close = source.indexOf('*/', i + 2);
          if (close < 0) return null;
          i = close + 2;
          continue;
        }
        if (!afterValue) {
          // A regular expression: to its closing `/`, a class's `/` aside.
          let j = i + 1;
          let inClass = false;
          let closed = false;
          for (; j < n; j++) {
            const k = source.charCodeAt(j);
            if (k === 10 || k === 13) break;
            if (k === 92) j++;
            else if (k === 91) inClass = true;
            else if (k === 93) inClass = false;
            else if (k === 47 && !inClass) {
              closed = true;
              break;
            }
          }
          if (closed) {
            j++;
            while (isNamePart(source.charCodeAt(j))) j++;
            value = true;
            i = j;
            continue;
          }
        }
        value = false;
        i++;
        continue;
      }
      // <
      if (!afterValue) {
        const d = source.charCodeAt(i + 1);
        if (d === 62 || isNameStart(d)) {
          opening = true;
          continue;
        }
      }
      value = false;
      i++;
      // `1 << n` is one operator: its second `<` opens nothing.
      if (source.charCodeAt(i) === 60) i++;
      continue;
    }

    if (frame === TEMPLATE) {
      // Text up to the closing backtick, an escape or a `${`.
      i = runEnd(TEMPLATE_RUN, source, i);
      if (i >= n) return null;
      const c = source.charCodeAt(i);
      if (c === 96) {
        i++;
        leaving = true;
      } else if (c === 92) {
        i += 2;
      } else if (source.charCodeAt(i + 1) === 123) {
        i += 2;
        entering = CODE;
      } else {
        i++;
      }
      continue;
    }

    if (frame === TAG) {
      const c = source.charCodeAt(i);
      if (c <= 32) {
        i++;
        continue;
      }
      if (c === 62) { // >
        i++;
        frames[frames.length - 1] = CHILDREN;
        frame = CHILDREN;
        continue;
      }
      if (c === 47) { // /
        const d = source.charCodeAt(i + 1);
        if (d === 62) {
          i += 2;
          leaving = true;
          continue;
        }
        if (d === 47) {
          const eol = source.indexOf('\n', i + 2);
          i = eol < 0 ? n : eol + 1;
          continue;
        }
        if (d === 42) {
          const close = source.indexOf('*/', i + 2);
          if (close < 0) return null;
          i = close + 2;
          continue;
        }
        return null;
      }
      if (c === 123) { // { of a spread
        i++;
        entering = CODE;
        continue;
      }
      // An attribute: its name, then `=` and a string, a `{…}` or an element.
      const end = readJsxName(source, i, spans);
      if (end < 0) return null;
      i = end;
      while (source.charCodeAt(i) <= 32) i++;
      if (source.charCodeAt(i) !== 61) continue;
      i++;
      while (source.charCodeAt(i) <= 32) i++;
      const v = source.charCodeAt(i);
      if (v === 34 || v === 39) {
        const close = source.indexOf(v === 34 ? '"' : "'", i + 1);
        if (close < 0) return null;
        i = close + 1;
      } else if (v === 123) {
        i++;
        entering = CODE;
      } else if (v === 60) {
        opening = true;
      } else {
        return null;
      }
      continue;
    }

    // CHILDREN: text up to an expression, an element or the closing tag.
    i = runEnd(TEXT_RUN, source, i);
    if (i >= n) return null;
    if (source.charCodeAt(i) === 123) {
      i++;
      entering = CODE;
      continue;
    }
    const d = source.charCodeAt(i + 1);
    if (d === 47) {
      // The closing tag, whose name is read like the opening one's.
      let k = i + 2;
      while (source.charCodeAt(k) <= 32) k++;
      if (source.charCodeAt(k) !== 62) {
        k = readJsxName(source, k, spans);
        if (k < 0) return null;
        while (source.charCodeAt(k) <= 32) k++;
        if (source.charCodeAt(k) !== 62) return null;
      }
      i = k + 1;
      leaving = true;
    } else if (d === 62 || isNameStart(d)) {
      opening = true;
    } else {
      return null;
    }
  }

  // Everything opened was closed: the file was read to its end as what it is.
  return frames.length === 1 && depth === 0 ? spans : null;
}
