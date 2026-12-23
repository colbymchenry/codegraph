/**
 * A reserved word as a JSX name parses (#3498):
 *
 *   <div class="title">            Preact, Solid, Qwik, Vue's JSX
 *   <label for="name">
 *   <NotFound default />           preact-router
 *   <this.props.component />       a React class component
 *
 * tree-sitter-javascript 0.25 reserves the language's keywords everywhere but
 * in a property's position, and a JSX name is not one to it. Each of those
 * was an error: in a Vue `<script>` the file was reported as one that could
 * not be parsed, and in a `.jsx` or `.js` file nothing was reported while the
 * statement around the element was lost, with the component it declared and
 * the calls it made. The native kernel saw the same error and handed every
 * such file to the wasm parser. The TSX grammar is an older one and reads
 * them all, so `.tsx` never had the fault.
 *
 * The JavaScript extractor's preParse now gives each such word a stand-in of
 * the same length, so both engines parse an ordinary name at the same
 * offsets, and everything the graph stores is read from the file as written.
 */
import { describe, it, expect, beforeAll, beforeEach, afterEach, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { extractFromSource } from '../src/extraction';
import { getParser, initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { getKernel, tryKernelExtract, tryKernelExtractRaw, takeDeferredPreParse, resetKernelForTests } from '../src/extraction/kernel';
import type { KernelModule } from '../src/extraction/kernel/loader';
import { JSX_RESERVED_WORDS, renameReservedJsxNames } from '../src/extraction/languages/jsx-reserved-names';
import type { ExtractionResult, Language, Node } from '../src/types';

const KERNEL_PATH = path.join(
  __dirname,
  '..',
  'codegraph-kernel',
  'prebuilds',
  `${process.platform}-${process.arch}`,
  'codegraph-kernel.node'
);
const kernelAvailable = fs.existsSync(KERNEL_PATH) || process.env.CODEGRAPH_KERNEL_EXPECT === '1';

describe('renameReservedJsxNames', () => {
  it('gives a reserved word in a JSX name a stand-in of its length', () => {
    const cases: Array<[string, string]> = [
      // The report's.
      ['const el = <div class="title">{this.label}</div>;', 'const el = <div $___$="title">{this.label}</div>;'],
      ['const el = <label for="name" />;', 'const el = <label $_$="name" />;'],
      ['const el = <Cell in={x} do="y" />;', 'const el = <Cell _$={x} _$="y" />;'],
      // A name with no value, last, first, and before a spread.
      ['const el = <NotFound default />;', 'const el = <NotFound $_____$ />;'],
      ['const el = <Home default path="/" />;', 'const el = <Home $_____$ path="/" />;'],
      ['const el = <Tab new {...rest}>x</Tab>;', 'const el = <Tab $_$ {...rest}>x</Tab>;'],
      // No space after the value before it, and one attribute a line.
      ['const el = <div a="1"class="x" />;', 'const el = <div a="1"$___$="x" />;'],
      [
        'const el = (\n  <label\n    for="name"\r\n    class={styles.label}\n  >\n    {text}\n  </label>\n);',
        'const el = (\n  <label\n    $_$="name"\r\n    $___$={styles.label}\n  >\n    {text}\n  </label>\n);',
      ],
      // Elements inside an expression inside an element, and one as an attribute's value.
      [
        'const el = <ul class="l">{items.map((i) => <li class={i.c} for={i.f}>{i.t}</li>)}</ul>;',
        'const el = <ul $___$="l">{items.map((i) => <li $___$={i.c} $_$={i.f}>{i.t}</li>)}</ul>;',
      ],
      ['const el = <A icon=<b class="x" /> />;', 'const el = <A icon=<b $___$="x" /> />;'],
      // Either side of a namespaced name.
      ['const el = <div attr:class="x" class:on={y} xlink:href="z" />;', 'const el = <div attr:$___$="x" $___$:on={y} xlink:href="z" />;'],
      // A link of an element's name, in the opening tag and the closing one.
      ['const el = <this.props.as size="s" />;', 'const el = <$__$.props.as size="s" />;'],
      ['const el = <this.Wrapper>x</this.Wrapper>;', 'const el = <$__$.Wrapper>x</$__$.Wrapper>;'],
      ['const el = <Icons.default class="i" />;', 'const el = <Icons.$_____$ $___$="i" />;'],
      // A comment between attributes.
      ['const el = <div /* a */ class="x" // b\n for="y" />;', 'const el = <div /* a */ $___$="x" // b\n $_$="y" />;'],
      // Wherever an expression starts.
      ['function f() { return <div class="a" />; }', 'function f() { return <div $___$="a" />; }'],
      ['const f = () => <div class="a" />;', 'const f = () => <div $___$="a" />;'],
      ['const el = ok ? <a class="a" /> : <b class="b" />;', 'const el = ok ? <a $___$="a" /> : <b $___$="b" />;'],
      ['const el = ok && <a class="a" />;', 'const el = ok && <a $___$="a" />;'],
      ['render(<a class="a" />, [<b for="b" />]);', 'render(<a $___$="a" />, [<b $_$="b" />]);'],
      ['const s = `a ${<b class="x" />} c`;', 'const s = `a ${<b $___$="x" />} c`;'],
      ['function* g() { yield <a class="a" />; }', 'function* g() { yield <a $___$="a" />; }'],
      ['export default <div class="a" />;', 'export default <div $___$="a" />;'],
      // After a regular expression, a division and a comparison earlier in the file.
      [
        'const re = /<\\/?[a-z]+ class="/; const half = (a + b) / 2; if (a < b) {}\nconst el = <i class="x" />;',
        'const re = /<\\/?[a-z]+ class="/; const half = (a + b) / 2; if (a < b) {}\nconst el = <i $___$="x" />;',
      ],
      // After a shift, whose second `<` opens nothing.
      ['const mask = 1<<bits, low = n<<=shift; const el = <i class="x" />;', 'const mask = 1<<bits, low = n<<=shift; const el = <i $___$="x" />;'],
      // After strings with escapes in them, one of which runs over a line.
      [
        'const a = "x\\"y\\\\", b = \'it\\\'s\', c = "one \\\n two", d = "three \\\r\n four";\nconst el = <i class="x" />;',
        'const a = "x\\"y\\\\", b = \'it\\\'s\', c = "one \\\n two", d = "three \\\r\n four";\nconst el = <i $___$="x" />;',
      ],
      // After a regular expression and a comment that hold a quote, and a division.
      [
        'const quoted = (s) => /"/.test(s); // don\'t\n/* " */ const half = a / b, q = "/";\nconst el = <i class="x" />;',
        'const quoted = (s) => /"/.test(s); // don\'t\n/* " */ const half = a / b, q = "/";\nconst el = <i $___$="x" />;',
      ],
      // In and after a template with a `$`, an escaped backtick and an element of its own.
      [
        'const t = `cost: $5 \\` ${<b for="y" />} "`;\nconst el = <i class="x" />;',
        'const t = `cost: $5 \\` ${<b $_$="y" />} "`;\nconst el = <i $___$="x" />;',
      ],
      // JSX text is not code: its quotes open no string.
      ['const el = <p class="a">Don\'t "quote" me</p>;\nconst b = <i for="x" />;', 'const el = <p $___$="a">Don\'t "quote" me</p>;\nconst b = <i $_$="x" />;'],
      // A Vue component that renders with JSX.
      [
        'export default {\n  render() {\n    return <div class="title">{this.label}</div>;\n  }\n};',
        'export default {\n  render() {\n    return <div $___$="title">{this.label}</div>;\n  }\n};',
      ],
    ];
    for (const [source, expected] of cases) {
      const renamed = renameReservedJsxNames(source);
      expect(renamed).toBe(expected);
      expect(renamed).toHaveLength(source.length);
      // The same lines: nothing but the letters of a name changed.
      expect(renamed.replace(/[^\r\n]/g, '.')).toBe(source.replace(/[^\r\n]/g, '.'));
    }
  });

  it('renames every reserved word and no other', () => {
    for (const word of JSX_RESERVED_WORDS) {
      const renamed = renameReservedJsxNames(`const el = <div ${word}="x" a />;`);
      expect(renamed, word).not.toContain(` ${word}=`);
      expect(renamed, word).toHaveLength(`const el = <div ${word}="x" a />;`.length);
    }
    for (const word of ['className', 'htmlFor', 'id', 'await', 'yield', 'let', 'static', 'async', 'of', 'get', 'set', 'enum', 'data-for', 'aria-in', 'class-name', 'classes', 'forId', 'isNew']) {
      const source = `const el = <div ${word}="x" />;`;
      expect(renameReservedJsxNames(source), word).toBe(source);
    }
  });

  it('leaves the word alone wherever it is not a JSX name', () => {
    for (const source of [
      // No JSX at all.
      'class Foo { for() { return new Foo(); } }',
      // The word as a keyword, an object key and a member, beside an element.
      'class Foo {}\nconst o = { class: 1, for: 2, default: 3, new: 4 };\no.class = o.for in o;\nconst el = <div id="a" />;',
      // HTML in a string, a template, a comment and a regular expression.
      'const html = \'<div class="x"></div>\' + "<label for=\\"y\\"></label>";',
      'const t = html`<div class="x" for="y">${name}</div>`;',
      '// <div class="x" />\n/* <label for="y" /> */\nconst el = <div id="a" />;',
      'const re = /<div class="x"><\\/div>/g;',
      // JSX text is prose.
      'const el = <p>class = "x", for = y, default</p>;',
      // A comparison is not an element.
      'if (a <b && c > d) { s = "</"; }',
      'for (i = 0; i <n; i++) s += "/>";',
      'while (i++ <n) s += "/>";',
      'var n=1<<a;s+="/>";class b{}',
      'const more = mod.default <limit ? "</" : 1;',
      // JSX with ordinary names.
      'const el = <div className="a" htmlFor="b" data-for="c" aria-in="d">{x}</div>;',
    ]) {
      expect(renameReservedJsxNames(source)).toBe(source);
    }
  });

  it('renames nothing in a file it cannot read to the end', () => {
    for (const source of [
      // An element that is never closed.
      'const el = <div class="x">;',
      // A string and a template that are never closed.
      'const el = <div class="x" />;\nconst s = "oops;\n',
      'const el = <div class="x" />;\nconst s = `oops;\n',
      // Something that is no attribute inside a tag.
      'const el = <div class="x" 5 />;',
      // A brace too many.
      'const el = <div class="x" />; }',
    ]) {
      expect(renameReservedJsxNames(source)).toBe(source);
    }
  });

  it('reads a long file once, and a deep one without overflowing', () => {
    // A script on one line, as a bundler writes it.
    const unit = 'function f(a,b){return a<b?<i class="x" for={b}>{a}</i>:<b default/>}';
    const long = unit.repeat(40_000);
    const started = Date.now();
    const renamed = renameReservedJsxNames(long);
    expect(renamed).toHaveLength(long.length);
    expect(renamed.startsWith('function f(a,b){return a<b?<i $___$="x" $_$={b}>{a}</i>:<b $_____$/>}')).toBe(true);
    expect(renamed.endsWith('<b $_____$/>}')).toBe(true);
    // 2.8 MB: a linear pass takes a few hundredths of a second.
    expect(Date.now() - started).toBeLessThan(5000);
    // Elements nested past any real file: given up on, not a stack overflow.
    const deep = `const el = ${'<a class="x">'.repeat(20_000)}${'</a>'.repeat(20_000)};`;
    expect(renameReservedJsxNames(deep)).toBe(deep);
  });
});

describe('the JavaScript grammar and reserved words as JSX names', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['javascript', 'tsx']);
  });

  // Every word the language reserves or gives a meaning somewhere.
  const WORDS = (
    'abstract accessor arguments as async await boolean break byte case catch char class const continue debugger ' +
    'default delete do double else enum eval export extends false final finally float for from function get goto ' +
    'if implements import in instanceof int interface let long meta native new null of package private protected ' +
    'public return satisfies set short static super switch synchronized target this throw throws transient true ' +
    'try typeof undefined using var void volatile while with yield'
  ).split(' ');

  it('refuses exactly the words the list holds', () => {
    // When this fails after a grammar bump, the list (or the whole renaming) is out of date.
    const parser = getParser('javascript')!;
    const refused = WORDS.filter((word) => parser.parse(`const el = <div ${word}="x" />;`)!.rootNode.hasError);
    expect(refused.sort()).toEqual([...JSX_RESERVED_WORDS].sort());
  });

  it('reads each of them under its stand-in, as an attribute, a namespace and a link of an element name', () => {
    const parser = getParser('javascript')!;
    for (const word of JSX_RESERVED_WORDS) {
      for (const source of [
        `const el = <div ${word}="x" />;`,
        `const el = <div ${word} />;`,
        `const el = <div a:${word}="x" ${word}:b={y} />;`,
        `const el = <Mod.${word} a="1">x</Mod.${word}>;`,
      ]) {
        expect(parser.parse(source)!.rootNode.hasError, source).toBe(true);
        expect(parser.parse(renameReservedJsxNames(source))!.rootNode.hasError, source).toBe(false);
      }
    }
  });
});

