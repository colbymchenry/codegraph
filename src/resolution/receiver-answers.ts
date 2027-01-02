/**
 * Answers that rest on one another, each the same whatever was asked before
 * it. The readers of receiver types (js-receiver-types.ts and
 * python-receiver-types.ts) ask what a name holds, what a function returns
 * and what a link of a chain gives, and keep what they are told. References
 * are resolved side by side, in an order that differs from run to run, so an
 * answer that depended on what had been kept would give one project two
 * graphs. Three things would make it depend on that, and don't:
 *
 * - how much is read for an answer. Each question has a budget of its own,
 *   and an answer that was kept costs what it costs to work out: one step;
 * - a question that comes round to itself. It has no answer there, so what
 *   was worked out on the way rests on where it was entered, and isn't kept.
 *   What was kept of a loop is no use to another question of that loop;
 * - the files an answer was read from, which are kept with it. An edge names
 *   them, and a sync reads the call again when one changes.
 */

/**
 * How much source is kept read, by its length: with what it is read into, some
 * eight times that is held, by each of the threads that resolve. A file is read
 * again when a call comes back to it after that much else, which is soon done,
 * and seldom. Where it is often, as where every file calls into more large
 * ones than are kept, more of them are.
 */
const KEPT_LENGTH = 4 * 1024 * 1024;
const MOST_KEPT_LENGTH = 32 * 1024 * 1024;

/** The sources read, the last used ones of them. */
export class Sources<S> {
  private readonly kept = new Map<string, { source: S | null; length: number }>();
  private readonly seen = new Set<string>();
  private length = 0;
  /** How much was read again since there was last room for more. */
  private again = 0;

  /** `dropped` is told of each that is given up, for what else is kept of it. */
  constructor(private readonly dropped: (file: string) => void, private limit = KEPT_LENGTH, private readonly most = MOST_KEPT_LENGTH) {}

  /** The source of `file`; `read` reads it, and says how long it is. */
  get(file: string, read: () => { source: S | null; length: number }): S | null {
    const known = this.kept.get(file);
    if (known) {
      this.kept.delete(file);
      this.kept.set(file, known);
      return known.source;
    }
    const made = read();
    this.length += made.length;
    if (this.seen.has(file)) this.again += made.length;
    else this.seen.add(file);
    if (this.again > this.limit && this.limit < this.most) {
      this.limit = Math.min(2 * this.limit, this.most);
      this.again = 0;
    }
    for (const [oldest, { length }] of this.kept) {
      if (this.length <= this.limit) break;
      this.kept.delete(oldest);
      this.length -= length;
      this.dropped(oldest);
    }
    this.kept.set(file, made);
    return made.source;
  }
}

/** How sure a method of a receiver's type is. */
export const TYPED = 0.9;
/** And one of several, where a test that isn't read says which of them it is: a guess. */
export const TYPED_UNSETTLED = 0.7;

const STEPS = 1000;
const MAX_DEPTH = 60;
/** Of questions within questions, which a stack has to hold. */
const MAX_DEPTH_IN_ALL = 300;
/** How many questions are put off for one call, before they are taken to go round in a loop too large to read. */
const MAX_PUT_OFF = 100;

export interface Answer<T> {
  value: T | undefined;
  /** The files it was read from. */
  from: ReadonlySet<string>;
  /** The questions of a loop it was worked out in: while one of them is open, this is no answer. */
  loop: ReadonlySet<string> | null;
  /** Whether it may be kept: it rests on no question that was open around it. */
  whole: boolean;
}

const NO_FILES: ReadonlySet<string> = new Set();
const UNREAD: Answer<never> = { value: undefined, from: NO_FILES, loop: null, whole: true };

/** A question too many others stand around: it is to be worked out by itself first. */
class TooDeep<T> extends Error {
  constructor(readonly key: string, readonly read: () => T | undefined) {
    super('too deep');
  }
}

