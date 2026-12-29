/**
 * GDScript uses exact script paths and class ownership, never global
 * method-name guesses. The one name read across the project is a signal's on a
 * value declared as a generic engine class (`other: Node`), when the project
 * has exactly one signal of that name on a script that class can hold.
 */
import * as path from 'path';
import type { QueryBuilder } from '../db/queries';
import type { Node, ReferenceKind } from '../types';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from './types';

const SCENE_PATH_PREFIX = '$::';

export const GODOT_PROJECT_FILE = 'project.godot';

/** The module-config snapshot's key for what a project's scripts and scenes are. */
export const GODOT_STRUCTURE_KEY = 'godot:structure';

function projectDir(fromFile: string, ctx: ResolutionContext): string {
  let dir = path.posix.dirname(fromFile);
  while (dir !== '.' && !ctx.fileExists(path.posix.join(dir, GODOT_PROJECT_FILE))) dir = path.posix.dirname(dir);
  return dir;
}

/** The `[autoload]` section of a project.godot: all a resolver reads from it. */
export function godotAutoloadSection(config: string): string {
  return /^\[autoload\][ \t]*\r?\n([\s\S]*?)(?=^\[|$(?![\s\S]))/m.exec(config)?.[1] ?? '';
}

/**
 * What a script's references read besides its own text and the names they bind
 * to: which Godot files exist, what runs on each scene node, and what each script
 * class is called and extends, its signals, its typed bindings and what its
 * methods return. `extends "res://base.gd"` waits for a file, `$Panel` and an
 * autoload scene for what is attached where, `Types.save()` for a class_name,
 * `Bus.fired.connect` for a signal, and `_make().plan()` for what `_make`
 * returns. Null without Godot files.
 */
export function godotStructureText(queries: Pick<QueryBuilder, 'getFilePathsByLanguages' | 'getNodesByKindAndLanguage'>): string | null {
  const files = queries.getFilePathsByLanguages(['gdscript', 'godot_resource']);
  if (files.length === 0) return null;
  const attached = queries.getNodesByKindAndLanguage('component', 'godot_resource')
    .filter((n) => n.returnType).map((n) => `${n.qualifiedName}=${n.returnType}`);
  const classes = queries.getNodesByKindAndLanguage('class', 'gdscript')
    .map((n) => `${n.filePath}|${n.qualifiedName}|${n.isExported ? 'global' : ''}|${n.signature ?? ''}`);
  // A signal's use is filed under `emit` or `connect`, so a signal coming or
  // going wakes nothing by its name; a binding's type is read by what inherits it.
  const members = (['field', 'property', 'constant'] as const)
    .flatMap((kind) => queries.getNodesByKindAndLanguage(kind, 'gdscript'))
    .filter((n) => n.returnType || n.decorators?.includes('signal'))
    .map((n) => `${n.qualifiedName}:${n.returnType ?? 'signal'}`);
  // A call's result is a receiver, so what a method returns is read by its callers' chains.
  const returns = (['method', 'function'] as const)
    .flatMap((kind) => queries.getNodesByKindAndLanguage(kind, 'gdscript'))
    .filter((n) => n.returnType).map((n) => `${n.qualifiedName}():${n.returnType}`);
  return [...files.sort(), ...attached.sort(), ...classes.sort(), ...members.sort(), ...returns.sort()].join('\n');
}

/** Godot's scene nodes, read once per generation of the node list. */
interface SceneIndex {
  /** Script file -> the scene files it is attached to a node of. */
  scenesOfScript: Map<string, string[]>;
  /** Scene file -> what runs on its root node, as written. */
  rootOfScene: Map<string, string>;
  /** Scene file -> a node's path, or any tail of it -> the nodes there. */
  atPathInScene: Map<string, Map<string, Node[]>>;
  /** Project directory -> the same, keeping two: one more says only that it isn't the one there is. */
  atPathInProject: Map<string, Map<string, Node[]>>;
}

const sceneIndexes = new WeakMap<readonly Node[], SceneIndex>();

function scenePathOf(node: Node): string | undefined {
  return node.qualifiedName.split('::node:')[1];
}

function addAtPath(index: Map<string, Map<string, Node[]>>, where: string, at: string, node: Node, keep = Infinity): void {
  let paths = index.get(where);
  if (!paths) index.set(where, paths = new Map());
  const nodes = paths.get(at);
  if (!nodes) paths.set(at, [node]);
  else if (nodes.length < keep) nodes.push(node);
}

function sceneIndexOf(ctx: ResolutionContext): SceneIndex {
  const components = ctx.getNodesByKind('component');
  let index = sceneIndexes.get(components);
  if (index) return index;
  index = { scenesOfScript: new Map(), rootOfScene: new Map(), atPathInScene: new Map(), atPathInProject: new Map() };
  const projectOfScene = new Map<string, string>();
  for (const node of components) {
    if (node.language !== 'godot_resource') continue;
    const scenePath = scenePathOf(node);
    if (scenePath === undefined) continue;
    let project = projectOfScene.get(node.filePath);
    if (project === undefined) projectOfScene.set(node.filePath, project = projectDir(node.filePath, ctx));
    for (let at = scenePath, slash = 0; slash >= 0; slash = at.indexOf('/'), at = at.slice(slash + 1)) {
      addAtPath(index.atPathInScene, node.filePath, at, node);
      addAtPath(index.atPathInProject, project, at, node, 2);
    }
    if (!node.returnType) continue;
    if (!scenePath.includes('/')) index.rootOfScene.set(node.filePath, node.returnType);
    if (!node.returnType.endsWith('.gd')) continue;
    const script = gdscriptPath(node.returnType, node.filePath, ctx);
    if (!script) continue;
    const scenes = index.scenesOfScript.get(script);
    if (!scenes) index.scenesOfScript.set(script, [node.filePath]);
    else if (!scenes.includes(node.filePath)) scenes.push(node.filePath);
  }
  sceneIndexes.set(components, index);
  return index;
}

/** The script file `specifier` runs: itself, or the script on the root of a scene, through any scene that instances another. */
function scriptAt(specifier: string, fromFile: string, ctx: ResolutionContext): string | null {
  let written = specifier;
  let from = fromFile;
  const roots = sceneIndexOf(ctx).rootOfScene;
  for (let depth = 0; depth < 8; depth++) {
    const file = gdscriptPath(written, from, ctx);
    if (!file || written.endsWith('.gd')) return file;
    const root = written.endsWith('.tscn') ? roots.get(file) : undefined;
    if (!root) return null;
    written = root;
    from = file;
  }
  return null;
}

/**
 * The script an autoload value runs: `*res://a.gd`, or the script on the root
 * of `*res://a.tscn`. A value without `*` isn't a global name, and a `uid://`
 * value would need the project's uid table, which isn't indexed.
 */
function autoloadScript(value: string, ref: UnresolvedRef, ctx: ResolutionContext): string | null {
  const written = /^"\*(res:\/\/[^"\r\n]+)"[ \t]*$/.exec(value)?.[1];
  return written ? scriptAt(written, ref.filePath, ctx) : null;
}

