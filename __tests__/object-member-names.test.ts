/**
 * The list of an object literal's member names (#3408): how a name is written
 * into it, how a search term is read against it, and what is found in one.
 *
 * A member of a named object literal has a node only when it has a comment. A
 * node for every member was measured at seventeen times the index, so the
 * rest are found from a list the declaration keeps: two strings, thirty bytes
 * a member. These are the reader's rules. What the extractors write is held to
 * them in js-object-literal-members.test.ts, on both extractors.
 */
import { describe, it, expect } from 'vitest';
import {
  findListedMembers,
  findListedMembersHoldingTwo,
  indexedMemberName,
  listedMemberId,
  listedMemberOwnerId,
  memberNameWords,
  parseListedMemberId,
} from '../src/search/object-member-names';

describe('a name as the list writes it', () => {
  it('puts a `.` before each word a capital begins, and nowhere else', () => {
    const cases: Array<[string, string]> = [
      ['apiBaseUrl', 'api.Base.Url'],
      ['HTMLParser', 'HTML.Parser'],
      ['parseHTML', 'parse.HTML'],
      ['HTTPServerURL2', 'HTTP.Server.URL2'],
      ['base64Encode', 'base64.Encode'],
      ['x2Y', 'x2.Y'],
      ['max_retries', 'max_retries'],
      ['MAX_RETRIES', 'MAX_RETRIES'],
      ['$scope', '$scope'],
      ['_private', '_private'],
      ['plain', 'plain'],
      ['A', 'A'],
      ['aB', 'a.B'],
      ['ABc', 'A.Bc'],
      ['AB', 'AB'],
      ['', ''],
    ];
    for (const [name, written] of cases) expect(indexedMemberName(name), name).toBe(written);
  });

  it('is the name again with the dots taken out, whatever the name', () => {
    for (const name of ['apiBaseUrl', 'HTMLParser', 'a1B2C3', 'ALLCAPS', 'mixed_Snake_Case', '$a$B', 'iOSVersion', 'eTag']) {
      expect(indexedMemberName(name).replace(/\./g, ''), name).toBe(name);
    }
  });
});

describe('a search term as the list reads it', () => {
  it('splits it where the list splits a name, and at anything but a letter or a digit', () => {
    expect(memberNameWords('sessionIdleMinutes')).toEqual(['session', 'idle', 'minutes']);
    expect(memberNameWords('max_retries')).toEqual(['max', 'retries']);
    expect(memberNameWords('HTTPServer')).toEqual(['http', 'server']);
    expect(memberNameWords('SETTINGS.db.pool')).toEqual(['settings', 'db', 'pool']);
    expect(memberNameWords('plain one')).toEqual(['plain', 'one']);
    expect(memberNameWords('$dollar')).toEqual(['dollar']);
    expect(memberNameWords('idle')).toEqual(['idle']);
  });

  it('reads no word in a term with a letter no listed name has, or in none at all', () => {
    expect(memberNameWords('深在对象')).toEqual([]);
    expect(memberNameWords('café')).toEqual([]);
    expect(memberNameWords('😀')).toEqual([]);
    expect(memberNameWords('')).toEqual([]);
    expect(memberNameWords('::')).toEqual([]);
    expect(memberNameWords('a\tb')).toEqual([]);
  });
});

