import type { Node as SyntaxNode, Parser, Point, Tree } from 'web-tree-sitter';
import { Node, Edge, ExtractionResult, ExtractionError, UnresolvedReference, Language } from '../types';
import { generateNodeId, NodeIdAllocator } from './tree-sitter-helpers';
import { TreeSitterExtractor } from './tree-sitter';
import { getParser } from './grammars';
import { indexParseBudgetMs, parseTimeoutMessage, parseWithinBudget } from './parse-budget';
import { pushAll } from '../utils';
import { cfmlAdjacentRanges, cfmlInterpolationRanges } from './cfml-interpolation';
import { isBareScriptCfml } from './cfml-source';

export { isBareScriptCfml };

/** Tags whose own children include an expression: `<cfset …>`, `<cfif …>`, `<cfelseif …>`, `<cfreturn …>`, and `#…#`. */
const TAG_EXPRESSION_PARENTS: ReadonlySet<string> = new Set([
  'cf_set_tag',
  'cf_if_tag',
  'cf_elseif_tag',
  'cf_return_tag',
  'hash_expression',
]);

/**
 * The expression node types (shared with the cfscript grammar) that can
 * contain a call. A positive list, so a tag's markup — body content, its
 * `var` keyword, an ERROR — is never mistaken for an expression; a bare
 * identifier or literal can't call anything and is skipped.
 */
const TAG_EXPRESSION_TYPES: ReadonlySet<string> = new Set([
  'call_expression',
  'member_expression',
  'subscript_expression',
  'new_expression',
  'assignment_expression',
  'augmented_assignment_expression',
  'binary_expression',
  'unary_expression',
  // `NOT x` / `!x`: its own node since tree-sitter-cfml 0.26.37, a `unary_expression` before.
  'not_expression',
  'update_expression',
  'ternary_expression',
  'elvis_expression',
  'parenthesized_expression',
  'sequence_expression',
  'string',
  'array',
  'object',
  'ordered_struct',
  'function_expression',
  'arrow_function',
]);

/** Re-parses of a tag file at most, for `<cfscript>` blocks the tag grammar read past a close tag (repairTagErrors). */
const MAX_SCRIPT_REPARSES = 16;

/** End of the uninterrupted run of #expressions# beginning at start, before any attributes. */
function adjacentHashes(text: string, start: number, limit: number, tagStarts?: readonly number[]): number {
  let end = start;
  for (const span of cfmlAdjacentRanges(text.slice(start, limit), tagStarts)) {
    if (start + span.start !== end + 1) break;
    end = start + span.end + 1;
  }
  return end;
}

/** The tag scanner stops at the first inner hash of x-#wrap(#inner()#)#.
 * Give it just the outer delimiters. A damaged parse can swallow the closing
 * name (and following methods), so look for both names before parsing. The
 * scanner caps names at 64 characters plus a final #, at most 130 UTF-16 units.
 * Edits are tentative until the grammar confirms the complete name tokens. */
