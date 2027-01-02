/**
 * Where the tokens of a source are put while it is read: one set of buffers
 * for every file a thread reads, as lists that grow anew for each leave more
 * behind than the tokens take. What is kept of a file is a copy of their size.
 */
export class TokenBuffers {
  kinds = new Uint8Array(1 << 14);
  starts = new Int32Array(1 << 14);
  ends = new Int32Array(1 << 14);
  /** For a bracket, its other end; -1 for other tokens. */
  mate = new Int32Array(1 << 14);
  /** The innermost bracket open where a token stands, or -1. */
  around = new Int32Array(1 << 14);
  count = 0;

  /** The place of a new token. */
  push(kind: number, start: number, end: number, around: number): number {
    const at = this.count++;
    if (at === this.kinds.length) this.grow();
    this.kinds[at] = kind;
    this.starts[at] = start;
    this.ends[at] = end;
    this.mate[at] = -1;
    this.around[at] = around;
    return at;
  }

  private grow(): void {
    const larger = <A extends Uint8Array | Int32Array>(made: A, have: A): A => {
      made.set(have);
      return made;
    };
    const size = this.kinds.length * 2;
    this.kinds = larger(new Uint8Array(size), this.kinds);
    this.starts = larger(new Int32Array(size), this.starts);
    this.ends = larger(new Int32Array(size), this.ends);
    this.mate = larger(new Int32Array(size), this.mate);
    this.around = larger(new Int32Array(size), this.around);
  }
}

const NOTHING: never[] = [];
/** Of more names than this, finding one by going through them takes longer than a table. */
const FEW_NAMES = 8;

/** `list` with room for no more than it has, for one that is kept and grows no more. */
export function exactly<T>(list: T[]): T[] {
  return list.length === 0 ? NOTHING : list.length === 1 ? [list[0]!] : list.slice();
}

/**
 * What a scope binds, by name. Most scopes bind a name or two, and there is one
 * for every function: a list of them takes a fraction of what a table would,
 * which is made of a longer one when it is first asked.
 */
export class Names<B extends { name: string }> {
  private list: B[] = [];
  private table: Map<string, B[]> | null = null;

  add(binding: B): void {
    this.list.push(binding);
    if (this.table) this.tabled(this.table, binding);
  }

  /** The bindings of a name, in the order they were added. */
  get(name: string): B[] | undefined {
    if (this.list.length > FEW_NAMES) return this.all().get(name);
    for (let i = 0; i < this.list.length; i++) {
      if (this.list[i]!.name === name) return this.list.filter((b) => b.name === name);
    }
    return undefined;
  }

  has(name: string): boolean {
    return this.list.length > FEW_NAMES ? this.all().has(name) : this.list.some((b) => b.name === name);
  }

  /** Give up what the list took to grow. */
  trim(): void {
    this.list = exactly(this.list);
  }

  private all(): Map<string, B[]> {
    if (!this.table) {
      this.table = new Map();
      for (const binding of this.list) this.tabled(this.table, binding);
    }
    return this.table;
  }

  private tabled(table: Map<string, B[]>, binding: B): void {
    const known = table.get(binding.name);
    if (known) known.push(binding);
    else table.set(binding.name, [binding]);
  }
}
