import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
});

describe.each([
  ['LF', '\n'],
  ['CRLF', '\r\n'],
])('prefixed dynamic tag names with %s line endings', (_label, newline) => {
  const opening = '<x-#wrap(#inner()#)#';
  const forms = [
    ['paired', `${opening}></x-#wrap(#inner()#)#>`, ['before', 'wrap', 'inner', 'after']],
    ['self-closing', `${opening} />`, ['before', 'wrap', 'inner', 'after']],
    ['quoted interpolation', '<x-#wrap("#inner()#")# />', ['before', 'wrap', 'inner', 'after']],
    ['adjacent expressions', '<x-#first()##second()#></x-#first()##second()#>', ['before', 'first', 'second', 'after']],
    ['expressions separated by literal text', '<x-#first()#-literal-#second()# />', ['before', 'first', 'second', 'after']],
    ['single expression', '<x-#only()# />', ['before', 'only', 'after']],
    ['ordinary string', '#echoText("<x-##fake()##>")#', ['before', 'echoText', 'after']],
    ['ordinary non-CF tag', '<article>#shown()#</article>', ['before', 'shown', 'after']],
  ] as const;

  it.each(forms)('keeps the method and its calls around a %s', (_form, body, calls) => {
    const line = `<cffunction name="render"><cfset before()><cfoutput>é😀 ${body}</cfoutput><cfset after()></cffunction>`;
    const source = ['<cfcomponent>', line, '</cfcomponent>'].join(newline);
    const result = extractFromSource('View.cfc', source);
    const method = result.nodes.find((node) => node.kind === 'method' && node.name === 'render');

    expect.soft(method).toMatchObject({
      qualifiedName: 'View::render',
      startLine: 2,
      startColumn: 0,
      endLine: 2,
      endColumn: line.length,
    });
    expect(result.unresolvedReferences
      .filter((ref) => ref.referenceKind === 'calls')
      .map((ref) => [ref.referenceName, ref.fromNodeId, ref.line, ref.column]))
      .toEqual(calls.map((name) => [name, method?.id, 2, line.indexOf(`${name}(`)]));
  });
});

describe.each([
  ['LF', '\n'],
  ['CRLF', '\r\n'],
])('prefixed tag name recovery with %s line endings', (_label, newline) => {
  it.each([
    ['unfinished suffix', '<x-#wrap(#inner()#)#bad# title="#attr()#" />', ['attr']],
    ['changed closing name', "<x-#wrap(#inner('a')#)#>#body()#</x-#wrap(#inner('A')#)#>", ['wrap', 'inner', 'body', 'wrap', 'inner']],
  ] as const)('keeps method scopes and exact calls with a %s', (_shape, tag, liveCalls) => {
    const markup = `🌷é <cfoutput>😀 ${tag}</cfoutput>`;
    const lines = [
      '<cfcomponent>',
      '<cffunction name="render">',
      '<cfset before()>',
      markup,
      '<cfset after()>',
      '</cffunction>',
      '<cffunction name="later"><cfset finish()></cffunction>',
      '</cfcomponent>',
    ];
    const result = extractFromSource('View.cfc', lines.join(newline));
    const methods = result.nodes.filter((node) => node.kind === 'method');
    const owners = new Map(methods.map((node) => [node.id, node.qualifiedName]));

    expect.soft(methods.map(({ qualifiedName, startLine, endLine }) => [qualifiedName, startLine, endLine]))
      .toEqual([['View::render', 2, 6], ['View::later', 7, 7]]);
    let nextColumn = 0;
    const expected = liveCalls.map((name) => {
      const column = markup.indexOf(`${name}(`, nextColumn);
      nextColumn = column + name.length;
      return [name, 'View::render', 4, column];
    });
    expect(result.unresolvedReferences
      .filter((ref) => ref.referenceKind === 'calls')
      .map((ref) => [ref.referenceName, owners.get(ref.fromNodeId), ref.line, ref.column]))
      .toEqual([
        ['before', 'View::render', 3, lines[2]!.indexOf('before(')],
        ...expected,
        ['after', 'View::render', 5, lines[4]!.indexOf('after(')],
        ['finish', 'View::later', 7, lines[6]!.indexOf('finish(')],
      ]);
  });
});

