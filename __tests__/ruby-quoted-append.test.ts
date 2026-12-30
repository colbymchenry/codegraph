import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resetKernelForTests, tryKernelExtract } from '../src/extraction/kernel';
import * as ruby from '../src/extraction/languages/ruby';
import * as parseBudget from '../src/extraction/parse-budget';
import type { ExtractionResult } from '../src/types';

const FILE = 'lib/report.rb';
const testNative = process.env.CODEGRAPH_KERNEL !== '0' && existsSync(process.env.CODEGRAPH_KERNEL_PATH || join(
  __dirname, '..', 'codegraph-kernel', 'prebuilds', `${process.platform}-${process.arch}`, 'codegraph-kernel.node'
));

type Method = [name: string, startLine: number, endLine: number];
type Call = [name: string, line: number, column: number, enclosingMethod: string];

const CASES: Array<{
  name: string;
  lines: string[];
  methods: Method[];
  calls: Call[];
  sites?: {
    nodes: [kind: string, name: string, line: number][];
    refs: [kind: string, name: string, line: number, column: number][];
  };
  mayDefer?: boolean;
  cancelSecondRetry?: boolean;
}> = [
  {
    name: 'a top-level local and no matching line',
    lines: [
      'def real; start(); end',
      'out = +""',
      'out <<"ABC"',
      'def middle; keep(); end',
      '',
      'def later; finish(); end',
    ],
    methods: [['real', 1, 1], ['middle', 4, 4], ['later', 6, 6]],
    calls: [['start', 1, 10, 'real'], ['keep', 4, 12, 'middle'], ['finish', 6, 11, 'later']],
  },
  {
    name: 'a local surviving an intervening method and a matching constant line',
    lines: [
      'out = +""',
      'def real; start(); end',
      "out <<'ABC'",
      'def middle; keep(); end',
      'ABC',
      'def later; finish(); end',
    ],
    methods: [['real', 2, 2], ['middle', 4, 4], ['later', 6, 6]],
    calls: [['start', 2, 10, 'real'], ['keep', 4, 12, 'middle'], ['finish', 6, 11, 'later']],
  },
  {
    name: 'a method parameter and an interpolated string',
    mayDefer: true,
    lines: [
      'def write(out)',
      '  out <<"雪#{render()}"',
      '  finish()',
      'end',
      'def later; keep(); end',
    ],
    methods: [['write', 1, 4], ['later', 5, 5]],
    calls: [['render', 2, 12, 'write'], ['finish', 3, 2, 'write'], ['keep', 5, 11, 'later']],
  },
  {
    name: 'a clean Unicode tree with a matching constant line',
    lines: [
      'def write(out)',
      '  out <<"A雪#{render()}"',
      'A雪#{render()}',
      '  finish()',
      'end',
    ],
    methods: [['write', 1, 5]],
    calls: [['render', 2, 13, 'write'], ['finish', 4, 2, 'write']],
  },
  {
    name: 'a bare command with a real heredoc',
    lines: [
      'def real; start(); end',
      'puts <<"ABC"',
      'def fake; ignored(); end',
      'ABC',
      'def later; finish(); end',
    ],
    methods: [['real', 1, 1], ['later', 5, 5]],
    calls: [['start', 1, 10, 'real'], ['finish', 5, 11, 'later']],
  },
  {
    name: 'an outer local invisible inside a method',
    lines: [
      'out = +""',
      'def write',
      '  out <<"ABC"',
      'def fake; ignored(); end',
      'ABC',
      '  finish()',
      'end',
    ],
    methods: [['write', 2, 7]],
    calls: [['out', 3, 2, 'write'], ['finish', 6, 2, 'write']],
  },
  {
    name: 'a command before the first local assignment',
    lines: [
      'def write',
      "  out <<'ABC'",
      'def fake; ignored(); end',
      'ABC',
      '  out = +""',
      '  finish()',
      'end',
    ],
    methods: [['write', 1, 7]],
    calls: [['out', 2, 2, 'write'], ['finish', 6, 2, 'write']],
  },
  {
    name: 'two appends hiding different definitions',
    lines: [
      'out = +""',
      'out <<"FIRST"',
      'def middle; keep(); end',
      "out\t<<'SECOND'",
      'def later; finish(); end',
    ],
    methods: [['middle', 3, 3], ['later', 5, 5]],
    calls: [['keep', 3, 12, 'middle'], ['finish', 5, 11, 'later']],
  },
  {
    name: 'a recovered heredoc whose closing line looks like another append',
    lines: [
      'def build',
      '  out = +""',
      '  out <<"ABC"',
      '  consume <<\'out <<"DECOY"\'',
      'ABC',
      '  out = +""',
      'def fake; ignored(); end',
      'out <<"DECOY"',
      'DECOY',
      '  finish()',
      'end',
      'def later; keep(); end',
    ],
    methods: [['build', 1, 11], ['later', 12, 12]],
    calls: [['consume', 4, 2, 'build'], ['finish', 10, 2, 'build'], ['keep', 12, 11, 'later']],
  },
  {
    name: 'a local confined to an earlier block',
    lines: [
      'def write',
      '  iterate do',
      '    out = +""',
      '  end',
      '  out <<"ABC"',
      'def fake; ignored(); end',
      'ABC',
      '  finish()',
      'end',
    ],
    methods: [['write', 1, 9]],
    calls: [['iterate', 2, 2, 'write'], ['out', 5, 2, 'write'], ['finish', 8, 2, 'write']],
  },
  {
    name: 'a newly ambiguous command after a verified repair',
    lines: [
      'box = +""',
      'box <<"C"',
      'cmd <<"R"',
      'R',
      'box <<"B"',
      'cmd <<"C"',
      'B',
      'def decoy; hidden(); end',
      'C',
      'def after',
      '  keep()',
      'end',
    ],
    methods: [['after', 10, 12]],
    calls: [['keep', 11, 2, 'after']],
  },
  {
    name: 'more ambiguous appends than the retry limit',
    lines: [
      'box = +""',
      'box <<"C"',
      'box <<"A"',
      'box <<"B"',
      'box <<"D"',
      'box <<"E"',
      'cmd <<"C"',
      'E',
      'def decoy; hidden(); end',
      'C',
      'def after',
      '  keep()',
      'end',
    ],
    methods: [['after', 11, 13]],
    calls: [['keep', 12, 2, 'after']],
  },
  {
    name: 'a nested quote the next retry cannot prove',
    lines: [
      'box = +""',
      'box <<"A"',
      'box <<"#{paint("blue")}"',
      'A',
      'def after',
      '  keep()',
      'end',
    ],
    methods: [['after', 5, 7]],
    calls: [['keep', 6, 2, 'after']],
  },
  {
    name: 'a cancelled second retry',
    cancelSecondRetry: true,
    lines: [
      'box = +""',
      'box <<"C"',
      'box <<"B"',
      'cmd <<"C"',
      'B',
      'def decoy; hidden(); end',
      'C',
      'def after',
      '  keep()',
      'end',
    ],
    methods: [['after', 8, 10]],
    calls: [['keep', 9, 2, 'after']],
  },
  {
    name: 'continued line with a preserved method',
    lines: [
      'buf = []',
      'buf <<"OUT"',
      'buf \\',
      ' <<"MID"',
      'OUT',
      'def preserved; found(); end',
      'MID',
      'def tail; sentinel(); end',
    ],
    methods: [['preserved', 6, 6], ['tail', 8, 8]],
    calls: [['found', 6, 15, 'preserved'], ['sentinel', 8, 10, 'tail']],
  },
  {
    name: 'continued line with a hidden heredoc body',
    lines: [
      'buf = []',
      'buf <<"OUT"',
      'buf \\',
      ' <<"MID"',
      'publish <<"OUT"',
      'MID',
      'def ghost; hidden(); end',
      'OUT',
      'def preserved; found(); end',
      'def tail; sentinel(); end',
    ],
    methods: [['preserved', 9, 9], ['tail', 10, 10]],
    calls: [['found', 9, 15, 'preserved'], ['sentinel', 10, 10, 'tail']],
  },
];

