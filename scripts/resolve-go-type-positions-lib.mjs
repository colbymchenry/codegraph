// goTypePositionTarget (name-matcher.ts) held to its port in the native kernel
// (codegraph-kernel/src/resolve/go_type_positions.rs), the gate form of the route (routedGate).
//
// Shared by __tests__/kernel-resolve-go-type-positions.test.ts and any proof script. The reference is
// the compiled name-matcher module of the build (dist/resolution/name-matcher.js): its exported
// `goTypePositionTargetReference` is the reference function, statement for statement, and it runs
// with its whole closure (goRefQualification, goBareTypeDir, goDotImports, goLocalDecl, the Go scope
// index) as the build compiles it. The closure spans most of name-matcher.ts, so it is not cut out
// by name; the module is loaded whole, which is what the reference is.
//
// The port runs on the same data through `debugResolveGateOnData` (data_context.rs: each member
// answered from the data). A context object for the reference is made from the same data
// (`goDataContext`), so both sides see the same project. Each case is a list of calls on one data set:
// the memos live across the calls of a case on both sides, as they live across a resolver's calls.
//
// Data (the shape data_context.rs reads, plus the Go members):
//   nodes: [{ id, kind, name, qualifiedName, filePath, language, startLine, endLine, startColumn, endColumn }]
//   files: { path: text }              readFile; getFileLines splits it on /\r?\n/
//   importMappings: { file: [{ localName, exportedName, source, isDefault?, isNamespace?, resolvedPath? }] }
//   goPackages: { importPath: dir }    getGoPackageDir (always present: a path not listed answers null)
//
// A call is [ref, result]: ref is an UnresolvedRef, result the ResolvedRef the seam hands the gate.

import { createRequire } from 'node:module';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { dataContext as baseDataContext } from './kernel-resolve-cases.mjs';
import { rng } from './resolve-seam-gates-lib.mjs';

const here = join(fileURLToPath(new URL('.', import.meta.url)), '..');
export const ROOT = here;
const require = createRequire(import.meta.url);

/** The kernel binary, with the gate listed (`contractInfo().resolve`). */
export function goKernel(root = ROOT) {
  const { getKernel } = require(join(root, 'dist', 'extraction', 'kernel', 'loader.js'));
  const k = getKernel();
  if (!k?.resolveRunGate || !k.debugResolveGateOnData) throw new Error('no kernel with resolveRunGate and debugResolveGateOnData');
  const id = k.contractInfo().resolve.indexOf('goTypePositionTarget');
  if (id < 0) throw new Error('the kernel does not list goTypePositionTarget');
  return { k, id };
}

/** The reference: the compiled module's `goTypePositionTargetReference`. */
export function goReference(root = ROOT) {
  const mod = require(join(root, 'dist', 'resolution', 'name-matcher.js'));
  if (typeof mod.goTypePositionTargetReference !== 'function') throw new Error('no goTypePositionTargetReference in the build');
  return mod.goTypePositionTargetReference;
}

/**
 * The context object the reference reads, from the data: kernel-resolve-cases.mjs's, with the Go
 * members (`getGoPackageDir` always present, as data_context.rs has it).
 */
export function goDataContext(data) {
  const ctx = baseDataContext(data);
  const packages = data.goPackages ?? {};
  ctx.getGoPackageDir = (importPath) => packages[importPath] ?? null;
  return ctx;
}

/** A text as a short description of one answer: `keep`, `null`, or `to <id>`, with the other fields checked by the caller. */
function describe(answer) {
  return answer === null ? 'null' : answer.keep ? 'keep' : answer.defer ? `defer ${answer.defer}` : `to ${answer.targetNodeId}`;
}

/** What the reference answered, in the same terms as `describe`, and whether a moved result kept its other fields. */
function referenceDescribe(want, resolved) {
  if (want === resolved) return { text: 'keep', exact: true };
  if (want === null) return { text: 'null', exact: true };
  const same = Object.keys(resolved).every((f) => f === 'targetNodeId' || Object.is(resolved[f], want[f]));
  const fields = Object.keys(want).length === Object.keys(resolved).length && same;
  return { text: `to ${want.targetNodeId}`, exact: fields };
}

/**
 * Run one case through both sides. Returns { calls, differences, kinds } where `kinds` counts what the
 * reference answered (keep, null, moved, dropped by a defer).
 */