describe('what is found in a list', () => {
  // export const CFG = {          line 1
  //   apiBaseUrl, retries,        lines 2, 3
  //   db: {                       line 4, to line 13
  //     host,                     line 5
  //     pool: { max, min },       lines 6 to 9
  //   },
  //   // documented               (its node)
  //   flags: { beta },            line 15, to line 17; beta on 16
  //   max_idle, HTTPProxyURL      lines 18, 19
  const names = 'api.Base.Url retries db { host pool { max min } } #flags { beta } max_idle HTTP.Proxy.URL';
  const lines = '2 1 1+9 1 1+3 1 1 7+2 1 2 1';
  const find = (term: string, limit = 10) => findListedMembers(names, lines, memberNameWords(term), limit);
  const brief = (term: string, limit = 10) => find(term, limit).map((m) => `${[...m.path, m.name].join('.')}:${m.startLine}${m.endLine !== m.startLine ? `-${m.endLine}` : ''}/${m.match}`);

  it('a member by its whole name, with its lines and what holds it', () => {
    expect(find('apiBaseUrl')).toEqual([{ name: 'apiBaseUrl', path: [], startLine: 2, endLine: 2, match: 3, hasNode: false }]);
    expect(find('max')).toEqual([
      { name: 'max', path: ['db', 'pool'], startLine: 7, endLine: 7, match: 3, hasNode: false },
      { name: 'max_idle', path: [], startLine: 18, endLine: 18, match: 2, hasNode: false },
    ]);
    expect(brief('db')).toEqual(['db:4-13/3']);
    expect(brief('pool')).toEqual(['db.pool:6-9/3']);
    expect(brief('beta')).toEqual(['flags.beta:16/3']);
    expect(brief('HTTPProxyURL')).toEqual(['HTTPProxyURL:19/3']);
  });

  it('whatever the capitals of the term, and through `_` and `$` as through a hump', () => {
    expect(brief('APIBASEURL')).toEqual([]);
    expect(brief('ApiBaseUrl')).toEqual(['apiBaseUrl:2/3']);
    expect(brief('api_base_url')).toEqual(['apiBaseUrl:2/3']);
    expect(brief('api base url')).toEqual(['apiBaseUrl:2/3']);
    expect(brief('maxIdle')).toEqual(['max_idle:18/3']);
    expect(brief('http proxy url')).toEqual(['HTTPProxyURL:19/3']);
  });

  it('by the words it begins with, by words inside it, and by the start of a word', () => {
    expect(brief('api')).toEqual(['apiBaseUrl:2/2']);
    expect(brief('apiBase')).toEqual(['apiBaseUrl:2/2']);
    expect(brief('base')).toEqual(['apiBaseUrl:2/1']);
    expect(brief('baseUrl')).toEqual(['apiBaseUrl:2/1']);
    expect(brief('url')).toEqual(['apiBaseUrl:2/1', 'HTTPProxyURL:19/1']);
    expect(brief('ret')).toEqual(['retries:3/2']);
    expect(brief('prox')).toEqual(['HTTPProxyURL:19/1']);
    expect(brief('idle')).toEqual(['max_idle:18/1']);
  });

  it('never by a part of a word that does not begin it, nor by words that are not in a row', () => {
    for (const term of ['ase', 'etries', 'apiUrl', 'urlBase', 'baseApi', 'ost', 'dbHost', 'poolMax', 'zzz']) expect(brief(term), term).toEqual([]);
    // Every word but the last is whole: `ap` then `base` is not `api` then `base`.
    expect(brief('apBase')).toEqual([]);
    expect(brief('apiBas')).toEqual(['apiBaseUrl:2/2']);
  });

  it('a member that has a node, said to have one', () => {
    expect(find('flags')).toEqual([{ name: 'flags', path: [], startLine: 15, endLine: 17, match: 3, hasNode: true }]);
  });

  it('the closest first and no more than asked, a whole name before a name that only holds the word', () => {
    const many = Array.from({ length: 50 }, (_, i) => `timeout.Step${i}`).join(' ') + ' step.Timeout timeout';
    const steps = Array.from({ length: 52 }, () => '1').join(' ');
    const found = findListedMembers(many, steps, ['timeout'], 3);
    expect(found.map((m) => `${m.name}/${m.match}`)).toEqual(['timeout/3', 'timeoutStep0/2', 'timeoutStep1/2']);
    expect(found[0]!.startLine).toBe(52);
    expect(findListedMembers(many, steps, ['timeout'], 0)).toEqual([]);
    expect(findListedMembers(many, steps, [], 5)).toEqual([]);
  });

  it('a term whose first word is in every name as fast as one that is in a single name', () => {
    // A hundred thousand names that all begin with `step`: the scan is for the
    // longest word, and reads the others around the one place it stands.
    const count = 100_000;
    const big = Array.from({ length: count }, (_, i) => `step.Timeout${String(i).padStart(6, '0')}`).join(' ');
    const bigLines = Array.from({ length: count }, () => '1').join(' ');
    const started = performance.now();
    const found = findListedMembers(big, bigLines, memberNameWords('stepTimeout077777'), 5);
    const took = performance.now() - started;
    expect(found).toEqual([{ name: 'stepTimeout077777', path: [], startLine: 77778, endLine: 77778, match: 3, hasNode: false }]);
    // Milliseconds on any machine. Before the lines were read with one cursor
    // and the names with none copied, this was 140 ms.
    expect(took).toBeLessThan(100);
  });

  it('two terms in one name, the name that holds the most first', () => {
    const two = (...terms: string[]) =>
      findListedMembersHoldingTwo(names, lines, terms.map(memberNameWords), 10).map((m) => `${[...m.path, m.name].join('.')}:${m.startLine}`);
    expect(two('base', 'url')).toEqual(['apiBaseUrl:2']);
    expect(two('url', 'base')).toEqual(['apiBaseUrl:2']);
    expect(two('proxy', 'http', 'url')).toEqual(['HTTPProxyURL:19']);
    expect(two('api', 'url', 'proxy')).toEqual(['apiBaseUrl:2', 'HTTPProxyURL:19']);
    // One term in a name is not two, and one term is no pair.
    expect(two('host', 'pool')).toEqual([]);
    expect(two('url')).toEqual([]);
    expect(two('url', '')).toEqual([]);
    expect(findListedMembersHoldingTwo(names, lines, [['base'], ['url']], 0)).toEqual([]);
  });

  it('a member whose line is a step back from the one before it, as a file\'s list can hold', () => {
    // A file lists its values in the order they were come to: line 5, then 3, then 7 to 9.
    expect(findListedMembers('late early last', '5 -2 4+2', ['early'], 5)).toEqual([{ name: 'early', path: [], startLine: 3, endLine: 3, match: 3, hasNode: false }]);
    expect(findListedMembers('late early last', '5 -2 4+2', ['last'], 5)).toEqual([{ name: 'last', path: [], startLine: 7, endLine: 9, match: 3, hasNode: false }]);
  });

  it('nothing, and no error, from a list whose two strings disagree', () => {
    expect(findListedMembers('a b c', '1', ['c'], 5)).toEqual([]);
    expect(findListedMembers('a b c', '', ['a'], 5)).toEqual([]);
    expect(findListedMembers('a { b', '1 1', ['b'], 5)).toEqual([{ name: 'b', path: ['a'], startLine: 2, endLine: 2, match: 3, hasNode: false }]);
    expect(findListedMembers('} } a', '1', ['a'], 5)).toEqual([{ name: 'a', path: [], startLine: 1, endLine: 1, match: 3, hasNode: false }]);
    expect(findListedMembers('', '', ['a'], 5)).toEqual([]);
  });
});