export function gdscriptPath(specifier: string, fromFile: string, ctx: ResolutionContext): string | null {
  let target: string;
  if (specifier.startsWith('res://')) {
    // res:// is relative to the nearest Godot project, including in monorepos.
    const dir = projectDir(fromFile, ctx);
    const relative = path.posix.normalize(specifier.slice(6));
    if (relative === '..' || relative.startsWith('../') || path.posix.isAbsolute(relative)) return null;
    target = path.posix.join(dir, relative);
  } else if (!specifier.includes('://') && !path.posix.isAbsolute(specifier)) {
    target = path.posix.join(path.posix.dirname(fromFile), specifier);
  } else return null;
  target = path.posix.normalize(target);
  if (target === '..' || target.startsWith('../') || path.posix.isAbsolute(target)) return null;
  return ctx.getNodesInFile(target).some((n) => n.kind === 'file') ? target : null;
}

function ownerOf(ref: UnresolvedRef, ctx: ResolutionContext): Node | undefined {
  const caller = ctx.getNodeById?.(ref.fromNodeId);
  return ctx.getNodesInFile(ref.filePath)
    .filter((n) => n.kind === 'class' && n.language === 'gdscript' &&
      (caller ? caller.id === n.id || caller.qualifiedName.startsWith(`${n.qualifiedName}::`)
        : n.startLine <= ref.line && n.endLine >= ref.line))
    .sort((a, b) => b.qualifiedName.length - a.qualifiedName.length)[0];
}

