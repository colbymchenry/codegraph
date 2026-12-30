interface Span {
  start: number;
  end: number;
  row: number;
  column: number;
  joined?: boolean;
}

/** CFScript recognizes CFML comments as statements, but inside arguments
 * recovery can treat a call in a comment as code. Blank them preserving
 * UTF-16 columns and line breaks, only inside the query expressions. */
export function* cfmlQueryExpressions(text: string, splitFirst = false): Iterable<Span & { text: string }> {
  const comments: { start: number; end: number }[] = [];
  let next = 0;
  for (const span of scanInterpolationRanges(text, comments, false, splitFirst)) {
    let cursor = span.start;
    let source = '';
    while (next < comments.length) {
      const comment = comments[next];
      if (!comment || comment.start >= span.end) break;
      next++;
      if (comment.start < cursor) continue;
      source += text.slice(cursor, comment.start) + text.slice(comment.start, comment.end).replace(/[^\r\n\u2028\u2029]/g, ' ');
      cursor = comment.end;
    }
    yield { ...span, text: source + text.slice(cursor, span.end) };
  }
}

/** The grammar pairs hashes and quotes even in comments. Shield those
 * delimiters before the first parse so it sees the real SQL closing quote.
 * The original source still supplies every token's text and position. */
export function maskCfmlQueryCommentHashes(source: string): string {
  if (!/\bqueryExecute\b/i.test(source) || !source.includes('#') || !/<!---|\/[*\/]/.test(source)) return source;
  const parts: string[] = [];
  let start = 0;
  for (const hash of scanInterpolationRanges(source, undefined, true)) {
    parts.push(source.slice(start, hash.start), ' ');
    start = hash.end;
  }
  return start ? parts.join('') + source.slice(start) : source;
}

/** The expression ranges inside an opaque CFML query or tag-name token. */
export function cfmlInterpolationRanges(text: string, queryComments?: { start: number; end: number }[]): Iterable<Span> {
  return scanInterpolationRanges(text, queryComments);
}

/** A repaired tag name is a contiguous run of balanced expressions.
 * Use the query scanner's grouping for calls such as #wrap(#inner()#)#. */
export function cfmlAdjacentRanges(text: string, tagStarts: readonly number[] = []): Iterable<Span> {
  return scanInterpolationRanges(text, [], false, false, undefined, tagStarts);
}