/** Files as the report and its neighbours write them. */
const HELPER = "export function helper(label) { return String(label).trim(); }\nexport function onPick(e) { return e; }\n";
// Reserved words only as attribute names inside function bodies: nothing stored holds one.
const IN_BODIES = `import { helper, onPick } from './helper';

export function Title({ label }) {
  const text = helper(label);
  return <div class="title" onClick={onPick}>{text}</div>;
}

export const Fancy = () => <label for="name">{helper('a')}</label>;

export function Other() {
  return <Title label="x" default />;
}
`;
// A reserved word in text the graph stores: a constant's value, and an element's own name.
const IN_STORED_TEXT = `import { helper } from './helper';
import * as Icons from './icons';

export const banner = <div class="banner" for="x">hi</div>;

export class Shell extends Component {
  render() {
    return <this.props.as class="shell"><Icons.default />{helper(this.props.label)}</this.props.as>;
  }
}

export function after() {
  return helper('z');
}
`;

const ENV_KEYS = ['CODEGRAPH_KERNEL', 'CODEGRAPH_KERNEL_LANGS'] as const;

/**
 * Runs `fn` with a binary whose contract lists no hook it applies itself (one
 * built before JavaScript's hook was in the kernel): the route then hands the
 * kernel the hook's output, and a file whose stand-in the kernel would store
 * goes to the wasm extractor.
 */
