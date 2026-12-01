/**
 * CFML: two faults in the external scanners of the bundled cfscript and cfquery grammars
 * (tree-sitter-cfml v0.26.29, patched in docs/grammars/tree-sitter-cfml.patch).
 *
 * 1. After `queryExecute(` and an opening quote of either kind, the cfscript scanner reads the
 *    query text up to the next double quote, with no test for the end of the input. At the end
 *    `advance()` no longer moves, so when no `"` followed anywhere in the text the scanner spun
 *    forever inside WebAssembly. That made the valid statement `x = queryExecute( 'SELECT 1' );`
 *    hang when nothing after it held a double quote (Lucee's test/tickets/LDEV5143.cfc): `init`
 *    stalled for a minute and a half on the file and then stored it with no symbols, and `sync`
 *    or the watcher, which parse on their own thread, never came back. The scanner now stops at
 *    the end of the input, and the parser reads the string as the plain call it reads when a
 *    double quote does follow.
 * 2. The tag scanner is shared by the cfml and cfquery grammars, and named tags (`<cfscript>`,
 *    `<cfquery>`, `<cffunction>`, `<cfsavecontent>`, `<cfxml>`, `<cfcomponent>`, `</#x#>`) with
 *    tokens only the cfml grammar has. Inside a query body (an unclosed `<cfquery>` above another
 *    one puts a whole tag into the first one's body) the cfquery parser looked such a token up
 *    past the end of its own table: undefined, read as an unrelated node here, an assertion that
 *    aborts the process in a native build. The cfquery scanner now refuses those tokens.
 *
 * Every parse that could hang runs against the built engine in a child process under a hard
 * deadline: a regression is an infinite loop inside wasm that no in-process timer can interrupt,
 * so parsing in this worker would hang the suite instead of failing the test.
 */
import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { WASM_RUNTIME_FLAGS } from '../src/extraction/wasm-runtime-flags';

const DIST = path.resolve(__dirname, '../dist');

/** Under the parse worker's 30 s hard per-file timeout a hang would run into. */
const DEADLINE_MS = 20_000;

function runChild(script: string, args: string[]) {
  return spawnSync(process.execPath, [...WASM_RUNTIME_FLAGS, '-e', script, DIST, ...args], {
    encoding: 'utf8',
    timeout: DEADLINE_MS,
    env: { ...process.env, CODEGRAPH_TELEMETRY: '0' },
  });
}

interface Extracted {
  nodes: string[];
  refs: string[];
  errors: Array<{ severity: string; code?: string; line?: number; message: string }>;
}

/** Extract each source `runs` times in one child; every run's result, by file. */
function extractInChild(sources: Record<string, string>, runs = 1): Record<string, Extracted[]> {
  const script = `
const path = require('path');
const { initGrammars, loadGrammarsForLanguages } = require(path.join(process.argv[1], 'extraction/grammars.js'));
const { extractFromSource } = require(path.join(process.argv[1], 'extraction/index.js'));
(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
  const out = {};
  for (const [file, source] of Object.entries(JSON.parse(process.argv[2]))) {
    out[file] = [];
    for (let run = 0; run < Number(process.argv[3]); run++) {
      const r = extractFromSource(file, source);
      out[file].push({
        nodes: r.nodes.map((n) => n.kind + ':' + n.name),
        refs: r.unresolvedReferences.map((x) => x.referenceKind + ':' + x.referenceName + '@' + x.line),
        errors: r.errors.map((e) => ({ severity: e.severity, code: e.code, line: e.line, message: e.message })),
      });
    }
  }
  process.stdout.write(JSON.stringify(out));
})();
`;
  const child = runChild(script, [JSON.stringify(sources), String(runs)]);
  expect(child.signal, `CFML extraction did not finish within ${DEADLINE_MS}ms: ${child.stderr}`).toBeNull();
  expect(child.status, child.stderr).toBe(0);
  const out = JSON.parse(child.stdout) as Record<string, Extracted[]>;
  expect(Object.keys(out).sort()).toEqual(Object.keys(sources).sort());
  return out;
}

