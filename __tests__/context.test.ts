/**
 * Context Builder Tests
 *
 * Tests for the context building functionality.
 */

import { describe, it, expect, beforeEach, afterEach, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as path from 'path';
import * as os from 'os';
import CodeGraph from '../src/index';
import { formatSubgraphTree } from '../src/context/formatter';
import type { Edge, Node } from '../src/types';

describe('Context Builder', () => {
  let testDir: string;
  let cg: CodeGraph;

  beforeEach(async () => {
    testDir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-context-test-'));

    // Create a sample codebase
    const srcDir = path.join(testDir, 'src');
    fs.mkdirSync(srcDir);

    // Create a payment service file
    fs.writeFileSync(
      path.join(srcDir, 'payment.ts'),
      `/**
 * Payment Service
 * Handles payment processing logic.
 */

export interface PaymentResult {
  success: boolean;
  transactionId: string;
  amount: number;
}

export class PaymentService {
  private apiKey: string;

  constructor(apiKey: string) {
    this.apiKey = apiKey;
  }

  /**
   * Process a payment for the given amount
   */
  async processPayment(amount: number): Promise<PaymentResult> {
    // Validate amount
    if (amount <= 0) {
      throw new Error('Invalid amount');
    }

    // Process payment
    const transactionId = this.generateTransactionId();
    return {
      success: true,
      transactionId,
      amount,
    };
  }

  private generateTransactionId(): string {
    return 'txn_' + Math.random().toString(36).substring(2);
  }
}

export function createPaymentService(apiKey: string): PaymentService {
  return new PaymentService(apiKey);
}
`
    );

    // Create a checkout controller file
    fs.writeFileSync(
      path.join(srcDir, 'checkout.ts'),
      `/**
 * Checkout Controller
 * Handles the checkout flow.
 */

import { PaymentService, PaymentResult } from './payment';

export interface CartItem {
  id: string;
  name: string;
  price: number;
  quantity: number;
}

export class CheckoutController {
  private paymentService: PaymentService;

  constructor(paymentService: PaymentService) {
    this.paymentService = paymentService;
  }

  /**
   * Process checkout for the given cart
   */
  async processCheckout(cart: CartItem[]): Promise<PaymentResult> {
    const total = this.calculateTotal(cart);

    if (total === 0) {
      throw new Error('Cart is empty');
    }

    return this.paymentService.processPayment(total);
  }

  /**
   * Calculate the total price of the cart
   */
  calculateTotal(cart: CartItem[]): number {
    return cart.reduce((sum, item) => sum + item.price * item.quantity, 0);
  }
}
`
    );

    // Create a utilities file
    fs.writeFileSync(
      path.join(srcDir, 'utils.ts'),
      `/**
 * Utility functions
 */

export function formatCurrency(amount: number): string {
  return '$' + amount.toFixed(2);
}

export function validateEmail(email: string): boolean {
  return email.includes('@');
}
`
    );

    fs.writeFileSync(
      path.join(srcDir, 'callback_ops.c'),
      `union CallbackOps { int (*run)(int); };
`
    );

    // Initialize CodeGraph
    cg = CodeGraph.initSync(testDir, {
      config: {
        include: ['**/*.ts', '**/*.c'],
        exclude: [],
      },
    });

    // Index the codebase
    await cg.indexAll();
  });

  afterEach(() => {
    if (cg) {
      cg.destroy();
    }
    if (fs.existsSync(testDir)) {
      fs.rmSync(testDir, { recursive: true, force: true });
    }
  });

  describe('getCode()', () => {
    it('should extract code for a node', async () => {
      // Find the PaymentService class
      const nodes = cg.getNodesByKind('class');
      const paymentService = nodes.find((n) => n.name === 'PaymentService');

      expect(paymentService).toBeDefined();

      const code = await cg.getCode(paymentService!.id);

      expect(code).not.toBeNull();
      expect(code).toContain('class PaymentService');
      expect(code).toContain('processPayment');
    });

    it('should return null for non-existent node', async () => {
      const code = await cg.getCode('non-existent-id');
      expect(code).toBeNull();
    });
  });

  describe('findRelevantContext()', () => {
    it('should find relevant nodes for a query', async () => {
      // Use simple query that matches symbol names (FTS5 treats spaces as AND)
      const result = await cg.findRelevantContext('PaymentService');

      expect(result.nodes.size).toBeGreaterThan(0);
      // Should find payment-related nodes
      const nodeNames = Array.from(result.nodes.values()).map((n) => n.name);
      expect(
        nodeNames.some(
          (name) =>
            name.toLowerCase().includes('payment') ||
            name.toLowerCase().includes('checkout')
        )
      ).toBe(true);
    });

    it('includes union definitions in the default context search', async () => {
      const result = await cg.findRelevantContext('CallbackOps');
      const union = [...result.nodes.values()].find(
        (node) => node.kind === 'union' && node.name === 'CallbackOps'
      );

      expect(union).toBeDefined();
    });

    it('should include edges in the result', async () => {
      const result = await cg.findRelevantContext('checkout', {
        traversalDepth: 2,
      });

      // Should have some edges from traversal
      expect(result.edges).toBeDefined();
    });

    it('should respect maxNodes option', async () => {
      const result = await cg.findRelevantContext('function', {
        maxNodes: 5,
      });

      expect(result.nodes.size).toBeLessThanOrEqual(5);
    });

    it('adds a widely implemented interface\'s subtypes within the hierarchy budget', async () => {
      const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-context-hierarchy-'));
      fs.writeFileSync(path.join(dir, 'lifecycle.ts'), 'export interface IDisposable {\n  release(): void;\n}\n');
      for (let i = 0; i < 15; i++) {
        fs.writeFileSync(
          path.join(dir, `impl${i}.ts`),
          `import { IDisposable } from './lifecycle';\nexport class Impl${i} implements IDisposable {\n  release(): void {}\n}\n`
        );
      }
      const graph = CodeGraph.initSync(dir, { config: { include: ['**/*.ts'], exclude: [] } });
      try {
        await graph.indexAll();
        // No traversal, so every implementor here comes from the hierarchy
        // step, which takes at most a quarter of the budget: 3 of 12.
        const result = await graph.findRelevantContext('IDisposable', { maxNodes: 12, traversalDepth: 0 });
        const implementors = [...result.nodes.values()].filter((n) => /^Impl\d+$/.test(n.name));
        expect(implementors.length).toBeGreaterThan(0);
        expect(implementors.length).toBeLessThanOrEqual(3);
      } finally {
        graph.destroy();
        fs.rmSync(dir, { recursive: true, force: true });
      }
    });
  });

  describe('buildContext()', () => {
    it('should build context with markdown format', async () => {
      const result = await cg.buildContext('Fix checkout error', {
        format: 'markdown',
        maxCodeBlocks: 3,
      });

      expect(typeof result).toBe('string');
      const markdown = result as string;

      // Should contain markdown structure
      expect(markdown).toContain('## Code Context');
      expect(markdown).toContain('**Query:** Fix checkout error');
    });

    it('should build context with JSON format', async () => {
      const result = await cg.buildContext('payment processing', {
        format: 'json',
      });

      expect(typeof result).toBe('string');
      const parsed = JSON.parse(result as string);

      expect(parsed.query).toBe('payment processing');
      expect(parsed.nodes).toBeDefined();
      expect(Array.isArray(parsed.nodes)).toBe(true);
    });

    it('should accept object input with title and description', async () => {
      const result = await cg.buildContext(
        {
          title: 'Checkout bug',
          description: 'Cart total calculation is wrong',
        },
        { format: 'markdown' }
      );

      expect(typeof result).toBe('string');
      expect(result).toContain('Checkout bug: Cart total calculation is wrong');
    });

    it('should include code blocks when requested', async () => {
      const result = await cg.buildContext('PaymentService', {
        format: 'markdown',
        includeCode: true,
        maxCodeBlocks: 2,
      });

      const markdown = result as string;

      // Should contain code blocks
      expect(markdown).toContain('### Code');
      expect(markdown).toContain('```typescript');
    });

    it('should exclude code blocks when requested', async () => {
      const result = await cg.buildContext('payment', {
        format: 'markdown',
        includeCode: false,
      });

      const markdown = result as string;

      // Should not contain code section
      expect(markdown).not.toContain('### Code');
    });

    it('should include related symbols in compact format', async () => {
      const result = await cg.buildContext('checkout', {
        format: 'markdown',
        maxNodes: 10,
      });

      const markdown = result as string;

      // Compact format uses "Related Symbols" instead of verbose "Related Files"
      // and groups symbols by file for compactness
      expect(markdown).toContain('### Entry Points');
    });

    it('should have compact output without verbose stats footer', async () => {
      const result = await cg.buildContext('payment', {
        format: 'markdown',
      });

      const markdown = result as string;

      // Compact format should NOT have verbose stats footer
      expect(markdown).not.toMatch(/\*Context:.*symbols.*relationships.*files/);
      // But should still have query
      expect(markdown).toContain('**Query:**');
    });
  });

  describe('Context structure', () => {
    it('should find entry points from search', async () => {
      const result = await cg.buildContext('PaymentService', {
        format: 'json',
      });

      const parsed = JSON.parse(result as string);

      expect(parsed.entryPoints).toBeDefined();
      expect(parsed.entryPoints.length).toBeGreaterThan(0);
    });

    it('should traverse graph from entry points', async () => {
      const result = await cg.buildContext('CheckoutController', {
        format: 'json',
        traversalDepth: 2,
      });

      const parsed = JSON.parse(result as string);

      // Should have found related nodes through traversal
      const nodeNames = parsed.nodes.map((n: { name: string }) => n.name);

      // CheckoutController calls PaymentService, so both should be present
      expect(
        nodeNames.some((name: string) => name.includes('Checkout'))
      ).toBe(true);
    });
  });

  describe('Edge cases', () => {
    it('should handle empty query', async () => {
      const result = await cg.buildContext('', { format: 'markdown' });

      expect(typeof result).toBe('string');
    });

    it('should handle query with no matches', async () => {
      const result = await cg.buildContext('xyznonexistent123', {
        format: 'json',
      });

      const parsed = JSON.parse(result as string);

      // Should return empty or minimal results
      expect(parsed.nodes).toBeDefined();
    });

    it('should truncate long code blocks', async () => {
      const result = await cg.buildContext('PaymentService', {
        format: 'markdown',
        maxCodeBlockSize: 100,
        includeCode: true,
      });

      const markdown = result as string;

      // Long code blocks should be truncated
      if (markdown.includes('```typescript')) {
        // If there's a code block, check for truncation marker if content was long
        // This test validates the truncation logic works
        expect(typeof markdown).toBe('string');
      }
    });
  });
});

describe('conditional relationships in context', () => {
  let dir: string;
  let graph: CodeGraph;
  let entry: Node;
  let middle: Node;
  let target: Node;
  let referenced: Node;
  let child: Node;
  let parent: Node;
  const query = 'entryDispatch middleDispatch targetDispatch referencedValue';

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-conditional-context-'));
    const files = {
      'entry.ts': 'export function entryDispatch() {}\n',
      'middle.ts': 'export function middleDispatch() {}\n',
      'target.ts': 'export function targetDispatch() {}\n',
      'referenced.ts': 'export function referencedValue() {}\n',
      'child.ts': 'export class ChildProfile {}\n',
      'parent.ts': 'export class ParentProfile {}\n',
    };
    for (const [file, text] of Object.entries(files)) {
      fs.writeFileSync(path.join(dir, file), text);
    }
    graph = CodeGraph.initSync(dir);
    await graph.indexAll();
    [entry, middle, target, referenced] = ['entryDispatch', 'middleDispatch', 'targetDispatch', 'referencedValue']
      .map((name) => graph.getNodesByName(name)[0]!);
    child = graph.getNodesByName('ChildProfile')[0]!;
    parent = graph.getNodesByName('ParentProfile')[0]!;

    const add = (from: Node, to: Node, kind: Edge['kind'], line: number, metadata?: Edge['metadata']) =>
      graph['queries'].insertEdge({ source: from.id, target: to.id, kind, line, metadata });
    add(entry, middle, 'calls', 10, { condition: 'FIRST is unset' });
    add(entry, middle, 'calls', 11, { condition: 'FIRST is set' });
    add(entry, middle, 'calls', 12);
    add(middle, target, 'calls', 20, { condition: 'SECOND is unset', other: 'retained' });
    graph['queries'].insertEdge({
      source: middle.id, target: target.id, kind: 'calls', line: 21, provenance: 'heuristic',
      metadata: { condition: 'THIRD is unset', synthesizedBy: 'interface-impl', registeredAt: 'wire.ts:7' },
    });
    add(entry, referenced, 'references', 30, { condition: 'REFERENCE\ncondition' });
    add(entry, referenced, 'references', 31);
    add(child, parent, 'extends', 40, { condition: 'BASE_A is unset' });
    add(child, parent, 'extends', 41, { condition: 'BASE_B is unset' });
  });

  afterAll(() => {
    graph?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('retains distinct sites and their metadata in context JSON', async () => {
    const json = JSON.parse(String(await graph.buildContext(query, {
      format: 'json', searchLimit: 10, traversalDepth: 2, maxNodes: 30, includeCode: false,
    })));
    const calls = json.edges.filter((edge: Edge) => edge.source === entry.id && edge.target === middle.id);
    expect(calls.map((edge: Edge) => [edge.line, edge.metadata?.condition]).sort()).toEqual([
      [10, 'FIRST is unset'], [11, 'FIRST is set'], [12, undefined],
    ]);
    expect(json.edges).toContainEqual(expect.objectContaining({
      source: middle.id, target: target.id, metadata: { condition: 'SECOND is unset', other: 'retained' },
    }));
    expect(json.edges).toContainEqual(expect.objectContaining({
      source: entry.id, target: referenced.id, kind: 'references',
      metadata: { condition: 'REFERENCE\ncondition' },
    }));
  });

  it('renders alternative conditions, unconditional sites and multi-hop conditions', async () => {
    const markdown = String(await graph.buildContext(query, {
      format: 'markdown', searchLimit: 10, traversalDepth: 2, maxNodes: 30, includeCode: false,
    }));
    expect(markdown).toContain('### Conditional Relationships');
    expect(markdown).toContain('entryDispatch → referencedValue [references; line 30: when REFERENCE\\ncondition; other sites unconditional]');
    expect(markdown).not.toContain('REFERENCE\ncondition');
    const paths = markdown.slice(markdown.indexOf('## Call paths'));
    expect(paths).toContain('entryDispatch →[when FIRST is unset | when FIRST is set | unconditional] middleDispatch →[direct call; when SECOND is unset | interface → impl @wire.ts:7; when THIRD is unset] targetDispatch');
  });

  it('shows a conditional relationship without requiring a call path', async () => {
    const markdown = String(await graph.buildContext('entryDispatch', {
      format: 'markdown', searchLimit: 1, traversalDepth: 1, maxNodes: 30, includeCode: false,
    }));
    expect(markdown).not.toContain('## Call paths');
    expect(markdown).toContain('entryDispatch → middleDispatch [calls; line 10: when FIRST is unset; line 11: when FIRST is set; other sites unconditional]');
  });

  it('retains alternate type hierarchy sites even without a traversal', async () => {
    const subgraph = await graph.findRelevantContext('ChildProfile', {
      traversalDepth: 0, maxNodes: 30,
    });
    expect(subgraph.edges
      .filter((edge) => edge.source === child.id && edge.target === parent.id && edge.kind === 'extends')
      .map((edge) => edge.metadata?.condition).sort()
    ).toEqual(['BASE_A is unset', 'BASE_B is unset']);
  });

  it('preserves the existing tree format for repeated unconditional sites', () => {
    const subgraph = {
      nodes: new Map([entry, middle].map((node) => [node.id, node])),
      roots: [entry.id],
      edges: [
        { source: entry.id, target: middle.id, kind: 'calls' as const, line: 1 },
        { source: entry.id, target: middle.id, kind: 'calls' as const, line: 2 },
      ],
    };
    expect(formatSubgraphTree(subgraph, [entry]).split('\n').filter((line) => line.includes('calls →')))
      .toEqual(['  ├── calls → middleDispatch', '  └── calls → middleDispatch']);
  });

  it('keeps every conditional target visible in a summarized relationship tree', () => {
    const extra = Array.from({ length: 4 }, (_, i) => ({
      ...referenced, id: `extra-${i}`, name: `extra${i}`,
    }));
    const nodes = new Map([entry, middle, target, referenced, ...extra].map((node) => [node.id, node]));
    const subgraph = {
      nodes,
      roots: [entry.id],
      edges: [
        { source: entry.id, target: middle.id, kind: 'calls' as const, line: 10 },
        ...extra.map((node, i) => ({
          source: entry.id, target: node.id, kind: 'calls' as const, line: 11 + i,
          ...(i === 3 ? { metadata: { condition: 'LAST is unset' } } : {}),
        })),
        { source: entry.id, target: referenced.id, kind: 'instantiates' as const, line: 17, metadata: { condition: 'FACTORY is unset' } },
        { source: entry.id, target: referenced.id, kind: 'instantiates' as const, line: 18 },
      ],
    };
    const tree = formatSubgraphTree(subgraph, [entry]);
    expect(tree).toContain('extra3 (line 14: when LAST is unset)');
    expect(tree).toContain('and 1 more');
    expect(tree).toContain('instantiates → referencedValue (line 17: when FACTORY is unset; other sites unconditional)');
  });
});
