import { beforeAll, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { resolveMethodOnType, rubyAncestry, rubyClassMethodOf } from '../src/resolution/name-matcher';
import type { ResolutionContext, UnresolvedRef } from '../src/resolution/types';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['ruby']);
});

const filePath = 'models.rb';

// File order can differ from the order in which names resolve, including for reopened classes.
function rubyContext(lines: string[], nodes = extractFromSource(filePath, lines.join('\n'), 'ruby').nodes): ResolutionContext {
  const byName = Map.groupBy(nodes, n => n.name);
  const byQualifiedName = Map.groupBy(nodes, n => n.qualifiedName);
  const fileNodes = [...nodes].reverse();
  return {
    getNodesInFile: () => fileNodes,
    getNodesByName: (name: string) => byName.get(name) ?? [],
    getNodesByQualifiedName: (qn: string) => byQualifiedName.get(qn) ?? [],
    getFileLines: () => lines,
  } as ResolutionContext;
}

it('finds inherited Ruby methods without visiting every declaration for each class or nested include', () => {
  const count = 512;
  const lines = [
    'module Shared', '  def run; end', '  def save; end', 'end',
    'module Override', '  def run; end', 'end',
    'module PrivateMix', '  def inner_only; end', 'end',
    'class Parent',
    '  include Shared',
    '  module First', '    include PrivateMix', '  end',
  ];
  for (let i = 0; i < count; i++) lines.push(`  class C${i}`, '    include Shared', '  end');
  lines.push('  class Inner', '    include PrivateMix', '  end', '  prepend Override', 'end', '');
  const { nodes } = extractFromSource(filePath, lines.join('\n'), 'ruby');

  // Count reads through the name lookups too, so a linear scan comparing
  // every earlier span to the declaration's start line is visible.
  let visits = 0;
  const context = rubyContext(lines, nodes.map(n => ({
    ...n,
    get startLine() { visits++; return n.startLine; },
  })));
  const target = (type: string, name: string) => {
    const ref: UnresolvedRef = {
      filePath, language: 'ruby', fromNodeId: 'caller', line: lines.length, column: 0,
      referenceName: name, referenceKind: 'calls',
    };
    const id = resolveMethodOnType(type, name, ref, context, 1, 'instance-method')?.targetNodeId;
    return nodes.find(n => n.id === id)?.qualifiedName;
  };

  expect([...rubyAncestry('Parent', context, true)]).toEqual(['Override', 'Parent', 'Shared']);
  expect([...rubyAncestry('Parent::First', context, true)]).toEqual(['Parent::First', 'PrivateMix']);
  expect([...rubyAncestry('Parent::Inner', context, true)]).toEqual(['Parent::Inner', 'PrivateMix']);
  for (let i = 0; i < count; i++) {
    const qn = `Parent::C${i}`;
    expect([...rubyAncestry(qn, context, true)]).toEqual([qn, 'Shared']);
  }
  expect(target('Parent::C511', 'run')).toBe('Shared::run');
  expect(target('Parent', 'save')).toBe('Shared::save');
  expect(target('Parent', 'run')).toBe('Override::run');
  expect(target('Parent::Inner', 'inner_only')).toBe('PrivateMix::inner_only');
  expect(target('Parent', 'inner_only')).toBeUndefined();
  expect(visits).toBeLessThan(64 * nodes.length);
});

it('keeps sibling classes isolated with reverse-ordered file nodes', () => {
  const context = rubyContext([
    'class P',
    '  class A',
    '    include Hidden',
    '  end',
    '  class B',
    '    include Shared',
    '  end',
    'end',
  ]);
  expect([...rubyAncestry('P', context, true)]).toEqual(['P']);
  expect([...rubyAncestry('P::A', context, true)]).toEqual(['P::A', 'Hidden']);
  expect([...rubyAncestry('P::B', context, true)]).toEqual(['P::B', 'Shared']);
});

it('keeps mixins at their own nesting level and reads prepends after nested bodies', () => {
  const context = rubyContext([
    'class Outer',
    '  include OuterMix',
    '  module Layer',
    '    include LayerMix',
    '    class Inner',
    '      include InnerMix',
    '    end',
    '    prepend LayerOverride',
    '  end',
    '  prepend OuterOverride',
    'end',
  ]);
  expect([...rubyAncestry('Outer', context, true)]).toEqual(['OuterOverride', 'Outer', 'OuterMix']);
  expect([...rubyAncestry('Outer::Layer', context, true)]).toEqual(['LayerOverride', 'Outer::Layer', 'LayerMix']);
  expect([...rubyAncestry('Outer::Layer::Inner', context, true)]).toEqual(['Outer::Layer::Inner', 'InnerMix']);
});