function withOlderContract<T>(fn: () => T): T {
  const kernel = getKernel() as KernelModule;
  const contractInfo = kernel.contractInfo;
  kernel.contractInfo = () => {
    const info = contractInfo.call(kernel);
    delete info.preParse;
    return info;
  };
  resetKernelForTests();
  try {
    return fn();
  } finally {
    kernel.contractInfo = contractInfo;
    resetKernelForTests();
  }
}

describe('a file with reserved words as JSX names is read by both engines', () => {
  let savedEnv: Record<string, string | undefined> = {};

  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['javascript', 'jsx', 'tsx']);
  });

  beforeEach(() => {
    savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
    resetKernelForTests();
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      if (savedEnv[k] === undefined) delete process.env[k];
      else process.env[k] = savedEnv[k];
    }
    resetKernelForTests();
  });

  const wasm = (file: string, source: string, language: Language): ExtractionResult => {
    process.env.CODEGRAPH_KERNEL = '0';
    return extractFromSource(file, source, language);
  };
  const routed = (file: string, source: string, language: Language): ExtractionResult => {
    delete process.env.CODEGRAPH_KERNEL;
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    return extractFromSource(file, source, language);
  };
  const kernel = (file: string, source: string, language: Language): ExtractionResult | null => {
    delete process.env.CODEGRAPH_KERNEL;
    process.env.CODEGRAPH_KERNEL_LANGS = 'all';
    // Null when the kernel leaves the file to the wasm extractor.
    return tryKernelExtract(file, source, language);
  };
  const canon = (r: ExtractionResult): string[] => [
    ...r.nodes.map(({ updatedAt: _u, ...n }) => JSON.stringify(n, Object.keys(n).sort())).sort(),
    ...r.unresolvedReferences.map((ref) => JSON.stringify(ref, Object.keys(ref).sort())).sort(),
  ];
  const symbols = (r: ExtractionResult): string[] =>
    r.nodes.filter((n) => n.kind !== 'file' && n.kind !== 'import').map((n) => `${n.kind} ${n.name}@${n.startLine}`);

  const FILES: Array<[string, Language]> = [
    ['src/Title.jsx', 'jsx'],
    ['src/title.js', 'javascript'],
  ];

  for (const [file, language] of FILES) {
    it(`${file}: the grammar still refuses the words, and reads their stand-ins`, () => {
      // When the first line fails, the grammar reads them and the renaming can go.
      for (const source of [IN_BODIES, IN_STORED_TEXT]) {
        expect(getParser(language)!.parse(source)!.rootNode.hasError).toBe(true);
        expect(getParser(language)!.parse(renameReservedJsxNames(source))!.rootNode.hasError).toBe(false);
      }
    });

    it(`${file}: keeps the component an element with class= declares and the calls it makes`, () => {
      const result = wasm(file, IN_BODIES, language);
      expect(result.errors).toEqual([]);
      expect(symbols(result)).toEqual(['function Title@3', 'function Fancy@8', 'function Other@10']);
      const from = (name: string) => {
        const id = result.nodes.find((n) => n.name === name)!.id;
        return result.unresolvedReferences.filter((r) => r.fromNodeId === id).map((r) => `${r.referenceKind} ${r.referenceName}`);
      };
      expect(from('Title')).toEqual(expect.arrayContaining(['calls helper', 'function_ref onPick']));
      // The arrow component whose whole body is the element was lost with it.
      expect(from('Fancy')).toContain('calls helper');
    });

    it(`${file}: records what the same file records with ordinary names`, () => {
      // Names of the same length, so every position is the same too.
      const plain = IN_BODIES.replace('class="title"', 'klass="title"').replace('for="name"', 'fur="name"').replace('default />', 'defaulx />');
      expect(plain).toHaveLength(IN_BODIES.length);
      expect(getParser(language)!.parse(plain)!.rootNode.hasError).toBe(false);
      expect(canon(wasm(file, IN_BODIES, language))).toEqual(canon(wasm(file, plain, language)));
    });

    it(`${file}: stores the file's own words, never a stand-in`, () => {
      for (const extract of [wasm, routed]) {
        for (const source of [IN_BODIES, IN_STORED_TEXT]) {
          const result = extract(file, source, language);
          expect(result.errors).toEqual([]);
          expect(JSON.stringify([result.nodes, result.unresolvedReferences, result.edges])).not.toContain('_$');
        }
        const stored = extract(file, IN_STORED_TEXT, language);
        expect(symbols(stored)).toEqual(['constant banner@4', 'class Shell@6', 'method render@7', 'function after@12']);
        expect(stored.nodes.find((n) => n.name === 'banner')!.signature).toBe('= <div class="banner" for="x">hi</div>');
        // An element named through `this` or a module's default is read as the TSX grammar reads it.
        const references = (r: ExtractionResult) => r.unresolvedReferences.map((ref) => `${ref.referenceKind} ${ref.referenceName}@${ref.line}:${ref.column}`);
        expect(references(stored)).toEqual(references(wasm(file.replace(/\.jsx?$/, '.tsx'), IN_STORED_TEXT, 'tsx')));
        expect(references(stored)).toEqual(expect.arrayContaining(['extends Component@6:27', 'calls helper@8:58', 'calls helper@13:9']));
      }
    });

    it.runIf(kernelAvailable)(`${file}: the kernel reads the file itself when nothing it stores holds a renamed word`, () => {
      expect(kernel(file, IN_BODIES, language), 'the kernel left the file to the wasm extractor').not.toBeNull();
    });

    it.runIf(kernelAvailable)(`${file}: the kernel reads as written a file whose stand-in a hoisted reading would store; an older binary leaves it to the wasm extractor`, () => {
      // The kernel applies the hook itself and reads every text as written.
      const read = kernel(file, IN_STORED_TEXT, language);
      expect(read, 'the kernel read the file').not.toBeNull();
      expect(canon(read!)).toEqual(canon(wasm(file, IN_STORED_TEXT, language)));
      // Given the hook's output (a binary that does not apply it), it would store a stand-in.
      // (Under a path of its own: the defer memo remembers the last file deferred.)
      withOlderContract(() => expect(kernel(`older/${file}`, IN_STORED_TEXT, language)).toBeNull());
    });

    it.runIf(kernelAvailable)(`${file}: the bulk route, which stores the kernel's tables undecoded, makes the same choice`, () => {
      delete process.env.CODEGRAPH_KERNEL;
      process.env.CODEGRAPH_KERNEL_LANGS = 'all';
      expect(tryKernelExtractRaw(file, IN_BODIES, language)).not.toBeNull();
      expect(tryKernelExtractRaw(file, IN_STORED_TEXT, language)).not.toBeNull();
      expect(takeDeferredPreParse(file, IN_STORED_TEXT, language)).toBeNull();
      withOlderContract(() => {
        const older = `older-raw/${file}`;
        expect(tryKernelExtractRaw(older, IN_BODIES, language)).not.toBeNull();
        expect(tryKernelExtractRaw(older, IN_STORED_TEXT, language)).toBeNull();
        // Handed on with the text it parsed, which the wasm extractor parses without renaming again.
        expect(takeDeferredPreParse(older, IN_STORED_TEXT, language)).toBe(renameReservedJsxNames(IN_STORED_TEXT));
      });
    });

    it.runIf(kernelAvailable)(`${file}: both routes give the same result`, () => {
      for (const source of [IN_BODIES, IN_STORED_TEXT]) {
        expect(canon(routed(file, source, language))).toEqual(canon(wasm(file, source, language)));
      }
    });

    it(`${file}: a name of the file's own that ends like a stand-in changes nothing`, () => {
      const source = `${IN_BODIES}\nexport const keep_$ = helper('k');\n`;
      const result = routed(file, source, language);
      expect(result.errors).toEqual([]);
      expect(symbols(result)).toEqual(['function Title@3', 'function Fancy@8', 'function Other@10', 'constant keep_$@14']);
      expect(canon(result)).toEqual(canon(wasm(file, source, language)));
    });
  }

  it('reads a .tsx file as before: its grammar takes the words', () => {
    expect(getParser('tsx')!.parse(IN_BODIES)!.rootNode.hasError).toBe(false);
    expect(symbols(wasm('src/Title.tsx', IN_BODIES, 'tsx'))).toEqual(['function Title@3', 'function Fancy@8', 'function Other@10']);
  });
});