for (const receiver of ['@buf', '__FILE__', '__LINE__', '__ENCODING__']) {
  CASES.push(
    {
      name: `${receiver} with a preserved method`,
      lines: [
        'buf = []',
        'buf <<"OUT"',
        `${receiver} <<"MID"`,
        'OUT',
        'def preserved; found(); end',
        'MID',
        'def tail; sentinel(); end',
      ],
      methods: [['preserved', 5, 5], ['tail', 7, 7]],
      calls: [['found', 5, 15, 'preserved'], ['sentinel', 7, 10, 'tail']],
    },
    {
      name: `${receiver} with a hidden heredoc body`,
      lines: [
        'buf = []',
        'buf <<"OUT"',
        `${receiver} <<"MID"`,
        'publish <<"OUT"',
        'MID',
        'def ghost; hidden(); end',
        'OUT',
        'def preserved; found(); end',
        'def tail; sentinel(); end',
      ],
      methods: [['preserved', 8, 8], ['tail', 9, 9]],
      calls: [['found', 8, 15, 'preserved'], ['sentinel', 9, 10, 'tail']],
    },
  );
}

for (const marker of ['__END__ = 0', '__END__()', '__END__ # comment', '__END__ ', '  __END__', '\t__END__ <<"MID"\nMID']) {
  const lines = ['buf = []', 'buf <<"OUT"', ...marker.split('\n'), 'OUT', 'def kept; keep(); end'];
  CASES.push({
    name: `code mistaken for a data marker: ${JSON.stringify(marker)}`,
    lines,
    methods: [['kept', lines.length, lines.length]],
    calls: [['keep', lines.length, 10, 'kept']],
  });
}