export class Answers<T> {
  /** The files read for the question being worked out. */
  reads = new Set<string>();
  private steps = 0;
  private depth = 0;
  private depthInAll = 0;
  /** The questions being worked out, outermost first, by their place. */
  private readonly open = new Map<string, number>();
  /** The place of the outermost open question that what is being worked out came round to. */
  private reached = Infinity;
  /** The questions worked out so far that rest on an open one. */
  private resting: string[] = [];
  private readonly kept = new Map<string, Answer<T>>();

  /**
   * What `read` finds out for a call to resolve. `const b = a.next(); const
   * c = b.next(); …` may go on for thousands: a question that lies too deep
   * is worked out on its own, and the call then read anew.
   */
  ask<R>(read: () => R): R {
    const first: TooDeep<T>[] = [];
    while (true) {
      this.begin();
      const next = first[first.length - 1];
      try {
        if (!next) return read();
        this.once(next.key, next.read);
        if (!this.kept.has(next.key)) this.kept.set(next.key, UNREAD);
        first.pop();
      } catch (error) {
        if (!(error instanceof TooDeep)) throw error;
        first.push(error as TooDeep<T>);
        if (first.length <= MAX_PUT_OFF) continue;
        for (const { key } of first) if (!this.kept.has(key)) this.kept.set(key, UNREAD);
        first.length = 0;
      }
    }
  }

  private begin(): void {
    this.reads = new Set();
    this.steps = 0;
    this.depth = 0;
    this.depthInAll = 0;
    this.reached = Infinity;
    this.resting = [];
    this.open.clear();
  }

  /** Whether the question being worked out has used up its budget, and has no answer. */
  get spent(): boolean {
    return this.steps > STEPS;
  }

  /** One step further into an expression or a type: false when it is too far. Every true is followed by a leave(). */
  enter(): boolean {
    if (this.depth > MAX_DEPTH || ++this.steps > STEPS) return false;
    this.depth++;
    this.depthInAll++;
    return true;
  }

  leave(): void {
    this.depth--;
    this.depthInAll--;
  }

  deeper(read: () => T | undefined): T | undefined {
    if (!this.enter()) return undefined;
    try {
      return read();
    } finally {
      this.leave();
    }
  }

  /** Whether a kept answer is one to the question as it is asked now. Its files are then read for what asks. */
  use(answer: Answer<T>): boolean {
    if (answer.loop) for (const key of this.open.keys()) if (answer.loop.has(key)) return false;
    for (const file of answer.from) this.reads.add(file);
    return true;
  }

  /** The answer to `key`, worked out by `read` the first time it is asked. */
  once(key: string, read: () => T | undefined): T | undefined {
    const known = this.kept.get(key);
    if (known && this.use(known)) {
      this.steps++;
      return known.value;
    }
    if (!known && this.depthInAll + this.open.size > MAX_DEPTH_IN_ALL && !this.open.has(key) && !this.spent) throw new TooDeep(key, read);
    const answer = this.work(key, read);
    if (answer.whole) this.kept.set(key, answer);
    return answer.value;
  }

  /** Work out an answer that isn't kept, as part of the question that asks: what it reads counts to that one. */
  within(key: string, read: () => T | undefined): T | undefined {
    return this.work(key, read, false).value;
  }

  /** What has been spent, to go back to where what was spent since is kept: see readChain. */
  get cost(): number {
    return this.steps;
  }

  set cost(steps: number) {
    this.steps = steps;
  }

