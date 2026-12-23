// Ruby's ancestry (name-matcher.ts: rubyTestSuite, isRubyDeclarationVisible, rubyRunOf,
// rubyNamespacesNamed, rubyConstantQn, rubyMixinsOf, rubyAncestry, rubyMethodsOf, rubyClassMethodOf)
// held to its port in the native kernel (codegraph-kernel/src/resolve/ruby_ancestry.rs), answer for
// answer, through the debug step `rubyAncestry` (docs/design/kernel-resolution.md).
//
// Shared by __tests__/kernel-resolve-ruby-ancestry.test.ts and the one-off proofs.
//
// The reference's functions are cut out of src/resolution/name-matcher.ts by name (the TypeScript
// statements that declare them, with the interface RubyMixins), transpiled as the build compiles
// it (ES2022, CommonJS), and evaluated as one module with those functions handed out. Each model
// gets a NEW context object (`dataContext`, from scripts/kernel-resolve-cases.mjs, the reader the
// other kernel cases use), because the reference's memos are per context.
//
// A model is the data of data_context.rs: { nodes, files, lacks?, … }. A call is a list whose
// first item names it: ["testSuite", path], ["visible", declFile, file],
// ["namespacesNamed", qn], ["constantQn", name, scope], ["mixinsOf", declId].
// The answers are compared as JSON.
import { createRequire } from 'node:module';
import { readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataContext } from './kernel-resolve-cases.mjs';

const here = dirname(fileURLToPath(import.meta.url));
const repo = join(here, '..');
const require = createRequire(import.meta.url);
const ts = require('typescript');

export const NAME_MATCHER = join(repo, 'src', 'resolution', 'name-matcher.ts');

/** The statements of name-matcher.ts this part uses (the constants of the ancestry, and the functions the reference calls). */
const CONSTANTS = ['RUBY_ANCESTRY', 'RUBY_SUITE_DIR', 'RUBY_CODE_DIR', 'RUBY_TEST_SUITES', 'RUBY_MIXINS', 'RUBY_METHOD_OWNERS', 'RUBY_CLASS_METHODS'];
const FUNCTIONS = [
  'rubyTestSuite', 'isRubyDeclarationVisible', 'rubyRunOf', 'rubyNamespacesNamed', 'rubyMixinsOf', 'rubyAncestry', 'rubyMethodsOf',
  'isRubyNamespace', 'rubyClassMethodOf', 'findRubyClassMethod', 'rubyConstantQn',
];
const TYPES = ['RubyMixins'];

/** The reference's functions, by name, from name-matcher.ts. */
export function loadReference(source = NAME_MATCHER, requireFn = require) {
  const text = readFileSync(source, 'utf8');
  const sf = ts.createSourceFile(source, text, ts.ScriptTarget.ES2022, true, ts.ScriptKind.TS);
  const want = new Set([...CONSTANTS, ...FUNCTIONS, ...TYPES]);
  const pieces = [];
  const seen = new Set();
  for (const st of sf.statements) {
    let names = [];
    if (ts.isFunctionDeclaration(st) && st.name) names = [st.name.text];
    else if (ts.isVariableStatement(st)) names = st.declarationList.declarations.map((d) => d.name.getText(sf));
    else if (ts.isInterfaceDeclaration(st)) names = [st.name.text];
    if (names.some((n) => want.has(n))) {
      pieces.push(st.getText(sf));
      for (const n of names) seen.add(n);
    }
  }
  const missing = [...want].filter((n) => !seen.has(n));
  if (missing.length) throw new Error(`not in ${source}: ${missing.join(', ')}`);
  const out = ts.transpileModule(pieces.join('\n'), {
    compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.CommonJS, strict: true },
  });
  const code = `${out.outputText}\nmodule.exports.__ruby = { ${FUNCTIONS.join(', ')} };\n`;
  const m = { exports: {} };
  new Function('exports', 'require', 'module', code)(m.exports, requireFn, m);
  return m.exports.__ruby;
}

/** The reference's mixin answer of a declaration, in the key order the port writes. */
function mixinsAnswer(m) {
  return {
    prepended: m.prepended,
    included: m.included,
    extended: m.extended,
    extendedWhenIncluded: m.extendedWhenIncluded,
    superclass: m.superclass,
  };
}