for (const [opener, closer] of [
  ['puts <<""', ''],
  ["self.puts <<''", ''],
  ['warn <<~``', ''],
  ['STDERR.write <<-"" # body', ''],
  ['puts <<雪', '雪'],
  ['self.puts <<-雪', '  雪'],
  ['puts <<~🚧', '  🚧'],
  ['puts <<🚧', '🚧'],
  ['puts <<-A🚧', 'A🚧'],
] as const) {
  CASES.push({
    name: `a hidden heredoc with ${opener}`,
    lines: ['buf = []', 'buf <<"OUT"', opener, 'def ghost; hidden(); end', closer, 'OUT', 'def kept; keep(); end'],
    methods: [['kept', 7, 7]],
    calls: [['keep', 7, 10, 'kept']],
  });
}

CASES.push({
  name: 'a local division mistaken for a regexp across a preserved method',
  lines: [
    'buf = []',
    'buf <<"OUT"',
    'count = 8',
    'count /2',
    'OUT',
    'def survivor; alive(); end',
    '10/ +1',
    'def kept; keep(); end',
  ],
  methods: [['survivor', 6, 6], ['kept', 8, 8]],
  calls: [['alive', 6, 14, 'survivor'], ['keep', 8, 10, 'kept']],
});

for (const [name, body] of [
  ['a local division mistaken for a regexp across a heredoc opener', [
    'count = 8', 'count /2', 'puts <<"H"', '10/ +1', 'def ghost; hidden(); end', 'H',
  ]],
  ['a division and heredoc opener on the same line', [
    'count = 8', 'count /2; puts <<"H"; 10/ +1', 'def ghost; hidden(); end', 'H',
  ]],
  ['a modulo and heredoc opener mistaken for a percent literal', [
    'count = 8', 'count %q[puts <<"H", 1]', 'def ghost; hidden(); end', 'H',
  ]],
  ['a heredoc with unusual word separation', [
    'puts\f <<"H"', 'def ghost; hidden(); end', 'H',
  ]],
  ['a heredoc with a terminator too long for the scanner', [
    'puts <<"' + 'x'.repeat(1100) + '"', 'def ghost; hidden(); end', 'x'.repeat(1100),
  ]],
] as const) {
  const lines = ['buf = []', 'buf <<"OUT"', ...body, 'OUT', 'def kept; keep(); end'];
  CASES.push({
    name,
    lines,
    methods: [['kept', lines.length, lines.length]],
    calls: [['keep', lines.length, 10, 'kept']],
  });
}

CASES.push({
  name: 'a repaired append before a quoted Unicode heredoc and a real data marker',
  lines: [
    'buf = []',
    'buf <<"OUT"',
    'def kept; keep(); end',
    'puts <<"雪"',
    'def ghost; hidden(); end',
    '雪',
    'OUT',
    '__END__',
    'def data; ignored(); end',
  ],
  methods: [['kept', 3, 3]],
  calls: [['keep', 3, 10, 'kept']],
});

for (const [name, body] of [
  ['receiver modulo mistaken for a noninterpolated percent literal', [
    'q=8', 'self.q%q[puts <<"H", 1]', 'def ghost; phantom(); end', 'H',
  ]],
  ['receiver modulo mistaken for an interpolated percent literal', [
    'q=8', 'self.q%Q[puts <<"H", 1]', 'def ghost; phantom(); end', 'H',
  ]],
  ['receiver modulo on a local value', [
    'x=[]', 'q=8', 'x.size%q[puts <<"H", 1]', 'def ghost; phantom(); end', 'H',
  ]],
  ['receiver division mistaken for a regexp', [
    'self.count/2; puts <<"H"; 10/ +1', 'def ghost; phantom(); end', 'H',
  ]],
] as const) {
  // Ruby parses a heredoc inside the operator expression. Keep the first
  // parse's tail when the retry cannot distinguish its body from real code.
  const lines = ['box=[]', 'box <<"OUT"', ...body, 'def live; work(); end', 'OUT', 'def tail; finish(); end'];
  CASES.push({
    name,
    lines,
    methods: [['tail', lines.length, lines.length]],
    calls: [['finish', lines.length, 10, 'tail']],
  });
}