function scriptClass(file: string, ctx: ResolutionContext): Node | undefined {
  return ctx.getNodesInFile(file).filter((n) => n.kind === 'class' && n.language === 'gdscript')
    .sort((a, b) => a.qualifiedName.length - b.qualifiedName.length)[0];
}

const isBinding = (n: Node): boolean => n.kind === 'constant' || n.kind === 'field' || n.kind === 'property';

/** A type as written, read where it is written. */
interface Written { type: string; from: UnresolvedRef }

/**
 * What a value is as a receiver chain walks it: an instance of a class, a typed
 * Array or Dictionary, whose element types are read where they are written, or
 * a value declared as one of the engine classes scripts commonly extend.
 */
type Walked = { cls: Node } | { elements: Written } | { keys: Written; values: Written } | { engine: string };

/**
 * The engine classes a script commonly extends, so that a value declared as
 * one may well be a project script carrying a signal (`other: Node` ->
 * `other.died`). A more specific engine type, `Timer` or `Tween`, has the
 * engine's own signals.
 */
const GENERIC_BASES: ReadonlySet<string> = new Set(['Object', 'Node', 'RefCounted']);

/** The engine roots a value declared as `Node` never holds. */
const NON_NODE_ROOTS: ReadonlySet<string> = new Set(['Object', 'RefCounted', 'Resource']);

const classOf = (walked: Walked | undefined): Node | undefined => (walked && 'cls' in walked ? walked.cls : undefined);

/** Split at the `separator`s outside brackets: `Key, Array[Wall]`, `Dictionary[K, T.Inner][].area`. */
function splitOutsideBrackets(written: string, separator: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < written.length; i++) {
    const ch = written[i];
    if (ch === '[') depth++;
    else if (ch === ']') depth--;
    else if (ch === separator && depth === 0) {
      parts[parts.length] = written.slice(start, i);
      start = i + 1;
    }
  }
  parts[parts.length] = written.slice(start);
  return parts;
}

/** `Array[T]` and `Dictionary[K, V]` as written; null for any other type. */
function collectionType(written: string, from: UnresolvedRef): Walked | null {
  const generic = /^(Array|Dictionary)\[([\s\S]*)\]$/.exec(written.trim());
  if (!generic) return null;
  const args = splitOutsideBrackets(generic[2]!, ',').map((a) => a.trim());
  if (generic[1] === 'Array' && args.length === 1) return { elements: { type: args[0]!, from } };
  if (generic[1] === 'Dictionary' && args.length === 2) return { keys: { type: args[0]!, from }, values: { type: args[1]!, from } };
  return null;
}

/** How deep bindings may read each other's types: `var a = b.f()` where `b` is inherited. */
const MAX_BINDING_DEPTH = 16;
let bindingDepth = 0;

/**
 * What a binding holds or a method returns, as seen from where it is declared:
 * a written type, a script path, or the receiver the extractor read off its
 * initializer (`self._make()`, `Wall`, `Array[Wall][]`).
 */
function bindingType(binding: Node, ref: UnresolvedRef, ctx: ResolutionContext): Walked | undefined {
  const type = binding.returnType;
  if (!type || bindingDepth >= MAX_BINDING_DEPTH) return undefined;
  const from = { ...ref, fromNodeId: binding.id, filePath: binding.filePath };
  bindingDepth++;
  try {
    return receiverType(type, from, ctx, false);
  } finally {
    bindingDepth--;
  }
}

/** `name`, seen from `ref`. Only `inherited` looks in base classes, which finding a base class itself must not. */
function classNamed(name: string, ref: UnresolvedRef, ctx: ResolutionContext, inherited = true): Node | undefined {
  return classOf(typeNamed(name, ref, ctx, inherited));
}

