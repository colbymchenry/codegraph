import { expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import type { ReferenceResolver } from '../src/resolution';
import { matchByExactName } from '../src/resolution/name-matcher';
import type { UnresolvedRef } from '../src/resolution/types';

async function checkCall(source: string, callerName: string, member: string, target: string | null) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-kt-owner-'));
  let cg: CodeGraph | undefined;
  try {
    const filePath = 'Calls.kt';
    const text = `package demo

class Other {
    fun ${member}() {}
}

${source}
`;
    fs.writeFileSync(path.join(dir, filePath), text);
    cg = await CodeGraph.init(dir, { index: true });
    const caller = cg.getNodesInFile(filePath).find(n => n.name === callerName)!;
    const context = (cg as unknown as { resolver: ReferenceResolver }).resolver.getResolutionContext();
    const ref: UnresolvedRef = {
      fromNodeId: caller.id, referenceName: member, referenceKind: 'calls',
      filePath, language: 'kotlin', line: caller.startLine,
      column: text.split('\n')[caller.startLine - 1]!.indexOf(`${member}(`),
    };
    const lookup = () => {
      const result = matchByExactName(ref, context);
      return result && cg!.getNode(result.targetNodeId)?.qualifiedName;
    };
    expect([lookup(), lookup()]).toEqual([target, target]);
    const calls = cg.getOutgoingEdges(caller.id).filter(e => e.kind === 'calls');
    expect(calls.map(e => cg!.getNode(e.target)?.qualifiedName)).toEqual(target ? [target] : []);
  } finally {
    cg?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

it.each([
  ['class', 'toString'],
  ['object', 'constructor'],
  ['class', 'valueOf'],
  ['class', 'hasOwnProperty'],
  ['interface', '__proto__'],
])('resolves ping inside %s %s on first and repeated lookup', async (kind, name) => {
  await checkCall(`${kind} ${name} {
    fun ping() {}
    fun go() { ping() }
}`, 'go', 'ping', `demo::${name}::ping`);
});

it('resolves ping inside an extension on toString', async () => {
  await checkCall(`class toString {
    fun ping() {}
}

fun toString.more() { ping() }`, 'more', 'ping', 'demo::toString::ping');
});

it('leaves an inherited ArrayList call unlinked to an unrelated method', async () => {
  await checkCall(`class Bag : ArrayList<String>() {
    fun go() { clear() }
}`, 'go', 'clear', null);
});

it('follows platform ancestors from Activity to Context', async () => {
  await checkCall(`open class Context {
    fun ping() {}
}

class Screen : Activity() {
    fun go() { ping() }
}`, 'go', 'ping', 'demo::Context::ping');
});
