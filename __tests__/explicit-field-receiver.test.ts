import { expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

it.each(['java', 'cpp'])('distinguishes an explicit field from a shadowing parameter in %s', async (ext) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-field-'));
  const file = `Report.${ext}`;
  const cpp = ext === 'cpp';
  const type = cpp ? 'struct' : 'class';
  const end = cpp ? '};' : '}';
  fs.writeFileSync(path.join(root, file), `${type} Json {
  void write() {}
${end}
${type} Sink {
  void write() {}
${end}
${type} Report {
  Sink out;
  void send(Json out) {
    this${cpp ? '->' : '.'}out.write();
    out.write();
  }
${end}
`);
  try {
    const cg = await CodeGraph.init(root, { index: true });
    try {
      const ids = cg.getNodesInFile(file).map((n) => n.id);
      const calls = cg.getOutgoingEdgesFrom(ids, ['calls'])
        .map((e) => [e.line, cg.getNode(e.target)!.startLine])
        .sort((a, b) => a[0]! - b[0]!);
      expect(calls).toEqual([[10, 5], [11, 2]]);
    } finally {
      cg.close();
    }
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
