import { withOpenCodeToolNames } from './opencode-tool-names';

/**
 * Server-level instructions emitted in the MCP `initialize` response.
 *
 * MCP clients (Claude Code, Cursor, opencode, LangChain, OpenAI Agent
 * SDK, …) surface this text in the agent's system prompt automatically,
 * giving the agent a high-level playbook for the codegraph toolset
 * before it sees individual tool descriptions.
 *
 * Goals when editing this:
 *   - Lead the agent to codegraph_explore for any structural/flow question
 *   - Reinforce "explore instead of Read/Grep" for indexed code
 *   - Anti-patterns (don't re-verify with grep; don't hand-reconstruct flows)
 *
 * HARD BUDGET: Claude Code truncates each server's instructions at 4,096
 * characters by default, and at 2,048 before v2.1.296
 * (https://code.claude.com/docs/en/mcp). Write for the smaller cap.
 * `initializeInstructions` also appends the update notice AFTER this text — so
 * this text plus the longest notice must fit in 2,048, or the tail is silently
 * dropped. Order matters for the same reason: rules that are only safe when
 * present (staleness banners, not-indexed) come right after the opening
 * directive. `__tests__/server-instructions.test.ts` pins both.
 *
 * The DEFAULT MCP surface is `codegraph_explore` ALONE (see
 * DEFAULT_MCP_TOOLS in tools.ts) — reference only that tool here. The other
 * tools (node/search/callers/…) stay defined and are re-enablable via
 * CODEGRAPH_MCP_TOOLS, but they are NOT listed to agents, so don't name them.
 *
 * An OpenCode client gets this text with each tool named the way OpenCode lists
 * it (`codegraph_codegraph_explore`, #1267): see {@link openCodeInstructions}.
 * Write tool names here as the tools are named; the rewrite is applied for it.
 */
export const SERVER_INSTRUCTIONS = `# Codegraph — indexed code intelligence

Call \`codegraph_explore\` BEFORE and while editing indexed code. Give it a question or symbol/file names: one call returns the verbatim, line-numbered source of the relevant symbols (Read-equivalent, safe to \`Edit\` from) PLUS their call path, incl. dynamic-dispatch hops grep can't follow, and blast radius.

## Freshness banners
- "⚠️ Some files referenced below were edited since the last index sync": Read the listed files; the rest is fresh.
- "⚠️ CodeGraph auto-sync is DISABLED" or "…is RECOVERING": the whole index may be stale; Read files to confirm.
- "⚠️ This project's CodeGraph index is out of date": usable, but may miss symbols. Ask the user now whether to rebuild; only on a yes, run \`codegraph index\` in the root it names.
- A file flagged "⚠ changed on disk after the last index sync" shows its full current source (trust it) or omits it (Read it); its line numbers may be shifted.
- "⚠️ CodeGraph cannot answer from this index" is not a tool error: retry after sync or narrow the query.
- "Already sent earlier in this conversation": use that copy; don't re-fetch or Read it.

## Not indexed
If a project has no \`.codegraph/\`, stop calling codegraph for it and use built-in tools. Mention \`codegraph init\` if it comes up; never run it yourself.

## How to query
- Need more? Query narrower names; call counts are advisory, never a quota.

## Anti-patterns
- Don't re-fetch returned source with Read or re-verify it with grep.
- Don't delegate indexed-code discovery to file-reading sub-agents.
- Don't reconstruct flows by hand; name their endpoints in one query.
- Use Read/Grep only for gaps or unindexed files.

## Limitations
Index lags writes by ~1s. Cross-file resolution is best-effort. No correctness validation.
`;

/**
 * Instructions variant sent when the server's own root has NO codegraph index.
 *
 * The tools are still exposed (gating tool availability on whether `./` has an
 * index is the bug behind #964: it breaks monorepos where only sub-projects are
 * indexed, and a server that started before `codegraph init` never surfaces the
 * tools afterward). Instead of an "inactive" note, this variant tells the agent
 * codegraph works **per project**: there's no default project to query, so pass
 * a `projectPath` to any project that HAS a `.codegraph/`. The full single-
 * project playbook ({@link SERVER_INSTRUCTIONS}) is sent instead when the root
 * IS indexed, so the common case stays tight.
 */
export const SERVER_INSTRUCTIONS_NO_ROOT_INDEX = `# Codegraph — available (per-project; pass projectPath)

Codegraph is a SQLite knowledge graph of a codebase's symbols, edges, and
files (30+ languages): one \`codegraph_explore\` call returns the verbatim, line-numbered source
of the relevant symbols PLUS the call paths between them and a blast-radius
summary — replacing a grep + Read loop with one round-trip.

This server started somewhere with no \`.codegraph/\` of its own, so there is no
default project — but the tools are available and work **per project**:

- To query a project that HAS a \`.codegraph/\` index (e.g. a service inside a
  monorepo, or a second repo), pass its path as \`projectPath\` to
  \`codegraph_explore\` (and any other codegraph tool). Codegraph resolves the
  nearest \`.codegraph/\` at or above that path and answers from it — for as many
  projects as you like in one session.
- For a project with no \`.codegraph/\`, use your built-in tools (Read/Grep/Glob)
  for that project. Indexing is the user's decision — don't run it yourself, but
  if it comes up they can run \`codegraph init\` in a project to enable codegraph
  there (a new index is picked up live, no restart).
`;

/**
 * The sentence an OpenCode client gets under the instructions' title (#1267):
 * why every tool name starts with the server's key, and what changes when the
 * server is registered under a key other than the one `codegraph install` writes.
 */
export const OPENCODE_SERVER_KEY_NOTE =
  "In OpenCode each tool's name starts with this server's key, so the tool names below begin with " +
  '`codegraph_codegraph_`; if the server is registered under another key, that key replaces the first `codegraph_`.';

/**
 * What an OpenCode client gets in place of `instructions` (#1267): the same
 * text, with each of `toolNames` written the way OpenCode lists it and
 * {@link OPENCODE_SERVER_KEY_NOTE} under the title. Nothing else changes, so
 * the `codegraph` CLI commands and `CODEGRAPH_*` variables read as they do for
 * every other client. See `./opencode-tool-names`.
 */
export function openCodeInstructions(instructions: string, toolNames: readonly string[]): string {
  const renamed = withOpenCodeToolNames(instructions, toolNames);
  const titleEnd = renamed.indexOf('\n');
  if (titleEnd === -1) return `${renamed}\n\n${OPENCODE_SERVER_KEY_NOTE}`;
  return `${renamed.slice(0, titleEnd + 1)}\n${OPENCODE_SERVER_KEY_NOTE}\n${renamed.slice(titleEnd + 1)}`;
}
