/**
 * A call through the guard of a std lock or cell (#3482): `guard.insert(v)`
 * after `if let Ok(mut guard) = slot().lock()`. The guard hands the call on to
 * what the `Mutex` holds, but nothing in the project declares `lock`, so its
 * value had no type: with two `insert`s in reach the call linked to neither,
 * and `m.lock().unwrap().insert(v)` to the wrong one.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-rust-guards-'));
  const files: Record<string, string> = {
    'Cargo.toml': '[package]\nname = "app"\nversion = "0.1.0"\n\n[dependencies]\nparking_lot = "0.12"\ntokio = "1"\n',
    'src/store.rs': `pub struct Other { n: u64 }
impl Other {
    pub fn insert(&mut self, v: u64) { self.n = v; }
    pub fn size(&self) -> usize { 0 }
}
pub struct Store { items: Vec<u64> }
impl Store {
    pub fn insert(&mut self, v: u64) { self.items.push(v); }
    pub fn size(&self) -> usize { self.items.len() }
}
`,
    'src/lib.rs': `mod store;
mod async_side;
mod own;
pub mod names;
mod outcome;
use std::cell::RefCell;
use std::sync::{self, Arc, Mutex, RwLock};
use store::Store;

fn slot() -> &'static Mutex<Store> {
    static SLOT: Mutex<Store> = Mutex::new(Store { items: Vec::new() });
    &SLOT
}
struct Holder { shared: Arc<Mutex<Store>>, cell: RefCell<Store> }
impl Holder {
    fn field(&self) { self.shared.lock().unwrap().insert(1); }
    fn cell_mut(&self) { self.cell.borrow_mut().insert(1); }
    fn cell_ref(&self) -> usize { let c = self.cell.borrow(); c.size() }
}
pub fn if_let(v: u64) { if let Ok(mut guard) = slot().lock() { guard.insert(v); } }
pub fn bound(m: &Mutex<Store>, v: u64) { let mut g = m.lock().unwrap(); g.insert(v); }
pub fn chained(m: &Mutex<Store>, v: u64) { m.lock().unwrap().insert(v); }
pub fn by_path(m: &sync::Mutex<Store>, v: u64) { m.lock().expect("poisoned").insert(v); }
pub fn write(m: &RwLock<Store>, v: u64) { let mut g = m.write().unwrap(); g.insert(v); }
pub fn read(m: &RwLock<Store>) -> usize { m.read().unwrap().size() }
pub fn not_unwrapped(m: &Mutex<Store>, v: u64) { let g = m.lock(); g.insert(v); }
`,
    'src/async_side.rs': `use crate::store::Store;
pub fn parking(m: &parking_lot::Mutex<Store>, v: u64) { let mut g = m.lock().unwrap(); g.insert(v); }
pub async fn tokio_side(m: &tokio::sync::Mutex<Store>, v: u64) { let mut g = m.lock().unwrap(); g.insert(v); }
`,
    // Types named like std's guards, which nothing in lib.rs uses.
    'src/names.rs': ['Ref', 'RefMut', 'MutexGuard', 'RwLockReadGuard', 'RwLockWriteGuard'].map((name) => `pub struct ${name} { n: u64 }
impl ${name} {
    pub fn insert(&mut self, v: u64) { self.n = v; }
    pub fn size(&self) -> usize { 0 }
}
`).join(''),
    // A project's own `Result`, in the file that names the lock.
    'src/outcome.rs': `use crate::store::Store;
use std::sync::Mutex;
pub enum Result { Pass, Fail }
impl Result { pub fn is_ok(&self) -> bool { true } }
pub fn own_result(m: &Mutex<Store>) -> bool { m.try_lock().is_ok() }
pub fn own_result_let(m: &Mutex<Store>) -> bool { let r = m.try_lock(); r.is_ok() }
pub fn own_result_guard(m: &Mutex<Store>, v: u64) { if let Ok(mut g) = m.lock() { g.insert(v); } }
`,
    // A project's own `Mutex`: its `lock` says what it returns.
    'src/own.rs': `use crate::store::{Other, Store};
pub struct Mutex<T> { inner: T, other: Other }
impl<T> Mutex<T> {
    pub fn lock(&self) -> Option<&mut Other> { None }
}
pub fn own(m: &Mutex<Store>, v: u64) { let g = m.lock().unwrap(); g.insert(v); }
`,
  };
  for (const [rel, body] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), body);
  }
  cg = await CodeGraph.init(root, { silent: true });
  await cg.indexAll();
});

afterAll(() => {
  cg?.close?.();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

const calls = (from: string): string[] =>
  (cg as any).db.db
    .prepare(
      `SELECT DISTINCT t.qualified_name q FROM edges e
         JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
        WHERE e.kind = 'calls' AND s.name = ? AND t.name IN ('insert', 'size', 'is_ok') ORDER BY q`
    )
    .all(from)
    .map((r: any) => r.q);

describe('Rust calls through a std guard (#3482)', () => {
  it.each(['if_let', 'bound', 'chained', 'by_path', 'write', 'field', 'cell_mut'])('%s reaches Store::insert', (from) => {
    expect(calls(from)).toEqual(['Store::insert']);
  });

  it.each(['read', 'cell_ref'])('%s reaches Store::size', (from) => {
    expect(calls(from)).toEqual(['Store::size']);
  });

  it("reads a project's own Mutex by the lock it declares", () => {
    expect(calls('own')).toEqual(['Other::insert']);
  });

  it("does not take std's Result for a project's own", () => {
    for (const from of ['own_result', 'own_result_let']) expect(calls(from)).toEqual([]);
    expect(calls('own_result_guard')).toEqual(['Store::insert']);
  });

  it("does not read a dependency's lock, or a result not unwrapped, as std's guard", () => {
    for (const from of ['parking', 'tokio_side', 'not_unwrapped']) expect(calls(from)).not.toContain('Store::insert');
  });
});
