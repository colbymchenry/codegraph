import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['lua', 'luau']);
});

describe.each(['lua', 'luau'])('%s anonymous function callers (#3951)', (ext) => {
  it('keeps registration in the enclosing scope and target calls in the callbacks', () => {
    const result = extractFromSource(`main.${ext}`, `local function target() end
local function register(callback) end
local function setup()
    register(function() target() end)
end
register(function() target() end)
setup()
`);
    const file = result.nodes.find((n) => n.kind === 'file')!;
    const setup = result.nodes.find((n) => n.name === 'setup')!;
    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
    const callsFrom = (id: string) => calls.filter((r) => r.fromNodeId === id).map((r) => r.referenceName);
    expect(callsFrom(setup.id)).toEqual(['register']);
    expect(callsFrom(file.id)).toEqual(['register', 'setup']);
    for (const [parent, line] of [[setup, 4], [file, 6]] as const) {
      const callback = result.nodes.find((n) => n.kind === 'function' && n.startLine === line)!;
      expect(callsFrom(callback.id)).toEqual(['target']);
      expect(result.edges).toContainEqual(expect.objectContaining({
        kind: 'contains', source: parent.id, target: callback.id,
      }));
    }
  });

  it('distinguishes nested functions on the same line inside an initializer', () => {
    const result = extractFromSource(`main.${ext}`,
      'local handle = register(function() defer(function() target() end) end)');
    const functions = result.nodes.filter((n) => n.kind === 'function');
    expect(functions).toHaveLength(2);
    const [outer, inner] = functions;
    expect(inner.name).not.toBe(outer.name);
    expect(inner.id).not.toBe(outer.id);
    expect(result.edges).toContainEqual(expect.objectContaining({
      kind: 'contains', source: outer.id, target: inner.id,
    }));
    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
    expect(calls.filter((r) => r.referenceName === 'target').map((r) => r.fromNodeId)).toEqual([inner.id]);
  });

  it('keeps a named table field alongside an unkeyed callback', () => {
    const result = extractFromSource(`main.${ext}`, `local handlers = {
  run = function() direct() end,
  function() deferred() end,
}`);
    const handlers = result.nodes.filter((n) => n.kind === 'method' || n.kind === 'function');
    expect(handlers).toHaveLength(2);
    expect(handlers[0].qualifiedName).toBe('handlers::run');
    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
    expect(calls.map((r) => [r.fromNodeId, r.referenceName])).toEqual([
      [handlers[0].id, 'direct'],
      [handlers[1].id, 'deferred'],
    ]);
  });
});