function maskPrefixedNames(source: string) {
  const names = new Map<number, number>();
  const checks: { startIndex: number; endIndex: number }[] = [];
  if (!source.includes('#')) return { text: source, names, checks };
  const parts: string[] = [];
  let pos = 0;
  for (const match of source.matchAll(/<\/?(?!cf)[\w:-][\w.:-]{0,62}(?=#)/gi)) {
    const start = match.index + (match[0][1] === '/' ? 2 : 1);
    const name = source.slice(start, start + 130).split(/[<>\r\n]/, 1)[0]!;
    let end = match.index + match[0].length - start;
    const first = checks.length;
    for (const span of cfmlInterpolationRanges(name, [])) {
      if (span.start !== end + 1) break;
      checks.push({ startIndex: start + span.start, endIndex: start + span.end });
      const body = name.slice(span.start, span.end);
      if (body.includes('#')) {
        parts.push(source.slice(pos, start + span.start), body.replace(/#/g, ' '));
        pos = start + span.end;
      }
      end = span.end + 1;
      while (/[\w:-]/.test(name.charAt(end))) end++;
    }
    if (pos > start) names.set(start, start + end);
    else checks.length = first;
  }
  return { text: pos ? parts.join('') + source.slice(pos) : source, names, checks };
}

/** Never reinterpret strings, comments, or a mismatched or broken tag.
 * Only a complete self-closing element or a pair can account for a mask. */
function confirmedPrefixedNames(root: SyntaxNode, names: Map<number, number>, source: string): boolean {
  if (root.hasError) return false;
  let confirmed = 0;
  for (const element of root.descendantsOfType('element')) {
    const first = element.namedChild(0);
    const open = first?.namedChild(0);
    if (open?.type !== 'tag_name' || names.get(open.startIndex) !== open.endIndex) continue;
    if (first?.type === 'self_closing_tag') {
      confirmed++;
    } else if (first?.type === 'start_tag') {
      const last = element.namedChild(element.namedChildCount - 1);
      const close = last?.namedChild(0);
      if (last?.type !== 'end_tag' || close?.type !== 'tag_name' || names.get(close.startIndex) !== close.endIndex) return false;
      const fold = (node: SyntaxNode) => source.slice(node.startIndex, node.endIndex).replace(/[a-z]/g, c => c.toUpperCase());
      if (fold(open) !== fold(close)) return false;
      confirmed += 2;
    }
  }
  return confirmed === names.size;
}

interface TagErrors {
  scripts: SyntaxNode[];
  tails: [number, number][];
  checks: { tail: number; startIndex: number; endIndex: number }[];
}

/** HTML nodes the recovery walk can reach without entering an intact subtree. */
const HTML_TAG_NODES = new Set([
  'element', 'script_element', 'style_element', 'start_tag', 'self_closing_tag', 'end_tag',
]);

// The grammar can attach </#...#> to a void element instead of the
// enclosing dynamic tag. Only a real container blocks that outer pairing.
const HTML_VOID_NAMES = new Set([
  'area', 'base', 'br', 'col', 'embed', 'hr', 'img', 'input', 'link', 'meta', 'source', 'track', 'wbr',
]);

// Only a name beginning with # can start a dynamic pair. Skip the
// extra wasm child lookups for <letter...> outside such a pair. Leave
// whitespace, non-ASCII and unusual openings to the parsed tag.
function startsWithStaticName(element: SyntaxNode, text: string): boolean {
  const start = element.startIndex;
  const first = text.charCodeAt(start + 1);
  return text[start] === '<' && ((first >= 65 && first <= 90) || (first >= 97 && first <= 122));
}

function elementKind(element: SyntaxNode, text: string): 'dynamic' | 'void' | 'other' {
  const tag = element.namedChild(0);
  const name = tag?.namedChild(0);
  if (tag?.type !== 'start_tag' || name?.type !== 'tag_name') return 'other';
  if (name.namedChildCount && text[name.startIndex] === '#') return 'dynamic';
  if (name.endIndex - name.startIndex > 6) return 'other';
  const raw = text.slice(name.startIndex, name.endIndex);
  // HTML folds ASCII case only. Unicode lowercasing also maps K to k.
  return /^[A-Za-z]+$/.test(raw) && HTML_VOID_NAMES.has(raw.toLowerCase()) ? 'void' : 'other';
}

/** Only enter subtrees with errors. A lost script close and a split dynamic
 * end tag both need the grammar to see a shorter token on its next parse. */
function tagErrors(root: SyntaxNode, text: string): TagErrors {
  const found: TagErrors = { scripts: [], tails: [], checks: [] };
  // Bound each scan by the next parsed candidate. Even unterminated
  // quotes cannot rescan a suffix once per damaged closing tag.
  let pending = -1;
  let literal = false;
  let dynamicOpens = 0;
  const outerOpens: { count: number; barrier: boolean }[] = [];
  const tagStarts: number[] = [];
  let firstHtmlTag = Infinity;
  function finishTail(limit: number): void {
    if (pending < 0 || pending >= limit) return;
    const tail = adjacentHashes(text, pending, limit, tagStarts);
    if (tail <= pending || !text.slice(tail, limit).trimStart().startsWith('>')) return;
    if (literal) {
      // Outside output the grammar reads only the first # as the name.
      // Leave it to pair the tags, never blanking past a markup boundary.
      if (!/[<>]/.test(text.slice(pending, tail))) found.tails.push([pending + 1, tail]);
      return;
    }
    found.tails.push([pending, tail]);
    // A missing # can turn ordinary text after > into an apparent string
    // or comment. Before hiding intact markup, check the proposed code.
    if (firstHtmlTag < tail || (tagStarts[0] ?? Infinity) < tail - pending) {
      for (const span of cfmlAdjacentRanges(text.slice(pending, tail))) {
        found.checks.push({ tail: pending, startIndex: pending + span.start, endIndex: pending + span.end });
      }
    }
  }
  const cursor = root.walk();
  const parents: string[] = [];
  for (;;) {
    const node = cursor.currentNode;
    // Only a <#...#> start can pair with a repaired </#...#>. A quoted
    // argument in a prefixed name can itself look like a broken end tag.
    if (node.type === 'start_tag' && text[node.startIndex + 1] === '#') dynamicOpens++;
    if (node.type === 'end_tag' && text[node.startIndex + 2] === '#' && dynamicOpens) dynamicOpens--;
    if (pending >= 0 && !node.hasError && node.startIndex >= pending) {
      const kind = node.type;
      if (kind.startsWith('cf_') && kind.endsWith('_tag')) {
        tagStarts.push(node.startIndex - pending);
      } else if (firstHtmlTag === Infinity && HTML_TAG_NODES.has(kind)) {
        // A sequence like x<y>z can also parse as markup. Let the batch
        // expression parse distinguish comparisons from live HTML.
        firstHtmlTag = node.startIndex;
      }
    }
    if (parents[parents.length - 1] === 'ERROR') {
      if (node.type === 'cf_script_content') found.scripts.push(node);
      // In </#a()##b()#> the grammar accepts #a()# in output and just
      // # elsewhere. Check the complete run before hiding the remainder.
      const split = node.type === 'hash_expression' && text[node.endIndex] === '#';
      if (dynamicOpens && (split || node.type === 'hash_single') && text.slice(node.startIndex - 2, node.startIndex) === '</') {
        dynamicOpens--;
        finishTail(node.startIndex - 2);
        tagStarts.length = 0;
        firstHtmlTag = Infinity;
        literal = node.type === 'hash_single';
        pending = literal ? node.startIndex : node.endIndex;
      }
    }
    if (node.hasError && cursor.gotoFirstChild()) {
      if (node.type === 'element') {
        // A void element can take the close of a dynamic parent, shifting
        // any further dynamic closes outward by one level.
        const barrier = elementKind(node, text) === 'other';
        outerOpens.push({ count: dynamicOpens, barrier });
        if (barrier) dynamicOpens = 0;
      }
      parents.push(node.type);
      continue;
    }
    while (!cursor.gotoNextSibling()) {
      if (!cursor.gotoParent()) {
        cursor.delete();
        finishTail(text.length);
        return found;
      }
      if (parents.pop() === 'element') {
        const { count, barrier } = outerOpens.pop()!;
        dynamicOpens = barrier ? count : Math.min(count, dynamicOpens);
      }
    }
  }
}

/** `needle` (ASCII, lowercase, led by `<`) in `text` between `from` and `to`, ASCII case ignored; -1 when absent. */
function indexOfIgnoreCase(text: string, needle: string, from: number, to: number): number {
  for (let at = text.indexOf('<', from); at !== -1 && at + needle.length <= to; at = text.indexOf('<', at + 1)) {
    if (text.slice(at, at + needle.length).toLowerCase() === needle) return at;
  }
  return -1;
}

/**
 * Extract a source with one grammar, as any file of that language is: the
 * native kernel where it takes the language, the wasm extractor otherwise
 * (tree-sitter.ts extractWithGrammar). The source is a part of the file — the
 * whole of a bare-script file, a `<cfscript>` or `<cfquery>` body, the tag
 * expressions — read under the file's own path.
 */
export type ExtractGrammar = (text: string, language: 'cfscript' | 'cfquery') => ExtractionResult;

/** An expression in tag markup and the scope (function, component or file node) that owns its calls. */
interface TagExpression {
  startIndex: number;
  endIndex: number;
  /** Where it starts in the file — the same line in the source extractTagExpressions synthesizes. */
  row: number;
  column: number;
  /** Its start column in the synthesized source. */
  textColumn: number;
  scopeId: string;
}

/**
 * CfmlExtractor - Extracts code relationships from CFML source (.cfc/.cfm).
 *
 * tree-sitter-cfml splits CFML into two related grammars: `cfml` (tag-based —
 * `<cfcomponent>`/`<cffunction>`/HTML) and `cfscript` (modern bare-script
 * `component { ... }` syntax). The `cfml` grammar's own injections.scm treats
 * bare-script content as an opaque blob meant to be re-parsed by `cfscript` —
 * that re-parsing only happens at the editor/highlighting layer, not in the
 * raw AST, so this extractor replicates it: a file whose first real token
 * isn't `<` is delegated wholesale to the cfscript grammar (the dominant
 * modern style); otherwise the file is walked tag-by-tag with the cfml
 * grammar, delegating any `<cfscript>` tag bodies the same way — and the
 * expressions written in tags themselves (`<cfset>`, `<cfif>`, `#hash#`, …)
 * through the same cfscript extraction (see extractTagExpressions).
 */
export class CfmlExtractor {
  private filePath: string;
  private source: string;
  private language: Language;
  private nodes: Node[] = [];
  /** `nodes` by id, as far as nodeOf has read them. */
  private nodesById: { of: Node[]; read: number; byId: Map<string, Node> } = { of: [], read: 0, byId: new Map() };
  private nodeIds = new NodeIdAllocator();
  private edges: Edge[] = [];
  private unresolvedReferences: UnresolvedReference[] = [];
  private errors: ExtractionError[] = [];
  private tagExpressions: TagExpression[] = [];
  private tagNameExpressions: TagExpression[] = [];
  /** Unpaired dynamic starts in this walk. A real HTML container is a barrier. */
  private dynamicStarts: (SyntaxNode | null)[] = [];
  private extractGrammar: ExtractGrammar;
  /**
   * `<cfscript>` bodies the tag grammar could not close, blanked for its parse
   * (see repairTagErrors): keyed by where the body ends (its
   * `</cfscript>`), the body's original offset and position in the file.
   */
  private blankedScriptBodies = new Map<number, { start: number; position: Point }>();
  /** The text the tag grammar parses: the source with the blanked bodies. */
  private tagText: string;
  /** Re-parses of the tag text so far (MAX_SCRIPT_REPARSES at most). */
  private reparses = 0;
  /** Closed `<cfscript>` blocks whose body ran over a close tag, found by this walk (overrunClose). */
  private overrunScriptBodies: Array<{ start: number; position: Point; close: number }> = [];
  /** False once the text can be parsed no more: the tag grammar's reading of every block stands. */
  private overrunChecks = true;

  /**
   * `language` is the file's detected language — `'cfml'` for `.cfc`/`.cfm`, `'cfscript'` for `.cfs`. Both dialect-switch internally; this only controls the language tag stamped onto emitted nodes/refs.
   * `extractGrammar` extracts each part of the file the cfscript or cfquery grammar reads; by default the wasm extractor.
   */
  constructor(filePath: string, source: string, language: Language = 'cfml', extractGrammar?: ExtractGrammar) {
    this.filePath = filePath;
    this.source = source;
    this.tagText = source;
    this.language = language;
    this.extractGrammar = extractGrammar ?? ((text, grammar) => new TreeSitterExtractor(filePath, text, grammar).extract());
  }

  extract(): ExtractionResult {
    const startTime = Date.now();

    try {
      if (isBareScriptCfml(this.source)) {
        this.extractBareScript();
      } else {
        this.extractTagBased();
      }
    } catch (error) {
      this.errors.push({
        message: `CFML extraction error: ${error instanceof Error ? error.message : String(error)}`,
        severity: 'error',
        code: 'parse_error',
      });
    }

    return {
      nodes: this.nodes,
      edges: this.edges,
      unresolvedReferences: this.unresolvedReferences,
      errors: this.errors,
      durationMs: Date.now() - startTime,
    };
  }

  /** Modern bare-script `.cfc`/`.cfm`: delegate the whole file to the cfscript grammar. */
  private extractBareScript(): void {
    const result = this.extractGrammar(this.source, 'cfscript');

    // cfscript's `component`/`interface` node has no `name` field — a CFC's
    // component name is always implicit from its file name, never declared
    // in source — so the generic extractor names it '<anonymous>'.
    const componentName = this.componentNameFromPath();
    for (const node of result.nodes) {
      node.language = this.language;
      if (node.name === '<anonymous>' && (node.kind === 'class' || node.kind === 'interface')) {
        node.name = componentName;
        node.qualifiedName = `${this.filePath}::${componentName}`;
      } else if (node.qualifiedName === '<anonymous>' || node.qualifiedName.startsWith('<anonymous>::')) {
        // Members were scoped under the anonymous component (`<anonymous>::save`)
        // — carry the rename into their scope chains so type-validated method
        // resolution (which wants `UserService::save`, see resolveMethodOnType)
        // can match them. Inner genuinely-anonymous segments are untouched.
        node.qualifiedName = componentName + node.qualifiedName.slice('<anonymous>'.length);
      }
      this.nodes.push(node);
    }
    pushAll(this.edges, result.edges);
    for (const ref of result.unresolvedReferences) {
      ref.language = this.language;
      this.unresolvedReferences.push(ref);
    }
    pushAll(this.errors, result.errors);
  }

  /** Legacy tag-based CFML: walk `<cfcomponent>`/`<cffunction>`, delegating `<cfscript>` bodies. */
  private extractTagBased(): void {
    const parser = getParser('cfml');
    if (!parser) {
      // Same code as TreeSitterExtractor's missing parser, so a grammar that
      // failed to load is never stored as this file's index data (#2335).
      this.errors.push({
        message: 'cfml grammar not loaded',
        severity: 'error',
        code: 'parser_error',
      });
      return;
    }

    // Within the file's budget, as every indexing parse (#3274).
    const budgetMs = indexParseBudgetMs(this.source.length);
    const deadline = Date.now() + budgetMs;
    const parse = (text: string) => {
      const remaining = deadline - Date.now();
      return remaining > 0 ? parseWithinBudget(parser, text, remaining) : null;
    };
    const { text, names, checks } = maskPrefixedNames(this.source);
    let tree = parse(text);
    // An opaque name can hide a dangling operator or a broken adjacent
    // expression. Check all its spans together before trusting the new tree.
    if (tree && names.size) {
      if (confirmedPrefixedNames(tree.rootNode, names, this.source) &&
          this.validTagNameExpressions(checks, deadline).every(Boolean)) {
        this.tagText = text;
      } else {
        tree.delete();
        tree = parse(this.source);
      }
    }
    if (!tree) {
      this.errors.push({
        message: parseTimeoutMessage(budgetMs),
        severity: 'error',
        code: 'parse_error',
      });
      return;
    }

    try {
      // A file whose tag tree has no error and no <cfscript> block read past a
      // close tag is walked once, as it was before tree-sitter-cfml 0.26.38.
      for (;;) {
        let warnings: ExtractionError[] = [];
        if (tree.rootNode.hasError) ({ tree, warnings } = this.repairTagErrors(parser, tree, budgetMs));
        this.startWalk(warnings);
        const fileNode = this.createFileNode();
        this.walkProgram(tree.rootNode, fileNode.id);
        const overrun = this.overrunScriptBodies;
        if (overrun.length === 0) break;
        // Blocks the tag grammar read past their first `</cfscript>`: end each
        // there, parse again, and walk the new tree from nothing.
        for (const body of overrun) this.blankScriptBody(body.start, body.position, body.close);
        const next = this.reparseTagText(parser, budgetMs);
        if (next) {
          tree.delete();
          tree = next;
        } else {
          // Past the bound or the budget: the tag grammar's reading stands.
          this.overrunChecks = false;
        }
      }
    } finally {
      // Trees hold wasm heap memory V8's GC never sees — free it per file.
      tree.delete();
    }
    this.extractTagExpressions();
  }

  /**
   * Since tree-sitter-cfml 0.26.38 the tag grammar reads the strings of a
   * `<cfscript>` body (so a `</cfscript>` inside a string no longer ends it,
   * upstream's #56), and an unterminated string never ends for it. Depending
   * on the quotes in the rest of the file, the block then either becomes an
   * ERROR running to the end of the file (handled here) or is closed by a
   * LATER block's `</cfscript>`, one `cf_script_tag` holding the markup
   * between them (found by delegateScriptTag, which records it in
   * overrunScriptBodies). One rule for both, v0.26.29's reading: such a body
   * ends at its first textual `</cfscript>`. It is blanked up to there (every
   * character but a line terminator made a space, so nothing after it moves),
   * the tag grammar parses the text again, and delegateScriptTag hands the
   * ORIGINAL body to the cfscript grammar, which reports the block's error. A
   * file whose tag tree has neither shape is parsed once. At most
   * MAX_SCRIPT_REPARSES more parses per file; past that, a block still under
   * an ERROR is only warned about and a closed one is read as the tag grammar
   * read it.
   */
  private repairTagErrors(parser: Parser, first: Tree, budgetMs: number): { tree: Tree; warnings: ExtractionError[] } {
    let tree = first;
    for (;;) {
      const errors = tagErrors(tree.rootNode, this.tagText);
      const { scripts, checks } = errors;
      let tails = errors.tails;
      if (checks.length) {
        const valid = this.validTagNameExpressions(checks);
        const rejected = new Set(checks.filter((_, i) => !valid[i]).map((expr) => expr.tail));
        tails = tails.filter(([start]) => !rejected.has(start));
      }
      const left: SyntaxNode[] = [];
      let blanked = false;
      // Blank all recovered tails in one pass. The first hash remains in
      // the tree to pair the tags. The original text supplies every call.
      if (tails.length && this.reparses < MAX_SCRIPT_REPARSES) {
        const parts: string[] = [];
        let pos = 0;
        for (const [start, end] of tails) {
          parts.push(this.tagText.slice(pos, start), this.tagText.slice(start, end).replace(/[^\r\n\u2028\u2029]/g, ' '));
          pos = end;
        }
        this.tagText = parts.join('') + this.tagText.slice(pos);
        blanked = true;
      }
      for (const content of scripts) {
        const close = this.reparses < MAX_SCRIPT_REPARSES ? indexOfIgnoreCase(this.source, '</cfscript', content.startIndex, this.source.length) : -1;
        if (close === -1 || content.endIndex <= close || this.blankedScriptBodies.has(close)) {
          left.push(content);
          continue;
        }
        this.blankScriptBody(content.startIndex, content.startPosition, close);
        blanked = true;
      }
      const next = blanked ? this.reparseTagText(parser, budgetMs) : null;
      if (!next) return { tree, warnings: left.map((content) => this.unclosedScriptWarning(content)) };
      tree.delete();
      tree = next;
    }
  }

  /** Blank a `<cfscript>` body, from its start up to its first `</cfscript>`, in the text the tag grammar parses next. */
  private blankScriptBody(start: number, position: Point, close: number): void {
    if (this.blankedScriptBodies.has(close)) return;
    this.blankedScriptBodies.set(close, { start, position });
    const text = this.tagText;
    this.tagText = text.slice(0, start) + text.slice(start, close).replace(/[^\r\n\u2028\u2029]/g, ' ') + text.slice(close);
  }

  /** The tag grammar's tree of the blanked text, or null past MAX_SCRIPT_REPARSES or the parse budget. */
  private reparseTagText(parser: Parser, budgetMs: number): Tree | null {
    if (this.reparses >= MAX_SCRIPT_REPARSES) return null;
    this.reparses++;
    return parseWithinBudget(parser, this.tagText, budgetMs);
  }

  /** A walk of a (new) tag tree starts from nothing: what an abandoned walk made is dropped. */
  private startWalk(warnings: ExtractionError[]): void {
    this.nodes = [];
    this.nodeIds = new NodeIdAllocator();
    this.edges = [];
    this.unresolvedReferences = [];
    this.errors = [...warnings];
    this.tagExpressions = [];
    this.tagNameExpressions = [];
    this.dynamicStarts.length = 0;
    this.overrunScriptBodies = [];
  }

  /**
   * Whether a closed `<cfscript>` block's body ran over a close tag (see
   * repairTagErrors): it holds a textual `</cfscript` before its
   * end, and the cfscript grammar's tree of the whole body has an error. Upstream's
   * #56 case, `</cfscript>` in a terminated string, parses clean and stays.
   * A body without one costs one search of its own text; the script parse
   * runs only for a body that holds one, within the parse budget. Without the
   * cfscript grammar or past the budget the tag grammar's reading stands.
   */
  private overrunClose(content: SyntaxNode): number {
    const close = indexOfIgnoreCase(this.source, '</cfscript', content.startIndex, content.endIndex);
    if (close === -1) return -1;
    const script = getParser('cfscript');
    if (!script) return -1;
    const body = this.source.substring(content.startIndex, content.endIndex);
    const tree = parseWithinBudget(script, body, indexParseBudgetMs(body.length));
    if (!tree) return -1;
    const ranOver = tree.rootNode.hasError;
    tree.delete();
    return ranOver ? close : -1;
  }

  /** The `partial_parse` warning of a `<cfscript>` block the tag grammar left unclosed, at the block's own tag. */
  private unclosedScriptWarning(content: SyntaxNode): ExtractionError {
    const tagStart = this.source.lastIndexOf('<', content.startIndex - 1);
    let row = content.startPosition.row;
    for (let at = this.source.indexOf('\n', tagStart); at !== -1 && at < content.startIndex; at = this.source.indexOf('\n', at + 1)) row--;
    const line = row + 1;
    return {
      message: `${this.filePath}: <cfscript> at line ${line} has a syntax error — the rest of the file is indexed, but calls inside that block may be missing from the graph`,
      line,
      severity: 'warning',
      code: 'partial_parse',
    };
  }

  /** Build the file's own `kind:'file'` node, spanning the whole source. Tag-based files need this explicitly — unlike `extractBareScript` (which delegates the whole file to `TreeSitterExtractor` and inherits its file node), `extractTagBased` walks the tree itself and has no other source of one. */
  private createFileNode(): Node {
    const lines = this.source.split('\n');
    const id = generateNodeId(this.filePath, 'file', this.filePath, 1);
    const fileNode: Node = {
      id,
      kind: 'file',
      name: this.filePath.split(/[/\\]/).pop() || this.filePath,
      qualifiedName: this.filePath,
      filePath: this.filePath,
      language: this.language,
      startLine: 1,
      endLine: lines.length,
      startColumn: 0,
      endColumn: lines[lines.length - 1]?.length || 0,
      updatedAt: Date.now(),
    };
    this.nodes.push(fileNode);
    return fileNode;
  }

  /**
   * Walks `program`'s named children with a single forward cursor (not an
   * index loop) — `extractComponent` consumes a variable run of FOLLOWING
   * siblings as the component body (see its doc comment), so this must
   * resume from whatever it last consumed rather than revisiting those same
   * cffunction/cfscript siblings a second time as bogus top-level symbols.
   */
  private walkProgram(root: SyntaxNode, fileNodeId: string): void {
    let child: SyntaxNode | null = root.namedChild(0);
    while (child) {
      if (child.type === 'cf_component_open_tag') {
        child = this.extractComponent(child, fileNodeId).nextSibling;
        continue;
      }
      // Template scope: a cffunction outside any cfcomponent wrapper (rare,
      // but legal in a .cfm template) is a top-level function contained by
      // the file, and template code's calls are the file's.
      this.visitTag(child, root.type, fileNodeId, undefined, true);
      child = child.nextSibling;
    }
  }

  /**
   * `<cfcomponent extends="Base" implements="IFoo,IBar">...</cfcomponent>`.
   * The grammar's implicit-end-tag scanner means component body content
   * (cffunction tags, cfscript tags, etc.) appears as the open tag's FOLLOWING
   * siblings in `program`, not nested children — walk forward to the matching
   * cf_component_close_tag.
   */
  private extractComponent(openTag: SyntaxNode, containerId: string | undefined): SyntaxNode {
    const name = this.tagAttr(openTag, 'name') ?? this.componentNameFromPath();
    const id = this.nodeIds.generate(this.filePath, 'class', name, openTag.startPosition.row + 1, openTag.startPosition.column);

    const classNode: Node = {
      id,
      kind: 'class',
      name,
      qualifiedName: `${this.filePath}::${name}`,
      filePath: this.filePath,
      language: this.language,
      startLine: openTag.startPosition.row + 1,
      endLine: openTag.startPosition.row + 1, // extended below once the close tag is found
      startColumn: openTag.startPosition.column,
      endColumn: openTag.endPosition.column,
      isExported: true,
      updatedAt: Date.now(),
    };
    this.nodes.push(classNode);
    if (containerId) {
      this.edges.push({ source: containerId, target: classNode.id, kind: 'contains' });
    }

    const extendsName = this.tagAttr(openTag, 'extends');
    if (extendsName) {
      this.unresolvedReferences.push({
        fromNodeId: classNode.id,
        referenceName: extendsName,
        referenceKind: 'extends',
        filePath: this.filePath,
        line: openTag.startPosition.row + 1,
        column: openTag.startPosition.column,
        language: this.language,
      });
    }
    this.pushInheritanceRefs(classNode.id, this.tagAttr(openTag, 'implements'), 'implements', openTag);

    // Walk siblings between the open tag and its close tag.
    const hashContext = this.outputEnabled(openTag);
    let sibling = openTag.nextSibling;
    let lastNode: SyntaxNode = openTag;
    while (sibling) {
      if (sibling.type === 'cf_component_close_tag') {
        lastNode = sibling;
        break;
      }
      // Component scope: cffunctions are its methods, pseudo-constructor
      // code's calls (a component-level `<cfset init()>`) are the component's.
      this.visitTag(sibling, openTag.parent?.type ?? '', classNode.id, classNode.name, true, hashContext);
      lastNode = sibling;
      sibling = sibling.nextSibling;
    }
    classNode.endLine = lastNode.endPosition.row + 1;
    return lastNode;
  }

  /**
   * `<cfinterface extends="IBase,IOther">...</cfinterface>` (#2091). Unlike
   * `<cfcomponent>` (see the implicit-end-tag note on `extractComponent`) the
   * grammar has no dedicated rule for it: it is a generic `cf_tag` whose body
   * — the `<cffunction>` signatures — is ordinary nested children. Named like
   * a component (the file name, unless a `name` attribute says otherwise), so
   * `<cfcomponent implements="ISearchable">` resolves to it. An interface may
   * extend several interfaces, comma-separated.
   */
  private extractInterfaceTag(tag: SyntaxNode, containerId: string, hashContext: boolean): void {
    const startTag = this.cfStartTag(tag) ?? tag;
    const name = this.tagAttr(startTag, 'name') ?? this.componentNameFromPath();
    const id = this.nodeIds.generate(this.filePath, 'interface', name, tag.startPosition.row + 1, tag.startPosition.column);
    this.nodes.push({
      id,
      kind: 'interface',
      name,
      qualifiedName: `${this.filePath}::${name}`,
      filePath: this.filePath,
      language: this.language,
      startLine: tag.startPosition.row + 1,
      endLine: tag.endPosition.row + 1,
      startColumn: tag.startPosition.column,
      endColumn: tag.endPosition.column,
      isExported: true,
      updatedAt: Date.now(),
    });
    this.edges.push({ source: containerId, target: id, kind: 'contains' });
    this.pushInheritanceRefs(id, this.tagAttr(startTag, 'extends'), 'extends', startTag);
    this.delegateNestedTags(tag, id, name, true, hashContext);
  }

  /** One unresolved `extends`/`implements` ref per name in a comma-separated tag attribute. */
  private pushInheritanceRefs(fromNodeId: string, list: string | undefined, kind: 'extends' | 'implements', tag: SyntaxNode): void {
    if (!list) return;
    for (const name of list.split(',').map((s) => s.trim()).filter(Boolean)) {
      this.unresolvedReferences.push({
        fromNodeId,
        referenceName: name,
        referenceKind: kind,
        filePath: this.filePath,
        line: tag.startPosition.row + 1,
        column: tag.startPosition.column,
        language: this.language,
      });
    }
  }

  /**
   * `<cffunction name="..." access="..." returntype="...">...</cffunction>`.
   * `parentClassId` decides `method` vs top-level `function`; `containerId` is
   * the `contains`-edge target (the class when inside one, otherwise the file
   * node for a bare top-level cffunction) — kept separate so a top-level
   * function still gets a containment edge without being misclassified as a
   * method of the file. A method's qualifiedName is scoped under
   * `parentClassName` (`TagService::save`, the same `Class::member` shape the
   * generic extractor produces) so type-validated method resolution can match.
   */
  private extractFunctionTag(tag: SyntaxNode, parentClassId: string | undefined, containerId: string | undefined, parentClassName?: string, hashContext = false): void {
    const name = this.tagAttr(tag, 'name');
    if (!name) return;

    const kind = parentClassId ? 'method' : 'function';
    const id = this.nodeIds.generate(this.filePath, kind, name, tag.startPosition.row + 1, tag.startPosition.column);
    const access = this.tagAttr(tag, 'access');
    const visibility = access === 'private' ? 'private'
      : access === 'package' ? 'internal'
      : access ? 'public'
      : undefined;

    const fnNode: Node = {
      id,
      kind,
      name,
      qualifiedName: parentClassName ? `${parentClassName}::${name}` : `${this.filePath}::${name}`,
      filePath: this.filePath,
      language: this.language,
      startLine: tag.startPosition.row + 1,
      endLine: tag.endPosition.row + 1,
      startColumn: tag.startPosition.column,
      endColumn: tag.endPosition.column,
      visibility,
      returnType: this.tagAttr(tag, 'returntype'),
      updatedAt: Date.now(),
    };
    this.nodes.push(fnNode);

    if (containerId) {
      this.edges.push({ source: containerId, target: fnNode.id, kind: 'contains' });
    }

    // Walk the body, at any depth (e.g. inside <cfif>/<cfloop>/<cftry>
    // control-flow tags): its <cfscript>/<cfquery> bodies and tag
    // expressions are this function's.
    this.delegateNestedTags(tag, fnNode.id, undefined, false, hashContext || this.outputEnabled(tag));
  }

  /**
   * Visit one node of tag markup. `containerId` is the scope the node sits in
   * — the function whose body it is, else the component, else the file — and
   * owns whatever calls it makes. `declScope` is true outside function bodies
   * (component/interface/template scope), where a `<cffunction>` declares a
   * function of that scope; `parentClassName` is set at component/interface
   * scope, where those functions are methods.
   *
   * - `<cfscript>`/`<cfquery>` bodies go to their own grammars (see
   *   delegateScriptTag / delegateQueryTag).
   * - A `<cffunction>` is extracted when reached at declaration scope, at any
   *   depth: `<cfprocessingdirective>` around Application.cfc's handlers
   *   (#2091) or `<cfsilent>` around a template's helpers doesn't make them
   *   any less the scope's functions. Never through an ERROR node — at file
   *   scope that is typically a `<cfcomponent>` the parser lost (behind an
   *   unclosed `<cfsetting>`), whose methods must not be misfiled as
   *   top-level functions. Inside a function body a `<cffunction>` would be
   *   its own scope; CFML rejects that, so it is skipped.
   * - An expression in tag position — the value of `<cfset>`, the condition
   *   of `<cfif>`/`<cfelseif>`, the operand of `<cfreturn>`, a `#hash#`
   *   anywhere in markup, attributes and strings included — is recorded for
   *   extractTagExpressions. The grammar parses these structurally (the same
   *   expression rules as cfscript), so `parentType` (the node's parent) is
   *   enough to tell the expression from the tag around it.
   */
  private visitTag(node: SyntaxNode, parentType: string, containerId: string, parentClassName: string | undefined, declScope: boolean, hashContext = false): void {
    switch (node.type) {
      case 'cf_output_tag':
        hashContext = true;
        break;
      case 'cf_script_tag':
        this.delegateScriptTag(node, containerId, parentClassName);
        return;
      case 'cf_query_tag':
        // The SQL body is opaque to this grammar; the walk below only reaches
        // the tag's attributes (`datasource="#dsn()#"`), never the body twice.
        this.delegateQueryTag(node, containerId);
        break;
      case 'cf_function_tag':
        if (declScope) this.extractFunctionTag(node, parentClassName ? containerId : undefined, containerId, parentClassName, hashContext);
        return;
      case 'cf_selfclose_tag':
        // `<cfinclude template="…">`, wherever it is written (#2651). Its
        // attributes are still walked below for `#hash#` expressions.
        if (this.selfCloseTagName(node) === 'include') this.extractIncludeTag(node, containerId);
        break;
      case 'cf_tag': {
        const name = this.cfTagName(node);
        if (name === 'interface' && declScope && !parentClassName) {
          this.extractInterfaceTag(node, containerId, hashContext);
          return;
        }
        // `<cfloop condition="hasNext()">` — the one common tag attribute whose
        // plain-text value is a CFML expression rather than a literal.
        if (name === 'mail' || name === 'objectcache') hashContext = true;
        if (name === 'loop') {
          const condition = this.tagAttrValueNode(this.cfStartTag(node) ?? node, 'condition');
          if (condition) this.addTagExpression(condition, containerId);
        }
        // `<cfmodule template="…">` and `<cf_name>` run another template
        // (#3816). Both can hold a body, which is walked below as this file's.
        if (name === 'module') this.extractIncludeTag(this.cfStartTag(node) ?? node, containerId);
        else if (name?.startsWith('_')) this.extractCustomTag(node, containerId);
        break;
      }
      case 'tag_name':
        if (parentType !== 'start_tag' && parentType !== 'self_closing_tag' && parentType !== 'end_tag') return;
        if (node.namedChildCount > 0) {
          this.delegateNestedTags(node, containerId, parentClassName, declScope, hashContext);
        } else if (hashContext) {
          this.addTagNameExpressions(node, containerId);
        }
        return;
      default:
        if (TAG_EXPRESSION_PARENTS.has(parentType) && TAG_EXPRESSION_TYPES.has(node.type)) {
          this.addTagExpression(node, containerId);
          return;
        }
    }
    this.delegateNestedTags(node, containerId, parentClassName, declScope && node.type !== 'ERROR', hashContext);
  }

  /**
   * Visit `node`'s children (see visitTag) — e.g. a `<cfscript>`/`<cfquery>`
   * nested inside `<cfif>`/`<cfloop>`/`<cftry>` control-flow tags, which
   * (unlike `<cfcomponent>`'s body — see the implicit-end-tag note on
   * `extractComponent`) ARE normal children, just possibly several levels
   * deep, so a direct-children check misses them. `parentClassName` rides
   * along so a `<cfscript>` at component scope classifies its functions as
   * methods scoped under the component.
   */
  private delegateNestedTags(node: SyntaxNode, containerId: string, parentClassName?: string, declScope = false, hashContext = false): void {
    const parentType = node.type;
    const depth = this.dynamicStarts.length;
    if (parentType === 'element' && (depth > 0 || !startsWithStaticName(node, this.tagText))) {
      const kind = elementKind(node, this.tagText);
      if (kind !== 'void') this.dynamicStarts.push(kind === 'dynamic' ? node.namedChild(0) : null);
    }
    for (const child of node.namedChildren) {
      if (!child) continue;
      if (child.type === 'end_tag') {
        if (parentType !== 'element') continue;
        const close = child.namedChild(0);
        if (close?.type !== 'tag_name') continue;
        // A parsed hash_expression is live even when recovery lost the output setting.
        // Only opaque names need an output context and a scan for embedded hashes.
        const opaque = close.namedChildCount === 0;
        if (opaque && !hashContext) continue;
        const text = this.source.slice(close.startIndex, close.endIndex);
        if (opaque && !text.includes('#')) continue;
        // Use each opener once, even if the parser put this closing
        // expression on a void child and left its parent implicitly closed.
        const startTag = !opaque && text.startsWith('#') && this.dynamicStarts.at(-1)
          ? this.dynamicStarts.pop() : node.namedChild(0);
        const open = startTag?.namedChild(0);
        if (!startTag || !open) continue;
        if (!opaque && this.source[close.endIndex] === '#' && this.tagText[close.endIndex] === ' ') {
          // The grammar reads the rest of the opening name as attributes.
          // Stop at the first gap so a real attribute is never compared.
          const end = adjacentHashes(this.source, open.endIndex, startTag.endIndex);
          this.addTagNameExpressions(close, containerId, this.source.slice(open.startIndex, end), child.endIndex - 1);
          continue;
        }
        const opening = this.source.slice(open.startIndex, open.endIndex);
        if (opening === text) continue;
        if (opaque) {
          this.addTagNameExpressions(close, containerId, opening);
          continue;
        }
      }
      this.visitTag(child, parentType, containerId, parentClassName, declScope, hashContext);
    }
    if (this.dynamicStarts.length > depth) this.dynamicStarts.length = depth;
  }

  /** HTML pairs names ignoring case, but case inside an expression can change its value. */
  private addTagNameExpressions(node: SyntaxNode, containerId: string, opening = '', end = node.endIndex): void {
    const start = node.startIndex;
    const text = this.source.slice(start, end);
    if (!opening && !text.includes('#')) return;
    // Compare both prefixed names with nested hashes grouped. Repaired
    // closing names use the anchored grouping that found their boundary.
    const masked = end === node.endIndex && this.tagText.slice(start, end) !== text;
    const spans = end > node.endIndex ? cfmlAdjacentRanges
      : masked ? (name: string) => cfmlInterpolationRanges(name, [])
      : cfmlInterpolationRanges;
    const previous = opening ? spans(opening)[Symbol.iterator]() : undefined;
    for (const span of spans(text)) {
      const pair = previous?.next();
      if (pair && !pair.done && opening.slice(pair.value.start, pair.value.end) === text.slice(span.start, span.end)) continue;
      // Masked names were already validated together before the tag walk.
      (masked ? this.tagExpressions : this.tagNameExpressions).push({
        startIndex: start + span.start,
        endIndex: start + span.end,
        row: node.startPosition.row + span.row,
        column: (span.row === 0 ? node.startPosition.column : 0) + span.column,
        textColumn: 0,
        scopeId: containerId,
      });
    }
  }

  /** Check proposed name expressions in one parse. A dangling operator
   * can consume the next statement, so require an intact, exact wrapper. */
  private validTagNameExpressions(expressions: { startIndex: number; endIndex: number }[], deadline?: number): boolean[] {
    const valid = new Array<boolean>(expressions.length).fill(false);
    const parser = getParser('cfscript');
    if (!parser) return valid;
    const parts: string[] = [];
    const candidates = new Map<number, { index: number; end: number }>();
    let offset = 0;
    for (const [index, expr] of expressions.entries()) {
      candidates.set(offset, { index, end: offset + expr.endIndex - expr.startIndex + 2 });
      parts.push('(', this.source.slice(expr.startIndex, expr.endIndex), ');\n');
      offset += expr.endIndex - expr.startIndex + 4;
    }
    const text = parts.join('');
    const remaining = deadline === undefined ? indexParseBudgetMs(offset) : deadline - Date.now();
    const tree = remaining > 0 ? parseWithinBudget(parser, text, remaining) : null;
    if (!tree) return valid;
    try {
      const pending = [tree.rootNode];
      while (pending.length) {
        const node = pending.pop()!;
        if (!node.hasError && (node.type === 'parenthesized_expression' || node.type === 'arguments')) {
          const expr = candidates.get(node.startIndex);
          if (expr && node.endIndex === expr.end) {
            valid[expr.index] = true;
            continue;
          }
        }
        for (const child of node.namedChildren) if (child) pending.push(child);
      }
    } finally {
      tree.delete();
    }
    return valid;
  }

  /** Record an expression in tag markup, owned by `scopeId`, for extractTagExpressions. */
  private addTagExpression(node: SyntaxNode, scopeId: string): void {
    if (node.endIndex <= node.startIndex) return;
    this.tagExpressions.push({
      startIndex: node.startIndex,
      endIndex: node.endIndex,
      row: node.startPosition.row,
      column: node.startPosition.column,
      textColumn: 0,
      scopeId,
    });
  }

  /**
   * Extract calls from the expressions visitTag recorded, through the same
   * cfscript extraction a `<cfscript>` body gets — one parse per file, not
   * one per expression: the expressions are copied out in order, each on its
   * own line (the line breaks between them are kept, so every line number is
   * the file's) and ended with a `;`, and the result is read with the
   * cfscript grammar. Each reference is handed back to the scope whose
   * expression contains it, its column shifted back to the file's. Only
   * references are kept: an expression declares nothing (`<cfset var x = …>`
   * is a function local, and its `var` isn't copied), so a closure written in
   * one is part of its scope's code.
   */
  private extractTagExpressions(): void {
    if (this.tagNameExpressions.length) {
      const valid = this.validTagNameExpressions(this.tagNameExpressions);
      for (const [i, expr] of this.tagNameExpressions.entries()) if (valid[i]) this.tagExpressions.push(expr);
    }
    const exprs = this.tagExpressions;
    if (exprs.length === 0) return;
    exprs.sort((a, b) => a.startIndex - b.startIndex);

    const parts: string[] = [];
    let pos = 0;
    let column = 0; // column in the synthesized source
    for (const expr of exprs) {
      if (pos > 0) {
        parts.push(';');
        column++;
      }
      const gap = this.source.slice(pos, expr.startIndex);
      let breaks = 0;
      for (let at = gap.indexOf('\n'); at !== -1; at = gap.indexOf('\n', at + 1)) breaks++;
      if (breaks > 0) {
        parts.push('\n'.repeat(breaks));
        column = 0;
      }
      expr.textColumn = column;
      const text = this.source.slice(expr.startIndex, expr.endIndex);
      parts.push(text);
      const lastBreak = text.lastIndexOf('\n');
      column = lastBreak === -1 ? column + text.length : text.length - lastBreak - 1;
      pos = expr.endIndex;
    }

    const result = this.extractGrammar(parts.join(''), 'cfscript');
    for (const ref of result.unresolvedReferences) {
      const expr = this.tagExpressionAt(ref.line - 1, ref.column);
      // Only an expression's first line moved; its later lines are verbatim.
      if (ref.line - 1 === expr.row) ref.column += expr.column - expr.textColumn;
      ref.fromNodeId = expr.scopeId;
      ref.filePath = this.filePath;
      ref.language = this.language;
      this.unresolvedReferences.push(ref);
    }
    // A broken expression is routine in hand-written markup and the file's
    // symbols came from the tag walk, so only a genuine failure is reported —
    // not the extractor's "no symbols" warning, which an expressions-only
    // source always earns.
    for (const error of result.errors) {
      if (error.severity === 'error') this.errors.push(error);
    }
  }

  /** The recorded expression containing a synthesized-source position: the last one starting at or before it. */
  private tagExpressionAt(row: number, column: number): TagExpression {
    const exprs = this.tagExpressions;
    let lo = 0;
    let hi = exprs.length - 1;
    let found = 0;
    while (lo <= hi) {
      const mid = (lo + hi) >> 1;
      const e = exprs[mid]!;
      if (e.row < row || (e.row === row && e.textColumn <= column)) {
        found = mid;
        lo = mid + 1;
      } else {
        hi = mid - 1;
      }
    }
    return exprs[found]!;
  }

  /** A generic `cf_tag`'s start tag — where its name and attributes live. */
  private cfStartTag(tag: SyntaxNode): SyntaxNode | undefined {
    return tag.namedChildren.find(
      (c: SyntaxNode) => c.type === 'cf_start_tag' || c.type === 'cf_start_tag_with_selfclose'
    );
  }

  /** A generic `cf_tag`'s name, lowercased, without the `cf` prefix (`<cfLoop>` → `loop`). */
  private cfTagName(tag: SyntaxNode): string | undefined {
    const nameNode = this.cfStartTag(tag)?.namedChildren.find((c: SyntaxNode) => c.type === 'cf_tag_name');
    return nameNode ? this.source.substring(nameNode.startIndex, nameNode.endIndex).toLowerCase() : undefined;
  }

  /**
   * A void tag's name, lowercased, without the `cf` prefix (`<cfInclude …>` →
   * `include`). The grammar keeps no node for it: it is the text after `<cf`.
   */
  private selfCloseTagName(tag: SyntaxNode): string | undefined {
    const match = /^<cf([A-Za-z_]\w*)/i.exec(this.source.slice(tag.startIndex, tag.startIndex + 64));
    return match?.[1]?.toLowerCase();
  }

  /**
   * `<cfinclude template="formlistshared.cfm">` (#2651) includes the template
   * as cfscript's `include "formlistshared.cfm";` does, so it is extracted the
   * same way: an import node in the scope it sits in (the function, the
   * component, or the file of a template) and an `imports` reference from
   * that scope, which the resolver links to the file. A template built at
   * runtime (`template="#dir#/x.cfm"`) names no file the index can link.
   * `<cfmodule template="…">` names its template the same way; `<cfmodule
   * name="a.b">` names one by the server's custom tag folders, and is none.
   */
  private extractIncludeTag(tag: SyntaxNode, scopeId: string): void {
    const valueNode = this.tagAttrValueNode(tag, 'template', true);
    const template = valueNode ? this.source.substring(valueNode.startIndex, valueNode.endIndex).trim() : '';
    if (template) this.addTemplateImport(tag, template, scopeId);
  }

  /** `<cf_greet name="World">` runs the custom tag `greet.cfm` (#3816). */
  private extractCustomTag(tag: SyntaxNode, scopeId: string): void {
    const start = this.cfStartTag(tag);
    const nameNode = start?.namedChildren.find((c: SyntaxNode) => c.type === 'cf_tag_name');
    if (!start || !nameNode) return;
    const name = this.source.substring(nameNode.startIndex + 1, nameNode.endIndex);
    if (name) this.addTemplateImport(start, `${name}.cfm`, scopeId);
  }

  /** The first node with `id`, without a scan of the file's nodes per tag: a large file can hold thousands of both. */
  private nodeOf(id: string): Node | undefined {
    if (this.nodesById.of !== this.nodes) this.nodesById = { of: this.nodes, read: 0, byId: new Map() };
    const index = this.nodesById;
    for (; index.read < this.nodes.length; index.read++) {
      const node = this.nodes[index.read]!;
      if (!index.byId.has(node.id)) index.byId.set(node.id, node);
    }
    return index.byId.get(id);
  }

  /** The import node and `imports` reference of a tag that runs `template`. */
  private addTemplateImport(tag: SyntaxNode, template: string, scopeId: string): void {
    // Qualified like the generic extractor's import nodes: under the scope's
    // own name, without the file path (`baseform::formlistshared.cfm`).
    const scope = this.nodeOf(scopeId);
    const prefix = !scope || scope.kind === 'file' ? '' : scope.kind === 'method' ? scope.qualifiedName : scope.name;
    const line = tag.startPosition.row + 1;
    const column = tag.startPosition.column;
    const id = this.nodeIds.generate(this.filePath, 'import', template, line, column);
    this.nodes.push({
      id,
      kind: 'import',
      name: template,
      qualifiedName: prefix ? `${prefix}::${template}` : template,
      filePath: this.filePath,
      language: this.language,
      startLine: line,
      endLine: tag.endPosition.row + 1,
      startColumn: column,
      endColumn: tag.endPosition.column,
      signature: this.source.substring(tag.startIndex, tag.endIndex).trim(),
      updatedAt: Date.now(),
    });
    this.edges.push({ source: scopeId, target: id, kind: 'contains' });
    this.unresolvedReferences.push({
      fromNodeId: scopeId,
      referenceName: template,
      referenceKind: 'imports',
      filePath: this.filePath,
      line,
      column,
      language: this.language,
    });
  }

  /**
   * Delegate a `<cfscript>...</cfscript>` tag body to the cfscript grammar.
   * With `parentClassName` set (the block sits at component scope), functions
   * declared at the script's top level are the component's methods
   * (`<cfcomponent><cfscript>function configure(){}` — the standard ColdBox
   * ModuleConfig shape): they're re-kinded `function` → `method`, and every
   * merged symbol's qualifiedName is prefixed with the component scope
   * (`configure` → `ModuleConfig::configure`) so type-validated method
   * resolution can match them. Functions nested inside another function
   * (closures) keep kind `function`.
   */
  private delegateScriptTag(scriptTag: SyntaxNode, parentId: string | undefined, parentClassName?: string): void {
    const content = scriptTag.namedChildren.find((c: SyntaxNode) => c.type === 'cf_script_content');
    if (!content) return;

    // A body blanked for the tag grammar (repairTagErrors) is read as written.
    const blanked = this.blankedScriptBodies.get(content.endIndex);
    if (!blanked && this.overrunChecks && this.reparses < MAX_SCRIPT_REPARSES) {
      const close = this.overrunClose(content);
      if (close !== -1) {
        // Read past its close tag: the walk starts over once it is done (extractTagBased).
        this.overrunScriptBodies.push({ start: content.startIndex, position: content.startPosition, close });
        return;
      }
    }
    const inner = this.source.substring(blanked?.start ?? content.startIndex, content.endIndex);
    const { row: startLine, column: startColumn } = blanked?.position ?? content.startPosition;

    const result = this.extractGrammar(inner, 'cfscript');

    // The inner TreeSitterExtractor always synthesizes its own `file`-kind
    // node scoped to just this snippet — drop it (and any edges touching it)
    // since this tag-based file already owns one correctly-ranged file node
    // (see createFileNode); the per-node `parentId` contains-edge below
    // already links every emitted symbol into the real tree.
    const innerFileNodeId = result.nodes.find((n) => n.kind === 'file')?.id;
    // Snippet-top-level symbols are the ones the inner extractor attached
    // directly to its (dropped) snippet file node — as opposed to closures
    // nested inside another function.
    const topLevelIds = new Set(
      result.edges
        .filter((e) => e.kind === 'contains' && e.source === innerFileNodeId)
        .map((e) => e.target)
    );
    // Snippet-top-level non-callables: `var x = …` locals of the enclosing
    // function that the fragment-as-module parse mints as declarations.
    const localVarIds = new Set(
      result.nodes
        .filter((n) => topLevelIds.has(n.id) && (n.kind === 'variable' || n.kind === 'constant'))
        .map((n) => n.id)
    );
    for (const node of result.nodes) {
      if (node.kind === 'file') continue;
      if (node.startLine === 1) node.startColumn += startColumn;
      if (node.endLine === 1) node.endColumn += startColumn;
      node.startLine += startLine;
      node.endLine += startLine;
      node.language = this.language;
      if (parentClassName) {
        if (node.kind === 'function' && topLevelIds.has(node.id)) {
          node.kind = 'method';
        }
        node.qualifiedName = `${parentClassName}::${node.qualifiedName}`;
      }
      this.nodes.push(node);
      if (parentId) {
        this.edges.push({ source: parentId, target: node.id, kind: 'contains' });
      }
    }
    for (const edge of result.edges) {
      if (edge.source === innerFileNodeId || edge.target === innerFileNodeId) continue;
      if (edge.line) edge.line += startLine;
      this.edges.push(edge);
    }
    for (const ref of result.unresolvedReferences) {
      // Only the first line of the snippet starts partway through a file line.
      if (ref.line === 1) ref.column += startColumn;
      ref.line += startLine;
      ref.filePath = this.filePath;
      ref.language = this.language;
      // Calls inside a <cfscript> body with no enclosing function (rare — a
      // top-level script in a .cfm template, or any statement directly in
      // the snippet body) attribute to the filtered-out snippet file node by
      // default — redirect those (and any genuinely unset ones) to parentId.
      // Same for a snippet-top-level `var x = helper()`: the inner extractor
      // parses the fragment as a whole module, so it mints a variable node and
      // attributes the initializer's calls to it — but this fragment is a
      // FUNCTION BODY, so `x` is a local and `helper` is the enclosing
      // function's callee. Snippet-top-level FUNCTIONS keep their own calls.
      if ((!ref.fromNodeId || ref.fromNodeId === innerFileNodeId || localVarIds.has(ref.fromNodeId)) && parentId) {
        ref.fromNodeId = parentId;
      }
      this.unresolvedReferences.push(ref);
    }
    this.addBlockErrors(result.errors, scriptTag, 'cfscript', startLine);
  }

  /**
   * Record a delegated block's errors as the file's (#2654). The block's own
   * extraction warns "parse produced no symbols … contributes nothing to the
   * graph" when its code has a syntax error and declares nothing — which a
   * `<cfquery>` body never does, so any SQL its grammar can't read earned it.
   * That is about the block, not the file, whose symbols come from the tag
   * walk: it is recorded as a block of the file that failed to parse, by its
   * tag and line, under its own code, so `init` and `status` don't report the
   * file as one that contributes nothing. Other errors pass through.
   */
  private addBlockErrors(errors: ExtractionError[], tag: SyntaxNode, tagName: 'cfscript' | 'cfquery', lineOffset: number): void {
    for (const error of errors) {
      if (error.severity === 'warning' && error.code === 'parse_error') {
        const line = tag.startPosition.row + 1;
        this.errors.push({
          message: `${this.filePath}: <${tagName}> at line ${line} has a syntax error — the rest of the file is indexed, but calls inside that block may be missing from the graph`,
          line,
          severity: 'warning',
          code: 'partial_parse',
        });
        continue;
      }
      if (error.line) error.line += lineOffset;
      this.errors.push(error);
    }
  }

  /**
   * Delegate a `<cfquery>...</cfquery>` tag's SQL body to the `cfquery` grammar.
   * `#hash#` expressions inside the SQL (e.g. `#getCurrentUser().getId()#` in a
   * WHERE clause) are real CFML calls/references — tree-sitter-cfml's `cfquery`
   * grammar parses them structurally (same `call_expression`/`member_expression`
   * shape as cfscript), so without this delegation they're silently dropped as
   * opaque SQL text. The grammar models no other symbols, so only call/reference
   * extraction is relevant here — unlike `delegateScriptTag`, there are no nodes
   * or contains-edges to merge.
   */
  private delegateQueryTag(queryTag: SyntaxNode, parentId: string | undefined): void {
    const content = queryTag.namedChildren.find((c: SyntaxNode) => c.type === 'cf_query_content');
    if (!content) return;

    const sql = this.source.substring(content.startIndex, content.endIndex);
    const { row: startLine, column: startColumn } = content.startPosition;

    const result = this.extractGrammar(sql, 'cfquery');

    const innerFileNodeId = result.nodes.find((n) => n.kind === 'file')?.id;
    for (const ref of result.unresolvedReferences) {
      if (ref.line === 1) ref.column += startColumn;
      ref.line += startLine;
      ref.filePath = this.filePath;
      ref.language = this.language;
      if ((!ref.fromNodeId || ref.fromNodeId === innerFileNodeId) && parentId) ref.fromNodeId = parentId;
      this.unresolvedReferences.push(ref);
    }
    this.addBlockErrors(result.errors, queryTag, 'cfquery', startLine);
  }

  /** Read a `cf_attribute`'s value by name from a tag node's direct `cf_attribute`/`cf_tag_attributes` children. */
  private tagAttr(tag: SyntaxNode, attrName: string): string | undefined {
    const valueNode = this.tagAttrValueNode(tag, attrName);
    if (valueNode === undefined) return undefined;
    if (!valueNode) return '';
    return this.source.substring(valueNode.startIndex, valueNode.endIndex);
  }

  /**
   * The `attribute_value` node of a tag attribute — `undefined` when the tag
   * has no such attribute, `null` when its value isn't plain text (empty, or
   * a `#hash#` expression). With `wholeValue`, also `null` when only part of
   * the value is plain text (`template="#dir#/x.cfm"`).
   */
  private tagAttrValueNode(tag: SyntaxNode, attrName: string, wholeValue = false): SyntaxNode | null | undefined {
    const valueWrapper = this.tagAttrValueWrapper(tag, attrName);
    if (valueWrapper === undefined) return undefined;
    if (wholeValue && valueWrapper?.namedChildCount !== 1) return null;
    return valueWrapper?.namedChildren.find((c: SyntaxNode) => c.type === 'attribute_value') ?? null;
  }

  /** Literal output values that enable interpolation in a component or function body. */
  private outputEnabled(tag: SyntaxNode): boolean {
    const value = this.tagAttrValueWrapper(tag, 'output');
    if (!value) return false;
    const text = this.source.slice(value.startIndex, value.endIndex).replace(/^(["'])([\s\S]*)\1$/, '$2').toLowerCase();
    return text === 'true' || text === 'yes' || text === '#true#' || /^(?=[0-9]{1,7}$)0*[1-9][0-9]*$/.test(text);
  }

  private tagAttrValueWrapper(tag: SyntaxNode, attrName: string): SyntaxNode | null | undefined {
    const attrs: SyntaxNode[] = [];
    for (const child of tag.namedChildren) {
      if (!child) continue;
      if (child.type === 'cf_attribute') attrs.push(child);
      else if (child.type === 'cf_tag_attributes') {
        for (const inner of child.namedChildren) {
          if (inner?.type === 'cf_attribute') attrs.push(inner);
        }
      }
    }
    for (const attr of attrs) {
      const nameNode = attr.namedChildren.find((c: SyntaxNode) => c.type === 'cf_attribute_name');
      if (!nameNode) continue;
      const text = this.source.substring(nameNode.startIndex, nameNode.endIndex);
      if (text.toLowerCase() !== attrName.toLowerCase()) continue;
      // Values come wrapped as `quoted_cf_attribute_value` (name="init") or bare
      // `cf_attribute_value` (name=init — legal and common in older CFML).
      return attr.namedChildren.find(
        (c: SyntaxNode) => c.type === 'quoted_cf_attribute_value' || c.type === 'cf_attribute_value'
      ) ?? null;
    }
    return undefined;
  }

  private componentNameFromPath(): string {
    const fileName = this.filePath.split(/[/\\]/).pop() || this.filePath;
    return fileName.replace(/\.(cfc|cfm|cfs)$/i, '');
  }
}