export function runGoCase(c, { root = ROOT, limit = 10 } = {}) {
  const { k, id } = goKernel(root);
  const reference = goReference(root);
  const ctx = goDataContext(c.data);
  const answers = JSON.parse(k.debugResolveGateOnData(id, JSON.stringify(c.calls.map(([r, t]) => [r, t])), JSON.stringify(c.data)));
  const differences = [];
  const kinds = { keep: 0, null: 0, moved: 0, defer: 0 };
  c.calls.forEach(([ref, resolved], i) => {
    const want = reference(resolved, ref, ctx);
    const w = referenceDescribe(want, resolved);
    const a = answers[i];
    const g = describe(a);
    if (w.text === 'keep') kinds.keep++;
    else if (w.text === 'null') kinds.null++;
    else kinds.moved++;
    if (a && a.defer) kinds.defer++;
    if (w.text !== g || !w.exact) {
      if (differences.length < limit) {
        differences.push(`${ref.language} ${ref.referenceKind} ${ref.referenceName} at ${ref.line}:${ref.column} in ${ref.filePath}: reference ${w.text}${w.exact ? '' : ' (other fields differ)'}, port ${g}`);
      }
    }
  });
  return { calls: c.calls.length, differences, kinds };
}

// ---------------------------------------------------------------- written cases

/** A ResolvedRef as the seam hands it: the target's id, a confidence and resolvedBy. */
export const resolvedOf = (ref, targetNodeId) => ({ original: ref, targetNodeId, confidence: 0.7, resolvedBy: 'exact-match' });

// ---------------------------------------------------------------- generated projects

const PACKAGES = ['pkg/alpha', 'pkg/beta', 'pkg/gamma', 'internal/delta'];
const TYPE_NAMES = ['Store', 'Key', 'Value', 'Config', 'Mode', 'Index'];
const FUNC_NAMES = ['Store', 'Key', 'Build', 'Load', 'Value'];
const OUTSIDE = ['github.com/ext/lib', 'github.com/onsi/gomega', 'example.com/other/thing'];

/**
 * A small Go project of 2 to 4 packages under one module, from a seeded generator: each package has one
 * or two files with type, function and method declarations (some sharing a name with a type), and
 * imports of its siblings (plain, aliased and dot), of outside packages, and of a package it does not
 * import. Returns the data (for runGoCase) and the reference names the calls use.
 */
