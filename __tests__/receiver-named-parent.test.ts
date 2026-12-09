/**
 * A Java or PHP method call on a variable named `parent`, `self` or `cls` keeps
 * its receiver (#3719). Only `this` and `super` are keywords in Java, and in PHP
 * `self`, `parent` and `static` are keywords only before `::`: `$parent->tag()`
 * is a call on a variable. The receiver was dropped, so the bare name matched
 * whatever the project calls `tag`, here a field of an unrelated class.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  'src/a/Node.java': `package a;
public class Node {
    public String tag() { return "t"; }
}
`,
  'src/a/Attr.java': `package a;
public class Attr {
    String tag;
}
`,
  'src/a/Base.java': `package a;
public class Base {
    public String tag() { return "b"; }
}
`,
  'src/a/Walker.java': `package a;
public class Walker extends Base {
    Node parent;
    String a(Node parent) { return parent.tag(); }
    String b(Node self) { return self.tag(); }
    String c(Node cls) { return cls.tag(); }
    String d(Node up) { return up.tag(); }
    String e() { return this.parent.tag(); }
    String f() { return this.tag(); }
    String g() { return super.tag(); }
    public String tag() { return "w"; }
}
`,
  'php/Node.php': `<?php
class Node {
    public function tag() { return "t"; }
}
`,
  'php/Attr.php': `<?php
class Attr {
    public function tag() { return 1; }
}
`,
  'php/Base.php': `<?php
class Base {
    public function tag() { return 0; }
}
`,
  'php/Walker.php': `<?php
class Walker extends Base {
    public function a(Node $parent) { return $parent->tag(); }
    public function b(Node $self) { return $self->tag(); }
    public function c(Node $cls) { return $cls->tag(); }
    public function s(Node $static) { return $static->tag(); }
    public function d(Node $up) { return $up->tag(); }
    public function f() { return $this->tag(); }
    public function g() { return parent::tag(); }
    public function h() { return self::tag(); }
    public function i() { return static::tag(); }
    public function tag() { return 2; }
}
`,
};

describe('a call on a variable named parent, self or cls keeps its receiver (#3719)', () => {
  let dir: string;
  let cg: CodeGraph;

  // The `calls` targets of method `method` in `file`, as `kind Owner.name`.
  const callsFrom = (file: string, method: string): string[] => {
    const from = cg.getNodesByKind('method').find((n) => n.filePath === file && n.name === method)!;
    return cg.getOutgoingEdges(from.id)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg.getNode(e.target)!)
      .map((n) => `${n.kind} ${n.qualifiedName.split('::').slice(-2).join('.')}`)
      .sort();
  };
  const java = (method: string) => callsFrom('src/a/Walker.java', method);
  const php = (method: string) => callsFrom('php/Walker.php', method);

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-receiver-named-parent-'));
    for (const [rel, text] of Object.entries(FILES)) {
      fs.mkdirSync(path.dirname(path.join(dir, rel)), { recursive: true });
      fs.writeFileSync(path.join(dir, rel), text);
    }
    cg = await CodeGraph.init(dir, { index: true });
  }, 60_000);

  afterAll(() => {
    cg?.close();
    if (dir) fs.rmSync(dir, { recursive: true, force: true });
  });

  it('Java: a parameter named parent, self or cls is the receiver', () => {
    expect(java('a')).toEqual(['method Node.tag']);
    expect(java('b')).toEqual(['method Node.tag']);
    expect(java('c')).toEqual(['method Node.tag']);
  });

  it('Java: a field named parent, read through this, is the receiver', () => {
    expect(java('e')).toEqual(['method Node.tag']);
  });

  it('Java: other names, this and super link as before', () => {
    expect(java('d')).toEqual(['method Node.tag']);
    expect(java('f')).toEqual(['method Walker.tag']);
    expect(java('g')).toEqual(['method Base.tag']);
  });

  it('PHP: a variable named $parent, $self, $cls or $static is the receiver', () => {
    expect(php('a')).toEqual(['method Node.tag']);
    expect(php('b')).toEqual(['method Node.tag']);
    expect(php('c')).toEqual(['method Node.tag']);
    expect(php('s')).toEqual(['method Node.tag']);
  });

  it('PHP: other names, $this, parent::, self:: and static:: link as before', () => {
    expect(php('d')).toEqual(['method Node.tag']);
    expect(php('f')).toEqual(['method Walker.tag']);
    expect(php('g')).toEqual(['method Base.tag']);
    expect(php('h')).toEqual(['method Walker.tag']);
    expect(php('i')).toEqual(['method Walker.tag']);
  });
});
