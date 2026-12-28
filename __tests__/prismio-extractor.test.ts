import { describe, expect, it } from 'vitest';
import { PrismioExtractor } from '../src/extraction/prismio-extractor';
import { detectLanguage, isLanguageSupported, isGrammarLoaded } from '../src/extraction/grammars';

describe('PrismioExtractor', () => {
  it('registers .psm as the prismio language', () => {
    expect(detectLanguage('src/main.psm')).toBe('prismio');
    expect(isLanguageSupported('prismio')).toBe(true);
    expect(isGrammarLoaded('prismio')).toBe(true);
  });

  it('extracts imports, types, functions, methods, fields, variants, and calls', () => {
    const source = `
import ir.bridge
import {ums_cli, host} from project
from std import {io, string}

// Represents a 2D point.
public struct Point {
    public x: Int,
    public y: Int,
    meta: Meta
}

public enum Color {
    Red,
    Green,
    Blue(Int)
}

public trait Drawable {
    fn draw(self) -> Void
}

impl Drawable for Point {
    public fn draw(self) -> Void {
        let label = "notACall()" // fakeCall()
        renderPoint(self.x, self.y)
        self.flush()
    }
}

public type Alias = Point
let const MAX_POINTS = 100
public const MIN_POINTS = 0

// Helper function
private fn helper(p: Point) -> Meta {
    let msg = "count=\${formatNum(p.x)}"
    return p.meta
}

public extern fn rt_base_alloc(n: Int) -> Ptr
`;

    const result = new PrismioExtractor('src/sample.psm', source).extract();
    expect(result.errors).toEqual([]);

    const byKindAndName = (kind: string, name: string) =>
      result.nodes.find((n) => n.kind === kind && n.name === name);

    // Imports
    expect(byKindAndName('import', 'ir.bridge')).toBeDefined();
    expect(byKindAndName('import', 'project.ums_cli')).toBeDefined();
    expect(byKindAndName('import', 'project.host')).toBeDefined();
    expect(byKindAndName('import', 'std.io')).toBeDefined();
    expect(byKindAndName('import', 'std.string')).toBeDefined();

    // Struct & fields
    const point = byKindAndName('struct', 'Point');
    expect(point).toBeDefined();
    expect(point?.docstring).toBe('Represents a 2D point.');
    expect(point?.visibility).toBe('public');
    expect(point?.isExported).toBe(true);
    expect(byKindAndName('field', 'x')).toBeDefined();
    expect(byKindAndName('field', 'y')).toBeDefined();
    expect(byKindAndName('field', 'meta')).toBeDefined();

    // Enum & variants
    expect(byKindAndName('enum', 'Color')).toBeDefined();
    expect(byKindAndName('enum_member', 'Red')).toBeDefined();
    expect(byKindAndName('enum_member', 'Green')).toBeDefined();
    expect(byKindAndName('enum_member', 'Blue')).toBeDefined();

    // Trait & impl method
    expect(byKindAndName('trait', 'Drawable')).toBeDefined();
    const implDraw = result.nodes.find(
      (n) => n.kind === 'method' && n.qualifiedName === 'src/sample.psm::Point.draw'
    );
    expect(implDraw).toBeDefined();

    // Type alias, constants, functions
    expect(byKindAndName('type_alias', 'Alias')).toBeDefined();
    expect(byKindAndName('constant', 'MAX_POINTS')).toBeDefined();
    expect(byKindAndName('constant', 'MIN_POINTS')).toBeDefined();
    const helper = byKindAndName('function', 'helper');
    expect(helper).toBeDefined();
    expect(helper?.docstring).toBe('Helper function');
    expect(helper?.visibility).toBe('private');
    expect(helper?.returnType).toBe('Meta');
    expect(byKindAndName('function', 'rt_base_alloc')).toBeDefined();

    // Call refs (real calls present, string/comment fake calls absent)
    const callNames = result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => r.referenceName);
    expect(callNames).toContain('renderPoint');
    expect(callNames).toContain('flush');
    expect(callNames).toContain('formatNum');
    expect(callNames).not.toContain('notACall');
    expect(callNames).not.toContain('fakeCall');

    // Trait impl ref
    expect(
      result.unresolvedReferences.some(
        (r) => r.referenceKind === 'implements' && r.referenceName === 'Drawable'
      )
    ).toBe(true);
  });
});
