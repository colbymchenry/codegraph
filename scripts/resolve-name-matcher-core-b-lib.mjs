// The name matcher's shared predicates, second half (name-matcher.ts: the predicates and small matchers of its
// second half), held to its port in the native kernel (codegraph-kernel/src/resolve/nm_core_b.rs,
// docs/design/kernel-resolution.md, "The name matcher's shared predicates, second half").
//
// The reference functions are not exported by src/, so they are CUT OUT by name from name-matcher.ts (a
// top-level function or constant of that name, with its own leading comment), with the closure of names the
// units reach inside that file. Their imports from other sources are the real modules: each is transpiled
// from src/ and evaluated on demand (a small loader), so the reference's own helpers answer. Nothing else of
// the sources is evaluated.
//
// Every unit has one answer: a JSON text in the form the kernel's debug step writes too
// (`debugResolveStep('json:nmCoreB', [caseJson…], unit)`), so a comparison is a comparison of two strings.
// A case is one JSON object (see `answerCase`): "data" (a DataContext's JSON, read by both sides the same
// way: kernel-resolve-cases.mjs's dataContext plus getNodesInFileNamed), "ref", "node", "node2", "nodes",
// "text", "text2", "list".

import * as fs from 'fs';
import * as path from 'path';
import { createRequire } from 'module';

const require = createRequire(import.meta.url);

/** The ported units (name-matcher.ts), in the order of name-matcher.ts: PORTED_UNITS. */
export const PORTED_UNITS = [
  'isDartChainLink', 'isDartMemberRead', 'isDartAnnotation', 'isUnnamedTestDouble', 'receiverLink', 'stdMethodNames',
  'isStdMethodName', 'dartExtensionDecl', 'isDartUnnamedExtensionMember', 'isKotlinNumberBitwise', 'isVbScopedCall',
  'isVbUnqualifiedName', 'phpSelfReceiver', 'rustNameSets', 'withoutImportNodes', 'callableNodes', 'endsAtScopeBoundary',
  'isMethodOwnerKind', 'lastQualifiedSegment', 'isPathHolder', 'literalPlaceOf', 'objectLiteralOwnerOf',
  'cppSpecializationPool', 'cppQualifierSpecializationPool', 'isUndeclaredTypeName', 'getInferScanStates', 'memoPatterns',
  'anyReceiverPatterns', 'enclosingScopeStartLine', 'latestAround', 'isForeignReceiverSelfLoop', 'isPythonImportStatementModule',
  'preferGoBuildTwin', 'rustChainedCallByName', 'rubyMethodsOfKindFirst', 'isUnresolvedJsMemberCall', 'namesExternalType',
  'flatWord', 'splitCamelCase', 'pathProximityFromDirs', 'computePathProximity', 'isDecisiveSameFileMatch', 'sharedDirDepth',
  'closestCopy', 'isReceiverLessSolidityCall',
];

/** The units of this part, under their older name (the same array as PORTED_UNITS). */
export const UNITS = PORTED_UNITS;

/** The units not ported, with the helper that is larger than 40 lines and not ported (the design doc lists them too). */
export const BLOCKED = {
  matchGoIndexedCall: 'goReceiverChainType (84 lines) and goChainLinks (52 lines) are not ported',
  matchGoChainedCall: 'goReceiverChainType (84 lines) and goChainLinks (52 lines) are not ported',
  matchGoBuiltinReceiverCall: 'goScopeIndex reaches readGoScopes (114 lines), ported only in the Go scopes port, not yet in this tree',
  matchJsStoreBindingCall: 'matchDestructuredStoreCall (47 lines) and matchSelectedStoreCall (40 lines) are not ported',
  retargetSelfOverload: 'swiftOverloadForClosure (53 lines) is not ported',
  isOutsideJsLocal: 'jsCodeWordSites (44 lines) is reached through jsFunctionLocalScope and is not ported',
  isKotlinSupertypeVisible: 'kotlinLambdaReceiver (41 lines) is reached through kotlinHierarchyAt and is not ported',
};

// ---------------------------------------------------------------------------
// The reference: name-matcher.ts's functions, cut out with the closure of their names.

/** The top-level declarations of a source by name: each cut with its own leading comment. */
function declarationsOf(typescript, source) {
  const sf = typescript.createSourceFile('cut.ts', source, typescript.ScriptTarget.Latest, true);
  const found = new Map();
  for (const st of sf.statements) {
    if (typescript.isFunctionDeclaration(st) && st.name) found.set(st.name.text, { name: st.name.text, text: source.slice(st.getStart(sf, true), st.getEnd()), node: st });
    else if (typescript.isVariableStatement(st)) {
      for (const d of st.declarationList.declarations) {
        if (d.name && typescript.isIdentifier(d.name)) found.set(d.name.text, { name: d.name.text, text: source.slice(st.getStart(sf, true), st.getEnd()), node: st });
      }
    }
  }
  return { sf, found };
}

