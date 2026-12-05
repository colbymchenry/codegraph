/**
 * ASP.NET minimal API route groups: `var items = app.MapGroup("api/items")`
 * puts every route mapped on `items` under `/api/items`.
 *
 * Read from text with comments blanked. A group handed to another method or
 * file, and a prefix that is not a string literal, add nothing to a path.
 */

import { literalEnd } from './aspnet-routes';

/** A literal, a word, or the punctuation that starts, joins or ends an expression. */
const TOKEN = /[$@]*"|'|[A-Za-z_]\w*|=>|[=!<>]=|[{}()[\];=.]/g;
/** What follows `MapGroup` when its prefix is a string literal. */
const LITERAL_PREFIX = /\s*\(\s*"([^"\n]*)"\s*\)/y;
/** The type arguments of a call, `<Filter>` in `.AddEndpointFilter<Filter>()`: their names start no expression. */
const TYPE_ARGUMENTS = /<[\w\s.,<>?[\]]{1,300}>(?=\()/y;

/** The call chain being read: the group prefix it has so far, and the variable its statement assigns. */
interface Chain {
  prefix: string;
  assigns: string | null;
}

/**
 * The group prefix of each `.MapGet(…)` … `.MapDelete(…)` in a C# source, by
 * the offset of its dot; a call on no known group has none. One pass: a
 * variable holds its group to the end of the block that declares it.
 */
export function mapGroupPrefixes(safe: string): Map<number, string> {
  const prefixes = new Map<number, string>();
  if (!safe.includes('MapGroup')) return prefixes;
  /** The prefix of the group each variable in scope holds. */
  const groups = new Map<string, string>();
  /** For each open block, what its assignments replaced in `groups`. */
  const blocks: Array<Array<[string, string | undefined]>> = [[]];
  /** The chains around the current one, one for each open bracket. */
  const outer: Chain[] = [];
  let chain: Chain = { prefix: '', assigns: null };
  /** Where the dot before the current token is, or -1. */
  let dot = -1;
  /** The current token's predecessor when it starts a chain: what `=` assigns. */
  let name: string | null = null;
  let token: RegExpExecArray | null;
  TOKEN.lastIndex = 0;
  while ((token = TOKEN.exec(safe)) !== null) {
    const text = token[0];
    const afterDot = dot;
    const assigned = name;
    dot = -1;
    name = null;
    if (text.endsWith('"') || text === "'") {
      TOKEN.lastIndex = literalEnd(safe, token.index);
    } else if (text === '.') {
      dot = token.index;
    } else if (text === '(' || text === '[' || text === '{') {
      outer.push(chain);
      chain = { prefix: '', assigns: null };
      if (text === '{') blocks.push([]);
    } else if (text === ')' || text === ']' || text === '}') {
      chain = outer.pop() ?? { prefix: '', assigns: null };
      if (text === '}' && blocks.length > 1) {
        for (const [variable, before] of blocks.pop()!.reverse()) {
          if (before === undefined) groups.delete(variable);
          else groups.set(variable, before);
        }
      }
    } else if (text === ';') {
      if (chain.assigns) {
        blocks[blocks.length - 1]!.push([chain.assigns, groups.get(chain.assigns)]);
        groups.set(chain.assigns, chain.prefix);
      }
      chain = { prefix: '', assigns: null };
    } else if (text === '=') {
      if (assigned) chain.assigns = assigned;
    } else if (/^\w/.test(text)) {
      if (afterDot < 0) {
        name = text;
        chain.prefix = groups.get(text) ?? '';
      } else if (text === 'MapGroup') {
        LITERAL_PREFIX.lastIndex = TOKEN.lastIndex;
        const part = LITERAL_PREFIX.exec(safe)?.[1]!.replace(/^\/+|\/+$/g, '');
        if (part) chain.prefix += `/${part}`;
      } else if (chain.prefix && /^Map(?:Get|Post|Put|Patch|Delete)$/.test(text)) {
        prefixes.set(afterDot, chain.prefix);
      }
      TYPE_ARGUMENTS.lastIndex = TOKEN.lastIndex;
      if (TYPE_ARGUMENTS.test(safe)) TOKEN.lastIndex = TYPE_ARGUMENTS.lastIndex;
    }
  }
  return prefixes;
}
