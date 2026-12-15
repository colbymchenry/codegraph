import { describe, expect, test } from 'vitest';
import { isAssertionLine, sourceCases, testLanguageFamily } from '../src/graph/test-cases';
import { selectTests } from '../src/graph/test-selection';
import type { Node } from '../src/types';

const fixtures = [
  ['tests/test_price.py', 'python', 'test_price', [
    'class TestPrice:',
    '    async def test_price(self):',
    '        assert price() == 1',
    '    def helper(self):',
    '        return 2',
  ], 2, 3],
  ['price_test.go', 'go', 'TestPrice', [
    'func TestPrice(t *testing.T) {',
    '    if price() != 1 {',
    '        t.Fatalf("unexpected price")',
    '    }',
    '}',
  ], 1, 5],
  ['price.test.tsx', 'javascript', 'computes price', [
    'test("computes price", async () => {',
    '  expect(price()).toBe(1);',
    '});',
  ], 1, 3],
  ['src/test/PriceTest.java', 'java', 'price', [
    '    @ParameterizedTest',
    '    void price(int input) {',
    '        assertEquals(1, calculate(input));',
    '    }',
  ], 1, 4],
  ['src/test/PriceTest.kt', 'kotlin', 'computes price', [
    '    @Test',
    '    fun \x60computes price\x60() {',
    '        assertEquals(1, price())',
    '    }',
  ], 1, 4],
  ['src/lib.rs', 'rust', 'price', [
    '    #[tokio::test]',
    '    async fn price() {',
    '        assert_eq!(calculate(), 1);',
    '    }',
  ], 1, 4],
  ['tests/price_test.cpp', 'cpp', 'Price.Computes', [
    'TEST(Price, Computes) {',
    '    EXPECT_EQ(price(), 1);',
    '}',
  ], 1, 3],
  ['spec/price_spec.rb', 'ruby', 'computes price', [
    '  it "computes price" do',
    '    expect(price).to eq(1)',
    '  end',
  ], 1, 3],
  ['tests/PriceTest.php', 'php', 'testPrice', [
    '    public function testPrice(): void {',
    '        self::assertSame(1, price());',
    '    }',
  ], 1, 3],
  ['Tests/PriceTests.swift', 'swift', 'price', [
    '@Test',
    'func price() {',
    '    #expect(calculate() == 1)',
    '}',
  ], 1, 4],
  ['Tests/PriceTests.cs', 'csharp', 'Price', [
    '    [Fact]',
    '    public void Price() {',
    '        Assert.Equal(1, Calculate());',
    '    }',
  ], 1, 4],
  ['src/test/PriceSpec.scala', 'scala', 'computes price', [
    '  "computes price" in {',
    '    assertEquals(price(), 1)',
    '  }',
  ], 1, 3],
] as const;

describe('test case and assertion conventions', () => {
  test.each(fixtures)('%s', (path, family, name, lines, start, end) => {
    expect(testLanguageFamily(path)).toBe(family);
    expect(sourceCases(lines, path, !path.endsWith('.rs'))).toEqual([{ name, start, end }]);
    expect(lines.slice(start - 1, end).some(line => isAssertionLine(line.trim(), family))).toBe(true);
  });

  test('a test source path alone does not turn a helper into a runnable case', () => {
    expect(sourceCases(['def price():', '    return 1'], 'tests/test_price.py', true)).toEqual([]);
    expect(sourceCases(['void helper() {}'], 'tests/PriceTest.java', true)).toEqual([]);
    expect(sourceCases(['fn helper() {}'], 'src/lib.rs', false)).toEqual([]);
  });
});

test('JavaScript changes can select named TypeScript cases through call paths and source matches', () => {
  const appPath = 'src/price.js';
  const testPath = 'tests/Price.test.ts';
  const sources: Record<string, string> = {
    [appPath]: 'export function price() {\n  return 1;\n}',
    [testPath]: 'test("computes price", () => {\n  expect(price()).toBe(1);\n});',
  };
  const makeNode = (id: string, filePath: string, name: string, language: Node['language']): Node => ({
    id, filePath, name, language, qualifiedName: name, startLine: 1, endLine: 3,
    startColumn: 0, endColumn: 0, updatedAt: 0, kind: 'function',
  });
  const app = makeNode('app', appPath, 'price', 'javascript');
  const spec = makeNode('spec', testPath, 'callback', 'typescript');
  const graph = {
    getFiles: () => [{ path: appPath }, { path: testPath }],
    getNodesInFile: (path: string) => path === appPath ? [app] : [spec],
    getCallSites: () => [],
    getFileDependents: () => [],
  };
  const change = [{ path: appPath, status: 'M', ranges: [{ start: 2, count: 1 }] }];
  const settings = { depth: 3, limit: 3, readSource: (path: string) => sources[path],
    isTest: (node: Node) => node.filePath === testPath, isTestPath: (path: string) => path === testPath,
    isCurrent: () => true };
  expect(selectTests(graph, change, settings).candidates[0]).toMatchObject({
    name: 'computes price', reason: 'source-match', assertions: [{ line: 2, text: 'expect(price()).toBe(1);' }],
  });
  const resolved = {
    ...graph,
    getCallSites: (id: string) => id === 'app'
      ? [{ node: spec, edges: [{ source: 'spec', target: 'app', kind: 'calls' as const, line: 2 }] }] : [],
  };
  expect(selectTests(resolved, change, settings).candidates[0]).toMatchObject({
    name: 'computes price', reason: 'call-path', assertionMentions: [2],
  });
});