it('combines both declarations of a reopened class without its nested include', () => {
  const context = rubyContext([
    'class Host',
    '  include Original',
    'end',
    'class Host',
    '  class Child',
    '    include PrivateMix',
    '  end',
    '  include Extra',
    '  include Last',
    'end',
  ]);
  expect([...rubyAncestry('Host', context, true)]).toEqual(['Host', 'Original', 'Last', 'Extra']);
  expect([...rubyAncestry('Host::Child', context, true)]).toEqual(['Host::Child', 'PrivateMix']);
});

it('keeps the line-based boundaries when declarations share an opening or closing line', () => {
  const context = rubyContext([
    'class P',
    '  class A',
    '    include Hidden',
    '  end; class B',
    '    include Shared',
    '  end',
    '  include Tail',
    'end',
    'class Outer; class Inner',
    '  include Shared',
    '  end',
    '  include Tail',
    'end',
  ]);
  expect([...rubyAncestry('P', context, true)]).toEqual(['P', 'Tail']);
  expect([...rubyAncestry('P::A', context, true)]).toEqual(['P::A', 'Hidden']);
  expect([...rubyAncestry('P::B', context, true)]).toEqual(['P::B', 'Shared']);
  // A declaration sharing its parent's opening line is outside the strict interior.
  expect([...rubyAncestry('Outer', context, true)]).toEqual(['Outer', 'Tail', 'Shared']);
  expect([...rubyAncestry('Outer::Inner', context, true)]).toEqual(['Outer::Inner', 'Shared']);
});

it('reads the mixin for all nested classes that end on the same line', () => {
  const count = 12;
  const names = Array.from({ length: count }, (_, i) => `C${i}`);
  const context = rubyContext([
    ...names.map(name => `class ${name}`),
    'include ::Shared',
    'end;'.repeat(count),
  ]);
  // The common closing line makes each nested declaration end outside the strict interior.
  for (let i = 0; i < count; i++) {
    const qn = names.slice(0, i + 1).join('::');
    expect([...rubyAncestry(qn, context, true)]).toEqual([qn, 'Shared']);
  }
});

it('resumes reading concern extensions after skipping a nested class inside included do', () => {
  const context = rubyContext([
    'module OuterMethods; def outer_only; end; end',
    'module NestedMethods; def nested_only; end; end',
    'module X; def from_hook; end; end',
    'module LaterMethods; def later_only; end; end',
    'module P',
    '  extend OuterMethods',
    '  included do',
    '    class C',
    '      extend NestedMethods',
    // Deliberately align this class's end with the block opener. Skipping the
    // class steps past the first apparent block end before the next hook.
    '  end',
    '  end',
    '  included do',
    '    extend X',
    '  end',
    '  extend LaterMethods',
    'end',
    'class Host',
    '  include P',
    'end',
  ]);
  expect([...rubyAncestry('P::C', context)]).toEqual(['P::C', 'NestedMethods']);
  expect([...rubyAncestry('P', context)]).toEqual(['P', 'LaterMethods', 'X', 'OuterMethods']);
  expect([...rubyAncestry('Host', context, true)]).toEqual(['Host', 'P']);
  expect(rubyClassMethodOf('Host', 'from_hook', context)?.qualifiedName).toBe('X::from_hook');
  expect(rubyClassMethodOf('P', 'outer_only', context)?.qualifiedName).toBe('OuterMethods::outer_only');
  expect(rubyClassMethodOf('P::C', 'nested_only', context)?.qualifiedName).toBe('NestedMethods::nested_only');
  expect(rubyClassMethodOf('P', 'later_only', context)?.qualifiedName).toBe('LaterMethods::later_only');
  expect(rubyClassMethodOf('Host', 'outer_only', context)).toBeNull();
  expect(rubyClassMethodOf('Host', 'nested_only', context)).toBeNull();
  expect(rubyClassMethodOf('Host', 'later_only', context)).toBeNull();
});
