import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';
import { findDynamicBoundaries } from '../src/graph/dynamic-boundary-report';

const UNICODE_PREFIX = '/* ✓🌱🌿🌲 */ ';
const UNICODE_SOURCE = UNICODE_PREFIX
  + 'export function empty(table: any) {} export function sprout(table: any) { table["sprout"](); }';
const ROUTES = [
  'export function peak(table: any) { table["peak"](); } export function valley(table: any) { table["valley"](); }\r\n',
  'export class Router { east(table: any) { table["same"](); } west(table: any) { table["same"](); } }\n',
  'export function before(table: any) { table["before"](); } export function across(table: any) { table["opening"]();\r\n',
  '  table["middle"]();\n',
  '  table["ending"](); } export function after(table: any) { table["after"](); }\r\n',
  'export class Container { repeat(table: any) { table["repeat"](); table["repeat"](); table["different"](); } }',
].join('');

describe('dynamic boundary symbol columns', () => {
  let root: string;
  let cg: CodeGraph;

  beforeAll(async () => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-dynamic-boundary-columns-'));
    fs.writeFileSync(path.join(root, 'route.ts'), ROUTES);
    fs.writeFileSync(path.join(root, 'unicode.ts'), UNICODE_SOURCE);
    fs.writeFileSync(path.join(root, 'fallback.ts'), 'declare const table: any;\r\ntable["fallback"]();');
    fs.writeFileSync(path.join(root, 'expression.dart'), [
      'dynamic dartOne(dynamic table) => table["first"]();',
      'dynamic dartTwo(dynamic table) =>',
      '  table["secondDispatchOnLastLine"]();',
    ].join('\n'));
    fs.writeFileSync(path.join(root, 'inline.astro'), '<!-- ✓🌱 --><script>function appRun(table) { table["app"](); }</script>');
    fs.writeFileSync(path.join(root, 'inline.vue'), '<!-- ✓🌱 --><script setup>function viewRun(table) { table["views"](); }</script>');
    fs.writeFileSync(path.join(root, 'inline.svelte'), '<!-- ✓🌱 --><script>function portalRun(table) { table["portal"](); }</script>');
    fs.writeFileSync(path.join(root, 'spanning.vue'), [
      '<script setup>function spanningRun(table) { table["early"]();',
      '  table["later"](); }</script>',
    ].join('\r\n'));
    fs.writeFileSync(path.join(root, 'inline.cfm'), '<cfscript>function stackCf(m){m["cfmKey"]();}</cfscript>');
    fs.writeFileSync(path.join(root, 'inline.cfc'), '<cfcomponent><CFSCRIPT>function edgeCf(m){m["cfcKey"]();}</CFSCRIPT></cfcomponent>');
    fs.writeFileSync(path.join(root, 'inline.cfs'), '<cfscript>function hillCf(m){m["cfsKey"]();}</cfscript>');
    fs.writeFileSync(path.join(root, 'spanning.cfm'), [
      '<cfscript>function rockCf(m){m["earlyCf"]();',
      '  m["lateCf"]();}</cfscript>',
    ].join('\r\n'));
    fs.writeFileSync(path.join(root, 'bare.cfc'), [
      '// <cfscript> is allowed in a comment before a bare-script component.',
      '/* ✓🌱 */ component {function oneCf(m){var tag="<cfscript>";m["bareOne"]();}function twoCf(m){m["bareTwo"]();}}',
    ].join('\r\n'));
    fs.writeFileSync(path.join(root, 'mixed.cfc'), [
      '<cfcomponent>',
      '  <CFFUNCTION name="tagNorth"><cfset m["northKey"]()></CFFUNCTION ><cffunction name="tagSouth"><cfset m["southKey"]()></cffunction>',
      '<cfscript>function tagScript(m){m["scriptKey"]();}</cfscript>',
      '</cfcomponent>',
    ].join('\r\n'));
    fs.writeFileSync(path.join(root, 'commented.cfm'), [
      '<!--- <cfscript> --->',
      '<cffunction name="tagGrey"><cfset m["greyKey"]()></cffunction><cffunction name="tagBlack"><cfset m["blackKey"]()></cffunction>',
    ].join('\n'));
    cg = CodeGraph.initSync(root, { config: { include: ['**/*'], exclude: [] } });
    expect((await cg.indexAll()).success).toBe(true);
  });

  afterAll(() => {
    cg?.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 5 });
  });

  function symbol(name: string) {
    const nodes = cg.getNodesByName(name);
    expect(nodes).toHaveLength(1);
    return nodes[0]!;
  }

  function report(...names: string[]) {
    return findDynamicBoundaries(cg, names.map(symbol))
      .map(({ node, sites }) => ({
        name: node.name,
        sites: sites.map(({ key, line }) => ({ key, line })),
      }));
  }

  it('keeps on-line neighboring function calls separate in either scan order', () => {
    const peak = { name: 'peak', sites: [{ key: 'peak', line: 1 }] };
    const valley = { name: 'valley', sites: [{ key: 'valley', line: 1 }] };
    expect(report('peak')).toEqual([peak]);
    expect(report('valley')).toEqual([valley]);
    expect(report('peak', 'valley')).toEqual([peak, valley]);
    expect(report('valley', 'peak')).toEqual([valley, peak]);
  });

  it('preserves indexed UTF-16 columns after an astral and multibyte prefix', () => {
    const empty = symbol('empty');
    const sprout = symbol('sprout');
    expect(empty.startColumn).toBe(UNICODE_PREFIX.length + 'export '.length);
    expect(empty.endColumn).toBe(UNICODE_SOURCE.indexOf('}') + 1);
    expect(sprout.startColumn).toBe(UNICODE_SOURCE.indexOf('function sprout'));
    expect(sprout.endColumn).toBe(UNICODE_SOURCE.length);

    const hit = { name: 'sprout', sites: [{ key: 'sprout', line: 1 }] };
    expect(report('empty')).toEqual([]);
    expect(report('sprout')).toEqual([hit]);
    expect(report('empty', 'sprout')).toEqual([hit]);
    expect(report('sprout', 'empty')).toEqual([hit]);
  });

  it('keeps adjacent method calls separate even when they use the same key', () => {
    expect(symbol('east').kind).toBe('method');
    expect(symbol('west').kind).toBe('method');
    const east = { name: 'east', sites: [{ key: 'same', line: 2 }] };
    const west = { name: 'west', sites: [{ key: 'same', line: 2 }] };
    expect(report('east', 'west')).toEqual([east, west]);
    expect(report('west', 'east')).toEqual([west, east]);
  });

  it('clips both ends of a multiline declaration across mixed line endings', () => {
    const before = { name: 'before', sites: [{ key: 'before', line: 3 }] };
    const across = {
      name: 'across',
      sites: [
        { key: 'opening', line: 3 },
        { key: 'middle', line: 4 },
        { key: 'ending', line: 5 },
      ],
    };
    const after = { name: 'after', sites: [{ key: 'after', line: 5 }] };
    expect(report('before', 'across')).toEqual([before, across]);
    expect(report('across', 'before')).toEqual([across, before]);
    expect(report('across', 'after')).toEqual([across, after]);
    expect(report('after', 'across')).toEqual([after, across]);
  });

  it('keeps the first overlapping report and counts same-key repetitions', () => {
    const container = symbol('Container');
    const repeat = symbol('repeat');
    for (const nodes of [[container, repeat], [repeat, container]] as const) {
      const reports = findDynamicBoundaries(cg, nodes);
      expect(reports).toMatchObject([
        { node: { id: nodes[0].id }, sites: [{ form: 'computed-call', key: 'repeat', line: 6, moreSites: 1 }] },
      ]);
    }
  });

  it.each([
    ['dartOne', 'first', 1],
    ['dartTwo', 'secondDispatchOnLastLine', 3],
  ] as const)('scans the Dart expression body of %s', (name, key, line) => {
    expect(report(name)).toEqual([{ name, sites: [{ key, line }] }]);
  });

  it.each([
    ['appRun', 'app'],
    ['viewRun', 'views'],
    ['portalRun', 'portal'],
  ] as const)('scans the inline component script for %s after a Unicode prefix', (name, key) => {
    expect(report(name)).toEqual([{ name, sites: [{ key, line: 1 }] }]);
  });

  it('scans both lines of a component script that opens inline', () => {
    expect(report('spanningRun')).toEqual([
      { name: 'spanningRun', sites: [{ key: 'early', line: 1 }, { key: 'later', line: 2 }] },
    ]);
  });

  it.each([
    ['stackCf', 'cfmKey'],
    ['edgeCf', 'cfcKey'],
    ['hillCf', 'cfsKey'],
  ] as const)('scans the inline CFML script for %s', (name, key) => {
    expect(report(name)).toEqual([{ name, sites: [{ key, line: 1 }] }]);
  });

  it('scans the opening and ending lines of a CFML script that opens inline', () => {
    expect(report('rockCf')).toEqual([
      { name: 'rockCf', sites: [{ key: 'earlyCf', line: 1 }, { key: 'lateCf', line: 2 }] },
    ]);
  });

  it('keeps adjacent bare-script CFML methods separate in either order', () => {
    const one = { name: 'oneCf', sites: [{ key: 'bareOne', line: 2 }] };
    const two = { name: 'twoCf', sites: [{ key: 'bareTwo', line: 2 }] };
    expect(report('oneCf', 'twoCf')).toEqual([one, two]);
    expect(report('twoCf', 'oneCf')).toEqual([two, one]);
  });

  it('keeps adjacent function tags separate in a component with an inline script', () => {
    const north = { name: 'tagNorth', sites: [{ key: 'northKey', line: 2 }] };
    const south = { name: 'tagSouth', sites: [{ key: 'southKey', line: 2 }] };
    expect(report('tagNorth', 'tagSouth')).toEqual([north, south]);
    expect(report('tagSouth', 'tagNorth')).toEqual([south, north]);
    expect(report('tagScript')).toEqual([{ name: 'tagScript', sites: [{ key: 'scriptKey', line: 3 }] }]);
  });

  it('keeps adjacent function tags separate when a script tag appears in a comment', () => {
    const grey = { name: 'tagGrey', sites: [{ key: 'greyKey', line: 2 }] };
    const black = { name: 'tagBlack', sites: [{ key: 'blackKey', line: 2 }] };
    expect(report('tagGrey', 'tagBlack')).toEqual([grey, black]);
    expect(report('tagBlack', 'tagGrey')).toEqual([black, grey]);
  });

  it('preserves whole-line scanning for a file node with unknown columns', () => {
    const [file] = cg.getFileNodes(['fallback.ts']);
    expect(file).toMatchObject({ startColumn: 0, endColumn: 0 });
    expect(findDynamicBoundaries(cg, [file!])).toMatchObject([
      { sites: [{ form: 'computed-call', key: 'fallback', line: 2 }] },
    ]);
  });
});