describe.each([
  ['LF', '\n'],
  ['CRLF', '\r\n'],
])('damaged prefixed tag names with %s line endings', (_label, newline) => {
  it.each([
    {
      label: 'a missing hash before the next expression',
      method: 'run', sibling: 'next', before: 'enter', after: 'exit', later: 'later',
      markup: '<cfoutput>🚀 <x-#outer(#nest()#)#flat()# label="#label()#" /><a title="#title()#">#foot()#</a></cfoutput>',
      calls: [['flat', 33], ['label', 49], ['title', 72], ['foot', 83]],
    },
    {
      label: 'punctuation after a nested expression',
      method: 'emit', sibling: 'then', before: 'entering', after: 'leaving', later: 'nextThing',
      markup: '💡中α <cfoutput>💧<el-#form(#detail()#)#?bad# title="#attr()#" /></cfoutput>',
      calls: [['attr', 53]],
    },
    {
      label: 'a mismatched pair with hash-bearing comments',
      method: 'emit', sibling: 'then', before: 'entering', after: 'leaving', later: 'nextThing',
      markup: '💡中α <cfoutput>💧<zone:#form(/*#hidden()#*/ #detail()#)#>#inside()#</zone:#form(/*#hidden()#*/ #finale()#)#></cfoutput>',
      calls: [['form', 75], ['finale', 96]],
    },
    {
      label: 'an invalid adjacent expression after a nested call',
      method: 'run', sibling: 'next', before: 'enter', after: 'exit', later: 'later',
      markup: '<cfoutput>🚀 <x-#outer(#nest()#)##/flat()# label="#label()#" /><a title="#title()#">#foot()#</a></cfoutput>',
      calls: [['flat', 35], ['label', 51], ['title', 74], ['foot', 85]],
    },
    {
      label: 'a dangling operator inside paired expressions',
      method: 'panel', sibling: 'other', before: 'beginTag', after: 'endTag', later: 'sibling',
      markup: '✨日 <cfoutput><ui:#draw(#cell()# /)# data="#attr()#"><br>#row()#</ui:#draw(#Cell()# /)#><b id="#title()#">#item()#</b></cfoutput>',
      calls: [['draw', 69], ['Cell', 75], ['title', 95], ['item', 106]],
    },
    ...['/bad#', ' bad#', '>bad#'].map((suffix) => ({
      label: `damaged text after the name (${suffix})`,
      method: 'panel', sibling: 'other', before: 'beginTag', after: 'endTag', later: 'sibling',
      markup: `✨日 <cfoutput><g:#draw(#cell()#)#${suffix} data="#attr()#" /><b id="#title()#">#item()#</b></cfoutput>`,
      calls: [['attr', 45], ['title', 64], ['item', 75]],
    })),
    {
      label: 'a missing opening hash after whitespace',
      method: 'panel', sibling: 'other', before: 'beginTag', after: 'endTag', later: 'sibling',
      markup: '✨日 <cfoutput><g:#draw(#cell()#)# flat()# data="#attr()#" /><b id="#title()#">#item()#</b></cfoutput>',
      calls: [['flat', 33], ['attr', 48], ['title', 67], ['item', 78]],
    },
    {
      label: 'a damaged closing delimiter',
      method: 'panel', sibling: 'other', before: 'beginTag', after: 'endTag', later: 'sibling',
      markup: '✨日 <cfoutput><g:#draw(#cell()#)# data="#attr()#"><br>#row()#</g:#draw(#cell()#)#/#><b id="#title()#">#item()#</b></cfoutput>',
      calls: [['attr', 40], ['row', 54], ['title', 91], ['item', 102]],
    },
    {
      label: 'different quoted expressions containing comment markers',
      method: 'panel', sibling: 'other', before: 'beginTag', after: 'endTag', later: 'sibling',
      markup: '✨日 <cfoutput><g:#draw("/*#cell()#*/")# data="#attr()#"><br>#row()#</g:#draw("/*#column()#*/")#><b id="#title()#">#item()#</b></cfoutput>',
      calls: [['draw', 71], ['column', 80], ['title', 103], ['item', 114]],
    },
    {
      label: 'a mismatched plain closing expression',
      method: 'panel', sibling: 'other', before: 'beginTag', after: 'endTag', later: 'sibling',
      markup: '<cfoutput><article><svg:g-#pick("/*#first()#*/")#>#row()#</svg:g-#left()#></article><b>#item()#</b></cfoutput>',
      calls: [['left', 66], ['item', 88]],
    },
  ])('keeps recovered scopes and calls with $label', ({ method, sibling, before, after, later, markup, calls }) => {
    const lines = [
      '<cfcomponent>',
      `  <cffunction name="${method}">`,
      `<cfset ${before}()>`,
      markup,
      `<cfset ${after}()>`,
      method === 'run' || method === 'panel' ? '</cffunction>' : '  </cffunction>',
      `<cffunction name="${sibling}"><cfset ${later}()></cffunction>`,
      '</cfcomponent>',
    ];
    const result = extractFromSource('View.cfc', lines.join(newline));
    const methods = result.nodes.filter((node) => node.kind === 'method');
    const owners = new Map(methods.map((node) => [node.id, node.qualifiedName]));

    expect.soft(methods.map(({ qualifiedName, startLine, startColumn, endLine, endColumn }) =>
      [qualifiedName, startLine, startColumn, endLine, endColumn]))
      .toEqual([[`View::${method}`, 2, 2, 6, lines[5]!.length], [`View::${sibling}`, 7, 0, 7, lines[6]!.length]]);
    expect(result.unresolvedReferences
      .filter((ref) => ref.referenceKind === 'calls')
      .map((ref) => [ref.referenceName, owners.get(ref.fromNodeId), ref.line, ref.column]))
      .toEqual([
        [before, `View::${method}`, 3, 7],
        ...calls.map(([name, column]) => [name, `View::${method}`, 4, column]),
        [after, `View::${method}`, 5, 7],
        [later, `View::${sibling}`, 7, lines[6]!.indexOf(`${later}(`)],
      ]);
    expect(result.errors).toEqual([]);
  });
});