function* scanInterpolationRanges(
  text: string,
  queryComments?: { start: number; end: number }[],
  maskScript = false,
  splitFirst = false,
  splitAt?: ReadonlySet<number>,
  tagStarts?: readonly number[],
): Generator<Span> {
  const queryStart = /\bqueryExecute[ \t\r\n]*\([ \t\r\n]*['"]/iy;
  let queryQuote: string | undefined;
  let row = 0;
  let lineStart = 0;
  const contexts: string[] = [];
  // In a query, #foo(#bar()#, #baz()#)# first looks like three
  // fragments: "foo(", ", " and ")". A closing delimiter joins the
  // fragments back to its opener. Keep independently balanced spans until
  // then: if an opener never closes, #live()# after it still stands alone.
  const pending: Span[] = [];
  // Until a join succeeds, its intervening text might be SQL. In particular
  // ## and hashes inside quotes have different meanings in the two contexts.
  const unjoined = queryComments && !splitAt ? new Set<number>() : undefined;
  let open = { start: 0, row: 0, column: 0, pending: 0, operand: false };
  const groups: { close: string; open: typeof open }[] = [];
  // A group in SQL after #bad(# can look like a nested call. Only
  // alternating fragments can stand alone if the outer join fails.
  let standalone = true;
  let lastOperand = 0;
  let afterDot = false;
  let broken = false;
  let incomplete = false;
  let commentDepth = 0;
  let commentStart = 0;
  let tag = 0;
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (character === '\n') {
      row++;
      lineStart = i + 1;
    }

    const context = contexts[contexts.length - 1];
    if (tagStarts && !commentDepth) {
      if (!context && (character !== '#' || text[i + 1] === '#')) break;
      // A missing hash can put arbitrary text before the next CF tag.
      // Only stop at a parsed tag in code, never at a quoted example.
      if (context === '#' && character === '<') {
        while ((tagStarts[tag] ?? Infinity) < i) tag++;
        if (tagStarts[tag] === i) break;
      }
      if (context === '#' && character === '>') {
        let next = i + 1;
        while (next < text.length && /[ \t\r\n]/.test(text.charAt(next))) next++;
        if (text[next] === '<') break;
      }
    }
    const script = maskScript && !queryQuote && !context;
    const member = afterDot;
    if (script && !commentDepth && !/\s/.test(text.charAt(i)) && !text.startsWith('<!---', i) &&
        !text.startsWith('//', i) && !text.startsWith('/*', i)) {
      afterDot = character === '.';
    }
    if (queryQuote && (character === '#' || character === "'" || character === '"') &&
        (commentDepth || context === '//' || context === '/*')) {
      pending.push({ start: i, end: i + 1, row, column: i - lineStart });
    }
    if ((queryComments || maskScript) && (context === '#' || script) && text.startsWith('<!---', i)) {
      if (commentDepth++ === 0) commentStart = i;
      i += 4;
    } else if (commentDepth > 0) {
      if (text.startsWith('--->', i)) {
        i += 3;
        if (--commentDepth === 0) queryComments?.push({ start: commentStart, end: i + 1 });
      }
    } else if (context === '//') {
      if (character === '\n' || character === '\r' || character === '\u2028' || character === '\u2029') contexts.pop();
    } else if (context === '/*') {
      if (character === '*' && text[i + 1] === '/') {
        contexts.pop();
        i++;
      }
    } else if (context === "'" || context === '"') {
      if (character === context) {
        if (text[i + 1] === context) i++;
        else contexts.pop();
      } else if (character === '#') {
        if (text[i + 1] === '#') i++;
        else contexts.push('#');
      }
    } else if (script && !member && (character === 'q' || character === 'Q') && !/[.$\u0080-\uffff]/.test(text.charAt(i - 1))) {
      queryStart.lastIndex = i;
      if (queryStart.test(text)) {
        i = queryStart.lastIndex - 1;
        queryQuote = text[i];
      }
    } else if (queryQuote && !context && character === queryQuote) {
      if (text[i + 1] === character) i++;
      else {
        // An unterminated comment can run into the next method. Commit
        // masks only after seeing the end of this query string.
        yield* pending;
        pending.length = 0;
        queryQuote = undefined;
      }
    } else if (!script && character === '#') {
      if (context === '#') {
        contexts.pop();
        if (contexts.length !== 0) continue;
        const balanced = groups[groups.length - 1]?.open !== open;
        if (!broken && balanced && standalone && !maskScript) {
          const span = { start: open.start, end: i, row: open.row, column: open.column };
          if (!queryComments) yield span;
          else {
            unjoined?.delete(open.start);
            pending.length = open.pending;
            pending.push({ ...span, joined: lastOperand > open.start });
          }
        }
        // A failed parse of a joined range can be a broken first
        // expression followed by SQL. Retry it once with that boundary fixed.
        if (!balanced && ((splitFirst && open.start === 1) || splitAt?.has(open.start))) {
          groups.length = 0;
          continue;
        }
        if (groups.length > 0) {
          // Between fragments, scan the nested operand as code too. A
          // dangling operator ends a damaged span: this hash starts a
          // fresh expression, rather than joining SQL to the open call.
          const operand = !balanced || !open.operand;
          if (operand) {
            lastOperand = i;
            let next = i + 1;
            while (next < text.length && /[ \t\r\n]/.test(text.charAt(next))) next++;
            if (next === text.length || text[next] === queryQuote || ',#)]}'.includes(text.charAt(next))) {
              groups.length = 0;
              continue;
            }
          } else if (incomplete) {
            groups.length = 0;
          }
          if (!balanced && groups[0]?.open === open) unjoined?.add(open.start);
          incomplete = false;
          standalone = !standalone;
          open = { start: i + 1, row, column: i + 1 - lineStart, pending: pending.length, operand };
          contexts.push('#');
        }
      } else if (text[i + 1] === '#') {
        i++;
      } else {
        open = { start: i + 1, row, column: i + 1 - lineStart, pending: pending.length, operand: false };
        standalone = true;
        broken = false;
        contexts.push('#');
      }
    } else if ((script || context === '#') && (character === "'" || character === '"')) {
      incomplete = false;
      contexts.push(character);
    } else if ((script || context === '#') && character === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      contexts.push(text[i + 1] === '/' ? '//' : '/*');
      i++;
    } else if ((queryComments || queryQuote) && contexts.length === 1 && context === '#' && !broken) {
      if (!/[ \t\r\n]/.test(text.charAt(i))) {
        incomplete = '=+-&*/%?:!<>'.includes(text.charAt(i)) &&
          !((character === '+' || character === '-') && text[i - 1] === character);
      }
      if (character === ',' && open.operand && groups[groups.length - 1]?.open !== open) {
        // A comma can separate arguments of the nested call, never two
        // top-level operands inside the same pair of hashes.
        groups.length = 0;
        contexts.pop();
      } else if (character === '(' || character === '[' || character === '{') {
        groups.push({ close: character === '(' ? ')' : character === '[' ? ']' : '}', open });
      } else if (character === ')' || character === ']' || character === '}') {
        const group = groups.pop();
        if (group?.close === character) open = group.open;
        else {
          broken = true;
          groups.length = 0;
        }
      }
    }
  }
  if (queryComments && unjoined?.size) {
    // Discard speculative spans and comment masks together. Split every
    // unmatched outer opener in one rescan, never once per broken group.
    queryComments.length = 0;
    yield* scanInterpolationRanges(text, queryComments, false, splitFirst, unjoined, tagStarts);
  } else if (!maskScript) yield* pending;
}
