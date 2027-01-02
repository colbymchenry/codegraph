/**
 * What a receiver's type is rests on other answers, and they on others, some
 * of them round in a loop. References are resolved side by side, in an order
 * that differs from run to run, so no answer may depend on what was asked
 * before it, or one project would have two graphs
 * (see src/resolution/receiver-answers.ts).
 */
import { describe, it, expect } from 'vitest';
import { Answers, Chains, Sources, readBefore, readChain } from '../src/resolution/receiver-answers';
import { Names } from '../src/resolution/token-buffers';

/** Every order of a list. */
function orders<T>(list: T[]): T[][] {
  return list.length < 2 ? [list] : list.flatMap((first, i) => orders([...list.slice(0, i), ...list.slice(i + 1)]).map((rest) => [first, ...rest]));
}

describe('the sources that are kept', () => {
  it('are the last used, up to a length, and always the one just read', () => {
    const dropped: string[] = [];
    const reads: string[] = [];
    const sources = new Sources<string>((file) => dropped.push(file), 10);
    const get = (file: string, length: number) => sources.get(file, () => (reads.push(file), { source: file.toUpperCase(), length }));
    for (const file of ['a', 'b', 'a', 'c']) expect(get(file, 4)).toBe(file.toUpperCase());
    expect([reads, dropped]).toEqual([['a', 'b', 'c'], ['b']]);
    expect(get('big', 50)).toBe('BIG');
    expect(get('big', 50)).toBe('BIG');
    expect([reads, dropped]).toEqual([['a', 'b', 'c', 'big'], ['b', 'a', 'c']]);
    get('d', 4);
    expect(dropped).toEqual(['b', 'a', 'c', 'big']);
  });

  it('are not counted in files, so a project of many small ones is read once', () => {
    const sources = new Sources<number>(() => {});
    let reads = 0;
    for (let round = 0; round < 3; round++) for (let i = 0; i < 1000; i++) sources.get(`${i}`, () => ({ source: ++reads, length: 4000 }));
    expect(reads).toBe(1000);
  });

  it('become more where they are read again and again, up to a length', () => {
    const reading = (files: number): number => {
      const sources = new Sources<number>(() => {}, 10, 40);
      let reads = 0;
      for (let round = 0; round < 20; round++) for (let i = 0; i < files; i++) sources.get(`${i}`, () => ({ source: ++reads, length: 4 }));
      return reads;
    };
    expect(reading(2)).toBe(2);
    // (All ten are kept once they were read three times or so; of eleven, none when it is next asked for.)
    expect(reading(10)).toBeLessThan(40);
    expect(reading(11)).toBe(220);
  });

  it('remember that a file could not be read', () => {
    const sources = new Sources<string>(() => {});
    let reads = 0;
    for (let i = 0; i < 2; i++) expect(sources.get('gone', () => (reads++, { source: null, length: 0 }))).toBeNull();
    expect(reads).toBe(1);
  });
});

describe('the names of a scope', () => {
  it('have each what was added for them, in its order, however many there are', () => {
    for (const count of [3, 50]) {
      const names = new Names<{ name: string; at: number }>();
      for (let at = 0; at < count; at++) names.add({ name: `n${at}`, at });
      expect(names.get('n1')).toEqual([{ name: 'n1', at: 1 }]);
      names.add({ name: 'n1', at: count });
      names.trim();
      expect(names.get('n1')!.map((b) => b.at)).toEqual([1, count]);
      expect([names.has('n2'), names.has('none'), names.get('none')]).toEqual([true, false, undefined]);
    }
  });
});

describe('an answer that rests on others', () => {
  /** What each rests on, in order. A letter in capitals is known; the rest is whatever they give, in the order they give it. */
  const rests: Record<string, string[]> = { a: ['b', 'X'], b: ['c', 'Y'], c: ['a', 'd', 'Z'], d: ['b', 'W'], e: ['a', 'V'], f: ['f', 'U'] };

  const ask = (answers: Answers<string>, name: string): string | undefined => {
    answers.reads.add(name);
    return answers.once(name, () => {
      answers.reads.add(name);
      const given = rests[name]!.map((r) => (r === r.toUpperCase() ? r : ask(answers, r)) ?? '');
      return [...new Set(given.join(''))].join('');
    });
  };

  it('is the same in whatever order they are asked, and so are the files it was read from', () => {
    const names = Object.keys(rests);
    const alone = Object.fromEntries(names.map((name) => {
      const answers = new Answers<string>();
      return [name, answers.ask(() => [ask(answers, name), [...answers.reads].sort()])];
    }));
    for (const order of orders(names)) {
      const answers = new Answers<string>();
      for (const name of order) expect(answers.ask(() => [ask(answers, name), [...answers.reads].sort()]), `${name} of ${order}`).toEqual(alone[name]);
    }
  });

  it('is found however deep it lies', () => {
    const answers = new Answers<number>();
    const count = (n: number): number | undefined => answers.once(`${n}`, () => (n === 0 ? 0 : count(n - 1)! + 1));
    expect(answers.ask(() => count(5000))).toBe(5000);
  });

  it('is none where a loop is too large to read, and that soon', () => {
    const answers = new Answers<string>();
    let read = 0;
    const size = 2000;
    const round = (n: number): string | undefined => answers.once(`${n}`, () => {
      read++;
      for (const next of [n * 7 + 1, n * 3 + 2, n * 5 + 3]) round(next % size);
      return undefined;
    });
    for (let n = 0; n < size; n++) answers.ask(() => round(n));
    expect(read).toBeLessThan(size * 2000);
  });
});

describe('a chain', () => {
  const chain = (answers: Answers<string>, chains: Chains<string>, until: number, length = 5) => readChain(
    answers, chains, 'file', 0, until, { at: 0, end: 1, type: () => 'x' },
    (at) => (at > length ? null : { at, end: at + 1, type: (on) => { answers.reads.add(`${at}.ts`); return `${on}${at}`; } }),
  );

  it('keeps with each link the files that those before it were read from', () => {
    const answers = new Answers<string>();
    const chains = new Chains<string>();
    expect(answers.ask(() => chain(answers, chains, 3))).toEqual({ type: 'x12', end: 3, met: true });
    expect(answers.ask(() => [readBefore(answers, chains, 3)!.value, [...answers.reads]])).toEqual(['x12', ['1.ts', '2.ts']]);
    expect(answers.ask(() => [chain(answers, chains, Infinity).type, [...answers.reads]])).toEqual(['x12345', ['1.ts', '2.ts', '3.ts', '4.ts', '5.ts']]);
  });

  it('may be as long as it likes', () => {
    const answers = new Answers<string>();
    const read = answers.ask(() => readChain(answers, new Chains<string>(), 'file', 0, Infinity, { at: 0, end: 1, type: () => 'x' }, (at) => (at > 20000 ? null : { at, end: at + 1, type: (on) => on })));
    expect(read).toEqual({ type: 'x', end: 20001, met: false });
  });
});