/** One call answered by the reference, on the context of its model. */
function refCall(R, model, ctx, call) {
  switch (call[0]) {
    case 'testSuite':
      return R.rubyTestSuite(call[1]);
    case 'visible':
      return R.isRubyDeclarationVisible({ filePath: call[1] }, call[2]);
    case 'namespacesNamed':
      return R.rubyNamespacesNamed(call[1], ctx).map((n) => n.id);
    case 'constantQn':
      return R.rubyConstantQn(call[1], call[2], ctx);
    case 'mixinsOf': {
      const decl = model.nodes.find((n) => n.id === call[1]);
      return decl ? mixinsAnswer(R.rubyMixinsOf(decl, ctx)) : null;
    }
    case 'ancestry':
      return Array.from(R.rubyAncestry(call[1], ctx, call[2], call[3] ?? undefined));
    case 'methodsOf':
      return R.rubyMethodsOf(call[1], call[2], ctx, call[3] ?? undefined).map((n) => n.id);
    case 'classMethodOf': {
      const found = R.rubyClassMethodOf(call[1], call[2], ctx, call[3] ?? undefined);
      return found ? found.id : null;
    }
    default:
      throw new Error(`no call ${call[0]} in this part`);
  }
}

/** The reference's answers to `calls` on `model` (one NEW context for the model). */
export function refCalls(R, model, calls) {
  const ctx = dataContext(model);
  return calls.map((call) => refCall(R, model, ctx, call));
}

/** The port's answers to `calls` on `model`: one debug step, one JSON list. */
export function kernelCalls(kernel, model, calls) {
  const out = kernel.debugResolveStep('rubyAncestry', JSON.stringify({ context: model, calls }), '');
  return JSON.parse(out);
}

/** The milliseconds the port's calls took on `model` (the context is built before the clock starts). */
export function kernelTime(kernel, model, calls) {
  return Number(kernel.debugResolveStep('time:rubyAncestry', JSON.stringify({ context: model, calls }), ''));
}

/**
 * The reference's answers to `calls` on `model` and the milliseconds they took: a NEW context for the
 * model, the clock started after it is built and stopped after the last call.
 */
export function refTimed(R, model, calls) {
  const ctx = dataContext(model);
  const t0 = performance.now();
  const answers = calls.map((call) => refCall(R, model, ctx, call));
  return { ms: performance.now() - t0, answers };
}

/**
 * Every call on which the port's answer differs from the reference's, as { i, call, want, got }; a
 * difference in the number of answers is { i: -1, why }. Nothing is thrown: the caller counts them.
 */
export function differencesOf(R, kernel, model, calls) {
  const want = refCalls(R, model, calls);
  const got = kernelCalls(kernel, model, calls);
  const out = [];
  if (want.length !== got.length) out.push({ i: -1, why: `${want.length} answers for the reference, ${got.length} for the port` });
  for (let i = 0; i < Math.min(want.length, got.length); i++) {
    if (JSON.stringify(want[i]) !== JSON.stringify(got[i])) out.push({ i, call: calls[i], want: want[i], got: got[i] });
  }
  return out;
}

/**
 * Asserts the port answers `calls` as the reference does, and returns how many calls were compared.
 * On a difference the message shows the model's files and the first differing call.
 */
export function compareCalls(R, kernel, model, calls, label) {
  const want = refCalls(R, model, calls);
  const got = kernelCalls(kernel, model, calls);
  const a = JSON.stringify(want);
  const b = JSON.stringify(got);
  if (a !== b) {
    const i = want.findIndex((w, k) => JSON.stringify(w) !== JSON.stringify(got[k]));
    const at = i < 0 ? 'the lengths differ' : `call ${i} ${JSON.stringify(calls[i])}: reference ${JSON.stringify(want[i])}, port ${JSON.stringify(got[i])}`;
    throw new Error(`${label}: ${at}\nfiles: ${JSON.stringify(model.files ?? {}, null, 1)}\nnodes: ${JSON.stringify(model.nodes, null, 1)}`);
  }
  return calls.length;
}

/** The calls a test of mixins asks: every namespace of the model. */
export function mixinCalls(model) {
  return model.nodes.filter((n) => n.language === 'ruby' && (n.kind === 'class' || n.kind === 'module')).map((n) => ['mixinsOf', n.id]);
}