const PROJECT: Record<string, string> = {
  'package.json': JSON.stringify({ name: 'app', dependencies: { preact: '^10.0.0', vue: '^3.5.0' } }),
  'src/helper.js': HELPER,
  'src/icons.js': 'export default function Default() { return null; }\n',
  'src/Title.jsx': IN_BODIES,
  'src/Shell.jsx': IN_STORED_TEXT,
  // JSX in a `.js` file, as Preact and older React projects write it.
  'src/plain.js': `import { helper } from './helper';
export function render() {
  return <span class="x">{helper('b')}</span>;
}
export function after() { return helper('c'); }
`,
  // The report's file, as it is: a Vue component whose plain <script> renders with JSX.
  'src/components/Title.vue': `<script>
export default {
  data() {
    return { label: 'Hello' };
  },
  render() {
    return <div class="title">{this.label}</div>;
  }
};
</script>
`,
  // The same with something for the element to call.
  'src/components/Label.vue': `<script>
import { helper } from '../helper';
export default {
  data() {
    return { label: 'Hello' };
  },
  render() {
    return <div class="title">{helper(this.label)}</div>;
  }
};
</script>
`,
  // lang="jsx" is read as JavaScript too.
  'src/components/Field.vue': `<script lang="jsx">
import { helper } from '../helper';
export default {
  render() {
    return <label for="name" class="field">{helper('f')}</label>;
  }
};
</script>
`,
  // Nothing that should change: the words as JavaScript's own, and in text.
  'src/keep.js': `import { helper } from './helper';
export class Keep { for(list) { return new Keep(list); } }
export const html = '<div class="x"></div><label for="y"></label>';
export const page = (name) => \`<div class="page" for="\${helper(name)}"></div>\`;
// <div class="x" />
export const options = { class: 'a', for: 'b', default: helper('d') };
`,
};