CASES.push({
  name: 'a separated percent literal on an explicit receiver',
  lines: [
    'box=[]',
    'box <<"OUT"',
    'q=8',
    'self.q %q[puts <<"H", 1]',
    'def visible; work(); end',
    'H',
    'OUT',
    'def tail; finish(); end',
  ],
  methods: [['visible', 5, 5], ['tail', 8, 8]],
  calls: [['work', 5, 13, 'visible'], ['finish', 8, 10, 'tail']],
});

for (const [name, body] of [
  ['parenthesized percent and regexp arguments', ['self.log(%q[message], /pattern/)']],
  ['a genuine heredoc on an explicit receiver', ['self.puts <<"H"', 'def ghost; phantom(); end', 'H']],
] as const) {
  const lines = ['box=[]', 'box <<"OUT"', ...body, 'def live; work(); end', 'OUT', 'def tail; finish(); end'];
  CASES.push({
    name,
    lines,
    methods: [['live', lines.length - 2, lines.length - 2], ['tail', lines.length, lines.length]],
    calls: [['work', lines.length - 2, 10, 'live'], ['finish', lines.length, 10, 'tail']],
  });
}

for (const literal of ['q', 'Q']) {
  for (const gap of ['', ' ']) {
    // Ruby treats the adjacent percent as modulo. A separating space makes
    // it a percent literal, and the following definition is then real code.
    CASES.push({
      name: gap ? `yield with a separated %${literal} literal` : `yield modulo mistaken for a %${literal} literal`,
      lines: [
        'def build',
        '  box=[]',
        '  box <<"OUT"',
        '  q=8',
        `  yield${gap}%${literal}[puts <<"H", 1]`,
        'def ghost; phantom(); end',
        'H',
        'def live; work(); end',
        'OUT',
        'end',
        'def tail; finish(); end',
      ],
      methods: gap
        ? [['build', 1, 10], ['ghost', 6, 6], ['live', 8, 8], ['tail', 11, 11]]
        : [['build', 1, 10], ['tail', 11, 11]],
      calls: gap
        ? [['phantom', 6, 11, 'ghost'], ['work', 8, 10, 'live'], ['finish', 11, 10, 'tail']]
        : [['box', 3, 2, 'build'], ['finish', 11, 10, 'tail']],
    });
  }
}

for (const lookalike of ['=endnote', '  =end', 'suffix=end']) {
  CASES.push({
    name: `documentation containing ${JSON.stringify(lookalike)} before the real terminator`,
    lines: [
      'bag=[]', 'bag <<"OUT"', '=begin', lookalike, 'def ghost; hidden(); end',
      '=begin', '=end', 'OUT', 'def keep; alive(); end',
    ],
    methods: [['keep', 9, 9]],
    calls: [['alive', 9, 10, 'keep']],
  });
}

for (const start of [
  'x=begin', 'x = begin; y = 1', 'x = if true', 'x = 2.times do',
  'x = proc do', 'x = Class.new do', 'x = Module.new do',
]) {
  CASES.push({
    name: `a preserved definition inside ${start}`,
    lines: [
      'bag=[]', 'bag <<"OUT"', start, 'OUT', 'def preserved; alive(); end', 'end',
      'def keep; success(); end',
    ],
    methods: [['preserved', 5, 5], ['keep', 7, 7]],
    calls: [['alive', 5, 15, 'preserved'], ['success', 7, 10, 'keep']],
  });
}

CASES.push({
  name: 'a definition after a completed assignment and a line comment',
  lines: [
    'bag=[]', 'bag <<"OUT"', 'x = begin', '  1', 'end', '# =end',
    'def live; work(); end', 'OUT', 'def tail; finish(); end',
  ],
  methods: [['live', 7, 7], ['tail', 9, 9]],
  calls: [['work', 7, 10, 'live'], ['finish', 9, 10, 'tail']],
});

for (const left of ['yield', 'self.q']) {
  for (const whitespace of ['\f', '\v', '']) {
    // With Ruby whitespace after the slash this is division and puts opens
    // a heredoc. Otherwise puts is inside a regexp and ghost is a real method.
    CASES.push({
      name: `${left} with ${JSON.stringify(whitespace)} after the slash`,
      lines: [
        'def build', 'bag=[]', 'bag <<"OUT"', `${left} /${whitespace}2; puts <<"H"; 10/ +1`,
        'def ghost; hidden(); end', 'H', 'def live; work(); end', 'OUT', 'end',
        'def tail; finish(); end',
      ],
      methods: whitespace
        ? [['build', 1, 9], ['tail', 10, 10]]
        : [['build', 1, 9], ['ghost', 5, 5], ['live', 7, 7], ['tail', 10, 10]],
      calls: whitespace
        ? [['bag', 3, 0, 'build'], ['finish', 10, 10, 'tail']]
        : [
          ...(left === 'yield' ? [] : [['q', 4, 0, 'build'] as Call]),
          ['hidden', 5, 11, 'ghost'], ['work', 7, 10, 'live'], ['finish', 10, 10, 'tail'],
        ],
    });
  }
}