  /** Work out the answer to `key`, unless that is what is being done. */
  work(key: string, read: () => T | undefined, own = true): Answer<T> {
    const none: Answer<T> = { value: undefined, from: NO_FILES, loop: null, whole: false };
    if (this.spent) return none;
    const place = this.open.get(key);
    if (place !== undefined) {
      this.reached = Math.min(this.reached, place);
      return none;
    }
    if (this.depthInAll + this.open.size > MAX_DEPTH_IN_ALL + MAX_DEPTH) {
      this.reached = -1;
      return none;
    }
    const { steps, depth, reads, reached } = this;
    const rested = this.resting.length;
    const at = this.open.size;
    this.open.set(key, at);
    this.reads = new Set();
    this.reached = Infinity;
    if (own) this.steps = 0;
    this.depth = 0;
    let value: T | undefined;
    try {
      value = read();
      if (this.spent) value = undefined;
    } finally {
      this.open.delete(key);
    }
    const from = this.reads;
    const whole = this.reached >= at;
    for (const file of from) reads.add(file);
    this.reads = reads;
    this.depth = depth;
    if (own) this.steps = whole ? steps + 1 : steps + this.steps + 1;
    let loop: Set<string> | null = null;
    if (whole) {
      if (this.resting.length > rested) loop = new Set(this.resting.splice(rested));
      this.reached = reached;
    } else {
      this.resting.push(key);
      this.reached = Math.min(reached, this.reached);
    }
    return { value, from, loop, whole };
  }
}

/** What was read of a chain, `a.b().c`, so far: the type it has there, and the token that comes next. */
export interface ChainRead<T> { answer: Answer<T>; end: number; done: boolean }

/** The chains of a file: what stands before each of their links, by the link's token, and how far each is read. */
export class Chains<T> {
  readonly before = new Map<number, Answer<T>>();
  readonly read = new Map<number, ChainRead<T>>();
  /** Where the chain that a token belongs to starts. */
  readonly heads = new Map<number, number>();
}

/** A link of a chain: the token it is asked by, the one past it, and the type it gives. */
export interface ChainLink<T> { at: number; end: number; type: (on: T | undefined) => T | undefined }

/** A `b` read after an `a`: both of their files, and both of their loops. */
function after<T>(a: Answer<T>, b: Answer<T>): Answer<T> {
  let { from, loop } = a;
  for (const file of b.from) {
    if (from.has(file)) continue;
    from = new Set([...a.from, ...b.from]);
    break;
  }
  if (b.loop) loop = loop ? new Set([...loop, ...b.loop]) : b.loop;
  return { value: b.value, from, loop, whole: a.whole && b.whole };
}

/**
 * Read the chain that starts at `i`, up to the link asked by `until`: each
 * link once, as a chain of a thousand calls is asked about a thousand times.
 * `first` reads its first operand, and `next` says what follows a token.
 * `met` is whether it came to `until`, and the type is then what that is on.
 */
export function readChain<T>(
  answers: Answers<T>, chains: Chains<T>, file: string, i: number, until: number,
  first: ChainLink<T>, next: (at: number) => ChainLink<T> | null,
): { type: T | undefined; end: number; met: boolean } {
  const { cost } = answers;
  let state = chains.read.get(i);
  let whole = true;
  let met = false;
  if (!state || state.end > until || !answers.use(state.answer)) {
    state = { answer: answers.work(`${file}:${i}`, () => first.type(undefined)), end: first.end, done: false };
    whole = state.answer.whole;
    if (whole && !chains.read.has(i)) chains.read.set(i, state);
  }
  while (!state.done) {
    // Kept, the whole of a chain is one answer: its length costs nothing.
    if (whole) answers.cost = cost;
    const link = next(state.end);
    if (!link) {
      if (whole) state.done = true;
      break;
    }
    const answer: Answer<T> = state.answer;
    if (whole && !chains.before.has(link.at)) chains.before.set(link.at, answer);
    if (link.at === until) {
      met = true;
      break;
    }
    const made: Answer<T> = after(answer, answers.work(`${file}:${link.at}`, () => link.type(answer.value)));
    state = { answer: made, end: link.end, done: false };
    whole = made.whole;
    if (whole && (chains.read.get(i)?.end ?? -1) < state.end) chains.read.set(i, state);
  }
  if (whole) answers.cost = cost + 1;
  return { type: state.answer.value, end: state.end, met };
}

/** What stands before the link asked by `at`, if it has been read: see readChain. */
export function readBefore<T>(answers: Answers<T>, chains: Chains<T>, at: number): Answer<T> | null {
  const known = chains.before.get(at);
  return known && answers.use(known) ? known : null;
}