describe.each(['default', 'wasm'])('a project that writes class= and for= in JSX (%s)', (backend) => {
  let root = '';
  let graph: CodeGraph | undefined;
  let kernelEnv: string | undefined;

  beforeAll(async () => {
    kernelEnv = process.env.CODEGRAPH_KERNEL;
    if (backend === 'wasm') process.env.CODEGRAPH_KERNEL = '0';
    else delete process.env.CODEGRAPH_KERNEL;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-jsx-reserved-names-'));
    for (const [file, text] of Object.entries(PROJECT)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    graph = await CodeGraph.init(root, { index: true });
  }, 60_000);

  afterAll(() => {
    graph?.close();
    if (root) fs.rmSync(root, { recursive: true, force: true });
    if (kernelEnv === undefined) delete process.env.CODEGRAPH_KERNEL;
    else process.env.CODEGRAPH_KERNEL = kernelEnv;
  });

  const named = (file: string, kind: string, name: string): Node => {
    const node = graph!.getNodesInFile(file).find((n) => n.kind === kind && n.name === name);
    expect(node, `${kind} ${name} in ${file}`).toBeDefined();
    return node!;
  };
  /** The names of what `node` calls. */
  const calls = (node: Node): string[] =>
    graph!.getOutgoingEdges(node.id).filter((e) => e.kind === 'calls').map((e) => graph!.getNode(e.target)!.name).sort();

  it('reports no file as one that could not be parsed', () => {
    for (const file of Object.keys(PROJECT).filter((f) => f !== 'package.json')) {
      const record = graph!.getFile(file);
      expect(record, `${file} is stored`).not.toBeNull();
      expect(record!.errors ?? [], file).toEqual([]);
    }
  });

  it("links the calls made in the report's Vue component", () => {
    // `data` and `render` were there before, from the options the component declares; the call was not.
    expect(calls(named('src/components/Label.vue', 'method', 'render'))).toEqual(['helper']);
    expect(graph!.getNodesInFile('src/components/Title.vue').filter((n) => n.kind === 'method').map((n) => n.name).sort()).toEqual(['data', 'render']);
    expect(calls(named('src/components/Field.vue', 'method', 'render'))).toEqual(['helper']);
  });

  it('keeps the components and calls of a .jsx and a .js file', () => {
    expect(calls(named('src/Title.jsx', 'function', 'Title'))).toEqual(['helper']);
    expect(calls(named('src/Title.jsx', 'function', 'Fancy'))).toEqual(['helper']);
    expect(calls(named('src/Title.jsx', 'function', 'Other'))).toEqual(['Title']);
    expect(calls(named('src/plain.js', 'function', 'render'))).toEqual(['helper']);
    expect(calls(named('src/plain.js', 'function', 'after'))).toEqual(['helper']);
    // An element named through `this` and through a module's default.
    expect(calls(named('src/Shell.jsx', 'method', 'render'))).toEqual(expect.arrayContaining(['helper']));
    expect(calls(named('src/Shell.jsx', 'function', 'after'))).toEqual(['helper']);
    expect(named('src/Shell.jsx', 'constant', 'banner').signature).toBe('= <div class="banner" for="x">hi</div>');
  });

  it('stores no stand-in anywhere', () => {
    for (const file of Object.keys(PROJECT).filter((f) => f !== 'package.json')) {
      for (const node of graph!.getNodesInFile(file)) {
        expect(`${node.name} ${node.qualifiedName} ${node.signature ?? ''}`, file).not.toContain('_$');
        for (const edge of graph!.getOutgoingEdges(node.id)) {
          expect(JSON.stringify(edge.metadata ?? {}), file).not.toContain('_$');
        }
      }
    }
  });

  it("leaves the words where they are JavaScript's own, and in text", () => {
    expect(named('src/keep.js', 'class', 'Keep')).toBeDefined();
    expect(named('src/keep.js', 'method', 'for')).toBeDefined();
    expect(named('src/keep.js', 'constant', 'html').signature).toBe(`= '<div class="x"></div><label for="y"></label>'`);
    expect(calls(named('src/keep.js', 'function', 'page'))).toEqual(['helper']);
    expect(named('src/keep.js', 'constant', 'options').signature).toBe("= { class: 'a', for: 'b', default: helper('d') }");
  });
});