// The original parser resumes at TEXT. The retry must not bury the
// following definition in a subtree the extractor doesn't visit.
for (const [open, close] of [
  ['include Module.new {', '}'],
  ['prepend(Module.new do', 'end)'],
  ['extend Module.new {', '}'],
  ['def render(x = begin', 'end); ok(); end'],
  ['def self.render(x: begin', 'end); ok(); end'],
  ['class Plugin < begin', 'Object; end; ok(); end'],
]) {
  CASES.push({
    name: `a preserved definition inside ${open}`,
    lines: [
      'body = []', 'body <<"TEXT"', open, 'TEXT', 'def retained; save(); end',
      close, 'def last; finish(); end',
    ],
    methods: [['retained', 5, 5], ['last', 7, 7]],
    calls: [['save', 5, 14, 'retained'], ['finish', 7, 10, 'last']],
  });
}

for (const [line, kind, name, refKind] of [
  ['require "json"', 'import', 'json', 'imports'],
  ['Kernel.require "path"', 'import', 'path', 'imports'],
  ['require_relative "helper"', 'import', 'helper', 'imports'],
  ['VALUE = 42', 'variable', 'VALUE', ''],
  ['inside = true', 'variable', 'inside', ''],
  ['include Backend', '', 'Backend', 'implements'],
  ['prepend Backend', '', 'Backend', 'implements'],
  ['extend Backend', '', 'Backend', 'implements'],
] as const) {
  CASES.push({
    name: `a preserved ${line} in an assignment value`,
    lines: [
      'body = []', 'body <<"TEXT"', 'result = begin', 'TEXT', line,
      'end', 'def last; finish(); end',
    ],
    methods: [['last', 7, 7]],
    calls: [['finish', 7, 10, 'last']],
    sites: {
      nodes: kind ? [['variable', 'body', 1], [kind, name, 5]] : [['variable', 'body', 1]],
      refs: name === 'helper'
        ? [['imports', 'helper', 5, 0], ['imports', 'lib/helper.rb', 5, 0]]
        : refKind ? [[refKind, name, 5, 0]] : [],
    },
  });
}

CASES.push({
  name: 'a singleton definition moved into a method body',
  lines: [
    'body = []', 'body <<"TEXT"', 'def render', 'TEXT', 'def self.retained; save(); end',
    'end', 'def last; finish(); end',
  ],
  methods: [['retained', 5, 5], ['last', 7, 7]],
  calls: [['save', 5, 19, 'retained'], ['finish', 7, 10, 'last']],
}, {
  name: 'an import moved into a method body',
  lines: [
    'body = []', 'body <<"TEXT"', 'def render', 'TEXT', 'require "json"',
    'end', 'def last; finish(); end',
  ],
  methods: [['last', 7, 7]],
  calls: [['finish', 7, 10, 'last']],
  sites: { nodes: [['variable', 'body', 1], ['import', 'json', 5]], refs: [['imports', 'json', 5, 0]] },
}, {
  name: 'a local assignment moved into a class body',
  lines: [
    'body = []', 'body <<"TEXT"', 'class Plugin', 'TEXT', 'inside = true',
    'end', 'def last; finish(); end',
  ],
  methods: [['last', 7, 7]],
  calls: [['finish', 7, 10, 'last']],
  sites: { nodes: [['variable', 'body', 1], ['variable', 'inside', 5]], refs: [] },
});

for (const open of ['register Module.new {', 'self.include Module.new {']) {
  CASES.push({
    name: `a visited block under ${open}`,
    lines: [
      'body = []', 'body <<"TEXT"', 'def live; work(); end', open, 'TEXT',
      'def retained; save(); end', '}', 'def last; finish(); end',
    ],
    methods: [['live', 3, 3], ['retained', 6, 6], ['last', 8, 8]],
    calls: [['work', 3, 10, 'live'], ['save', 6, 14, 'retained'], ['finish', 8, 10, 'last']],
  });
}

