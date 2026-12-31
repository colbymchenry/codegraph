/**
 * Tag-based CFML end to end (#2091). Most calls in a tag-based component sit
 * in `<cfset>`/`<cfif>`/`<cfreturn>` and `#hash#` expressions, not in
 * `<cfscript>`; on a 6,000-file tag-based codebase only 6.4% of methods had a
 * caller in the graph. Functions wrapped in `<cfprocessingdirective>` (the
 * Application.cfc shape) and `<cfinterface>` components were missing as well,
 * so their callers and implementers had nothing to land on.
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
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-cfml-tag-calls-'));
  const files: Record<string, string> = {
    'model/Svc.cfc': `<cfcomponent>
\t<cffunction name="a">
\t\t<cfset x = b(1)>
\t\t<cfif c(2)></cfif>
\t\t<cfreturn d()>
\t</cffunction>
\t<cffunction name="b"></cffunction>
\t<cffunction name="c"></cffunction>
\t<cffunction name="d"></cffunction>
</cfcomponent>
`,
    'Application.cfc': `<cfcomponent>
\t<cfprocessingdirective suppresswhitespace="true">
\t\t<cffunction name="onRequestStart">
\t\t\t<cfset loadConfig()>
\t\t</cffunction>
\t\t<cffunction name="loadConfig"></cffunction>
\t</cfprocessingdirective>
</cfcomponent>
`,
    'model/ISearchable.cfc': `<cfinterface>
\t<cffunction name="search" access="public"></cffunction>
</cfinterface>
`,
    'model/Catalog.cfc': `<cfcomponent implements="ISearchable">
\t<cffunction name="search" access="public"></cffunction>
</cfcomponent>
`,
    // A whole tag expression negated with `NOT` or `!`: since tree-sitter-cfml 0.26.37 a
    // `not_expression`, no longer a `unary_expression`.
    'model/Guard.cfc': `<cfcomponent>
\t<cffunction name="a" output="true">
\t\t<cfif NOT isReady()><cfelseif !isLate()></cfif>
\t\t<cfset ok = !isDone()>
\t\t<cfreturn not isOpen()>
\t\t<cfoutput>#NOT isShown()#</cfoutput>
\t</cffunction>
\t<cffunction name="isReady"></cffunction>
\t<cffunction name="isLate"></cffunction>
\t<cffunction name="isDone"></cffunction>
\t<cffunction name="isOpen"></cffunction>
\t<cffunction name="isShown"></cffunction>
</cfcomponent>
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

const edgesFrom = (file: string, kind: string): string[] => {
  const ids = cg.getNodesInFile(file).map((n) => n.id);
  return cg
    .getOutgoingEdgesFrom(ids)
    .filter((e) => e.kind === kind)
    .map((e) => `${cg.getNode(e.source)!.qualifiedName} -> ${cg.getNode(e.target)!.qualifiedName}`)
    .sort();
};

describe('tag-based CFML (#2091)', () => {
  it('links calls written in <cfset>, <cfif> and <cfreturn> to the methods they call', () => {
    expect(edgesFrom('model/Svc.cfc', 'calls')).toEqual(['Svc::a -> Svc::b', 'Svc::a -> Svc::c', 'Svc::a -> Svc::d']);
  });

  it('links the calls of a tag expression negated with NOT or !', () => {
    expect(edgesFrom('model/Guard.cfc', 'calls')).toEqual([
      'Guard::a -> Guard::isDone',
      'Guard::a -> Guard::isLate',
      'Guard::a -> Guard::isOpen',
      'Guard::a -> Guard::isReady',
      'Guard::a -> Guard::isShown',
    ]);
  });

  it('indexes a method wrapped in <cfprocessingdirective> and the calls it makes', () => {
    expect(edgesFrom('Application.cfc', 'calls')).toEqual(['Application::onRequestStart -> Application::loadConfig']);
  });

  it('resolves <cfcomponent implements="…"> to a <cfinterface> component', () => {
    const iface = cg.getNodesInFile('model/ISearchable.cfc').find((n) => n.kind === 'interface');
    expect(iface?.name).toBe('ISearchable');
    expect(edgesFrom('model/Catalog.cfc', 'implements')).toEqual(['model/Catalog.cfc::Catalog -> model/ISearchable.cfc::ISearchable']);
  });
});

describe('adjacent expressions in CFML tag names', () => {
  beforeAll(async () => {
    await initGrammars();
    await loadGrammarsForLanguages(['cfml', 'cfscript']);
  });

  it.each([
    {
      markup: "<#same()##choose('a')#>ok</#same()##choose('A')#>",
      calls: [['same', 2], ['choose', 10], ['choose', 36]],
    },
    {
      markup: "<#same()##choose('a')#>ok</#same()##choose('a')#>",
      calls: [['same', 2], ['choose', 10]],
    },
    {
      markup: '<x-#same()##next()#>ok</X-#same()##next()#>',
      calls: [['same', 4], ['next', 12]],
    },
    {
      markup: 'é😀 <#same()##same()##next()#>ok</#other()##same()##next()#>',
      calls: [['same', 6], ['same', 14], ['next', 22], ['other', 35]],
    },
  ])('keeps only changed closing expressions in $markup', ({ markup, calls }) => {
    const result = extractFromSource('page.cfm', `<cfoutput>\n${markup}\n</cfoutput>`);
    expect(result.errors).toEqual([]);
    expect(result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => [r.referenceName, r.line, r.column]))
      .toEqual(calls.map(([name, column]) => [name, 2, column]));
  });

  it.each([
    { open: 'b()', close: "c('>')", names: ['a', 'b', 'inside', 'c'] },
    { open: 'b()', close: "c('<')", names: ['a', 'b', 'inside', 'c'] },
    { open: "b('>')", close: "b('>')", names: ['a', 'b', 'inside'] },
    { open: 'b()', close: "c('</##')", names: ['a', 'b', 'inside', 'c'] },
    { open: 'b()', close: "c('</#inner()#>')", names: ['a', 'b', 'inside', 'c', 'inner'] },
    { open: 'b()', close: "c('> </#left()##right()#>')", names: ['a', 'b', 'inside', 'c', 'left', 'right'] },
    { open: 'b()', close: 'c() > d()', names: ['a', 'b', 'inside', 'c', 'd'] },
    { open: 'b()', close: 'c() > x && x < d()', names: ['a', 'b', 'inside', 'c', 'd'] },
    { open: 'b()', close: "c() > d('x<cfset hidden()>')", names: ['a', 'b', 'inside', 'c', 'd'] },
    { open: 'b()', close: 'c() > /* <cfset hidden()> */ d()', names: ['a', 'b', 'inside', 'c', 'd'] },
    { open: 'b()', close: "c('>x<cfset hidden()>')", names: ['a', 'b', 'inside', 'c'] },
    { open: 'b()', close: 'c(/* >x<cfset hidden()> */ d())', names: ['a', 'b', 'inside', 'c', 'd'] },
    { open: 'b()', close: 'c(() => ok())', names: ['a', 'b', 'inside', 'c', 'ok'] },
    { open: 'b()', close: 'c(/* > */ foo())', names: ['a', 'b', 'inside', 'c', 'foo'] },
    { open: 'b()', close: 'c(#inner()#)', names: ['a', 'b', 'inside', 'c', 'inner'] },
    { open: 'c(#inner()#)', close: 'c(#inner()#)', names: ['a', 'c', 'inner', 'inside'] },
  ])('keeps method ownership across a closing #$close# after #$open#', ({ open, close, names }) => {
    const lines = [
      '<cfcomponent>',
      '<cffunction name="render">',
      `<cfoutput><#a()##${open}#>#inside()#</#a()##${close}#></cfoutput>`,
      '<cfset after()>',
      '</cffunction>',
      '<cffunction name="later"><cfset finish()></cffunction>',
      '</cfcomponent>',
    ];
    const result = extractFromSource('View.cfc', lines.join('\r\n'));
    const render = result.nodes.find((node) => node.qualifiedName === 'View::render');
    const later = result.nodes.find((node) => node.qualifiedName === 'View::later');
    expect(render).toBeDefined();
    expect(later).toBeDefined();
    expect(result.errors).toEqual([]);
    expect(result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => [r.referenceName, r.line, r.column, r.fromNodeId]))
      .toEqual([
        ...names.map((name) => [name, 3, lines[2]!.indexOf(name + '('), render?.id]),
        ['after', 4, 7, render?.id],
        ['finish', 6, lines[5]!.indexOf('finish('), later?.id],
      ]);
  });

  it.each([
    ['', ''], ['x', ''], ['text', ''], ['\u00a0', ''], [' &amp; ', ''], ['😀', ' trailing text'],
  ])('keeps a following statement between %j and %j when an adjacent hash is missing', (before, after) => {
    const source = `<cfoutput><#a()##b()#></#a()##c()>${before}<cfset kept()>${after}#></cfoutput>`;
    const result = extractFromSource('page.cfm', source);
    expect(result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls' && r.referenceName === 'kept')
      .map((r) => r.column)).toEqual([source.indexOf('kept(')]);
  });

  it.each([
    { close: "c('</#d##e#>')", names: ['a', 'b'] },
    { close: "c('> </#d()##e()#>')", names: ['a', 'b', 'd'] },
  ])('keeps quoted dynamic markup inside #$close# and preserves both methods', ({ close, names }) => {
    const lines = [
      '<cfcomponent>',
      '<cffunction name="render">',
      '<cfset before()>',
      `<cfoutput><x-#a()##b()#></x-#a()##${close}#></cfoutput>`,
      '<cfset after()>',
      '</cffunction>',
      '<cffunction name="later"><cfset finish()></cffunction>',
      '</cfcomponent>',
    ];
    const result = extractFromSource('View.cfc', lines.join('\r\n'));
    const render = result.nodes.find((node) => node.qualifiedName === 'View::render');
    const later = result.nodes.find((node) => node.qualifiedName === 'View::later');
    expect(render).toBeDefined();
    expect(later).toBeDefined();
    expect(result.errors).toEqual([]);
    expect(result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => [r.referenceName, r.line, r.column, r.fromNodeId]))
      .toEqual(expect.arrayContaining([
        ['before', 3, 7, render?.id],
        ...names.map((name) => [name, 4, lines[3]!.indexOf(name + '('), render?.id]),
        ['after', 5, 7, render?.id],
        ['finish', 7, lines[6]!.indexOf('finish('), later?.id],
      ]));
  });

  it.each([
    "x'<cfset kept()>'",
    'https://my.site/<cfif kept()>yes</cfif>\r\n',
    "it's <cfscript>\r\nkept();</cfscript>it's",
  ])('preserves a live sibling in %j after an unterminated closing expression', (sibling) => {
    const source = `<cfoutput><#a()##b()#></#a()##c()>${sibling}#></cfoutput>`;
    const result = extractFromSource('page.cfm', source);
    const page = result.nodes.find((node) => node.kind === 'file');
    expect(page).toBeDefined();
    const lines = source.split('\r\n');
    const row = lines.findIndex((line) => line.includes('kept('));
    expect(result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls' && r.referenceName === 'kept')
      .map((r) => [r.line, r.column, r.fromNodeId]))
      .toEqual([[row + 1, lines[row]!.indexOf('kept('), page?.id]]);
  });

  it.each([
    `it's there <div title="#kept()#"></div> isn't`,
    `it's there <#kept()#></#kept()#> isn't`,
    'go to https://example.test/<div title="#kept()#"></div>\r\n',
  ])('preserves live HTML in %j after an unterminated closing expression', (markup) => {
    const source = `<cfoutput><#a()##b()#>#inside()#</#a()##c()>${markup}#>#tail()#</cfoutput>`;
    const result = extractFromSource('page.cfm', source);
    const page = result.nodes.find((node) => node.kind === 'file');
    expect(page).toBeDefined();
    const lines = source.split('\r\n');
    const tailRow = lines.length - 1;
    expect(result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => [r.referenceName, r.line, r.column, r.fromNodeId]))
      .toEqual([
        ['a', 1, lines[0]!.indexOf('a('), page?.id],
        ['b', 1, lines[0]!.indexOf('b('), page?.id],
        ['inside', 1, lines[0]!.indexOf('inside('), page?.id],
        ['a', 1, lines[0]!.lastIndexOf('a('), page?.id],
        ['kept', 1, lines[0]!.indexOf('kept('), page?.id],
        ['tail', tailRow + 1, lines[tailRow]!.indexOf('tail('), page?.id],
      ]);
  });

  it('keeps the same markup literal outside cfoutput after a live pair', () => {
    const lines = [
      '<cfset before()>',
      '<cfoutput><#same()##part()#>ok</#same()##other()#></cfoutput>',
      '<#literal()##text()#>ok</#literal()##text()#>',
      '<cfset after()>',
    ];
    const result = extractFromSource('page.cfm', lines.join('\n'));
    const page = result.nodes.find((node) => node.kind === 'file');
    expect(page).toBeDefined();
    expect(result.errors).toEqual([]);
    expect(result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => [r.referenceName, r.line, r.column, r.fromNodeId]))
      .toEqual([
        ['before', 1, 7, page?.id],
        ['same', 2, 12, page?.id],
        ['part', 2, 20, page?.id],
        ['other', 2, lines[1]!.indexOf('other'), page?.id],
        ['after', 4, 7, page?.id],
      ]);
  });

  it('preserves the owning function, surrounding calls and literal markup', () => {
    const lines = [
      '<cfcomponent>',
      '  <cffunction name="render">',
      '    <cfoutput><#same()##part()# title="#label()#">#body()#',
      '    é😀 </#same()##other()#><x-#live()# /></cfoutput>',
      '    <x-#literal()##text()#>ok</x-#literal()##text()#>',
      '    <!--- <#hidden()##value()#>ok</#hidden()##value()#> --->',
      '    <cfset after()>',
      '  </cffunction>',
      '</cfcomponent>',
    ];
    const result = extractFromSource('View.cfc', lines.join('\r\n'));
    const render = result.nodes.find((node) => node.qualifiedName === 'View::render');
    expect(render).toBeDefined();
    expect(result.errors).toEqual([]);
    const expected = [['same', 3], ['part', 3], ['label', 3], ['body', 3], ['other', 4], ['live', 4], ['after', 7]] as const;
    expect(result.unresolvedReferences
      .filter((r) => r.referenceKind === 'calls')
      .map((r) => [r.referenceName, r.line, r.column, r.fromNodeId]))
      .toEqual(expected.map(([name, line]) => [name, line, lines[line - 1]!.indexOf(name + '('), render?.id]));
  });
});
