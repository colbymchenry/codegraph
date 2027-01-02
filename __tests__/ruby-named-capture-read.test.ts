import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

function calls(...lines: string[]) {
  return fileCalls(['def report(data)', ...lines, 'end', ''].join('\n'));
}

function fileCalls(source: string) {
  const result = extractFromSource('report.rb', source, 'ruby');
  const owners = new Map(result.nodes.map((node) => [node.id, node.qualifiedName]));
  expect(result.errors).toEqual([]);
  return result.unresolvedReferences.filter((r) => r.referenceKind === 'calls')
    .map((r) => [owners.get(r.fromNodeId), r.referenceName, r.line, r.column]);
}

describe('Ruby named captures in a literal match', () => {
  it.each([
    '/(?<pulse>ab)/ =~ data',
    '/\\\\(?<pulse>ab\\\\)/ =~ data',
    "/(?'pulse'ab)/ =~ data",
    '%r{(?<pulse>ab)} =~ data',
    "%r{(?'pulse'ab)} =~ data",
    "( %r{(?'pulse'ab)} =~ data )",
    '/\\A(?<pulse>[a-z]+)\\z/i =~ data',
    'if /(?<pulse>ab)/ =~ data; pulse; end',
  ])('distinguishes later reads from calls after %s', (match) => {
    expect(calls('  pulse', '  ' + match, '  pulse', '  pulse()', '  other')).toEqual([
      ['report', 'pulse', 2, 2],
      ['report', 'pulse', 5, 2],
      ['report', 'other', 6, 2],
    ]);
  });

  // Ruby 3.4 sends both bare calls when only the left operand is wrapped.
  it.each([
    '(/(?<pulse>ab)/) =~ data',
    '((/(?<pulse>ab)/)) =~ data',
    "( %r{(?'pulse'ab)} ) =~ data",
  ])('keeps calls around a parenthesized regexp in %s', (match) => {
    expect(calls('  pulse', '  ' + match, '  pulse', '  pulse()', '  other')).toEqual([
      ['report', 'pulse', 2, 2],
      ['report', 'pulse', 4, 2],
      ['report', 'pulse', 5, 2],
      ['report', 'other', 6, 2],
    ]);
  });

  it('binds each capture in a match', () => {
    expect(calls('  /(?<pulse>a)(?<beat>b)/ =~ data', '  pulse', '  beat', '  other')).toEqual([
      ['report', 'other', 5, 2],
    ]);
  });

  it('limits a capture created in a block to that block', () => {
    expect(calls('  tap do', '    /(?<pulse>ab)/ =~ data', '    pulse', '  end', '  pulse')).toEqual([
      ['report', 'tap', 2, 2],
      ['report', 'pulse', 6, 2],
    ]);
  });

  it('allows a nested block to read an outer capture', () => {
    expect(calls('  /(?<pulse>ab)/ =~ data', '  tap { pulse }', '  pulse')).toEqual([
      ['report', 'tap', 3, 2],
    ]);
  });

  it('finishes the right operand before binding and keeps explicit sends', () => {
    expect(calls(
      '  /(?<pulse>ab)/ =~ (begin',
      '    pulse',
      '    "sample"',
      '  end)',
      '  pulse',
      '  data.pulse',
      '  pulse data',
      '  self.pulse',
    )).toEqual([
      ['report', 'pulse', 3, 4],
      ['report', 'data.pulse', 7, 2],
      ['report', 'pulse', 8, 2],
      ['report', 'pulse', 9, 2],
    ]);
  });

  it('inherits captures in a block and isolates nested method locals', () => {
    expect(calls(
      '  /(?<pulse>ab)/ =~ data',
      '  tap do',
      '    pulse',
      '    other',
      '  end',
      '  def nested(text)',
      '    pulse',
      '    /(?<beat>ab)/ =~ text',
      '    beat',
      '  end',
      '  beat',
      '  pulse',
    )).toEqual([
      ['report', 'tap', 3, 2],
      ['report', 'other', 5, 4],
      ['report::nested', 'pulse', 8, 4],
      ['report', 'beat', 12, 2],
    ]);
  });

  it('restores overlapping bindings and drops block-local captures', () => {
    expect(calls(
      '  tap do |pulse|',
      '    tap do',
      '      /(?<pulse>a)(?<beat>b)/ =~ data',
      '      beat',
      '    end',
      '    pulse',
      '    beat',
      '  end',
      '  pulse',
    )).toEqual([
      ['report', 'tap', 2, 2],
      ['report', 'tap', 3, 4],
      ['report', 'beat', 8, 4],
      ['report', 'pulse', 10, 2],
    ]);
  });

  it.each(['tap', '->'])('keeps a capture inside a brace block with %s', (prefix) => {
    expect(calls('  ' + prefix + ' { /(?<pulse>ab)/ =~ data; if data; pulse; end }', '  pulse')).toEqual([
      ...(prefix === 'tap' ? [['report', 'tap', 2, 2]] : []),
      ['report', 'pulse', 3, 2],
    ]);
  });

  it('reads an earlier capture inside a heredoc interpolation', () => {
    expect(calls(
      '  /(?<pulse>ab)/ =~ data',
      '  puts <<TEXT',
      '  #{if data; pulse; else; other; end}',
      'TEXT',
    )).toEqual([
      ['report', 'puts', 3, 2],
      ['report', 'other', 4, 26],
    ]);
  });

  // RubyVM parses interpolation at the opener. A capture there is a DVAR
  // inside a block, but the same name after the block remains a VCALL.
  it('keeps a call after a do block that ends before its heredoc body', () => {
    expect(calls(
      '  tap do',
      '    puts <<TEXT; end',
      '  #{if data; /(?<pulse>a)/ =~ data; pulse; end}',
      'TEXT',
      '  pulse',
    )).toEqual([
      ['report', 'tap', 2, 2],
      ['report', 'puts', 3, 4],
      ['report', 'pulse', 6, 2],
    ]);
  });

  it('keeps both calls outside a brace block that opens a heredoc', () => {
    expect(calls(
      '  tap { puts <<TEXT }; pulse',
      '  #{if data; /(?<pulse>a)/ =~ data; pulse; end}',
      'TEXT',
      '  pulse',
    )).toEqual([
      ['report', 'tap', 2, 2],
      ['report', 'puts', 2, 8],
      ['report', 'pulse', 2, 23],
      ['report', 'pulse', 5, 2],
    ]);
  });

  it('binds a heredoc capture before the next argument in the same scope', () => {
    expect(calls(
      '  puts <<TEXT, (begin; pulse; end)',
      '  #{if data; /(?<pulse>a)/ =~ data; pulse; end}',
      'TEXT',
      '  pulse',
      '  pulse()',
    )).toEqual([
      ['report', 'puts', 2, 2],
      ['report', 'pulse', 6, 2],
    ]);
  });

  it('retains outer captures and reads a heredoc capture throughout its block', () => {
    expect(calls(
      '  /(?<beat>b)/ =~ data',
      '  tap do',
      '    puts <<TEXT; pulse',
      '    #{if data; /(?<pulse>a)/ =~ data; pulse; beat; end}',
      'TEXT',
      '    pulse',
      '  end',
      '  beat',
      '  pulse',
    )).toEqual([
      ['report', 'tap', 3, 2],
      ['report', 'puts', 4, 4],
      ['report', 'pulse', 10, 2],
    ]);
  });

  describe.each(['', ' # |'])('heredoc opener order with suffix "%s"', (suffix) => {
    it('reads the heredoc operand before binding the match', () => {
      expect(calls(
        '  /(?<pulse>a)/ =~ <<TEXT' + suffix,
        '  #{if data; pulse; end}',
        'TEXT',
        '  pulse',
      )).toEqual([['report', 'pulse', 3, 13]]);
    });

    it('reads an earlier heredoc argument before the match in the next argument', () => {
      expect(calls(
        '  puts <<TEXT, /(?<pulse>a)/ =~ data' + suffix,
        '  #{if data; pulse; end}',
        'TEXT',
        '  pulse',
      )).toEqual([
        ['report', 'puts', 2, 2],
        ['report', 'pulse', 3, 13],
      ]);
    });

    it('makes the singleton default capture available in a body heredoc', () => {
      expect(calls(
        '  def self.nested(v=(begin; /(?<pulse>a)/ =~ data; end))',
        '    puts <<TEXT' + suffix,
        '    #{if data; pulse; end}',
        'TEXT',
        '  end',
        '  pulse',
      )).toEqual([
        ['report::nested', 'puts', 3, 4],
        ['report', 'pulse', 7, 2],
      ]);
    });
  });

  describe.each(['def nested', 'def self.nested'])('endless methods with %s', (header) => {
    it('keeps both enclosing calls after a match in the body', () => {
      expect(calls('  ' + header + " = /(?<pulse>a)/ =~ 'a'", '  pulse', '  pulse()')).toEqual([
        ['report', 'pulse', 3, 2],
        ['report', 'pulse', 4, 2],
      ]);
    });

    it('limits a match in a heredoc body to the method', () => {
      expect(calls(
        '  ' + header + ' = <<TEXT',
        "  #{/(?<pulse>a)/ =~ 'a'}",
        'TEXT',
        '  pulse',
        '  pulse()',
      )).toEqual([
        ['report', 'pulse', 5, 2],
        ['report', 'pulse', 6, 2],
      ]);
    });

    it('uses the method default and keeps the outer name a call in a lambda body', () => {
      expect(calls(
        '  /(?<beat>b)/ =~ data',
        '  ' + header + "(x = /(?<pulse>a)/ =~ 'a') = -> {",
        '    if x',
        '      pulse',
        '      beat',
        '      pulse()',
        '    end',
        '  }',
        '  pulse',
        '  beat',
      )).toEqual([
        ['report::nested', 'beat', 6, 6],
        ['report::nested', 'pulse', 7, 6],
        ['report', 'pulse', 10, 2],
      ]);
    });

    it('reads a default capture in the body and keeps explicit and enclosing calls', () => {
      expect(calls(
        '  ' + header + "(x = /(?<pulse>a)/ =~ 'a') = (if x",
        '    pulse',
        '    pulse()',
        '  end)',
        '  pulse',
        '  pulse()',
      )).toEqual([
        ['report::nested', 'pulse', 4, 4],
        ['report', 'pulse', 6, 2],
        ['report', 'pulse', 7, 2],
      ]);
    });
  });

  describe.each(['', 'suffix = <<TEXT\nplain\nTEXT\n'])('method defaults with suffix "%s"', (suffix) => {
    it.each([
      "def probe(x = /(?<pulse>x)/ =~ 'x')",
      "def probe(x: /(?'pulse'x)/ =~ 'x')",
      'def self.probe(x = /(?<pulse>x)/ =~ seed())',
    ])('keeps explicit calls after a capture in %s', (header) => {
      expect(fileCalls([header, '  pulse', '  pulse()', '  other', 'end', suffix].join('\n'))).toEqual([
        ['probe', 'pulse', 3, 2],
        ['probe', 'other', 4, 2],
      ]);
    });

    it('keeps an enclosing call outside a nested method with a default capture', () => {
      expect(fileCalls([
        'def report',
        '  def nested(x = /(?<pulse>a)/ =~ seed())',
        '    pulse',
        '    pulse()',
        '  end',
        '  pulse',
        'end',
        suffix,
      ].join('\n'))).toEqual([
        ['report::nested', 'pulse', 4, 4],
        ['report', 'pulse', 6, 2],
      ]);
    });
  });

  it.each(['/(?<pulse>a)/ =~ data', 'begin; /(?<pulse>a)/ =~ data; end'])(
    'limits a capture in a singleton default to the method for %s',
    (match) => {
      expect(calls(
        '  def self.nested(v=(' + match + '))',
        '    pulse',
        '    other',
        '  end',
        '  pulse',
      )).toEqual([
        ['report::nested', 'other', 4, 4],
        ['report', 'pulse', 6, 2],
      ]);
    },
  );

  it.each([
    'data =~ /(?<pulse>ab)/',
    '/(?<pulse>ab)/ !~ data',
    '/(?<pulse>#{data})/ =~ data',
    '/[a(?<pulse>b)]/ =~ data',
    '/[a&&[b](?<pulse>c)]/ =~ data',
    '/\\(?<pulse>ab\\)/ =~ data',
    '/(?<pulse>ab)#@name/ =~ data',
    '/# (?<pulse>ab)/x =~ data',
    '/(?#(?<pulse>ab)/ =~ data',
    '/(?<outer(?<pulse>x)/ =~ data',
  ])('keeps an actual call after %s', (expression) => {
    expect(calls('  ' + expression, '  pulse')).toEqual([['report', 'pulse', 3, 2]]);
  });
});