/** Seeded generator (mulberry32): `rng(seed)()` is in [0, 1). */
export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// ---------------------------------------------------------------- generated projects

const NAMES = ['Alpha', 'Beta', 'Gamma', 'Delta', 'Base', 'Util', 'Helper', 'Concern', 'Store', 'Cop', 'Api', 'Ext'];
const FOLDERS = ['app/models', 'lib/x', 'test', 'spec', 'lib/x/test', 'app/y', 'x/app/y/tests', 'specs', 'a/test/lib/b', 'lib', 'src', 'test/unit', ''];
const METHODS = ['run', 'call', 'value', 'fetch'];

/**
 * A generated Ruby project as data: `size` namespaces (classes and modules, nested and compact),
 * their superclass lines, `include` / `extend` / `prepend` lines (one and several names, names
 * with `::` in front, a call after the list), `included do … end` blocks at several indentations
 * (one never closes), methods (`def` and `def self.`), files under `test/`, `spec/`, `lib/x/test/`
 * and `app/`. The texts are written first, and the nodes are the lines the writer recorded: each
 * class or module line is a node with its qualified name from the nesting, its start line and the
 * line of its `end`; each `def` a `method` node with `isStatic`.
 *
 * opts: { crlf } the line ends; { noGetFileLines } a model without the member (`lacks`).
 * Returns { model, namespaces, names, scopes, qns }: the model, its namespace nodes, the names
 * written as constants (no leading `::`), the scopes of the project (every qualified name, every
 * prefix of one, and the empty scope), and the qualified names of the namespaces.
 */
export function rubyProject(rand, size, opts = {}) {
  const pick = (xs) => xs[Math.floor(rand() * xs.length)];
  const chance = (p) => rand() < p;
  const nl = opts.crlf ? '\r\n' : '\n';
  const files = {};
  const nodes = [];
  const written = new Set();
  let namespaces = 0;
  let fileNo = 0;
  let nodeNo = 0;

  // A constant written in a mixin line or a superclass head: a name, a compact `A::B`, or a `::` one.
  const constant = () => {
    const r = rand();
    if (r < 0.6) return pick(NAMES);
    if (r < 0.8) return `${pick(NAMES)}::${pick(NAMES)}`;
    return `::${pick(NAMES)}`;
  };

  // Writes one class or module declaration at `indent` inside `nest` (its enclosing qualified name), and returns its lines.
  function declaration(st, lines, indent, nest, depth) {
    const kind = chance(0.5) ? 'class' : 'module';
    const top = depth === 0;
    let name;
    const f = rand();
    if (top && f < 0.15) name = `::${pick(NAMES)}`;
    else if (f < 0.35) name = `${pick(NAMES)}::${pick(NAMES)}`;
    else name = pick(NAMES);
    const qn = nest === '' ? name : `${nest}::${name}`;
    const sup = kind === 'class' && chance(0.45) ? constant() : null;
    if (sup !== null) written.add(sup.replace(/^::/, ''));
    const head = `${indent}${kind} ${name}${sup === null ? '' : ` < ${sup}`}`;
    const node = { id: `n${nodeNo++}`, kind, name, qualifiedName: qn, filePath: st.path, language: 'ruby', startLine: lines.length + 1, endLine: 0, startColumn: 0, endColumn: 0, updatedAt: 0 };
    lines.push(head);
    nodes.push(node);
    namespaces++;
    const body = `${indent}  `;
    const items = 1 + Math.floor(rand() * 4);
    for (let k = 0; k < items; k++) {
      const r = rand();
      if (r < 0.3) {
        // A mixin line: one name or several, with a call after the list now and then.
        const word = pick(['include', 'include', 'extend', 'prepend']);
        const count = 1 + Math.floor(rand() * 3);
        const names = [];
        for (let n = 0; n < count; n++) names.push(constant());
        for (const n of names) written.add(n.replace(/^::/, ''));
        const tail = pick(['', '', '', '.new', ' (x)', `, ${pick(NAMES)}.c`]);
        lines.push(`${body}${word} ${names.join(', ')}${tail}`);
      } else if (r < 0.42) {
        // An `included do` block: at the body's indentation, with an `extend` inside; sometimes a mis-indented end.
        const opener = pick([`${body}included do`, `${body}included  do |x|`]);
        lines.push(opener);
        if (chance(0.7)) {
          const word = pick(['extend', 'extend', 'include', 'prepend']);
          const inner = pick(NAMES);
          written.add(inner);
          lines.push(`${body}  ${word} ${inner}`);
        }
        lines.push(chance(0.12) ? `${body} end` : `${body}end`);
      } else if (r < 0.55 && depth < 3 && namespaces < size) {
        declaration(st, lines, body, qn, depth + 1);
      } else if (r < 0.75) {
        const method = pick(METHODS);
        const isStatic = chance(0.4);
        const start = lines.length + 1;
        lines.push(`${body}def ${isStatic ? 'self.' : ''}${method}`);
        lines.push(`${body}  nil`);
        lines.push(`${body}end`);
        nodes.push({ id: `n${nodeNo++}`, kind: 'method', name: method, qualifiedName: `${qn}::${method}`, filePath: st.path, language: 'ruby', startLine: start, endLine: start + 2, startColumn: 0, endColumn: 0, updatedAt: 0, isStatic });
      } else {
        lines.push(chance(0.5) ? '' : `${body}# note`);
      }
    }
    lines.push(`${indent}end`);
    node.endLine = lines.length;
  }

  while (namespaces < size) {
    const folder = pick(FOLDERS);
    const path = `${folder ? `${folder}/` : ''}f${fileNo++}.rb`;
    const st = { path };
    const lines = [];
    const tops = 1 + Math.floor(rand() * 3);
    for (let t = 0; t < tops && namespaces < size; t++) declaration(st, lines, '', '', 0);
    files[path] = `${lines.join(nl)}${nl}`;
  }

  const model = { nodes, files };
  if (opts.noGetFileLines) model.lacks = ['getFileLines'];
  const namespacesOf = nodes.filter((n) => n.language === 'ruby' && (n.kind === 'class' || n.kind === 'module'));
  const qns = [...new Set(namespacesOf.map((n) => n.qualifiedName))];
  const scopes = new Set(['']);
  for (const qn of qns) {
    scopes.add(qn);
    for (let at = qn.indexOf('::'); at >= 0; at = qn.indexOf('::', at + 1)) scopes.add(qn.slice(0, at));
  }
  return { model, namespaces: namespacesOf, names: [...written].filter((n) => n !== ''), scopes: [...scopes], qns };
}

