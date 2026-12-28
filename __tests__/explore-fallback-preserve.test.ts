import { describe, expect, it } from 'vitest';
import { fallbackShowsMoreDefinitions } from '../src/mcp/tools';

describe('fallbackShowsMoreDefinitions', () => {
  it.each([
    ['rejects disjoint names', ['A', 'B'], ['C'], false],
    ['rejects more names when one is lost', ['A', 'B'], ['B', 'C', 'D'], false],
    ['keeps the anchored answer for equal coverage', ['A', 'B'], ['A', 'B'], false],
    ['accepts a strict superset', ['A'], ['A', 'B'], true],
    ['accepts the first name when none were shown', [], ['A'], true],
  ])('%s', (_case, mine, theirs, expected) => {
    expect(fallbackShowsMoreDefinitions(new Set(mine), new Set(theirs))).toBe(expected);
  });
});