/** What `name` is, seen from `ref`: a class, a typed collection, or what a binding of that name holds. */
function typeNamed(name: string, ref: UnresolvedRef, ctx: ResolutionContext, inherited = true): Walked | undefined {
  const collection = collectionType(name, ref);
  if (collection) return collection;
  const found = (cls: Node | undefined): Walked | undefined => cls && { cls };
  // `res://a.gd`, and `res://a.gd.Inner` for `extends "res://a.gd".Inner`.
  const scriptPath = /^(.*\.gd)((?:\.\p{ID_Continue}+)*)$/u.exec(name);
  if (scriptPath || name.includes('/')) {
    const file = gdscriptPath(scriptPath?.[1] ?? name, ref.filePath, ctx);
    return found(innerClass(file ? scriptClass(file, ctx) : undefined, scriptPath?.[2]?.slice(1), ctx));
  }
  // `Types.Foo`: an inner class of what the first name is.
  const dot = name.indexOf('.');
  if (dot > 0) return found(innerClass(classNamed(name.slice(0, dot), ref, ctx, inherited), name.slice(dot + 1), ctx));
  // A class sees its own bindings and inner classes, then each outer class's
  // constants and inner classes: never an outer class's instance fields.
  const inFile = ctx.getNodesInFile(ref.filePath);
  const inFileClasses = new Map(inFile.filter((n) => n.kind === 'class').map((n) => [n.qualifiedName, n]));
  const own = ownerOf(ref, ctx);
  const script = scriptClass(ref.filePath, ctx);
  for (let scope = own; scope; scope = inFileClasses.get(scope.qualifiedName.slice(0, scope.qualifiedName.lastIndexOf('::')))) {
    const inner = inFileClasses.get(`${scope.qualifiedName}::${name}`);
    if (inner) return { cls: inner };
    // A script without class_name has no name: its node's is only its file's.
    if (scope.name === name && (scope !== script || scope.isExported)) return { cls: scope };
    // An enum of that name, the scope's own or an outer class's, is no class: `enum Door` hides
    // `class_name Door`, and so does a value of an unnamed enum, `enum { Door }`, which is the scope's.
    const binding = inFile.find((n) => n.qualifiedName === `${scope!.qualifiedName}::${name}` &&
      (n.kind === 'constant' || n.kind === 'enum' || n.kind === 'enum_member' || (isBinding(n) && scope === own)));
    if (binding) return isBinding(binding) ? bindingType(binding, ref, ctx) : undefined;
  }
  const config = ctx.readFile(path.posix.join(projectDir(ref.filePath, ctx), GODOT_PROJECT_FILE));
  for (const line of config ? godotAutoloadSection(config).split(/\r?\n/) : []) {
    const eq = line.indexOf('=');
    if (eq > 0 && line.slice(0, eq).trim() === name) {
      const file = autoloadScript(line.slice(eq + 1).trim(), ref, ctx);
      return found(file ? scriptClass(file, ctx) : undefined);
    }
  }
  const classes = ctx.getNodesByName(name).filter((n) => n.language === 'gdscript' && n.kind === 'class' && n.isExported &&
    projectDir(n.filePath, ctx) === projectDir(ref.filePath, ctx));
  if (classes.length === 1) return { cls: classes[0]! };
  if (classes.length === 0 && GENERIC_BASES.has(name)) return { engine: name };
  if (!inherited || classes.length > 1) return undefined;
  // What a base class declares, after the global names so that finding a base can't come back here.
  const seen = new Set<string>();
  for (let base = own && parentOf(own, ref, ctx); base && !seen.has(base.id); base = parentOf(base, ref, ctx)) {
    seen.add(base.id);
    const qualified = `${base.qualifiedName}::${name}`;
    const binding = ctx.getNodesInFile(base.filePath).find((n) => n.qualifiedName === qualified && isBinding(n));
    if (binding) return bindingType(binding, ref, ctx);
  }
  return undefined;
}

function innerClass(outermost: Node | undefined, parts: string | undefined, ctx: ResolutionContext): Node | undefined {
  let cls = outermost;
  for (const part of parts ? parts.split('.') : []) {
    const outer: Node | undefined = cls;
    cls = outer && ctx.getNodesInFile(outer.filePath).find((n) => n.kind === 'class' && n.qualifiedName === `${outer.qualifiedName}::${part}`);
  }
  return cls;
}