CASES.push({
  name: 'a default parameter and mixin without hidden declarations',
  lines: [
    'body = []', 'body <<"TEXT"', 'def render(x = begin', 'TEXT', '42',
    'end); ok(); end', 'include Module.new { 42 }', 'def last; finish(); end',
  ],
  methods: [['render', 3, 6], ['last', 8, 8]],
  calls: [['ok', 6, 6, 'render'], ['finish', 8, 10, 'last']],
}, {
  name: 'an unrelated assignment value that was already skipped',
  lines: [
    'body = []', 'body <<"TEXT"', 'def live; work(); end', 'TEXT',
    'result = begin', 'require "json"', 'inside = true', 'end', 'def last; finish(); end',
  ],
  methods: [['live', 3, 3], ['last', 9, 9]],
  calls: [['work', 3, 10, 'live'], ['finish', 9, 10, 'last']],
  sites: { nodes: [['variable', 'body', 1], ['variable', 'result', 5]], refs: [] },
}, {
  name: 'a method that still visits calls inside a local assignment',
  lines: [
    'def render(body)', '  body <<"TEXT"', '  work()', 'TEXT',
    '  result = begin', '    inside = save()', '  end', 'end',
  ],
  methods: [['render', 1, 8]],
  calls: [['work', 3, 2, 'render'], ['save', 6, 13, 'render']],
  sites: { nodes: [], refs: [] },
}, {
  name: 'definitions, imports and mixins inside a genuine recovered heredoc',
  lines: [
    'body = []', 'body <<"TEXT"', 'def live; work(); end', 'puts <<"H"', 'TEXT',
    'def fake; save(); end', 'require "json"', 'include Backend', 'inside = true',
    'H', 'def last; finish(); end',
  ],
  methods: [['live', 3, 3], ['last', 11, 11]],
  calls: [['work', 3, 10, 'live'], ['finish', 11, 10, 'last']],
  sites: { nodes: [['variable', 'body', 1]], refs: [] },
});

// Recovering nest would move a call out of the body of work and into a
// default value that the method walker skips. Keep the first tree intact.
for (const [statement, name] of [
  ['transmit()', 'transmit'],
  ['transmit 2', 'transmit'],
  ['self.transmit', 'transmit'],
  ['sendit!', 'sendit!'],
] as const) {
  CASES.push({
    name: `a preserved call to ${statement} inside a nested method default`,
    lines: [
      'def work(buf)', '  buf <<"HEAD"', '  def nest(value = begin', 'HEAD',
      `  ${statement}`, '  end); end', 'end',
    ],
    methods: [['work', 1, 6]],
    calls: [['buf', 2, 2, 'work'], [name, 5, 2, 'work']],
  });
}

CASES.push({
  name: 'two method appends with calls between and after them',
  lines: [
    'def work(buf)', '  buf <<"HEAD"', '  start()', 'HEAD',
    "  buf <<'TAIL'", '  sendit!', 'TAIL', '  finish()', 'end',
  ],
  methods: [['work', 1, 9]],
  calls: [['start', 3, 2, 'work'], ['sendit!', 6, 2, 'work'], ['finish', 8, 2, 'work']],
});

for (const [parameters, defaults] of [
  ['buf', []],
  ['buf = seed(), key: fallback()', [['seed', 2, 17, 'outer'], ['fallback', 2, 30, 'outer']]],
] satisfies [string, Call[]][]) {
  CASES.push({
    name: `a quoted append to a block parameter in |${parameters}|`,
    lines: [
      'def outer', `  feed do |${parameters}|`, '    buf <<"TEXT"',
      '    inside_action()', 'TEXT', '    apply(buf)', '  end', '  outer_action()',
      'end', 'def tail; finish(); end',
    ],
    methods: [['outer', 1, 9], ['tail', 10, 10]],
    calls: [
      ['feed', 2, 2, 'outer'], ...defaults, ['inside_action', 4, 4, 'outer'],
      ['apply', 6, 4, 'outer'], ['outer_action', 8, 2, 'outer'], ['finish', 10, 10, 'tail'],
    ],
  });
}