describe('the id a listed member is shown under', () => {
  it('begins with its kind, names its owner, and is no stored node\'s', () => {
    const id = listedMemberId('constant:0123456789abcdef0123456789abcdef', { name: 'max', path: ['db', 'pool'], startLine: 7 });
    expect(id.startsWith('field:')).toBe(true);
    expect(listedMemberOwnerId(id)).toBe('constant:0123456789abcdef0123456789abcdef');
    expect(listedMemberOwnerId('field:0123456789abcdef0123456789abcdef')).toBeNull();
    expect(listedMemberOwnerId('constant:0123456789abcdef0123456789abcdef')).toBeNull();
    expect(parseListedMemberId(id)).toEqual({ line: 7, path: ['db', 'pool', 'max'], owner: 'constant:0123456789abcdef0123456789abcdef' });
    for (const other of ['field:0123456789abcdef0123456789abcdef', 'field:listed:', 'field:listed:x:max@constant:a', 'field:listed:7:@constant:a', 'field:listed:7:a..b@constant:a', 'field:listed:7:max']) {
      expect(parseListedMemberId(other), other).toBeNull();
    }
    // Two members of one owner never share an id.
    expect(listedMemberId('constant:x', { name: 'max', path: ['a'], startLine: 7 })).not.toBe(listedMemberId('constant:x', { name: 'max', path: ['b'], startLine: 9 }));
  });
});
