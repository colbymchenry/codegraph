type QueryMask = 'direct' | 'direct-legacy' | 'batch' | 'batch-legacy' | 'comments';

// A competing string parse can gain dynamic precedence from these CFScript
// constructs. Check the full literal, including quotes and sibling spans.
const queryPrecedenceSyntax = /[{}]|\b(?:new|property|throw)\b/i;

interface Range {
  start: number;
  end: number;
}

export interface CfmlOpaqueQuery extends Range {
  interpolations: Range[];
}

interface Span extends Range {
  row: number;
  column: number;
  joined?: boolean;
}

/** CFScript recognizes CFML comments as statements, but inside arguments
 * recovery can treat a call in a comment as code. Blank them preserving
 * UTF-16 columns and line breaks, only inside the query expressions. */
export function* cfmlQueryExpressions(
  text: string, splitFirst = false, queryTextQuote?: string,
): Iterable<Span & { text: string }> {
  const comments: { start: number; end: number }[] = [];
  let next = 0;
  for (const span of scanInterpolationRanges(text, comments, undefined, splitFirst, undefined, undefined, queryTextQuote)) {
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

/** The grammar pairs hashes flat, so a comment or a quoted argument in
 * #duo(#alpha(')')#)# can end the SQL early. Shield the delimiters for
 * parsing only. The original text supplies the expressions and positions. */
export function maskCfmlQueryCommentHashes(
  source: string,
  bounds?: readonly Range[],
  opaqueQueries?: CfmlOpaqueQuery[],
): string {
  if (!/\bqueryExecute\b/i.test(source) || !source.includes('#')) return source;
  const mask = (mode: QueryMask) => {
    const parts: string[] = [];
    let cursor = 0;
    const maskSite = (text: string, offset: number) => {
      if (!text.includes('#')) return true;
      const ranges = scanInterpolationRanges(
        text, undefined, mode, false, undefined, undefined, undefined,
        mode === 'direct' ? opaqueQueries : undefined,
      );
      let next = ranges.next();
      while (!next.done) {
        parts.push(source.slice(cursor, offset + next.value.start), ' ');
        cursor = offset + next.value.end;
        next = ranges.next();
      }
      return next.value;
    };
    if (!bounds) {
      if (!maskSite(source, 0)) return;
    } else {
      // A broken site must not pair quotes with its sibling. The batch has
      // one entry per line, so scan only the first line's range for each site.
      let previous = -1;
      for (const { start, end } of bounds) {
        if (start === previous) continue;
        previous = start;
        if (!maskSite(source.slice(start, end), start)) return;
      }
    }
    return cursor ? parts.join('') + source.slice(cursor) : source;
  };
  // An ambiguous boundary can change how the grammar reads other queries.
  // Discard every tentative mask and replay once from the original text.
  if (bounds) return mask('batch') ?? mask('batch-legacy') ?? source;
  const masked = mask('direct');
  if (masked !== undefined) return masked;
  if (opaqueQueries) opaqueQueries.length = 0;
  return mask('direct-legacy') ?? source;
}

/** Hide nested interpolation syntax from the outer grammar without moving
 * any coordinate. The extraction walk still reads the original source. */
export function opaqueCfmlQuerySource(source: string, queries: readonly CfmlOpaqueQuery[]): string {
  const parts: string[] = [];
  let cursor = 0;
  for (const { interpolations } of queries) {
    for (const { start, end } of interpolations) {
      // Preserve Unicode, line breaks and one non-space character so a
      // literal made entirely of interpolations still has a query_text.
      parts.push(source.slice(cursor, start), 'x', source.slice(start + 1, end).replace(/[!-~]/g, ' '));
      cursor = end;
    }
  }
  return parts.join('') + source.slice(cursor);
}

/** The expression ranges inside an opaque CFML query or tag-name token. */
export function cfmlInterpolationRanges(text: string, queryComments?: { start: number; end: number }[]): Iterable<Span> {
  return scanInterpolationRanges(text, queryComments);
}

/** A repaired tag name is a contiguous run of balanced expressions.
 * Use the query scanner's grouping for calls such as #wrap(#inner()#)#. */
export function cfmlAdjacentRanges(text: string, tagStarts: readonly number[] = []): Iterable<Span> {
  return scanInterpolationRanges(text, [], undefined, false, undefined, tagStarts);
}

// Mirror scan_query_text in the grammar. A tentative comment mask can
// leave an odd hash, causing the parser to consume the following method.
function closesAt(text: string, start: number, end: number, marks: Span[]): boolean {
  let inHash = false;
  let next = 0;
  const quote = text[end];
  for (let i = start; i < end; i++) {
    if (marks[next]?.start === i) {
      next++;
    } else if (text[i] === '#') {
      inHash = !inHash;
    } else if (!inHash && text[i] === quote) {
      if (i + 1 >= end || text[i + 1] !== quote || marks[next]?.start === i + 1) return false;
      i++;
    }
  }
  return !inHash;
}

interface QuotedGroup {
  // A nested #operand# must close separately from its host's arguments.
  closers: string[];
  head?: 'name' | 'named' | 'call';
  operandStart: number;
}

function* scanInterpolationRanges(
  text: string,
  queryComments?: { start: number; end: number }[],
  maskScript?: QueryMask,
  splitFirst = false,
  splitAt?: { unjoined: ReadonlySet<number>; quoted: ReadonlySet<number> },
  tagStarts?: readonly number[],
  queryTextQuote?: string,
  opaqueQueries?: CfmlOpaqueQuery[],
): Generator<Span, boolean> {
  const queryStart = /\bqueryExecute[ \t\r\n]*\([ \t\r\n]*['"]?/iy;
  const callee = /[$\w.\u0080-\uffff]+/y;
  const argumentEnd = /[ \t\r\n]*[,)]/y;
  const checkBoundaries = maskScript === 'direct' || maskScript === 'batch';
  let awaitingSql = false;
  let queryQuote: string | undefined;
  let queryHasLeadingComment = false;
  let queryOffset = 0;
  let queryBody = 0;
  let canHideInterpolations = false;
  let opaqueInterpolations: Range[] | undefined;
  let containsQuotedInterpolation = false;
  let batchSplit = false;
  let splitOperand = false;
  let recoveryQuote = queryTextQuote;
  let trailer: 'literal' | 'arguments' | 'closed-call' | undefined;
  let trailerString: { start: number; row: number; column: number; comments: number } | undefined;
  const committed: Span[] = [];
  let row = 0;
  let lineStart = 0;
  const contexts: string[] = [];
  // Each interpolation inside a quoted string has its own call depth.
  // Parentheses inside its arguments must never close an enclosing call.
  const quotedGroups: QuotedGroup[] = [];
  // The root can remain unfinished even after a nested operand closes.
  // Retry failed roots without any of their speculative descendants.
  let root = 0;
  let invalidQuote = false;
  // In a query, #foo(#bar()#, #baz()#)# first looks like three
  // fragments: "foo(", ", " and ")". A closing delimiter joins the
  // fragments back to its opener. Keep independently balanced spans until
  // then: if an opener never closes, #live()# after it still stands alone.
  const pending: (Span & { argumentQuote?: boolean })[] = [];
  const collectTrailerString = (end: number) => {
    if (!trailerString || !queryComments) return;
    // A binding or a sibling query argument can contain live hashes.
    // Each string contributes a disjoint range to this scan.
    const { start, row: stringRow, column, comments: beforeString } = trailerString;
    const comments: { start: number; end: number }[] = [];
    for (const span of scanInterpolationRanges(text.slice(start, end), comments)) {
      pending.push({
        ...span, start: start + span.start, end: start + span.end,
        row: stringRow + span.row, column: span.column + (span.row ? 0 : column),
      });
    }
    queryComments.length = beforeString;
    for (const comment of comments) queryComments.push({ start: start + comment.start, end: start + comment.end });
    trailerString = undefined;
  };
  // Until a join succeeds, its intervening text might be SQL. In particular
  // ## and hashes inside quotes have different meanings in the two contexts.
  const retry = (queryComments || maskScript) && !splitAt && maskScript !== 'comments'
    ? { unjoined: new Set<number>(), quoted: new Set<number>() } : undefined;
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
  let commentHash = 0;
  let tag = 0;
  for (let i = 0; i < text.length; i++) {
    const character = text[i];
    if (character === '\n') {
      row++;
      lineStart = i + 1;
    }

    let context = contexts[contexts.length - 1];
    const quotedGroup = quotedGroups[quotedGroups.length - 1];
    // Let the normal comment paths below consume trivia before the name
    // and before '('. Looking past each comment from every hash can
    // rescan an unterminated comment many times.
    if (context === '#' && !commentDepth && quotedGroup?.head && quotedGroup.head !== 'call' &&
        !/[ \t\r\n]/.test(text.charAt(i)) && !text.startsWith('<!---', i) &&
        !text.startsWith('//', i) && !text.startsWith('/*', i)) {
      callee.lastIndex = i;
      if (quotedGroup.head === 'name' && callee.test(text)) {
        quotedGroup.head = 'named';
        i = callee.lastIndex - 1;
        continue;
      }
      if (quotedGroup.head === 'named' && character === '(') quotedGroup.head = 'call';
      else if (quotedGroup.head === 'named' && character === '#') {
        // A variable is a complete operand. Still check the next operand's head.
        quotedGroup.closers.pop();
        quotedGroup.head = undefined;
        continue;
      } else {
        // Replay would expose any comment hash that the split just consumed.
        if (character !== ',' || commentHash < quotedGroup.operandStart) invalidQuote = true;
        quotedGroups.pop();
        contexts.pop();
        context = contexts[contexts.length - 1];
      }
    }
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
    if (script && !commentDepth && !text.startsWith('<!---', i) &&
        !text.startsWith('//', i) && !text.startsWith('/*', i)) {
      if (!/\s/.test(text.charAt(i))) afterDot = character === '.';
      // The existing comment paths skip leading trivia. Only the first
      // argument token can open the SQL literal.
      if (awaitingSql && !/[ \t\r\n]/.test(text.charAt(i))) {
        awaitingSql = false;
        if (character === "'" || character === '"') {
          queryQuote = character;
          queryHasLeadingComment = true;
          queryBody = i + 1;
          continue;
        }
      }
    }
    if (character === '#' && (commentDepth || context === '//' || context === '/*')) commentHash = i;
    if (queryQuote && (character === '#' || character === "'" || character === '"')) {
      // An unmatched #bad(# can leave SQL in a speculative operand.
      // Shield only argument quotes inside that operand's own group.
      const argument = maskScript !== 'comments' && character === queryQuote &&
        ((open.operand && groups[groups.length - 1]?.open === open) || quotedGroups[quotedGroups.length - 1]?.closers.length) &&
        !(context === character && text[i + 1] === character);
      const comment = commentDepth > 0 || context === '//' || context === '/*';
      if (argument || comment) {
        pending.push({ start: i, end: i + 1, row, column: i - lineStart, argumentQuote: !!argument && !comment });
      }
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
        else {
          contexts.pop();
          if (contexts.length === 1) collectTrailerString(i);
        }
      } else if (character === '#') {
        if (text[i + 1] === '#') i++;
        else {
          containsQuotedInterpolation ||= canHideInterpolations;
          contexts.push('#');
          quotedGroups.push({ closers: [], operandStart: 0 });
        }
      }
    } else if (script && !member && (character === 'q' || character === 'Q') && !/[.$\u0080-\uffff]/.test(text.charAt(i - 1))) {
      queryStart.lastIndex = i;
      if (queryStart.test(text)) {
        queryOffset = i;
        i = queryStart.lastIndex - 1;
        if (text[i] === "'" || text[i] === '"') {
          queryQuote = text[i];
          queryHasLeadingComment = false;
          queryBody = i + 1;
          canHideInterpolations = opaqueQueries !== undefined;
        } else awaitingSql = checkBoundaries;
      }
    } else if (queryQuote && !context && character === queryQuote) {
      if (text[i + 1] === character) i++;
      else {
        // An unterminated comment can run into the next method. Commit
        // masks only after seeing the end of this query string.
        const commentMarks = pending.some((mark) => mark.argumentQuote)
          ? pending.filter((mark) => !mark.argumentQuote) : pending;
        // If the lexer already reaches this closing quote, preserve argument
        // quotes so their contents still parse as strings during recovery.
        const commentsSuffice = commentMarks !== pending && closesAt(text, queryBody, i, commentMarks);
        if (!commentsSuffice && (pending.length || batchSplit || checkBoundaries) &&
            maskScript !== 'comments' && !closesAt(text, queryBody, i, pending)) {
          // Leave the query open so the caller can discard tentative masks
          // after speculative interpolation recovery has settled.
          if (checkBoundaries || batchSplit) break;
          // Restore the original direct comment mask for this closed literal.
          if (maskScript === 'direct-legacy') {
            for (const mark of scanInterpolationRanges(text.slice(queryOffset, i + 1), undefined, 'comments')) {
              committed.push({ ...mark, start: mark.start + queryOffset, end: mark.end + queryOffset });
            }
          }
        } else {
          for (const mark of commentsSuffice ? commentMarks : pending) committed.push(mark);
          if (canHideInterpolations && opaqueInterpolations) {
            // Avoid a string which is only part of a dynamic first argument.
            argumentEnd.lastIndex = i + 1;
            if (argumentEnd.test(text) && !queryPrecedenceSyntax.test(text.slice(queryBody, i))) {
              opaqueQueries?.push({ start: queryBody, end: i, interpolations: opaqueInterpolations });
            }
          }
        }
        canHideInterpolations = false;
        opaqueInterpolations = undefined;
        pending.length = 0;
        batchSplit = false;
        queryQuote = undefined;
        queryHasLeadingComment = false;
      }
    } else if (!context && splitOperand && (character === "'" || character === '"') && character === recoveryQuote) {
      if (text[i + 1] === character) i++;
      else {
        // A broken interpolation can make the flat query token overrun its
        // closing quote. Read the enclosing CFScript until its closing hash.
        recoveryQuote = undefined;
        splitOperand = false;
        trailer = 'literal';
        broken = false;
        root = i;
        contexts.push('#');
      }
    } else if (!script && character === '#') {
      if (context === '#') {
        if (contexts.length > 1) {
          const group = quotedGroups[quotedGroups.length - 1];
          if ((queryComments || queryQuote) && maskScript !== 'comments' && group?.closers.length &&
              !splitAt?.quoted.has(root)) {
            canHideInterpolations = false;
            if (group.closers[group.closers.length - 1] === '#') group.closers.pop();
            else {
              if (!group.head) {
                if (!trailer) retry?.quoted.add(root);
                group.head = 'name';
                group.operandStart = i + 1;
              }
              group.closers.push('#');
            }
            continue;
          }
          quotedGroups.pop();
          contexts.pop();
          continue;
        }
        if (trailer) {
          if (trailer === 'literal') break;
          if (trailer === 'closed-call' && !groups.length) {
            contexts.pop();
            trailer = undefined;
          } else {
            contexts.push('#');
            quotedGroups.push({ closers: [], operandStart: 0 });
          }
          continue;
        }
        contexts.pop();
        const balanced = groups[groups.length - 1]?.open !== open;
        if (!broken && balanced && standalone && !groups.length && !invalidQuote) retry?.quoted.delete(root);
        if (canHideInterpolations) {
          // Joining across root hashes or recovering a broken expression can
          // sweep up intervening SQL. Keep the whole literal in that case.
          if (!balanced || !standalone || groups.length || broken || invalidQuote || incomplete) {
            canHideInterpolations = false;
          } else if (containsQuotedInterpolation) {
            (opaqueInterpolations ??= []).push({ start: root, end: i + 1 });
          }
        }
        if (!broken && balanced && standalone && !maskScript) {
          const span = { start: open.start, end: i, row: open.row, column: open.column };
          if (!queryComments) yield span;
          else {
            retry?.unjoined.delete(open.start);
            pending.length = open.pending;
            pending.push({ ...span, joined: lastOperand > open.start });
          }
        }
        // A failed parse of a joined range can be a broken first
        // expression followed by SQL. Retry it once with that boundary fixed.
        if (!balanced && ((splitFirst && open.start === 1) || splitAt?.unjoined.has(open.start))) {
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
            // A fresh hash after an unclosed group can be SQL. Leave the
            // query open for legacy replay when leading trivia enabled it.
            if (queryHasLeadingComment && !balanced && text[next] === '#') break;
            if (next === text.length || text[next] === queryQuote || ',#)]}'.includes(text.charAt(next))) {
              groups.length = 0;
              continue;
            }
          } else if (incomplete) {
            // The next hash starts a fresh expression. Keep the split when
            // replay would reinterpret a consumed comment hash as SQL.
            const rootGroup = groups[0];
            if (rootGroup && commentHash >= open.start) {
              retry?.unjoined.delete(rootGroup.open.start);
              splitOperand = true;
            }
            groups.length = 0;
          }
          if (queryComments && !balanced && groups[0]?.open === open) retry?.unjoined.add(open.start);
          incomplete = false;
          standalone = !standalone;
          open = { start: i + 1, row, column: i + 1 - lineStart, pending: pending.length, operand };
          contexts.push('#');
        }
      } else if (text[i + 1] === '#') {
        i++;
      } else {
        root = i;
        invalidQuote = false;
        containsQuotedInterpolation = false;
        open = { start: i + 1, row, column: i + 1 - lineStart, pending: pending.length, operand: false };
        standalone = true;
        broken = false;
        contexts.push('#');
      }
    } else if ((script || context === '#') && (character === "'" || character === '"')) {
      if (trailer === 'literal') break;
      if (trailer && contexts.length === 1 && queryComments) {
        trailerString = { start: i + 1, row, column: i + 1 - lineStart, comments: queryComments.length };
      }
      incomplete = false;
      contexts.push(character);
    } else if ((script || context === '#') && character === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      contexts.push(text[i + 1] === '/' ? '//' : '/*');
      i++;
    } else if ((queryComments || queryQuote) && contexts.length > 1 && context === '#') {
      const group = quotedGroups[quotedGroups.length - 1];
      if (group && (character === '(' || character === '[' || character === '{')) {
        group.closers.push(character === '(' ? ')' : character === '[' ? ']' : '}');
      } else if (group && (character === ')' || character === ']' || character === '}')) {
        if (group.closers.pop() !== character) {
          canHideInterpolations = false;
          if (group.head) invalidQuote = true;
          group.closers.length = 0;
        }
      }
    } else if ((queryComments || queryQuote) && contexts.length === 1 && context === '#' && !broken) {
      if (trailer && !groups.length && character === ',') trailer = 'arguments';
      if (trailer && !groups.length && character === ';') break;
      if (trailer === 'literal' && character !== ')' && !/[ \t\r\n]/.test(text.charAt(i))) break;
      if (!/[ \t\r\n]/.test(text.charAt(i))) {
        incomplete = '=+-&*/%?:!<>'.includes(text.charAt(i)) &&
          !((character === '+' || character === '-') && text[i - 1] === character);
      }
      if (!trailer && character === ',' && open.operand && groups[groups.length - 1]?.open !== open) {
        // A comma can separate arguments of the nested call, never two
        // top-level operands inside the same pair of hashes. In a batch,
        // confirm this literal's close before masking its siblings.
        if (queryHasLeadingComment) break;
        batchSplit = maskScript === 'batch-legacy';
        splitOperand = true;
        // Keep this split if replay would expose a comment's hash in the operand as SQL.
        if (commentHash >= open.start && groups[0]) retry?.unjoined.delete(groups[0].open.start);
        groups.length = 0;
        contexts.pop();
      } else if (character === '(' || character === '[' || character === '{') {
        groups.push({ close: character === '(' ? ')' : character === '[' ? ']' : '}', open });
      } else if (character === ')' || character === ']' || character === '}') {
        const group = groups.pop();
        if (group?.close === character) open = group.open;
        else if (trailer && !group && (character === ')' || trailer === 'closed-call')) trailer = 'closed-call';
        else if (trailer) break;
        else {
          broken = true;
          groups.length = 0;
        }
      }
    }
  }
  // The flat query token can end just before the next argument's quote.
  if (contexts.length === 2 && contexts[1] === queryTextQuote) collectTrailerString(text.length);
  if (retry && (retry.unjoined.size || retry.quoted.size)) {
    // Discard speculative spans and comment masks together. Split every
    // unmatched outer opener in one rescan, never once per broken group.
    if (queryComments) queryComments.length = 0;
    if (opaqueQueries) opaqueQueries.length = 0;
    return yield* scanInterpolationRanges(text, queryComments, maskScript, splitFirst, retry, tagStarts, queryTextQuote);
  }
  if (checkBoundaries && queryQuote) return false;
  yield* maskScript ? committed : pending;
  return true;
}