CASES.push({
  name: 'a quoted append to an optional method parameter',
  lines: [
    'def outer(buf = seed())', '  buf <<"TEXT"', '  inside_action()', 'TEXT',
    '  outer_action()', 'end', 'def tail; finish(); end',
  ],
  methods: [['outer', 1, 6], ['tail', 7, 7]],
  calls: [['inside_action', 3, 2, 'outer'], ['outer_action', 5, 2, 'outer'], ['finish', 7, 10, 'tail']],
}, {
  name: 'a block parameter does not bind the same command outside its block',
  lines: [
    'def outer', '  feed do |buf|', '    apply(buf)', '  end', '  buf <<"TEXT"',
    '  hidden()', 'TEXT', '  outer_action()', 'end', 'def tail; finish(); end',
  ],
  methods: [['outer', 1, 9], ['tail', 10, 10]],
  calls: [
    ['feed', 2, 2, 'outer'], ['apply', 3, 4, 'outer'], ['buf', 5, 2, 'outer'],
    ['outer_action', 8, 2, 'outer'], ['finish', 10, 10, 'tail'],
  ],
}, {
  name: 'a block default value does not bind a same-name heredoc command',
  lines: [
    'def outer', '  feed do |value = buf()|', '    buf <<"TEXT"', '    hidden()',
    'TEXT', '    apply(value)', '  end', '  outer_action()', 'end', 'def tail; finish(); end',
  ],
  methods: [['outer', 1, 9], ['tail', 10, 10]],
  calls: [
    ['feed', 2, 2, 'outer'], ['buf', 2, 19, 'outer'], ['buf', 3, 4, 'outer'],
    ['apply', 6, 4, 'outer'], ['outer_action', 8, 2, 'outer'], ['finish', 10, 10, 'tail'],
  ],
}, {
  name: 'an explicit receiver keeps a real heredoc beside a same-name block parameter',
  lines: [
    'def outer', '  feed do |buf|', '    self.buf <<"TEXT"', '    hidden()',
    'TEXT', '    apply(buf)', '  end', '  outer_action()', 'end', 'def tail; finish(); end',
  ],
  methods: [['outer', 1, 9], ['tail', 10, 10]],
  calls: [
    ['feed', 2, 2, 'outer'], ['buf', 3, 4, 'outer'], ['apply', 6, 4, 'outer'],
    ['outer_action', 8, 2, 'outer'], ['finish', 10, 10, 'tail'],
  ],
});

// The first tree sees transmit as a statement in process. Moving the
// statement into a brace block or group would make the body walk skip it.
for (const [open, close] of [
  ['[1].each {', '}'],
  ['result = -> {', '}'],
  ['(', ')'],
] as const) {
  CASES.push({
    name: `a preserved bare call inside ${open}`,
    lines: [
      'def process(pack)', '  pack <<"POINT"', `  ${open}`, 'POINT',
      '    transmit', `  ${close}`, '  commit()', 'end',
    ],
    methods: [['process', 1, 8]],
    calls: [['pack', 2, 2, 'process'], ['transmit', 5, 4, 'process']],
  });
}

for (const [open, close, statement, method] of [
  ['[1].each do', '  end', 'transmit', '[1].each'],
  ['[1].each {', '  }', 'transmit()', '[1].each'],
  ['[1].each { |transmit|', '  }', 'transmit', '[1].each'],
  ['[1].each { |(transmit, other)|', '  }', 'transmit', '[1].each'],
  ['result = ->(transmit) {', '  }', 'transmit', ''],
  ['self.write <<NOTE', 'NOTE', 'transmit', 'write'],
  ['self.write <<NOTE', 'NOTE', 'self.transmit', 'write'],
] as const) {
  CASES.push({
    name: `a repaired append before ${open} containing ${statement}`,
    lines: [
      'def process(pack)', '  pack <<"POINT"', `  ${open}`, 'POINT',
      `    ${statement}`, close, '  commit()', 'end',
    ],
    methods: [['process', 1, 8]],
    calls: [
      ...(method ? [[method, 3, 2, 'process'] as Call] : []),
      ...(statement === 'transmit()' || open === '[1].each do' ? [['transmit', 5, 4, 'process'] as Call] : []),
      ['commit', 7, 2, 'process'],
    ],
  });
}

for (const prior of ['transmit = 42', '[1].each { |transmit| nil }']) {
  CASES.push({
    name: `a bare identifier after ${prior}`,
    lines: [
      'def process(pack)', `  ${prior}`, '  pack <<"POINT"', '  [1].each {', 'POINT',
      '    transmit', '  }', '  commit()', 'end',
    ],
    methods: [['process', 1, 9]],
    calls: prior === 'transmit = 42'
      ? [['[1].each', 4, 2, 'process'], ['commit', 8, 2, 'process']]
      : [['[1].each', 2, 2, 'process'], ['pack', 3, 2, 'process'], ['transmit', 6, 4, 'process']],
  });
}

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  resetKernelForTests();
});

function stableGraph({ nodes, edges, unresolvedReferences, errors }: ExtractionResult) {
  return {
    nodes: nodes.map(({ updatedAt: _updatedAt, ...node }) => node),
    edges,
    unresolvedReferences,
    errors,
  };
}