export function generatedProject(random) {
  const pick = (xs) => xs[Math.floor(random() * xs.length)];
  const count = 2 + Math.floor(random() * 3);
  const dirs = [...PACKAGES].sort(() => random() - 0.5).slice(0, count);
  const files = {};
  const nodes = [];
  const importMappings = {};
  const goPackages = {};
  const module = 'example.com/app';
  let nextId = 0;
  const id = () => `g${nextId++}`;
  for (const dir of dirs) goPackages[`${module}/${dir}`] = dir;
  const pkgNames = Object.fromEntries(dirs.map((d) => [d, d.split('/').pop()]));
  for (const dir of dirs) {
    const fileCount = 1 + Math.floor(random() * 2);
    for (let f = 0; f < fileCount; f++) {
      const path = `${dir}/file${f}.go`;
      const lines = [`package ${pkgNames[dir]}`, ''];
      const mappings = [];
      const others = dirs.filter((d) => d !== dir);
      if (others.length && random() < 0.7) {
        const other = pick(others);
        const style = random();
        if (style < 0.34) {
          lines.push(`import "${module}/${other}"`);
          mappings.push({ localName: pkgNames[other], exportedName: '*', source: `${module}/${other}`, isNamespace: true });
        } else if (style < 0.67) {
          lines.push(`import b "${module}/${other}"`);
          mappings.push({ localName: 'b', exportedName: '*', source: `${module}/${other}`, isNamespace: true });
        } else {
          lines.push(`import . "${module}/${other}"`);
        }
      }
      if (random() < 0.5) {
        const out = pick(OUTSIDE);
        lines.push(`import lib "${out}"`);
        mappings.push({ localName: 'lib', exportedName: '*', source: out, isNamespace: true });
      }
      if (random() < 0.3) lines.push(`import . "github.com/onsi/gomega"`);
      lines.push('');
      const declared = [];
      const decls = 3 + Math.floor(random() * 4);
      for (let d = 0; d < decls; d++) {
        const roll = random();
        const name = roll < 0.5 ? pick(TYPE_NAMES) : pick(FUNC_NAMES);
        if (roll < 0.35) {
          const kind = random() < 0.2 ? 'interface' : random() < 0.1 ? 'type_alias' : 'struct';
          const at = lines.length + 1;
          lines.push(kind === 'interface' ? `type ${name} interface {` : kind === 'type_alias' ? `type ${name} = int` : `type ${name} struct {`);
          if (kind !== 'type_alias') lines.push('\tX int', '}');
          nodes.push({ id: id(), kind, name, qualifiedName: `${dir}.${name}`, filePath: path, language: 'go', startLine: at, endLine: at + 2, startColumn: 0, endColumn: 0 });
          declared.push(name);
        } else if (roll < 0.7) {
          const at = lines.length + 1;
          const sig = random() < 0.5 ? `func ${name}(x ${pick(TYPE_NAMES)}, y lib.${pick(['Context', 'Ctx'])}) (${pick(TYPE_NAMES)}, error) {` : `func ${name}(v *${pick(TYPE_NAMES)}) ${pick(TYPE_NAMES)} {`;
          lines.push(sig, '\tz := b.Value{}', '\t_ = z', '}');
          nodes.push({ id: id(), kind: 'function', name, qualifiedName: `${dir}.${name}`, filePath: path, language: 'go', startLine: at, endLine: at + 3, startColumn: 0, endColumn: 0 });
        } else {
          const recv = pick(TYPE_NAMES);
          const at = lines.length + 1;
          lines.push(`func (r *${recv}) ${name}(k ${pick(TYPE_NAMES)}) ${pick(TYPE_NAMES)} {`, '\treturn nil', '}');
          nodes.push({ id: id(), kind: 'method', name, qualifiedName: `${dir}.${recv}.${name}`, filePath: path, language: 'go', startLine: at, endLine: at + 2, startColumn: 0, endColumn: 0 });
        }
      }
      if (random() < 0.3) lines.push('', '// trailing comment');
      files[path] = (random() < 0.15 ? lines.join('\r\n') : lines.join('\n')) + '\n';
      if (mappings.length) importMappings[path] = mappings;
    }
  }
  return { data: { nodes, files, importMappings, goPackages }, nodes, files, importMappings };
}

/** The names of a project's nodes, and of the types a call may write (bare, through an import, outside). */
function refNames(project) {
  const names = new Set(project.nodes.map((n) => n.name));
  for (const n of ['Missing', 'Context', 'b.Store', 'b.Key', 'lib.Context', 'lib.Ctx', 'Store', 'gomega.Expect']) names.add(n);
  return [...names];
}

/**
 * Generated cases: `count` projects from `seed`, `callsPerCase` references each. Each reference is
 * written where its name is on a line of its file (or at a random column when it is not), with a
 * result that is a node of that name (a type, a function or a method of it) or of another name.
 */
export function generatedCases(seed, count, callsPerCase = 6) {
  const random = rng(seed);
  const cases = [];
  for (let c = 0; c < count; c++) {
    const project = generatedProject(random);
    const names = refNames(project);
    const paths = Object.keys(project.files);
    const calls = [];
    for (let i = 0; i < callsPerCase; i++) {
      const path = paths[Math.floor(random() * paths.length)];
      const lines = project.files[path].split(/\r?\n/);
      const name = names[Math.floor(random() * names.length)];
      let line = 1 + Math.floor(random() * lines.length);
      let column = Math.floor(random() * 6);
      const at = lines.findIndex((l) => l.includes(name.split('.').pop()));
      if (at >= 0 && random() < 0.8) {
        line = at + 1;
        const found = lines[at].indexOf(name.split('.').pop());
        column = found >= 0 ? found : column;
      }
      const bare = name.split('.').pop();
      const kind = ['references', 'instantiates', 'calls', 'references'][Math.floor(random() * 4)];
      const language = random() < 0.92 ? 'go' : 'python';
      const ref = { fromNodeId: '', referenceName: name, referenceKind: kind, line, column, filePath: path, language };
      const sameName = project.nodes.filter((n) => n.name === bare);
      const pool = sameName.length && random() < 0.85 ? sameName : project.nodes;
      const target = pool[Math.floor(random() * pool.length)];
      calls.push([ref, resolvedOf(ref, target.id)]);
    }
    cases.push({ data: project.data, calls });
  }
  return cases;
}
