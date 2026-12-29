/**
 * Join a signal's emissions and subscriptions, as resolution left them, by the
 * signal's declaration. A lambda handler (`sig.connect(func(): close())`) has
 * no node: its calls are the connecting function's, so an emit reaches each
 * method the lambda calls instead, as those are what the signal runs.
 */
import type { Edge, Node } from '../types';
import type { QueryBuilder } from '../db/queries';
import type { MaybeYield } from './cooperative-yield';
import type { ResolutionContext } from './types';
import { signalUseOf } from './gdscript';

/** Lines read of one connect call, looking for its closing parenthesis. */
const MAX_CONNECT_LINES = 2000;

interface Span { fromLine: number; fromCol: number; toLine: number; toCol: number }

const inSpan = (s: Span, line: number, col: number): boolean =>
  (line > s.fromLine || (line === s.fromLine && col >= s.fromCol)) &&
  (line < s.toLine || (line === s.toLine && col < s.toCol));

/**
 * The arguments of the `connect(` at `line` (1-based) and `col`, when the first
 * is a lambda, with those of each `connect(func …)` inside it: that one's
 * lambda is only registered there, and runs on its own signal.
 */
function lambdaHandler(lines: readonly string[], line: number, col: number): { span: Span; nested: Span[] } | null {
  const open: Array<{ line: number; col: number; lambda: boolean }> = [];
  const nested: Span[] = [];
  let quote = '';
  const last = Math.min(lines.length, line - 1 + MAX_CONNECT_LINES);
  for (let l = line - 1; l < last; l++) {
    const text = lines[l]!;
    for (let i = l === line - 1 ? col : 0; i < text.length; i++) {
      const ch = text[i]!;
      if (quote) {
        if (ch === '\\') i++;
        else if (text.startsWith(quote, i)) {
          i += quote.length - 1;
          quote = '';
        }
        continue;
      }
      if (ch === '#') break;
      if (ch === '"' || ch === "'") {
        quote = text.startsWith(ch.repeat(3), i) ? ch.repeat(3) : ch;
        i += quote.length - 1;
      } else if (ch === '(' || ch === '[' || ch === '{') {
        const first = text.slice(i + 1).trim() || (lines[l + 1] ?? '').trim();
        const lambda = ch === '(' && /\bconnect\s*$/.test(text.slice(0, i)) && /^func\b/.test(first);
        if (open.length === 0 && !lambda) return null;
        open[open.length] = { line: l + 1, col: i + 1, lambda };
      } else if (ch === ')' || ch === ']' || ch === '}') {
        const start = open.pop();
        if (!start) return null;
        const span: Span = { fromLine: start.line, fromCol: start.col, toLine: l + 1, toCol: i };
        if (open.length === 0) return { span, nested };
        if (start.lambda) nested[nested.length] = span;
      }
    }
  }
  return null;
}

export async function gdscriptSignalEdges(
  queries: QueryBuilder,
  ctx: ResolutionContext,
  onYield: MaybeYield,
  maxHandlers: number,
): Promise<Edge[]> {
  const result: Edge[] = [];
  const seen = new Set<string>();
  const outgoing = new Map<string, Edge[]>();
  const calling = new Map<string, Edge[]>();
  const linesOf = (node: Node): readonly string[] =>
    ctx.getFileLines?.(node.filePath) ?? ctx.readFile(node.filePath)?.split(/\r?\n/) ?? [];
  const signals = ctx.iterateNodesByKind?.('field') ?? ctx.getNodesByKind('field');
  let scanned = 0;
  for (const signal of signals) {
    if ((++scanned & 63) === 0) await onYield();
    if (signal.language !== 'gdscript' || !signal.decorators?.includes('signal')) continue;
    const emits: Edge[] = [];
    const registrations: Array<{ handler: string; site: string }> = [];
    for (const edge of queries.getIncomingEdges(signal.id, ['references'])) {
      const use = signalUseOf(edge.metadata?.refName);
      const caller = use ? ctx.getNodeById?.(edge.source) : undefined;
      if (caller?.language !== 'gdscript') continue;
      if (use === 'emit') {
        emits.push(edge);
        continue;
      }
      // The extractor files a connect's handler at the connect's own position.
      let fromCaller = outgoing.get(edge.source);
      if (!fromCaller) outgoing.set(edge.source, fromCaller = queries.getOutgoingEdges(edge.source, ['references']));
      for (const handler of fromCaller) {
        if (handler.metadata?.fnRef && handler.line === edge.line && handler.column === edge.column) {
          registrations.push({ handler: handler.target, site: `${caller.filePath}:${edge.line}` });
        }
      }
      const lambda = edge.line === undefined ? null : lambdaHandler(linesOf(caller), edge.line, edge.column ?? 0);
      if (!lambda) continue;
      let calls = calling.get(edge.source);
      if (!calls) calling.set(edge.source, calls = queries.getOutgoingEdges(edge.source, ['calls']));
      for (const call of calls) {
        if (call.provenance === 'heuristic' || call.line === undefined || call.column === undefined) continue;
        if (!inSpan(lambda.span, call.line, call.column) || lambda.nested.some((s) => inSpan(s, call.line!, call.column!))) continue;
        const target = ctx.getNodeById?.(call.target);
        if (target?.kind === 'method' && target.language === 'gdscript') {
          registrations.push({ handler: call.target, site: `${caller.filePath}:${edge.line}` });
        }
      }
    }
    if (new Set(registrations.map((r) => r.handler)).size > maxHandlers) continue;
    for (const emit of emits) for (const registration of registrations) {
      const key = `${emit.source}:${registration.handler}`;
      if (seen.has(key)) continue;
      seen.add(key);
      result.push({
        source: emit.source, target: registration.handler, kind: 'calls', provenance: 'heuristic',
        line: emit.line, column: emit.column,
        metadata: { synthesizedBy: 'gdscript-signal', event: signal.name, registeredAt: registration.site },
      });
    }
  }
  return result;
}
