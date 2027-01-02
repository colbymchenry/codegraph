import { afterEach, describe, expect, it } from 'vitest';
import fs from 'fs';
import os from 'os';
import path from 'path';
import CodeGraph from '../src/index';

let root = '';
let cg: CodeGraph | undefined;
afterEach(() => {
  cg?.close();
  cg = undefined;
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('a Rust call whose name is a workspace crate too', () => {
  it('links the function of that name, and nothing when there is none', async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-rust-crate-call-'));
    const files: Record<string, string> = {
      'Cargo.toml': '[workspace]\nmembers = ["inflate", "reader"]\n',
      'inflate/Cargo.toml': '[package]\nname = "inflate"\n',
      'inflate/src/lib.rs': 'pub fn run() {}\n',
      'reader/Cargo.toml': '[package]\nname = "reader"\n[dependencies]\ninflate = { path = "../inflate" }\n',
      'reader/src/lib.rs': 'mod codec;\nuse codec::*;\npub fn read() { inflate(1); inflate::run(); }\npub fn skip(inflate: fn(u8)) { inflate(2); }\n',
      'reader/src/codec.rs': 'pub fn inflate(x: u8) -> u8 { x }\n',
    };
    for (const [file, text] of Object.entries(files)) {
      fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
      fs.writeFileSync(path.join(root, file), text);
    }
    cg = CodeGraph.initSync(root);
    await cg.indexAll();
    const calls = (name: string): string[] => {
      const from = cg!.getNodesInFile('reader/src/lib.rs').find((n) => n.name === name)!;
      return cg!.getOutgoingEdges(from.id).filter((e) => e.kind === 'calls').map((e) => {
        const to = cg!.getNode(e.target)!;
        return `${to.kind} ${to.name} ${to.filePath}`;
      }).sort();
    };
    expect(calls('read')).toEqual(['function inflate reader/src/codec.rs', 'function run inflate/src/lib.rs']);
    expect(calls('skip')).toEqual([]);
  });
});