/** The names a declaration reaches (identifiers of its body, excluding property names), by the source's own declarations. */
function identifiersOf(typescript, node) {
  const out = new Set();
  (function walk(n) {
    if (typescript.isIdentifier(n)) {
      const p = n.parent;
      const isProp = p && typescript.isPropertyAccessExpression(p) && p.name === n;
      const isPropAssign = p && typescript.isPropertyAssignment(p) && p.name === n;
      if (!isProp && !isPropAssign) out.add(n.text);
    }
    typescript.forEachChild(n, walk);
  })(node);
  return out;
}

/** The closure of the units' names inside one source: every declaration each one reaches through bodies. */
export function closureOf(typescript, source, roots) {
  const { found } = declarationsOf(typescript, source);
  const seen = new Set(roots);
  const stack = [...roots];
  while (stack.length) {
    const name = stack.pop();
    const decl = found.get(name);
    if (!decl) continue;
    for (const id of identifiersOf(typescript, decl.node)) {
      if (!seen.has(id) && found.has(id)) {
        seen.add(id);
        stack.push(id);
      }
    }
  }
  return [...seen];
}

/** The module loader for src/ (transpiled on demand, cached by path). */
function makeLoader(typescript, repo) {
  const cache = new Map();
  const load = (file) => {
    if (cache.has(file)) return cache.get(file).exports;
    const src = fs.readFileSync(file, 'utf8');
    const out = typescript.transpileModule(src, {
      compilerOptions: { target: typescript.ScriptTarget.ES2022, module: typescript.ModuleKind.CommonJS, strict: true, esModuleInterop: true },
      fileName: file,
    });
    const mod = { exports: {} };
    cache.set(file, mod);
    const req = (spec) => {
      if (spec.startsWith('.')) {
        const target = path.resolve(path.dirname(file), spec);
        for (const cand of [`${target}.ts`, path.join(target, 'index.ts'), target]) {
          if (fs.existsSync(cand) && fs.statSync(cand).isFile()) return load(cand);
        }
        throw new Error(`no source for ${spec} from ${file}`);
      }
      return require(spec);
    };
    // eslint-disable-next-line no-new-func
    new Function('module', 'exports', 'require', '__filename', '__dirname', out.outputText)(mod, mod.exports, req, file, path.dirname(file));
    return mod.exports;
  };
  return { load, repo };
}

/** The reference's functions, evaluated: `{ name: function }` for every unit and every helper of the closure. */
// CODEGRAPH_NAME_MATCHER_CORE_B_REFERENCE names another copy of name-matcher.ts (the cut is read from it; its imports still
// resolve against src/resolution, so only this one file is switched). Unset: the real file.
export function loadReference({ typescript, repo }) {
  const srcDir = path.join(repo, 'src', 'resolution');
  const nmPath = process.env.CODEGRAPH_NAME_MATCHER_CORE_B_REFERENCE ? path.resolve(process.env.CODEGRAPH_NAME_MATCHER_CORE_B_REFERENCE) : path.join(srcDir, 'name-matcher.ts');
  const nm = fs.readFileSync(nmPath, 'utf8');
  const names = closureOf(typescript, nm, UNITS);
  const { found } = declarationsOf(typescript, nm);
  // The source's own order (a constant that another reads is declared above it).
  const body = names
    .map((n) => {
      if (!found.has(n)) throw new Error(`not found in name-matcher.ts: ${n}`);
      return found.get(n);
    })
    .sort((x, y) => x.node.pos - y.node.pos);
  const cutNames = body.map((b) => b.name);
  // Imports of name-matcher.ts that the cut uses: bound to the real modules.
  const sf = typescript.createSourceFile('nm.ts', nm, typescript.ScriptTarget.Latest, true);
  const used = new Set();
  for (const b of body) for (const id of identifiersOf(typescript, b.node)) used.add(id);
  const prelude = [];
  for (const st of sf.statements) {
    if (!typescript.isImportDeclaration(st)) continue;
    const spec = st.moduleSpecifier.text;
    const clause = st.importClause;
    if (!clause) continue;
    const bindings = [];
    if (clause.name) bindings.push({ local: clause.name.text, imported: 'default' });
    if (clause.namedBindings && typescript.isNamedImports(clause.namedBindings)) {
      for (const e of clause.namedBindings.elements) bindings.push({ local: e.name.text, imported: (e.propertyName ?? e.name).text });
    }
    if (clause.namedBindings && typescript.isNamespaceImport(clause.namedBindings)) bindings.push({ local: clause.namedBindings.name.text, namespace: true });
    const needed = bindings.filter((b) => used.has(b.local));
    if (!needed.length) continue;
    if (!spec.startsWith('.')) {
      for (const b of needed) prelude.push(`const ${b.local} = require(${JSON.stringify(spec)})${b.namespace ? '' : `.${b.imported}`};`);
      continue;
    }
    // A type-only module (types.ts, file-limits) is erased: only the values the cut uses are bound.
    const target = resolveSource(srcDir, spec);
    if (!target) throw new Error(`no source for ${spec}`);
    const isTypes = /(^|\/)types\.ts$/.test(target);
    if (isTypes) continue;
    for (const b of needed) prelude.push(`const ${b.local} = ${b.namespace ? '__load' : '__load'}(${JSON.stringify(target)})${b.namespace ? '' : `[${JSON.stringify(b.imported)}]`};`);
  }
  const exportsList = cutNames;
  const cut = body.map((b) => b.text).join('\n\n');
  const src = `${prelude.join('\n')}\n${cut}\nmodule.exports.__all = { ${exportsList.join(', ')} };\n`;
  const loader = makeLoader(typescript, repo);
  const out = typescript.transpileModule(src, {
    compilerOptions: { target: typescript.ScriptTarget.ES2022, module: typescript.ModuleKind.CommonJS, strict: true },
  });
  const mod = { exports: {} };
  const req = (spec) => require(spec);
  const load = (file) => loader.load(file);
  // eslint-disable-next-line no-new-func
  new Function('module', 'exports', 'require', '__load', '__filename', '__dirname', out.outputText)(mod, mod.exports, req, load, nmPath, srcDir);
  return { ...mod.exports.__all, __names: cutNames };
}

