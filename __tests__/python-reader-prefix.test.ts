import { describe, expect, it } from 'vitest';
import { dottedPrefixMatcher, expandDottedReceiverAliases } from '../src/resolution/reference-prefix';

describe('Python reader prefixes', () => {
  it('matches complete receiver segments, including nested module receivers', () => {
    const matches = dottedPrefixMatcher(new Set(['item', 'state.current']));
    expect(matches('item.reset')).toBe(true);
    expect(matches('state.current.reset')).toBe(true);
    expect(matches('state.current')).toBe(false);
    expect(matches('state.currently.reset')).toBe(false);
    expect(matches('items.reset')).toBe(false);
  });

  it('handles many unrelated globals and calls without comparing every pair', () => {
    const prefixes = new Set(Array.from({ length: 50_000 }, (_, i) => `receiver${i}`));
    const matches = dottedPrefixMatcher(prefixes);
    const started = performance.now();
    let matched = 0;
    for (let i = 0; i < 50_000; i++) {
      if (matches(`receiver${i}.run`)) matched++;
      if (matches(`missing${i}.run`)) matched++;
    }
    expect(matched).toBe(50_000);
    expect(performance.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it('tracks chained assignments without conflating neighboring module names', () => {
    const names = new Set(['state.cache']);
    expandDottedReceiverAliases(`first = state.cache.open()
second = first.next()
unrelated = state.caching.open()
`, names);
    expect([...names].sort()).toEqual(['first', 'second', 'state.cache']);
  });
});
