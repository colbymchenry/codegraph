/**
 * Server Instructions Tests
 *
 * Claude Code truncates each MCP server's `instructions`, and the description of
 * a tool that loads upfront, at 4,096 characters by default, and at 2,048 before
 * v2.1.296 (https://code.claude.com/docs/en/mcp). The budget here is the older,
 * smaller cap, so every version gets the whole text. Text past the cut never reaches the
 * agent, so these pin a hard budget rather than a soft "keep it tight":
 *  - the instructions INCLUDING the update notice `initializeInstructions`
 *    appends after them,
 *  - the rules that are only safe when delivered (staleness banners,
 *    not-indexed) inside that budget, with their literal marker strings,
 *  - `codegraph_explore`'s description including its per-project suffix.
 */

import { describe, it, expect } from 'vitest';
import {
  SERVER_INSTRUCTIONS,
  SERVER_INSTRUCTIONS_NO_ROOT_INDEX,
} from '../src/mcp/server-instructions';
import { INDEX_VERSION_WARNING_PREFIX } from '../src/mcp/index-version-warning';
import { initializeInstructions } from '../src/mcp/session';
import { formatUpdateNotice } from '../src/upgrade/update-check';
import { tools, exploreGuidanceSuffix } from '../src/mcp/tools';

const CLAUDE_CODE_MAX_CHARS = 2048;
// Longest plausible notice: pre-release tags on both sides, `v`-prefixed as
// `canonicalVersionTag` hands them over.
const LONG_NOTICE = formatUpdateNotice('v1.6.2-nightly.20261114.abcdef0', 'v99.99.99-beta.99');

describe('server instructions', () => {
  it('fit Claude Code\'s 2,048-char cap, update notice included', () => {
    for (const text of [SERVER_INSTRUCTIONS, SERVER_INSTRUCTIONS_NO_ROOT_INDEX]) {
      expect(initializeInstructions(text, LONG_NOTICE).length).toBeLessThanOrEqual(CLAUDE_CODE_MAX_CHARS);
    }
  });

  it('keep the literal marker strings agents pattern-match on', () => {
    for (const marker of [
      '⚠️ Some files referenced below were edited since the last index sync',
      '⚠️ CodeGraph auto-sync is DISABLED',
      'RECOVERING',
      INDEX_VERSION_WARNING_PREFIX.replace(/:$/, ''),
      '⚠ changed on disk after the last index sync',
      '⚠️ CodeGraph cannot answer from this index',
      'Already sent earlier in this conversation',
    ]) {
      expect(SERVER_INSTRUCTIONS).toContain(marker);
    }
  });

  it('keep the core operative guidance', () => {
    expect(SERVER_INSTRUCTIONS).toContain('codegraph_explore');
    expect(SERVER_INSTRUCTIONS).toContain('## How to query');
    expect(SERVER_INSTRUCTIONS).toMatch(/no `\.codegraph\/`, stop calling codegraph/);
    expect(SERVER_INSTRUCTIONS).toContain('codegraph init');
    expect(SERVER_INSTRUCTIONS).toMatch(/only on a yes, run `codegraph index`/);
    expect(SERVER_INSTRUCTIONS).toContain('advisory, never a quota');
      expect(SERVER_INSTRUCTIONS).toContain('## Anti-patterns');
      for (const rule of [
        're-verify it with grep',
        'file-reading sub-agents',
        'reconstruct flows by hand',
        'Read/Grep only for gaps or unindexed files',
      ]) expect(SERVER_INSTRUCTIONS).toContain(rule);
    // The default MCP surface is codegraph_explore alone — no other tool
    // may be named (they are hidden unless re-enabled via CODEGRAPH_MCP_TOOLS).
    expect(SERVER_INSTRUCTIONS).not.toMatch(/codegraph_(?!explore)\w+/);
    expect(SERVER_INSTRUCTIONS_NO_ROOT_INDEX).toContain('projectPath');
    expect(SERVER_INSTRUCTIONS_NO_ROOT_INDEX).toContain('codegraph init');
  });
});

describe('codegraph_explore description', () => {
  const explore = tools.find((t) => t.name === 'codegraph_explore')!;

  it('fits Claude Code\'s 2,048-char cap, per-project suffix included', () => {
    const rebuilt = explore.description + exploreGuidanceSuffix(123_456_789);
    expect(rebuilt.length).toBeLessThanOrEqual(CLAUDE_CODE_MAX_CHARS);
  });

  it('carries the query rules moved out of the server instructions', () => {
    expect(explore.description).toContain('did-you-mean');
    expect(explore.description).toContain('lexical, not semantic');
    expect(explore.description).toContain('overloaded name');
  });
});
