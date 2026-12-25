/**
 * A file's links are the same whatever its line endings are. The scans that
 * type a receiver read the lines of a file; those that split it at `\n` alone
 * left a `\r` at the end of each line of a CRLF file, and a pattern that reads
 * to the end of the line (`//.*$`, `= (.*)$`) does not match there:
 *
 * - Go and TypeScript: the comment on a field's line, or on one above it, was
 *   not cut off and gave the field its type: `// the tree router` above `tree
 *   *node` made `mx.tree.Find()` a call to `router::Find`;
 * - Ruby: a comment inside a parameter list over several lines was read as
 *   part of the list, and a call on a parameter lost its link;
 * - Python: an assignment was not seen, and a method handed over as a value
 *   (`submit(x.go)`) lost its link.
 *
 * The files are written with their line endings here: a checkout can
 * normalize those of a file on disk.
 */
import { describe, it, expect, afterEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

const text = (...lines: string[]): string => [...lines, ''].join('\n');

const PYTHON_CLASSES = [
  'class Worker:',
  '    def go(self):',
  '        pass',
  '',
  'class Other:',
  '    def go(self):',
  '        pass',
  '',
  'def submit(f):',
  '    pass',
  '',
];

/** Each project's `route` links to `target`, and to nothing else of that name. */
const PROJECTS: Record<string, { files: Record<string, string>; target: string }> = {
  'Go field, a comment naming another type': {
    files: {
      'go.mod': text('module example.com/mux', '', 'go 1.22'),
      'mux.go': text(
        'package mux',
        '',
        'type node struct{}',
        '',
        'func (n *node) Find() {}',
        '',
        'type router struct{}',
        '',
        'func (r *router) Find() {}',
        '',
        'type Mux struct {',
        '\t// the tree router',
        '\ttree *node // tree router, once',
        '}',
        '',
        'func (mx *Mux) route() { mx.tree.Find() }',
      ),
    },
    target: 'node::Find',
  },
  'TypeScript field, a comment naming another type': {
    files: {
      'package.json': '{ "name": "mux" }\n',
      'src/mux.ts': text(
        'class TreeNode {',
        '  find() {}',
        '}',
        'class Router {',
        '  find() {}',
        '}',
        'export class Mux {',
        '  // tree: Router;',
        '  private tree: TreeNode;',
        '  route() { this.tree.find(); }',
        '}',
      ),
    },
    target: 'TreeNode::find',
  },
  'Rust field, a comment naming another type': {
    files: {
      'Cargo.toml': text('[package]', 'name = "mux"', 'version = "0.1.0"', 'edition = "2021"'),
      'src/lib.rs': text(
        'struct Node;',
        'impl Node {',
        '    fn find(&self) {}',
        '}',
        'struct Router;',
        'impl Router {',
        '    fn find(&self) {}',
        '}',
        'struct Mux {',
        '    // tree: Router,',
        '    tree: Node, // tree: Router once',
        '}',
        'impl Mux {',
        '    fn route(&self) { self.tree.find(); }',
        '}',
      ),
    },
    target: 'Node::find',
  },
  'Ruby parameter list over several lines': {
    files: {
      'runner.rb': text(
        'class Worker',
        '  def go',
        '  end',
        'end',
        'class Other',
        '  def go',
        '  end',
        'end',
        'class Runner',
        '  def self.route(',
        '    x, # (the worker, first',
        '    count',
        '  )',
        '    x.go',
        '  end',
        'end',
        'def main',
        '  Runner.route(Worker.new, 1)',
        'end',
      ),
    },
    target: 'Worker::go',
  },
  'Python method of a local, handed over': {
    files: { 'a.py': text(...PYTHON_CLASSES, 'def route():', '    x = Worker()', '    submit(x.go)') },
    target: 'Worker::go',
  },
  'Python method of a field, handed over': {
    files: {
      'a.py': text(
        ...PYTHON_CLASSES,
        'class Runner:',
        '    def __init__(self):',
        '        self.x = Worker()',
        '',
        '    def route(self):',
        '        submit(self.x.go)',
      ),
    },
    target: 'Worker::go',
  },
};

let root = '';
afterEach(() => {
  if (root) fs.rmSync(root, { recursive: true, force: true });
  root = '';
});

describe.each(Object.keys(PROJECTS))('%s', (shape) => {
  it.each([['LF', '\n'], ['CRLF', '\r\n']])('links to the declared type with %s line endings', async (_label, eol) => {
    const { files, target } = PROJECTS[shape]!;
    const name = target.split('::')[1]!;
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-crlf-receivers-'));
    for (const [file, content] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), content.replace(/\n/g, eol));
    }
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const route = [...cg.getNodesByKind('method'), ...cg.getNodesByKind('function')].filter((n) => n.name === 'route');
      expect(route).toHaveLength(1);
      const linked = cg.getOutgoingEdges(route[0]!.id).map((e) => cg.getNode(e.target)).filter((n) => n?.name === name);
      expect(linked.map((n) => n!.qualifiedName)).toEqual([target]);
    } finally {
      cg.close();
    }
  });
});