const component = (body: string) => `component {\n\tfunction list() {\n${body}\n\t}\n}\n`;

describe('CFML queryExecute with no double quote after it (cfscript scanner)', () => {
  it('reads a single-quoted queryExecute as a call when no double quote follows it', () => {
    const out = extractInChild({
      'alone.cfs': "x = queryExecute( 'SELECT 1' );",
      'alone-crlf.cfs': "x = queryExecute( 'SELECT 1' );\r\n",
      'svc.cfc': component("\t\treturn queryExecute( 'SELECT * FROM t WHERE id = :id', { id: 1 } );"),
      'page.cfm': "<cfscript>\n\tx = queryExecute( 'SELECT 1' );\n</cfscript>\n",
    });
    for (const file of ['alone.cfs', 'alone-crlf.cfs']) {
      expect(out[file][0].errors, file).toEqual([]);
      expect(out[file][0].refs, file).toEqual(['calls:queryExecute@1']);
    }
    expect(out['svc.cfc'][0].errors).toEqual([]);
    expect(out['svc.cfc'][0].nodes).toEqual(['file:svc.cfc', 'class:svc', 'method:list']);
    expect(out['svc.cfc'][0].refs).toEqual(['calls:queryExecute@3']);
    expect(out['page.cfm'][0].errors).toEqual([]);
    expect(out['page.cfm'][0].refs).toEqual(['calls:queryExecute@2']);
  }, DEADLINE_MS + 10_000);

  it('returns for an unterminated query string and records the parse error', () => {
    const out = extractInChild({
      'dq.cfs': 'x = queryExecute( "SELECT 1 );',
      'sq.cfs': "x = queryExecute( 'SELECT 1 );",
      'concat.cfs': 'x = queryExecute( "a" & "b );',
      'bare.cfs': 'queryExecute("x',
      'then-code.cfs': 'x = queryExecute( "SELECT 1 ); y = 2; function f() {}',
      'svc.cfc': component('\t\treturn queryExecute( "SELECT 1 );'),
    });
    for (const [file, [result]] of Object.entries(out)) {
      expect(result.refs, file).toEqual([]);
      expect(result.errors, file).toEqual([
        expect.objectContaining({ severity: 'warning', code: 'parse_error', message: expect.stringContaining('parse produced no symbols') }),
      ]);
    }

    const tag = extractInChild({ 'page.cfm': '<cfoutput>hi</cfoutput>\n<cfscript>\n\tqueryExecute( "x\n</cfscript>\n' });
    expect(tag['page.cfm'][0].errors).toEqual([
      expect.objectContaining({ severity: 'warning', code: 'partial_parse', line: 2, message: expect.stringContaining('<cfscript> at line 2') }),
    ]);
  }, 2 * DEADLINE_MS + 10_000);

  describe('indexing a project', () => {
    let root: string;

    beforeEach(() => {
      root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-cfml-query-eof-'));
    });

    afterEach(() => {
      fs.rmSync(root, { recursive: true, force: true });
    });

    it('indexes the file with its symbols, and a sync picks it up, instead of timing out', () => {
      fs.writeFileSync(path.join(root, 'Ok.cfc'), 'component { function ok() { other(); } }\n');
      const added = component("\t\treturn queryExecute( 'DROP TABLE IF EXISTS #variables.plain#', {}, { datasource: variables.pg } );");
      const script = `
const fs = require('fs');
const path = require('path');
const { default: CodeGraph } = require(path.join(process.argv[1], 'index.js'));
const cg = CodeGraph.initSync(process.argv[2]);
(async () => {
  const indexed = await cg.indexAll();
  fs.writeFileSync(path.join(process.argv[2], 'Svc.cfc'), process.argv[3]);
  const synced = await cg.sync();
  const nodes = cg.getNodesInFile('Svc.cfc').map((n) => n.kind + ':' + n.name).sort();
  process.stdout.write(JSON.stringify({ errored: indexed.filesErrored, indexed: indexed.filesIndexed, added: synced.filesAdded, nodes }));
})().finally(() => cg.close());
`;
      const child = runChild(script, [root, added]);
      expect(child.signal, `indexing did not finish within ${DEADLINE_MS}ms: ${child.stderr}`).toBeNull();
      expect(child.status, child.stderr).toBe(0);

      const result = JSON.parse(child.stdout) as { errored: number; indexed: number; added: number; nodes: string[] };
      expect(result).toEqual({ errored: 0, indexed: 1, added: 1, nodes: ['class:Svc', 'file:Svc.cfc', 'method:list'] });
    }, DEADLINE_MS + 10_000);
  });
});