/** The source file an import specifier names inside src/resolution (or src/ for `../x`). */
function resolveSource(srcDir, spec) {
  const base = path.resolve(srcDir, spec);
  for (const cand of [`${base}.ts`, path.join(base, 'index.ts')]) {
    if (fs.existsSync(cand)) return cand;
  }
  return null;
}

// ---------------------------------------------------------------------------
// The context of a case, as data (the same reads on both sides).

/** The TypeScript context a case's data makes: kernel-resolve-cases.mjs's dataContext, plus `getNodesInFileNamed`. */
export function contextOf(dataContext, data) {
  const ctx = dataContext(data ?? {});
  const nodes = data?.nodes ?? [];
  ctx.getNodesInFileNamed = (file, name) => nodes.filter((n) => n.filePath === file && n.name === name);
  return ctx;
}

// ---------------------------------------------------------------------------
// The answers: the same JSON text the kernel's run_function writes.

const jstr = (s) => JSON.stringify(s);
const jlist = (items) => `[${items.join(',')}]`;
const ids = (nodes) => jlist(nodes.map((n) => jstr(n.id)));
const nodeId = (n) => (n == null ? 'null' : jstr(n.id));

/** The answer of one case: the reference function `name` on the case's data. */
export function answerCase(ref, name, c, dataContext) {
  const ctx = contextOf(dataContext, c.data);
  const R = ref;
  const r = c.ref;
  const node = c.node;
  const nodes = c.nodes;
  const text = c.text ?? null;
  switch (name) {
    case 'isDartChainLink': return String(R.isDartChainLink(r, ctx));
    case 'isDartMemberRead': return String(R.isDartMemberRead(r));
    case 'isDartAnnotation': return String(R.isDartAnnotation(r));
    case 'isUnnamedTestDouble': return String(R.isUnnamedTestDouble(node, text, r, ctx));
    case 'receiverLink': return jstr(R.receiverLink(text));
    case 'stdMethodNames': {
      const s = R.stdMethodNames(text);
      return s === null ? 'null' : jlist([...s].map((x) => jstr(x)));
    }
    case 'isStdMethodName': return String(R.isStdMethodName(text, c.text2));
    case 'dartExtensionDecl': {
      const v = R.dartExtensionDecl(node, ctx);
      return v === null ? 'null' : `{"named":${v.named}}`;
    }
    case 'isDartUnnamedExtensionMember': return String(R.isDartUnnamedExtensionMember(node, ctx));
    case 'isKotlinNumberBitwise': return String(R.isKotlinNumberBitwise(node, r));
    case 'isVbScopedCall': return String(R.isVbScopedCall(r, text, ctx));
    case 'isVbUnqualifiedName': return String(R.isVbUnqualifiedName(r, text, ctx));
    case 'hasNoReceiverOnLine': return String(R.hasNoReceiverOnLine(r, ctx));
    case 'phpSelfReceiver': {
      const v = R.phpSelfReceiver(r, ctx);
      return v === null || v === undefined ? 'null' : jstr(v);
    }
    case 'rustNameSets': {
      const lists = Object.fromEntries(c.list.map(([t, names]) => [t, names]));
      const m = R.rustNameSets(lists);
      return jlist([...m.entries()].map(([t, set]) => `[${jstr(t)},${jlist([...set].map((x) => jstr(x)))}]`));
    }
    case 'withoutImportNodes': return ids(R.withoutImportNodes(nodes));
    case 'callableNodes': return ids(R.callableNodes(nodes));
    case 'endsAtScopeBoundary': return String(R.endsAtScopeBoundary(c.text, c.text2));
    case 'isMethodOwnerKind': return String(R.isMethodOwnerKind(node));
    case 'lastQualifiedSegment': return jstr(R.lastQualifiedSegment(c.text));
    case 'isPathHolder': return String(R.isPathHolder(node));
    case 'literalPlaceOf': {
      const p = R.literalPlaceOf(node, ctx);
      if (p === null || p === undefined) return 'null';
      return `{"holder":${jstr(p.holder.id)},"block":${p.block ? `[${p.block.start},${p.block.end}]` : 'null'}}`;
    }
    case 'objectLiteralOwnerOf': return nodeId(R.objectLiteralOwnerOf(node, ctx));
    case 'cppSpecializationPool': return ids(R.cppSpecializationPool(nodes, r, ctx));
    case 'cppQualifierSpecializationPool': return ids(R.cppQualifierSpecializationPool(nodes, r, ctx));
    case 'isUndeclaredTypeName': return String(R.isUndeclaredTypeName(c.text, r, ctx));
    case 'getInferScanStates': {
      const a = R.getInferScanStates(ctx);
      const b = R.getInferScanStates(ctx);
      return `{"size":${a.size},"same":${a === b}}`;
    }
    case 'memoPatterns': {
      const make = () => c.list.map(([s, f]) => new RegExp(s, f));
      const first = R.memoPatterns(c.text, make);
      // Another key is read in between: a memo that keeps only one key forgets the first, and the answer shows it.
      R.memoPatterns(`${c.text}#between`, () => []);
      const second = R.memoPatterns(c.text, () => []);
      const src = (ps) => jlist(ps.map((p) => `[${jstr(p.source)},${jstr(p.flags)}]`));
      return `{"first":${src(first)},"second":${src(second)}}`;
    }
    case 'anyReceiverPatterns': {
      const base = c.list.map(([s, f]) => new RegExp(s, f));
      const out = R.anyReceiverPatterns(c.text, () => base);
      return jlist(out.map((p) => `[${jstr(p.source)},${jstr(p.flags)}]`));
    }
    case 'enclosingScopeStartLine': return String(R.enclosingScopeStartLine(r, ctx));
    case 'latestAround': return jlist(Array.from(R.latestAround(nodes), (n) => (n ? jstr(n.id) : 'null')));
    case 'isForeignReceiverSelfLoop': return String(R.isForeignReceiverSelfLoop(node, text, r, ctx));
    case 'isPythonImportStatementModule': return String(R.isPythonImportStatementModule(r, ctx));
    case 'preferGoBuildTwin': {
      const result = text === null ? null : { targetNodeId: text, confidence: 1 };
      const out = R.preferGoBuildTwin(result, r, ctx);
      return out === null ? 'null' : jstr(out.targetNodeId);
    }
    case 'rustChainedCallByName': {
      const out = R.rustChainedCallByName(r);
      if (out === null) return 'null';
      const chain = R.RUST_CHAINED_CALLS.get(out);
      return `{"name":${jstr(out.referenceName)},"chain":${jlist((chain ?? []).map((x) => jstr(x)))}}`;
    }
    case 'rubyMethodsOfKindFirst': return ids(R.rubyMethodsOfKindFirst(nodes, text ?? undefined));
    case 'isUnresolvedJsMemberCall': return String(R.isUnresolvedJsMemberCall(r));
    case 'namesExternalType': return String(R.namesExternalType(c.text, c.text2));
    case 'flatWord': return jstr(R.flatWord(c.text));
    case 'splitCamelCase': return jlist(R.splitCamelCase(c.text).map((x) => jstr(x)));
    case 'pathProximityFromDirs': return String(R.pathProximityFromDirs(c.list, c.text));
    case 'computePathProximity': return String(R.computePathProximity(c.text, c.text2));
    case 'isDecisiveSameFileMatch': {
      // The reference compares the best node by identity with the candidates; a case has the same node as the
      // very object of the list when the list holds it (an id is one node in an index).
      const best = nodes.find((n) => n.id === node.id) ?? node;
      return String(R.isDecisiveSameFileMatch(best, r, nodes, ctx));
    }
    case 'sharedDirDepth': return String(R.sharedDirDepth(c.text, c.text2));
    case 'closestCopy': return nodeId(R.closestCopy(r, nodes));
    case 'isReceiverLessSolidityCall': return String(R.isReceiverLessSolidityCall(r, ctx));
    default: throw new Error(`no reference answer for ${name}`);
  }
}
