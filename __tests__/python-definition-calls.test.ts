/** Python evaluates parameter defaults in the enclosing definition scope (#3686). */
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { initGrammars, loadAllGrammars } from '../src/extraction/grammars';

let dir: string;
let cg: CodeGraph;

beforeAll(async () => {
  await initGrammars();
  await loadAllGrammars();
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-python-definition-calls-'));
  fs.writeFileSync(path.join(dir, 'lib.py'), 'def Option(value=None):\n    return value\n');
  fs.writeFileSync(path.join(dir, 'main.py'), [
    'from typing import Annotated',
    'from lib import Option',
    'def top(x=Option()):',
    '    return x',
    'class Example:',
    '    def method(self, x: str = Option()):',
    '        return x',
    'def outer():',
    '    def inner(x=Option()):',
    '        return x',
    '    return inner',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'deferred.py'), [
    'from __future__ import annotations',
    'from typing import Annotated',
    'from lib import Option',
    'def deferred(x: Annotated[str, Option()] = "x"):',
    '    return x',
    'def deferred_lambda(x=lambda: Option()):',
    '    return x',
    '',
  ].join('\n'));
  fs.writeFileSync(path.join(dir, 'generator.py'), [
    'from lib import Option',
    'items = [1]',
    'def make(x=(Option(item) for item in items)):',
    '    return x',
    '',
  ].join('\n'));
  cg = CodeGraph.initSync(dir);
  await cg.indexAll();
});

afterAll(() => {
  cg.destroy();
  fs.rmSync(dir, { recursive: true, force: true });
});

function outgoing(name: string, kind: string): string[] {
  const owner = cg.getNodesByName(name).find((node) => node.kind === kind);
  expect(owner).toBeDefined();
  return cg.getCallees(owner!.id).filter(({ edge }) => edge.kind === 'calls').map(({ node }) => node.name);
}

describe('Python definition-time parameter calls', () => {
  it('attributes a top-level default to the file, not the function', () => {
    expect(outgoing('main.py', 'file')).toContain('Option');
    expect(outgoing('top', 'function')).not.toContain('Option');
  });

  it('attributes a method default to its class body', () => {
    expect(outgoing('Example', 'class')).toContain('Option');
    expect(outgoing('method', 'method')).not.toContain('Option');
  });

  it('attributes a nested definition default to the enclosing function', () => {
    expect(outgoing('outer', 'function')).toContain('Option');
    expect(outgoing('inner', 'function')).not.toContain('Option');
  });

  it('does not treat a postponed annotation as an immediate call', () => {
    expect(outgoing('deferred.py', 'file')).not.toContain('Option');
    expect(outgoing('deferred', 'function')).not.toContain('Option');
  });

  it('does not attribute a lambda body to the definition scope', () => {
    expect(outgoing('deferred.py', 'file')).not.toContain('Option');
    expect(outgoing('deferred_lambda', 'function')).not.toContain('Option');
  });

  it('does not attribute a generator body to the definition scope', () => {
    expect(outgoing('generator.py', 'file')).not.toContain('Option');
    expect(outgoing('make', 'function')).not.toContain('Option');
  });
});