describe('CFML tags inside a <cfquery> body that the query grammar has no token for (cfquery scanner)', () => {
  // Each of these makes the shared tag scanner name a token the cfquery grammar does not have.
  const TAGS: Record<string, string> = {
    cfscript: '<cfscript>x = 1;</cfscript>',
    'cfscript-open': '<cfscript>',
    cffunction: '<cffunction name="f">',
    cfquery: '<cfquery name="q2">SELECT 2',
    cfsavecontent: '<cfsavecontent variable="v">x</cfsavecontent>',
    cfxml: '<cfxml variable="v"><a/></cfxml>',
    cfcomponent: '<cfcomponent name="Zip">',
    'cfcomponent-close': '</cfcomponent>',
    'dynamic-close': '</#x#>',
  };
  const page = (tag: string) => `<cfquery name="q">\n\tSELECT a FROM t WHERE id = #getId()#\n\t${tag}\n</cfquery>\n<cfset y = other()>\n`;

  it('reports the block as one that failed to parse, keeps the calls around it, and does the same on every run', () => {
    const sources = Object.fromEntries(Object.entries(TAGS).map(([name, tag]) => [`${name}.cfm`, page(tag)]));
    const out = extractInChild(sources, 3);
    for (const [file, runs] of Object.entries(out)) {
      expect(runs[1], file).toEqual(runs[0]);
      expect(runs[2], file).toEqual(runs[0]);
      expect(runs[0].nodes, file).toEqual([`file:${file}`]);
      expect(runs[0].refs, file).toEqual(['calls:getId@2', 'calls:other@5']);
      expect(runs[0].errors, file).toEqual([
        expect.objectContaining({ severity: 'warning', code: 'partial_parse', line: 1, message: expect.stringContaining('<cfquery> at line 1') }),
      ]);
    }
  }, DEADLINE_MS + 10_000);

  it('reads the tag name as text of the query, never as a token of the tag grammar', () => {
    // On the unpatched grammar the out-of-table token came back as an unrelated `cf_var` node.
    const script = `
const path = require('path');
const { initGrammars, loadGrammarsForLanguages, getParser } = require(path.join(process.argv[1], 'extraction/grammars.js'));
(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfquery']);
  const parser = getParser('cfquery');
  const out = {};
  for (const [name, text] of Object.entries(JSON.parse(process.argv[2]))) {
    const tree = parser.parse(text);
    out[name] = tree.rootNode.toString();
    tree.delete();
  }
  process.stdout.write(JSON.stringify(out));
})();
`;
    const bodies = Object.fromEntries(Object.entries(TAGS).map(([name, tag]) => [name, `SELECT a ${tag}`]));
    const child = runChild(script, [JSON.stringify(bodies)]);
    expect(child.signal, `cfquery parse did not finish within ${DEADLINE_MS}ms: ${child.stderr}`).toBeNull();
    expect(child.status, child.stderr).toBe(0);
    const trees = JSON.parse(child.stdout) as Record<string, string>;
    for (const [name, tree] of Object.entries(trees)) {
      expect(tree, name).not.toContain('cf_var');
    }
    expect(trees.cfscript).toBe(
      '(program (query_keyword) (query_identifier) (ERROR (identifier)) (query_operator) (query_assignment_expression left: (query_identifier) right: (query_number (number))) (query_semicolon) (erroneous_cf_end_tag (erroneous_cf_end_tag_name)))',
    );
    expect(trees['cfscript-open']).toBe('(program (query_keyword) (query_identifier) (ERROR (identifier)) (query_operator))');
  }, DEADLINE_MS + 10_000);
});
