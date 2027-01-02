type QueryMask = 'direct' | 'direct-simple' | 'direct-legacy' | 'batch' | 'batch-simple' | 'batch-legacy' | 'comments';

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

export interface CfmlQueryDispute extends Range {
  earlyClose: number;
  unproved: boolean;
  requiresOriginalBoundary: boolean;
}

interface CfmlQueryPlan {
  marks: Range[];
  opaque: CfmlOpaqueQuery[];
  disputes: CfmlQueryDispute[];
}

/** The grammar pairs hashes flat, so a comment or a quoted argument in
 * #duo(#alpha(')')#)# can end the SQL early. Shield the delimiters for
 * parsing only. The original text supplies the expressions and positions. */
export function planCfmlQueryMasks(
  source: string,
  bounds?: readonly Range[],
  trackOpaque = !bounds,
  expanded = true,
): CfmlQueryPlan {
  const empty = { marks: [], opaque: [], disputes: [] };
  if (!/\bqueryExecute\b/i.test(source) || !source.includes('#')) return empty;
  const mask = (mode: QueryMask) => {
    const plan: CfmlQueryPlan = { marks: [], opaque: [], disputes: [] };
    const maskSite = (text: string, offset: number) => {
      if (!text.includes('#')) return true;
      const disputes: CfmlQueryDispute[] = [];
      const ranges = scanInterpolationRanges(
        text, undefined, mode, false, undefined, undefined, undefined,
        trackOpaque && (mode === 'direct' || mode === 'direct-simple') ? plan.opaque : undefined,
        mode === 'direct' || mode === 'batch' ? disputes : undefined,
      );
      for (;;) {
        const next = ranges.next();
        if (next.done) {
          if (!next.value) return false;
          for (const dispute of disputes) {
            plan.disputes.push({
              start: offset + dispute.start, earlyClose: offset + dispute.earlyClose,
              end: offset + dispute.end, unproved: dispute.unproved,
              requiresOriginalBoundary: dispute.requiresOriginalBoundary,
            });
          }
          return true;
        }
        plan.marks.push({ start: offset + next.value.start, end: offset + next.value.end });
      }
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
    return plan;
  };
  const simple = () => bounds
    ? mask('batch-simple') ?? mask('batch-legacy') ?? empty
    : mask('direct-simple') ?? mask('direct-legacy') ?? empty;
  return (expanded ? mask(bounds ? 'batch' : 'direct') : undefined) ?? simple();
}

export function mergeCfmlQueryMasks(
  expanded: CfmlQueryPlan, baseline: CfmlQueryPlan, earlier: readonly Range[],
): CfmlQueryPlan {
  const merge = <T extends Range>(preferred: T[], original: T[]): T[] => {
    const edits: T[] = [];
    let next = 0;
    let base = 0;
    for (const { start, end } of earlier) {
      while (next < preferred.length && preferred[next]!.end <= start) edits.push(preferred[next++]!);
      while (next < preferred.length && preferred[next]!.start < end) next++;
      while (base < original.length && original[base]!.start < start) base++;
      while (base < original.length && original[base]!.end <= end) edits.push(original[base++]!);
    }
    while (next < preferred.length) edits.push(preferred[next++]!);
    return edits;
  };
  return {
    marks: merge(expanded.marks, baseline.marks),
    opaque: merge(expanded.opaque, baseline.opaque),
    disputes: [],
  };
}

export function applyCfmlQueryMasks(source: string, marks: readonly Range[]): string {
  if (!marks.length) return source;
  const parts: string[] = [];
  let cursor = 0;
  for (const { start, end } of marks) {
    // A masked callee must remain an identifier of the same width.
    const initial = source[start];
    parts.push(source.slice(cursor, start), initial === 'q' || initial === 'Q' ? '_' : ' ');
    cursor = end;
  }
  return parts.join('') + source.slice(cursor);
}

export function maskCfmlQueryCommentHashes(
  source: string,
  bounds?: readonly Range[],
  opaqueQueries?: CfmlOpaqueQuery[],
): string {
  let plan = planCfmlQueryMasks(source, bounds, !!opaqueQueries);
  const earlier = plan.disputes.filter(dispute => !dispute.requiresOriginalBoundary);
  if (earlier.length) {
    // With no parser to resolve the disputed range, keep the earlier masks.
    plan = mergeCfmlQueryMasks(plan, planCfmlQueryMasks(source, bounds, !!opaqueQueries, false), earlier);
  }
  if (opaqueQueries) for (const query of plan.opaque) opaqueQueries.push(query);
  return applyCfmlQueryMasks(source, plan.marks);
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
function queryTextEnd(text: string, start: number, end: number, marks: Span[]): number | undefined {
  let inHash = false;
  let next = 0;
  const quote = text[end];
  for (let i = start; i < end; i++) {
    if (marks[next]?.start === i) {
      next++;
    } else if (text[i] === '#') {
      inHash = !inHash;
    } else if (!inHash && text[i] === quote) {
      if (i + 1 >= end || text[i + 1] !== quote || marks[next]?.start === i + 1) return i;
      i++;
    }
  }
  return inHash ? undefined : end;
}

function skipCfscriptTrivia(text: string, start: number): number {
  const space = /[\s\u200b\u2060]*/y;
  const lineEnd = /[\r\n\u2028\u2029]/g;
  let at = start;
  for (;;) {
    space.lastIndex = at;
    space.exec(text);
    at = space.lastIndex;
    if (text.startsWith('//', at)) {
      lineEnd.lastIndex = at + 2;
      const end = lineEnd.exec(text);
      if (!end) return text.length;
      at = end.index;
    } else if (text.startsWith('/*', at)) {
      const end = text.indexOf('*/', at + 2);
      if (end < 0) return text.length;
      at = end + 2;
    } else {
      return at;
    }
  }
}

function endsFirstArgument(text: string, start: number): boolean {
  const next = text[skipCfscriptTrivia(text, start)];
  return next === ',' || next === ')';
}

// Unary NOT needs an operand. An anonymous function also needs a body,
// which neither of the simple call patterns below can supply.
function incompleteQueryValue(name = '', hasOperand = false): boolean {
  return /^function$/i.test(name) || (!hasOperand && /^not$/i.test(name));
}

// Check the head once at the opening hash. Neither match can cross
// another hash or quote. A nearby '(' or ',' alone can follow a broken
// ternary. Allow a direct call, optionally concatenated with a name,
// and at most one simple argument before the string.
function queryArgumentStart(text: string, start: number): number {
  const call = /[ \t\r\n]*(?:([a-z_$][\w$]*)[ \t\r\n]*&[ \t\r\n]*)?([a-z_$][\w$]*)[ \t\r\n]*\(/iy;
  call.lastIndex = start;
  const head = call.exec(text);
  if (!head || incompleteQueryValue(head[1]) || incompleteQueryValue(head[2], true)) return 0;
  // CFScript rejects var and required only as the first token of the wrapped expression.
  if (/^(?:var|required)$/i.test(head[1] ?? head[2]!)) return 0;
  const sibling = /[ \t\r\n]*(?:[0-9]+|([a-z_$][\w$]*)(?:[ \t\r\n]*\([ \t\r\n]*\))?)[ \t\r\n]*,/iy;
  sibling.lastIndex = call.lastIndex;
  const prior = sibling.exec(text);
  if (!prior) return call.lastIndex;
  return incompleteQueryValue(prior[1]) ? 0 : sibling.lastIndex;
}

// A sibling SQL literal can start with a comma too. Require a final call
// with only simple values before bypassing the parser's boundary checks.
function endsWithQueryArgument(tail: string): boolean {
  const comma = skipCfscriptTrivia(tail, 0);
  if (tail[comma] !== ',') return false;
  const call = tail.slice(skipCfscriptTrivia(tail, comma + 1));
  const match = /^([a-z_$][\w$]*)[ \t\r\n]*\(([^()#]*)\)[ \t\r\n]*\)[ \t\r\n]*#$/i.exec(call);
  if (!match) return false;
  const args = match[2]!;
  let at = skipCfscriptTrivia(args, 0);
  if (incompleteQueryValue(match[1], at < args.length)) return false;
  if (at === args.length) return true;
  const value = /[a-z_$][\w$]*|[0-9]+|"[^"]*"|'[^']*'/iy;
  for (;;) {
    value.lastIndex = at;
    const arg = value.exec(args);
    if (!arg || incompleteQueryValue(arg[0])) return false;
    at = skipCfscriptTrivia(args, value.lastIndex);
    if (at === args.length) return true;
    if (args[at] !== ',') return false;
    at = skipCfscriptTrivia(args, at + 1);
  }
}

interface QuotedGroup {
  // A nested #operand# must close separately from its host's arguments.
  closers: string[];
  head?: 'name' | 'named' | 'call';
  operandStart: number;
  operandDepth: number;
  extendedOperand?: boolean;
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
  disputes?: CfmlQueryDispute[],
): Generator<Span, boolean> {
  // The CFScript lexer also treats U+200B and U+2060 as whitespace.
  const cfscriptSpace = /[\s\u200b\u2060]/;
  const queryName = /\bqueryExecute\b/iy;
  const callee = /[$\w.\u0080-\uffff]+/y;
  const constructorKeyword = /(?:^|[^$\w\u0080-\uffff]|[\s\u200b\u2060])new$/i;
  const argumentEnd = /[ \t\r\n]*[,)]/y;
  const expandedCallee = maskScript === 'direct' || maskScript === 'batch';
  const checkBoundaries = expandedCallee || maskScript === 'direct-simple' || maskScript === 'batch-simple';
  let queryHead: 'paren' | 'argument' | 'commentedArgument' | undefined;
  let queryHasCalleeTrivia = false;
  let queryQuote: string | undefined;
  let queryHasLeadingComment = false;
  let queryInitial: Span | undefined;
  let queryBody = 0;
  // A tentative flat-token end inside a balanced interpolation is code or
  // comment syntax. Discard that evidence when the interpolation fails.
  const interpolationQuotes: number[] = [];
  let argumentStart = 0;
  let argumentQuote = -1;
  let beforeInterpolation = 0;
  let canHideInterpolations = false;
  let opaqueInterpolations: Range[] | undefined;
  let containsQuotedInterpolation = false;
  let batchSplit = false;
  let splitOperand = false;
  let afterSplit = false;
  let strandedOperand = false;
  let plainArgument = false;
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
  let afterQualifier = false;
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
        quotedGroup.closers.length === quotedGroup.operandDepth &&
        !/[ \t\r\n]/.test(text.charAt(i)) && !text.startsWith('<!---', i) &&
        !text.startsWith('//', i) && !text.startsWith('/*', i)) {
      callee.lastIndex = i;
      if ((quotedGroup.head === 'name' || character === '.') && callee.test(text)) {
        if (quotedGroup.head === 'named') quotedGroup.extendedOperand = true;
        quotedGroup.head = 'named';
        i = callee.lastIndex - 1;
        continue;
      }
      // Scan the index with the usual delimiter stack. Resume checking
      // this operand at the matching ']', including any .field or operator.
      if (quotedGroup.head === 'named' && character === '[') {
        quotedGroup.extendedOperand = true;
        quotedGroup.closers.push(']');
        continue;
      }
      if (quotedGroup.head === 'named' && '&+-*/%^\\'.includes(text.charAt(i))) {
        quotedGroup.head = 'name';
        quotedGroup.extendedOperand = true;
        continue;
      }
      if (quotedGroup.head === 'named' && character === '(') {
        // Keep the existing handling of a call on a single name token.
        // A longer expression may be SQL, as in #oops(# dbo.[calc](col) FROM t.
        // Resume checking at operandDepth when the call closes.
        if (!quotedGroup.extendedOperand) quotedGroup.head = 'call';
      } else if (quotedGroup.head === 'named' && character === '#') {
        // The operand is complete. Still check the next operand's head.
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
    const qualified = afterQualifier;
    if (script && !commentDepth) {
      const tagComment = text.startsWith('<!---', i);
      if (tagComment || text.startsWith('//', i) || text.startsWith('/*', i)) {
        if (queryHead === 'paren') {
          if (tagComment || !expandedCallee) queryHead = undefined;
          else queryHasCalleeTrivia = true;
        }
        if (queryHead === 'argument') {
          queryHead = checkBoundaries ? 'commentedArgument' : undefined;
        }
      } else {
        const space = cfscriptSpace.test(text.charAt(i));
        if (!space) {
          afterQualifier = character === '.' || (character === ':' && text[i - 1] === ':') ||
            ((character === 'w' || character === 'W') && constructorKeyword.test(text.slice(Math.max(0, i - 3), i + 1)));
        }
        // Let the normal scanner consume trivia without looking ahead.
        // Reprocess the token that interrupts a candidate as ordinary code.
        if (queryHead === 'paren') {
          const simpleSpace = /[ \t\r\n]/.test(text.charAt(i));
          if (expandedCallee && space && !simpleSpace) queryHasCalleeTrivia = true;
          if (!(simpleSpace || (expandedCallee && space))) queryHead = character === '(' ? 'argument' : undefined;
        } else if (queryHead && !/[ \t\r\n]/.test(text.charAt(i))) {
          const leadingComment = queryHead === 'commentedArgument';
          queryHead = undefined;
          if (character === "'" || character === '"') {
            queryQuote = character;
            queryHasLeadingComment = leadingComment;
            queryBody = i + 1;
            canHideInterpolations = !queryHasLeadingComment && opaqueQueries !== undefined;
            continue;
          }
        }
      }
    }
    if (character === '#' && (commentDepth || context === '//' || context === '/*')) commentHash = i;
    if (queryQuote && (character === '#' || character === "'" || character === '"')) {
      // A speculative #bad(# operand must open its own group first. After
      // #inner()# in #host(#outer(#inner()#, "x")#)#, the continuation still belongs
      // to the enclosing operand when it isn't a standalone fragment.
      const inOperand = groups.length > 0 && (open.operand ? groups[groups.length - 1]?.open === open : !standalone);
      const argument = maskScript !== 'comments' && character === queryQuote &&
        (inOperand || quotedGroups[quotedGroups.length - 1]?.closers.length) &&
        !(context === character && text[i + 1] === character);
      const comment = commentDepth > 0 || context === '//' || context === '/*';
      if (queryHasCalleeTrivia && context && character === queryQuote) {
        interpolationQuotes.push(i);
      }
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
        // In #bad(#fn() /* # */ , the comma cannot belong to the operand.
        // Keep the consumed comment hash out of SQL and resume at the next
        // interpolation. A leading comment uses the existing literal recovery.
        if (queryTextQuote && plainArgument && contexts.length === 3 && commentHash >= commentStart &&
            quotedGroup?.head === 'call' && quotedGroup.closers.length === quotedGroup.operandDepth &&
            quotedGroup.closers[quotedGroup.operandDepth - 1] === '#') {
          let next = i + 1;
          while (next < text.length && /[ \t\r\n]/.test(text.charAt(next))) next++;
          if (text[next] === ',') {
            quotedGroups.pop();
            contexts.pop();
          }
        }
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
          quotedGroups.push({ closers: [], operandStart: 0, operandDepth: 0 });
        }
      }
    } else if (script && !qualified && (character === 'q' || character === 'Q')) {
      const prev = text.charAt(i - 1);
      queryName.lastIndex = i;
      if ((!/[.$\u007f-\uffff]/.test(prev) || cfscriptSpace.test(prev)) && queryName.test(text)) {
        queryInitial = { start: i, end: i + 1, row, column: i - lineStart };
        i = queryName.lastIndex - 1;
        queryHead = 'paren';
        queryHasCalleeTrivia = false;
      }
    } else if (queryQuote && !context && character === queryQuote) {
      if (text[i + 1] === character) i++;
      else {
        // An unterminated comment can run into the next method. Commit
        // masks only after seeing the end of this query string.
        const queryLiteral = !queryHasCalleeTrivia || endsFirstArgument(text, i + 1);
        const commentMarks = pending.some((mark) => mark.argumentQuote)
          ? pending.filter((mark) => !mark.argumentQuote) : pending;
        // A concatenated string is ordinary code. An unmatched comment hash
        // can make the flat SQL lexer swallow the next query. Shield the
        // callee instead of changing the string, so the call stays visible
        // even when the grammar also accepts a concatenation of SQL literals.
        if (!queryLiteral && queryInitial && commentMarks.length &&
            queryTextEnd(text, queryBody, i, []) === undefined &&
            queryTextEnd(text, queryBody, i, commentMarks) === i) {
          committed.push(queryInitial);
        }
        // If the lexer already reaches this closing quote, preserve argument
        // quotes so their contents still parse as strings during recovery.
        const commentsSuffice = queryLiteral && commentMarks !== pending && queryTextEnd(text, queryBody, i, commentMarks) === i;
        if (queryLiteral && !commentsSuffice && (pending.length || batchSplit || checkBoundaries) &&
            maskScript !== 'comments' && queryTextEnd(text, queryBody, i, pending) !== i) {
          // Leave the query open so the caller can discard tentative masks
          // after speculative interpolation recovery has settled.
          if (checkBoundaries || batchSplit) break;
          // Restore the original direct comment mask for this closed literal.
          if (maskScript === 'direct-legacy' && queryInitial) {
            const queryOffset = queryInitial.start;
            for (const mark of scanInterpolationRanges(text.slice(queryOffset, i + 1), undefined, 'comments')) {
              committed.push({ ...mark, start: mark.start + queryOffset, end: mark.end + queryOffset });
            }
          }
        } else if (queryLiteral) {
          const marks = commentsSuffice ? commentMarks : pending;
          const opaqueStart = opaqueQueries?.length;
          for (const mark of marks) committed.push(mark);
          if (canHideInterpolations && opaqueInterpolations) {
            // Avoid a string which is only part of a dynamic first argument.
            argumentEnd.lastIndex = i + 1;
            if (argumentEnd.test(text) && !queryPrecedenceSyntax.test(text.slice(queryBody, i))) {
              opaqueQueries?.push({ start: queryBody, end: i, interpolations: opaqueInterpolations });
            }
          }
          if (disputes && queryHasCalleeTrivia && (marks.length || opaqueQueries?.length !== opaqueStart)) {
            const earlyClose = queryTextEnd(text, queryBody, i, []);
            if (earlyClose !== undefined && earlyClose < i) {
              // A CFScript expression can continue after the earlier literal.
              // Require the original tree to own both sides of such a split.
              const requiresOriginalBoundary = !endsFirstArgument(text.slice(earlyClose + 1, i + 1), 0);
              // In #fmt(/* # */"); queryExecute(", value())# the flat lexer
              // sees two queries. A balanced call with another argument
              // after the inner string establishes which quote belongs to fmt.
              const index = interpolationQuotes.indexOf(earlyClose);
              const close = interpolationQuotes[index + 1];
              const continued = !requiresOriginalBoundary && argumentQuote === earlyClose &&
                index >= 0 && close !== undefined && !text.slice(earlyClose + 1, close).includes('#') &&
                endsWithQueryArgument(text.slice(close + 1, i));
              if (!continued) {
                disputes.push({
                  start: queryBody - 1, earlyClose, end: i + 1, requiresOriginalBoundary,
                  unproved: !requiresOriginalBoundary && index < 0,
                });
              }
            }
          }
        }
        canHideInterpolations = false;
        opaqueInterpolations = undefined;
        pending.length = 0;
        batchSplit = false;
        queryQuote = undefined;
        interpolationQuotes.length = 0;
        argumentQuote = -1;
        queryHasLeadingComment = false;
      }
    } else if (!context && (splitOperand || strandedOperand) && (character === "'" || character === '"') && character === recoveryQuote) {
      if (text[i + 1] === character) i++;
      else {
        // A stranded operand may precede a separate statement. Only enter
        // the trailer when the quote closes an enclosing interpolation.
        if (strandedOperand && !splitOperand) {
          strandedOperand = false;
          let next = i + 1;
          while (next < text.length && /[) \t\r\n]/.test(text.charAt(next))) next++;
          if (text[next] !== '#') continue;
        }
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
                group.operandDepth = group.closers.length + 1;
                group.extendedOperand = false;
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
            quotedGroups.push({ closers: [], operandStart: 0, operandDepth: 0 });
          }
          continue;
        }
        contexts.pop();
        const balanced = groups[groups.length - 1]?.open !== open;
        const balancedInterpolation = !broken && balanced && standalone && !groups.length && !invalidQuote;
        if (balancedInterpolation) retry?.quoted.delete(root);
        const completeInterpolation = balancedInterpolation && !incomplete;
        if (queryHasCalleeTrivia && !completeInterpolation) interpolationQuotes.length = beforeInterpolation;
        if (canHideInterpolations) {
          // Joining across root hashes or recovering a broken expression can
          // sweep up intervening SQL. Keep the whole literal in that case.
          if (!completeInterpolation) {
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
          afterSplit = !!queryTextQuote && !!splitAt;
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
        afterSplit = false;
        i++;
      } else {
        // On replay of an unmatched #bad(#fn()#, SQL(), #live()#, the
        // operand's closing hash must not start an expression with a comma.
        if (afterSplit) {
          afterSplit = false;
          if (text[i - 1] === ')' && text[i + 1] === ',') {
            let next = i + 2;
            while (next < text.length && /[ \t\r\n]/.test(text.charAt(next))) next++;
            if (/[a-z_]/i.test(text.charAt(next))) {
              strandedOperand = true;
              continue;
            }
          }
        }
        root = i;
        if (queryHasCalleeTrivia && queryQuote && argumentQuote < 0) {
          argumentStart = queryArgumentStart(text, i + 1);
        }
        beforeInterpolation = interpolationQuotes.length;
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
      if (queryTextQuote && contexts.length === 1) {
        let before = i;
        while (before > 0 && /[ \t\r\n]/.test(text.charAt(before - 1))) before--;
        plainArgument = text[before - 1] === '(';
      }
      if (argumentQuote < 0 && queryHasCalleeTrivia && queryQuote === character && contexts.length === 1 &&
          groups[groups.length - 1]?.close === ')' && argumentStart > root &&
          skipCfscriptTrivia(text.slice(argumentStart, i), 0) === i - argumentStart) {
        argumentQuote = i;
      }
      argumentStart = 0;
      incomplete = false;
      contexts.push(character);
    } else if ((script || context === '#') && character === '/' && (text[i + 1] === '/' || text[i + 1] === '*')) {
      commentStart = i;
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
    if (disputes) disputes.length = 0;
    return yield* scanInterpolationRanges(
      text, queryComments, maskScript, splitFirst, retry, tagStarts, queryTextQuote, undefined, disputes,
    );
  }
  if (checkBoundaries && queryQuote) {
    if (opaqueQueries) opaqueQueries.length = 0;
    return false;
  }
  yield* maskScript ? committed : pending;
  return true;
}