/**
 * Every call a generated project is held to: testSuite of every file, mixinsOf of every namespace,
 * constantQn of every written name in every scope, namespacesNamed of every qualified name and of
 * every last segment.
 */
export function projectCalls(project) {
  const calls = [];
  for (const file of Object.keys(project.model.files)) calls.push(['testSuite', file]);
  for (const n of project.namespaces) calls.push(['mixinsOf', n.id]);
  for (const name of project.names) for (const scope of project.scopes) calls.push(['constantQn', name, scope]);
  const last = new Set();
  for (const qn of project.qns) {
    calls.push(['namespacesNamed', qn]);
    last.add(qn.split('::').pop());
  }
  for (const name of last) calls.push(['namespacesNamed', name]);
  return calls;
}

/**
 * The calls a generated project is held to for `ancestry`, `methodsOf` and `classMethodOf`: `ancestry`
 * of every namespace with both `instance` values, `methodsOf` of every namespace (as owner) and every
 * method name of the project, `classMethodOf` of every namespace and every method name. Each is asked
 * with `from` absent and with the project's first file.
 */
export function ancestryProjectCalls(project) {
  const first = Object.keys(project.model.files)[0];
  const names = [...new Set([...project.model.nodes.filter((n) => n.kind === 'method').map((n) => n.name), 'absent'])];
  const calls = [];
  for (const qn of project.qns) {
    for (const from of [null, first]) {
      calls.push(['ancestry', qn, false, from], ['ancestry', qn, true, from]);
      for (const name of names) calls.push(['methodsOf', qn, name, from], ['classMethodOf', qn, name, from]);
    }
  }
  return calls;
}

/** Writes a project's files under `dir` (for a reader to look at). */
export function writeProjectFiles(project, dir, writeFile, mkdir) {
  for (const [path, text] of Object.entries(project.model.files)) {
    const full = join(dir, path);
    mkdir(dirname(full));
    writeFile(full, text);
  }
}