function parentOf(cls: Node, ref: UnresolvedRef, ctx: ResolutionContext): Node | undefined {
  const written = cls.signature?.replace(/^extends\s+/, '').trim();
  if (!written) return undefined;
  const literal = /^(["'])(.*?)\1(.*)$/.exec(written);
  return classNamed(literal ? literal[2]! + literal[3]!.trim() : written, { ...ref, fromNodeId: cls.id, filePath: cls.filePath }, ctx, false);
}

/** What `name` read on an object of `cls` is: an inner class, or the type of a binding, its bases' included. */
function memberType(cls: Node, name: string, ref: UnresolvedRef, ctx: ResolutionContext): Walked | undefined {
  const seen = new Set<string>();
  for (let base: Node | undefined = cls; base && !seen.has(base.id) && seen.size < 32; base = parentOf(base, ref, ctx)) {
    seen.add(base.id);
    const qualified = `${base.qualifiedName}::${name}`;
    const found = ctx.getNodesInFile(base.filePath).find((n) => n.qualifiedName === qualified && (n.kind === 'class' || isBinding(n)));
    if (found) return found.kind === 'class' ? { cls: found } : bindingType(found, ref, ctx);
  }
  return undefined;
}

/** The Array methods that give an element, and those that give an Array of the same elements. */
const ARRAY_ELEMENT_METHODS: ReadonlySet<string> = new Set(['front', 'back', 'get', 'max', 'min', 'pick_random', 'pop_at', 'pop_back', 'pop_front']);
const ARRAY_SAME_METHODS: ReadonlySet<string> = new Set(['duplicate', 'filter', 'slice']);

function writtenAt(written: Written, ctx: ResolutionContext): Walked | undefined {
  return typeNamed(written.type, written.from, ctx, false);
}

/** What calling `name` on what `walked` is gives. */
function callType(walked: Walked, name: string, ref: UnresolvedRef, ctx: ResolutionContext): Walked | undefined {
  if ('engine' in walked) return undefined;
  if ('cls' in walked) {
    if (name === 'new') return walked;
    const method = memberOf(walked.cls, name, { ...ref, referenceKind: 'calls' }, ctx);
    return method && bindingType(method, ref, ctx);
  }
  if (ARRAY_SAME_METHODS.has(name)) return walked;
  if ('elements' in walked) return ARRAY_ELEMENT_METHODS.has(name) ? writtenAt(walked.elements, ctx) : undefined;
  if (name === 'get' || name === 'get_or_add') return writtenAt(walked.values, ctx);
  if (name === 'keys') return { elements: walked.keys };
  if (name === 'values') return { elements: walked.values };
  return undefined;
}

/** `[]` takes an Array's element or a Dictionary's value; `[*]`, what iterating gives, a Dictionary's key instead. */
function elementType(walked: Walked | undefined, iterated: boolean, ctx: ResolutionContext): Walked | undefined {
  if (!walked || 'cls' in walked || 'engine' in walked) return undefined;
  if ('elements' in walked) return writtenAt(walked.elements, ctx);
  return writtenAt(iterated ? walked.keys : walked.values, ctx);
}

/** Each `[]` and `[*]` a link or a head ends with. */
function elementSteps(link: string): { name: string; steps: boolean[] } {
  const steps: boolean[] = [];
  let name = link;
  for (let step = /\[\*?\]$/.exec(name); step; step = /\[\*?\]$/.exec(name)) {
    steps.unshift(step[0] === '[*]');
    name = name.slice(0, step.index);
  }
  return { name, steps };
}

/** One link of a receiver chain: `x` reads a member, `m()` calls a method, then each `[]` or `[*]` takes an element. */
function linkType(walked: Walked | undefined, link: string, ref: UnresolvedRef, ctx: ResolutionContext): Walked | undefined {
  const { name, steps } = elementSteps(link);
  if (name.endsWith('()')) walked = walked && callType(walked, name.slice(0, -2), ref, ctx);
  else if (name) walked = walked && 'cls' in walked ? memberType(walked.cls, name, ref, ctx) : undefined;
  for (const iterated of steps) walked = elementType(walked, iterated, ctx);
  return walked;
}

/** A receiver chain longer than this, in links after its head, is never walked. */
const MAX_RECEIVER_LINKS = 8;

/**
 * What `instantiate()` on a scene makes: its root node, an instance of the script
 * on it, through any scene the root instances. Nothing when the root has no script.
 */
function sceneInstanceClass(scene: string, ref: UnresolvedRef, ctx: ResolutionContext): Node | undefined {
  const script = scriptAt(scene, ref.filePath, ctx);
  return script ? scriptClass(script, ctx) : undefined;
}

function receiverClass(receiver: string, ref: UnresolvedRef, ctx: ResolutionContext): Node | undefined {
  return classOf(receiverType(receiver, ref, ctx));
}

/**
 * What a receiver as the extractor files it is: a head, then `.field` for a
 * member read, `.method()` for what a call returns, and `[]` or `[*]` for an
 * element of a typed collection (`Play.battle`, `self._make()`,
 * `res://a.gd.Inner`, `res://a.tscn.instantiate()`, `Array[Wall][]`). A link
 * that ends in an engine or unknown type ends the walk with nothing.
 */
function receiverType(receiver: string, ref: UnresolvedRef, ctx: ResolutionContext, inherited = true): Walked | undefined {
  const filePath = /^(.*\.(?:gd|tscn))((?:\.\p{ID_Continue}+(?:\(\))?(?:\[\*?\])*)*)$/u.exec(receiver);
  if (!filePath && receiver.includes('/') && !receiver.includes('[')) return typeNamed(receiver, ref, ctx, inherited);
  const [written, ...links] = filePath ? [filePath[1]!, ...splitOutsideBrackets(filePath[2]!, '.').slice(1)] : splitOutsideBrackets(receiver, '.');
  if (links.length > MAX_RECEIVER_LINKS) return undefined;
  // `walls[0]` on a typed `walls`: the head's own `[]`s are taken after it.
  const { name: head, steps } = elementSteps(written!);
  const own = ownerOf(ref, ctx);
  // A scene itself is a PackedScene, which has no members of the project's.
  const scene = head.endsWith('.tscn');
  if (scene && links.shift() !== 'instantiate()') return undefined;
  const cls = head === 'self' ? own : head === 'super' ? own && parentOf(own, ref, ctx)
    : scene ? sceneInstanceClass(head, ref, ctx) : undefined;
  let walked: Walked | undefined = cls ? { cls } : head === 'self' || head === 'super' || scene ? undefined : typeNamed(head, ref, ctx, inherited);
  for (const iterated of steps) walked = elementType(walked, iterated, ctx);
  for (const link of links) walked = linkType(walked, link, ref, ctx);
  return walked;
}

function memberOf(cls: Node | undefined, name: string, ref: UnresolvedRef, ctx: ResolutionContext, seen = new Set<string>()): Node | undefined {
  if (!cls || seen.has(cls.id) || seen.size >= 32) return undefined;
  seen.add(cls.id);
  const members = ctx.getNodesInFile(cls.filePath).filter((n) => n.name === name && n.qualifiedName === `${cls.qualifiedName}::${name}` &&
    (ref.referenceKind === 'calls' || ref.referenceKind === 'function_ref'
      ? n.kind === 'method' || n.kind === 'function'
      : n.kind === 'field' && n.decorators?.includes('signal')));
  if (members.length === 1) return members[0];
  if (members.length > 1) return undefined;
  return memberOf(parentOf(cls, ref, ctx), name, ref, ctx, seen);
}

/** What a signal reference does with its signal, from the name the extractor filed it under. */
export function signalUseOf(referenceName: unknown): 'emit' | 'connect' | null {
  if (typeof referenceName !== 'string') return null;
  return referenceName.endsWith('.emit') ? 'emit' : referenceName.endsWith('.connect') ? 'connect' : null;
}

/**
 * The scene nodes a `$::Panel::Label` reference names, at that path below any
 * node. The scenes the script is attached to know the path; any other scene only
 * has a node of that name, so it answers only when it is the one there is.
 */
function nodesAtScenePath(ref: UnresolvedRef, ctx: ResolutionContext): Node[] {
  const wanted = ref.referenceName.slice(SCENE_PATH_PREFIX.length).split('::').join('/');
  const index = sceneIndexOf(ctx);
  const attached = (index.scenesOfScript.get(ref.filePath) ?? [])
    .flatMap((scene) => index.atPathInScene.get(scene)?.get(wanted) ?? []);
  if (attached.length > 0) return attached.sort((a, b) => a.filePath.localeCompare(b.filePath));
  const elsewhere = index.atPathInProject.get(projectDir(ref.filePath, ctx))?.get(wanted) ?? [];
  return elsewhere.length === 1 ? elsewhere : [];
}

function resolved(ref: UnresolvedRef, targets: Node[]): ResolvedRef | null {
  const [first, ...rest] = targets;
  if (!first) return null;
  return {
    original: ref, targetNodeId: first.id, confidence: 1, resolvedBy: 'exact-match',
    ...(rest.length > 0 ? { alsoTargets: rest.map((n) => ({ targetNodeId: n.id })) } : {}),
  };
}

function fileNodeAt(specifier: string, ref: UnresolvedRef, ctx: ResolutionContext): ResolvedRef | null {
  const file = gdscriptPath(specifier, ref.filePath, ctx);
  return resolved(ref, file ? ctx.getNodesInFile(file).filter((n) => n.kind === 'file') : []);
}

function matchScopedReference(ref: UnresolvedRef, ctx: ResolutionContext): ResolvedRef | null {
  if (ref.referenceKind === 'imports') return fileNodeAt(ref.referenceName, ref, ctx);
  if (ref.referenceKind === 'extends') {
    const cls = classNamed(ref.referenceName, ref, ctx);
    return resolved(ref, cls ? [cls] : []);
  }
  if (ref.referenceKind === 'instantiates') {
    // `.new()` makes one of the class and runs the `_init` it has, its own or inherited.
    const cls = receiverClass(ref.referenceName, ref, ctx);
    const init = cls && memberOf(cls, '_init', { ...ref, referenceKind: 'calls' }, ctx);
    return resolved(ref, cls ? [cls, ...(init ? [init] : [])] : []);
  }
  if (ref.referenceKind === 'references' && ref.referenceName.startsWith(SCENE_PATH_PREFIX)) {
    return resolved(ref, nodesAtScenePath(ref, ctx));
  }
  const use = ref.referenceKind === 'references' ? signalUseOf(ref.referenceName) : null;
  // No other `references` is filed from a script.
  if (ref.referenceKind === 'references' && !use) return null;
  const written = use ? ref.referenceName.slice(0, -(use.length + 1)) : ref.referenceName;
  const dot = written.lastIndexOf('.');
  const receiver = dot < 0 ? 'self' : written.slice(0, dot);
  const name = written.slice(dot + 1);
  if (use) return signalUse(ref, use, receiver, name, written, ctx);
  const target = memberOf(receiverClass(receiver, ref, ctx), name, ref, ctx);
  return resolved(ref, target ? [target] : []);
}

/**
 * A signal's use, or the call of a project method the call site runs instead.
 * `emit_signal("s")` and `connect("s", h)`, filed as `&s`, run a project method
 * of that name on what they are called on, before any signal. `out.emit(v)`
 * with no signal there runs the project's method named `emit` or `connect` on
 * what `out` is.
 */
function signalUse(ref: UnresolvedRef, use: 'emit' | 'connect', receiver: string, name: string, written: string, ctx: ResolutionContext): ResolvedRef | null {
  const call = { ...ref, referenceKind: 'calls' as const };
  const byString = name.startsWith('&');
  const signalName = byString ? name.slice(1) : name;
  const asCall = (method: Node | undefined): ResolvedRef | null => (method ? { ...resolved(ref, [method])!, edgeKind: 'calls' } : null);
  const walked = receiverType(receiver, ref, ctx);
  if (byString) {
    const method = asCall(memberOf(classOf(walked), use === 'emit' ? 'emit_signal' : 'connect', call, ctx));
    if (method) return method;
  }
  const signal = memberOf(classOf(walked), signalName, ref, ctx);
  if (signal) return resolved(ref, [signal]);
  const method = byString ? null : asCall(memberOf(receiverClass(written, call, ctx), use, call, ctx));
  return method ?? signalByName(walked, signalName, ref, ctx);
}

/** The engine class a project class's `extends` chain ends on: `RefCounted` when it states none. */
function engineRoot(cls: Node, ref: UnresolvedRef, ctx: ResolutionContext): string {
  let last = cls;
  const seen = new Set<string>([cls.id]);
  for (let base = parentOf(cls, ref, ctx); base && !seen.has(base.id) && seen.size < 32; base = parentOf(base, ref, ctx)) {
    seen.add(base.id);
    last = base;
  }
  const written = /^extends\s+(.+)$/.exec(last.signature ?? '')?.[1]?.trim();
  return written && /^[\p{ID_Start}_]\p{ID_Continue}*$/u.test(written) ? written : 'RefCounted';
}

/**
 * A signal on a value declared as a generic engine class (`other: Node`): the
 * one signal of that name in the project, on a script whose engine root fits
 * the declared class. Two or more such signals, and a value of any other engine
 * class, give nothing: a type test that narrows the value to a class (`if
 * other is Player:`) reads it by that class instead.
 */
function signalByName(walked: Walked | undefined, name: string, ref: UnresolvedRef, ctx: ResolutionContext): ResolvedRef | null {
  if (!walked || !('engine' in walked)) return null;
  const declared = walked.engine;
  const project = projectDir(ref.filePath, ctx);
  const signals = ctx.getNodesByName(name).filter((n) => {
    if (n.kind !== 'field' || n.language !== 'gdscript' || !n.decorators?.includes('signal')) return false;
    if (projectDir(n.filePath, ctx) !== project) return false;
    const ownerName = n.qualifiedName.slice(0, n.qualifiedName.lastIndexOf('::'));
    const owner = ctx.getNodesInFile(n.filePath).find((c) => c.kind === 'class' && c.qualifiedName === ownerName);
    const root = owner ? engineRoot(owner, ref, ctx) : 'RefCounted';
    // A value declared as `Node` holds a node, so its signal is a node script's.
    return declared === 'Object' || root === declared || (declared === 'Node' && !NON_NODE_ROOTS.has(root));
  });
  return signals.length === 1 ? { ...resolved(ref, signals)!, confidence: 0.7 } : null;
}

/** A scene's `[connection]` handler, a `res://` path, or a resource's `script_class`. */
function matchSceneReference(ref: UnresolvedRef, ctx: ResolutionContext): ResolvedRef | null | undefined {
  if (ref.referenceKind === 'calls') {
    const at = ref.referenceName.lastIndexOf('::');
    const script = at > 0 ? scriptAt(ref.referenceName.slice(0, at), ref.filePath, ctx) : null;
    const target = script ? memberOf(scriptClass(script, ctx), ref.referenceName.slice(at + 2), ref, ctx) : undefined;
    return resolved(ref, target ? [target] : []);
  }
  if (ref.referenceKind !== 'references') return undefined;
  if (ref.referenceName.startsWith('res://')) return fileNodeAt(ref.referenceName, ref, ctx);
  const cls = classNamed(ref.referenceName, ref, ctx);
  return resolved(ref, cls ? [cls] : []);
}

/** The reference kinds a script's own scope answers. */
const GDSCRIPT_SCOPED_KINDS: ReadonlySet<ReferenceKind> = new Set<ReferenceKind>([
  'calls', 'references', 'function_ref', 'imports', 'extends', 'instantiates',
]);

/**
 * What a Godot reference resolves to, null for nothing, undefined when it isn't
 * one this file answers and the shared strategies should look at it.
 */
export function matchGodotReference(ref: UnresolvedRef, ctx: ResolutionContext): ResolvedRef | null | undefined {
  if (ref.language === 'godot_resource') return matchSceneReference(ref, ctx);
  if (ref.language !== 'gdscript') return undefined;
  // `@abstract`, `@export`, `@onready`: GDScript has no annotations of a
  // project's own, so a method called `abstract` is never what one means.
  if (ref.referenceKind === 'decorates') return null;
  return GDSCRIPT_SCOPED_KINDS.has(ref.referenceKind) ? matchScopedReference(ref, ctx) : undefined;
}
