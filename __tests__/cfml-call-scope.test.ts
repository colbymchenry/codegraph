/**
 * CFML types no receiver, so a component method reached by name alone must
 * be in reach:
 *
 * - a bare call inside a component (`.cfc`) is the component's own method or
 *   one of a component it `extends` — else a built-in: coldbox's `now()` went
 *   to a date helper's `now` 228 times;
 * - `receiver.m()` through an untyped receiver takes the one method named
 *   `m` only when the receiver is named after its component:
 *   `server.keyExists(…)` is the struct member function, not an interceptor
 *   buffer's `keyExists` (168 times).
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cfml-scope-'));
  const files: Record<string, string> = {
    'inline.cfm': '<cfscript>function outer() { getId(); }</cfscript>',
    'blocks.cfm': [
      '<p>😀</p><cfscript>  function first() {}</cfscript><cfscript>function second() {',
      '  getId();',
      '  }',
      '    function later() {}',
      '</cfscript>',
    ].join('\r\n'),
    'recovered.cfm': '<p>😀</p>\n  <cfscript>function kept() {} x = "oops;\n</cfscript>',
    'system/core/DateTimeHelper.cfc': `component {
  function now() {
    return createObject( "java", "java.time.LocalDateTime" ).now();
  }
}
`,
    'system/core/InterceptorBuffer.cfc': `component {
  function keyExists( required key ) {
    return false;
  }
}
`,
    'system/Base.cfc': `component {
  function getSetting( required name ) {
    return "";
  }
}
`,
    'system/models/UserService.cfc': `component {
  function list() {
    return [];
  }
}
`,
    'system/Handler.cfc': `component extends="app.system.Base" {
  function index( event, rc, prc, userService ) {
    var stamp = now();
    var lucee = server.keyExists( "lucee" );
    var name = getSetting( "appName" );
    var users = userService.list();
    return stamp;
  }
}
`,
  };
  for (const [rel, content] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), content);
  }
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  if (root) fs.rmSync(root, { recursive: true, force: true });
});

describe('inline <cfscript> declarations', () => {
  it('indexes both ends of a function in file columns', () => {
    const outer = cg.getNodesInFile('inline.cfm').find((n) => n.name === 'outer');
    expect(outer).toMatchObject({ startLine: 1, startColumn: 10, endLine: 1, endColumn: 39 });
  });

  it('uses each block’s UTF-16 offset only for endpoints on its opening line', () => {
    const nodes = cg.getNodesInFile('blocks.cfm');
    const firstTag = '<p>😀</p><cfscript>  ';
    const first = firstTag + 'function first() {}';
    expect(nodes.find((n) => n.name === 'first')).toMatchObject({
      startLine: 1, startColumn: firstTag.length, endLine: 1, endColumn: first.length,
    });
    expect(nodes.find((n) => n.name === 'second')).toMatchObject({
      startLine: 1, startColumn: (first + '</cfscript><cfscript>').length, endLine: 3, endColumn: 3,
    });
    expect(nodes.find((n) => n.name === 'later')).toMatchObject({
      startLine: 4, startColumn: 4, endLine: 4, endColumn: 23,
    });
  });

  it('uses the original start of a block recovered after an unterminated string', () => {
    const kept = cg.getNodesInFile('recovered.cfm').find((n) => n.name === 'kept');
    expect(kept).toMatchObject({ startLine: 2, startColumn: 12, endLine: 2, endColumn: 30 });
  });
});

describe('inline <cfquery> calls', () => {
  beforeAll(async () => {
    const { loadGrammarsForLanguages } = await import('../src/extraction/grammars');
    await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
  });

  it('reports the column in the template', async () => {
    const { extractFromSource } = await import('../src/extraction');
    const result = extractFromSource('page.cfm', '<cfquery name="q">SELECT #getId()#</cfquery>');
    expect(result.unresolvedReferences).toMatchObject([
      { referenceName: 'getId', referenceKind: 'calls', line: 1, column: 26 },
    ]);
  });

  it.each(['\n', '\r\n'])('keeps the function and UTF-16 columns across two queries with %j', async (eol) => {
    const { extractFromSource } = await import('../src/extraction');
    const first = `🦊<cfquery name="q">SELECT '🍏', #getId()#, #getName()#</cfquery><cfquery name="r">SELECT #getKey()#`;
    const next = '  WHERE id = #getOwner()#</cfquery>';
    const source = ['<cffunction name="lookup">', first, next, '</cffunction>'].join(eol);
    const result = extractFromSource('lookup.cfm', source);
    const owner = result.nodes.find((n) => n.kind === 'function' && n.name === 'lookup');
    expect(owner).toBeDefined();
    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
    expect(calls).toMatchObject([
      { referenceName: 'getId', line: 2, column: first.indexOf('getId'), fromNodeId: owner!.id },
      { referenceName: 'getName', line: 2, column: first.indexOf('getName'), fromNodeId: owner!.id },
      { referenceName: 'getKey', line: 2, column: first.indexOf('getKey'), fromNodeId: owner!.id },
      { referenceName: 'getOwner', line: 3, column: next.indexOf('getOwner'), fromNodeId: owner!.id },
    ]);
  });
});

describe('CFML calls reached by name alone', () => {
  it('keep the inherited method and the receiver named after its component; drop the built-ins', () => {
    const ids = cg.getNodesInFile('system/Handler.cfc').map((n) => n.id);
    const targets = cg
      .getOutgoingEdgesFrom(ids)
      .filter((e) => e.kind === 'calls')
      .map((e) => cg.getNode(e.target)!.qualifiedName)
      .sort();
    expect(targets).toEqual(['Base::getSetting', 'UserService::list']);
  });
});

describe('inline <cfscript> calls', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['cfml', 'cfscript']);
  });

  it.each(['\n', '\r\n'])('keeps file columns and call owners with %j line endings', (eol) => {
    const lines = [
      '<cffunction name="render">',
      '  😀<cfscript> var x = loadData("🌻"); showData(x);</cfscript> <cfscript>function nested() { beginWork();',
      '    finishWork(); }</cfscript>',
      '</cffunction>',
    ];
    const result = extractFromSource('page.cfm', lines.join(eol));
    expect(result.errors).toEqual([]);
    const calls = result.unresolvedReferences.filter((r) => r.referenceKind === 'calls');
    expect(calls.map((r) => [
      r.referenceName, r.line, r.column, result.nodes.find((n) => n.id === r.fromNodeId)?.name,
    ])).toEqual([
      ['loadData', 2, lines[1]!.indexOf('loadData'), 'render'],
      ['showData', 2, lines[1]!.indexOf('showData'), 'render'],
      ['beginWork', 2, lines[1]!.indexOf('beginWork'), 'nested'],
      ['finishWork', 3, lines[2]!.indexOf('finishWork'), 'nested'],
    ]);
  });

  it('keeps the original column when an unterminated string forces a reparse', () => {
    const source = '<p>😀</p><cfscript>  prepare(); x = "oops;</cfscript>';
    const result = extractFromSource('broken.cfm', source);
    expect(result.errors.map((e) => e.code)).toContain('partial_parse');
    expect(result.unresolvedReferences).toContainEqual(expect.objectContaining({
      referenceName: 'prepare', line: 1, column: source.indexOf('prepare'),
    }));
  });
});
