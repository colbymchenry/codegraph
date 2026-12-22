/**
 * Go package-level constants and variables used as values:
 *
 *   const (
 *     AccountPending, AccountRunning, AccountCompleted = "pending", "running", "completed"
 *   )
 *   var (
 *     ErrNotFound = errors.New("not found")
 *     ErrInvalid  = errors.New("invalid")
 *   )
 *
 * Every identifier a `const` / `var` spec declares is its own node, and a
 * `function_ref` (a package-level value passed on, compared or returned)
 * resolves to the package's constant or variable, not only to functions and
 * methods.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-go-package-value-refs-'));
  const files: Record<string, string> = {
    'go.mod': 'module example.com/app\n\ngo 1.22\n',
    'store/store.go': `package store

import "errors"

const (
	AccountPending, AccountRunning, AccountCompleted = "pending", "running", "completed"
)

var (
	ErrNotFound = errors.New("not found")
	ErrInvalid  = errors.New("invalid")
)

const AccountLimit, AccountQuota = 10, 20

func IsCompleted(status string) bool {
	return status == AccountCompleted
}
`,
    'use/use.go': `package use

import (
	"errors"

	"example.com/app/store"
)

func IsDone(s string) bool {
	target := store.AccountCompleted
	return s == target
}

func Check(err error) bool { return errors.Is(err, store.ErrNotFound) }

func Limit() int {
	limit := store.AccountLimit
	return limit
}
`,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.destroy();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const nodeNamed = (file: string, name: string) => {
  const nodes = cg.getNodesInFile(file).filter((n) => n.name === name && (n.kind === 'constant' || n.kind === 'variable'));
  expect(nodes, `${name} in ${file}`).toHaveLength(1);
  return nodes[0]!;
};

const referenceTargets = (file: string, fn: string) => {
  const node = cg.getNodesInFile(file).find((n) => n.kind === 'function' && n.name === fn)!;
  expect(node, fn).toBeDefined();
  return cg
    .getOutgoingEdgesFrom([node.id])
    .filter((e) => e.kind === 'references')
    .map((e) => `${cg.getNode(e.target)!.filePath}:${cg.getNode(e.target)!.name}`)
    .sort();
};

describe('Go package-level values declared with multiple names', () => {
  it('indexes every identifier of a multi-name const / var spec', () => {
    expect(nodeNamed('store/store.go', 'AccountPending').kind).toBe('constant');
    expect(nodeNamed('store/store.go', 'AccountRunning').kind).toBe('constant');
    expect(nodeNamed('store/store.go', 'AccountCompleted').kind).toBe('constant');
    expect(nodeNamed('store/store.go', 'ErrNotFound').kind).toBe('variable');
    expect(nodeNamed('store/store.go', 'ErrInvalid').kind).toBe('variable');
    expect(nodeNamed('store/store.go', 'AccountLimit').kind).toBe('constant');
    expect(nodeNamed('store/store.go', 'AccountQuota').kind).toBe('constant');
  });

  it('links a value read from another package to its constant or variable', () => {
    expect(referenceTargets('use/use.go', 'IsDone')).toEqual(['store/store.go:AccountCompleted']);
    expect(referenceTargets('use/use.go', 'Check')).toEqual(['store/store.go:ErrNotFound']);
    expect(referenceTargets('use/use.go', 'Limit')).toEqual(['store/store.go:AccountLimit']);
  });

  it('links a value read in the same file', () => {
    expect(referenceTargets('store/store.go', 'IsCompleted')).toEqual(['store/store.go:AccountCompleted']);
  });
});