describe.each([
  { name: 'LF', eol: '\n' },
  { name: 'CRLF', eol: '\r\n' },
])('Ruby quoted append ($name)', ({ eol }) => {
  it('skips the repair walk for a lone command with no earlier mention', () => {
    const mayHaveRubyQuotedAppend = (source: string) => {
      const tree = parseBudget.parseWithinBudget(getParser('ruby')!, source, 5_000);
      if (!tree) throw new Error('Ruby parse timed out');
      try {
        return ruby.mayHaveRubyQuotedAppend(source, tree);
      } finally {
        tree.delete();
      }
    };
    const prefix = ('touch()' + eol).repeat(4000);
    const command = '  reader <<"Q"' + eol + 'no-op' + eol + 'Q' + eol;
    expect(mayHaveRubyQuotedAppend(prefix + command)).toBe(false);
    expect(mayHaveRubyQuotedAppend('reader = []' + eol + prefix + command)).toBe(true);
    expect(mayHaveRubyQuotedAppend(prefix + command + 'bag = []' + eol + 'bag <<"X"')).toBe(true);
  });

  it.each([
    { name: 'no earlier mention', prefix: ['touch()'] },
    { name: 'a comment', prefix: ['def setup; touch(); end', '# reader'] },
    { name: 'a string', prefix: ['message = "reader"'] },
    { name: 'an unrelated identifier', prefix: ['reader_state = []'] },
    { name: 'earlier mentions in different contexts', prefix: ['message = "the reader ☃️"', '# the reader', 'reader_state = []'] },
  ])('skips the repair walk when a lone command has $name', ({ prefix }) => {
    vi.stubEnv('CODEGRAPH_KERNEL', '0');
    const walk = vi.spyOn(ruby, 'findRubyQuotedAppend');
    const source = [...prefix, '  reader <<"Q"', 'def hidden; ignored(); end', 'Q', 'def kept; keep(); end', ''].join(eol);
    const result = extractFromSource(FILE, source, 'ruby');
    expect(result.errors).toEqual([]);
    expect(result.nodes.some((node) => node.name === 'kept')).toBe(true);
    expect(result.nodes.some((node) => node.name === 'hidden')).toBe(false);
    expect(walk.mock.calls).toHaveLength(0);
  });

  it.each([
    { name: 'an earlier direct assignment', lines: ['# reader', 'reader = []', 'reader <<"Q"', 'Q'] },
    { name: 'a method parameter', lines: ['def write(reader)', '  reader <<"Q"', 'Q', 'end'] },
    { name: 'another append candidate', lines: ['reader <<"Q"', 'Q', 'bag = []', 'bag <<"X"', 'X'] },
    { name: 'more mentions than can be ruled out cheaply', lines: ['# reader reader reader reader reader', 'reader <<"Q"', 'Q'] },
  ])('keeps the repair walk for $name', ({ lines }) => {
    vi.stubEnv('CODEGRAPH_KERNEL', '0');
    const walk = vi.spyOn(ruby, 'findRubyQuotedAppend');
    const result = extractFromSource(FILE, [...lines, 'def kept; keep(); end', ''].join(eol), 'ruby');
    expect(result.errors).toEqual([]);
    expect(result.nodes.some((node) => node.name === 'kept')).toBe(true);
    expect(walk).toHaveBeenCalled();
  });

  it.each(CASES)('$name', ({ lines, methods, calls, sites, mayDefer, cancelSecondRetry }) => {
    const source = [...lines, ''].join(eol);
    vi.stubEnv('CODEGRAPH_KERNEL', '0');
    if (cancelSecondRetry) {
      const parse = parseBudget.parseBeforeDeadline;
      vi.spyOn(parseBudget, 'parseBeforeDeadline')
        .mockImplementationOnce(parse)
        .mockImplementationOnce(parse)
        .mockReturnValueOnce(null);
    }
    const result = extractFromSource(FILE, source, 'ruby');
    expect.soft(result.errors).toEqual([]);
    const methodNodes = result.nodes.filter((node) => node.kind === 'function' || node.kind === 'method');
    expect.soft(methodNodes.map(({ name, startLine, endLine }) => [name, startLine, endLine]))
      .toEqual(methods);
    const methodNames = new Map(methodNodes.map((method) => [method.id, method.name]));
    expect(result.unresolvedReferences
      .filter((ref) => ref.referenceKind === 'calls')
      .map((ref) => [ref.referenceName, ref.line, ref.column, methodNames.get(ref.fromNodeId)]))
      .toEqual(calls);

    if (sites) {
      expect.soft(result.nodes.filter((n) => n.kind === 'variable' || n.kind === 'import')
        .map((n) => [n.kind, n.name, n.startLine])).toEqual(sites.nodes);
      expect.soft(result.unresolvedReferences.filter((r) => r.referenceKind === 'imports' || r.referenceKind === 'implements')
        .map((r) => [r.referenceKind, r.referenceName, r.line, r.column])).toEqual(sites.refs);
    }

    if (testNative && !cancelSecondRetry) {
      vi.stubEnv('CODEGRAPH_KERNEL', undefined);
      vi.stubEnv('CODEGRAPH_KERNEL_LANGS', 'ruby');
      const native = tryKernelExtract(FILE, source, 'ruby');
      if (native === null && mayDefer) return;
      expect(native && stableGraph(native)).toEqual(stableGraph(result));
    }
  });
});
