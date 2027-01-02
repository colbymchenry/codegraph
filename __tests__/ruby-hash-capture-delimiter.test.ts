import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

function calls(match: string) {
  const source = [
    'def report(data)',
    '  pulse',
    '  ' + match,
    '  pulse',
    '  pulse()',
    '  data.pulse',
    'end',
    '',
  ].join('\n');
  const result = extractFromSource('report.rb', source, 'ruby');
  expect(result.errors).toEqual([]);
  return result.unresolvedReferences.filter((r) => r.referenceKind === 'calls')
    .map((r) => [r.referenceName, r.line, r.column]);
}

describe('Ruby named captures with a # delimiter', () => {
  it.each([
    '%r#(?<pulse>x)# =~ data',
    "%r#(?'pulse'x)#im =~ data",
    '%r# (?<pulse> [a-z]+ ) #ix =~ data',
  ])('keeps earlier and explicit calls around %s', (match) => {
    expect(calls(match)).toEqual([
      ['pulse', 2, 2],
      ['pulse', 5, 2],
      ['data.pulse', 6, 2],
    ]);
  });

  it.each([
    'data =~ %r#(?<pulse>x)#',
    '%r#(?<pulse>x)# !~ data',
    '(%r#(?<pulse>x)#) =~ data',
    '%r#[a(?<pulse>x)]# =~ data',
    '%r{(?<pulse>#{data})} =~ data',
    '%r{# (?<pulse>x)}x =~ data',
    '%r#\\# (?<pulse>x)#x =~ data',
    '%r#(?<pulse>x)#z =~ data',
  ])('keeps calls when the capture is absent or uncertain in %s', (match) => {
    expect(calls(match)).toEqual([
      ['pulse', 2, 2],
      ['pulse', 4, 2],
      ['pulse', 5, 2],
      ['data.pulse', 6, 2],
    ]);
  });
});
