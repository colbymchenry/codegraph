import { beforeAll, describe, expect, it } from 'vitest';
import { extractFromSource } from '../src/extraction';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { maskCfmlQueryCommentHashes } from '../src/extraction/cfml-interpolation';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml', 'cfscript', 'cfquery']);
});

describe('CFML query arguments after nested hash operands', () => {
  for (const inner of ['"', "'"]) {
    const other = inner === '"' ? "'" : '"';
    const sql = (quote: string, comment: string) =>
      `#mixIt(#costIt(#countIt()#, ${comment}${quote}]${quote})#, #paintIt(${quote})${quote})#)#`;

    it.each([
      [inner, inner, ''],
      [other, inner, ''],
      [other, inner, '<!--- #hiddenIt()# <!--- " \' ---> --->\r\n   '],
      [inner, inner, '/* # " \' ghost() */ '],
      [other, other, ''],
    ])(`keeps ${inner}-quoted SQL inside an outer %s with argument %s and comment %j`, (outer, quote, comment) => {
      const source = [
        'component {',
        '  function loadRows(){ beforeIt();',
        `    queryExecute(${outer}SELECT 🌐é #wrapIt(queryExecute(${inner}SELECT ö🪶 ${sql(quote, comment)}, sqlOnly(), ##escaped()##, #innerEnd()#${inner}))#, #outerEnd()#${outer}); afterIt();`,
        '  }',
        '  function later(){finalCall();}',
        '}',
      ].join('\r\n');
      const lines = source.split('\n');
      const result = extractFromSource('Report.cfc', source);
      expect(result.errors).toEqual([]);
      const owners = new Map(result.nodes.map(n => [n.id, n.qualifiedName]));
      // Script calls precede the queued query expressions.
      const names = ['beforeIt', 'afterIt', 'finalCall', 'wrapIt', 'mixIt', 'costIt', 'countIt', 'paintIt', 'innerEnd', 'outerEnd'];
      expect(result.unresolvedReferences.map(r => [
        r.referenceKind, r.referenceName, r.line, r.column, owners.get(r.fromNodeId),
      ])).toEqual(names.map(name => {
        const row = lines.findIndex(line => line.includes(name + '('));
        return ['calls', name, row + 1, lines[row].indexOf(name + '('), name === 'finalCall' ? 'Report::later' : 'Report::loadRows'];
      }));
    });

    it(`shields only the argument delimiters in the ${inner}-quoted batch site`, () => {
      const site = (quote: string) => `wrapIt(queryExecute(${inner}SELECT ${sql(quote, '')}, #innerEnd()#${inner}))`;
      const text = site(inner);
      expect(maskCfmlQueryCommentHashes(text, [{ start: 0, end: text.length }])).toBe(site(' '));
    });
  }

  it('keeps the call to a dynamic query and ignores a commented query inside a query tag', () => {
    const source = '<cfquery name="q">SELECT <!--- #queryExecute(fake())# ---> #live()#</cfquery>\n' +
      '<cfscript>queryExecute(sqlText);</cfscript>';
    const result = extractFromSource('report.cfm', source);
    expect(result.errors).toEqual([]);
    expect(result.unresolvedReferences.filter(r => r.referenceKind === 'calls')).toMatchObject([
      { referenceName: 'live', line: 1, column: source.indexOf('live(') },
      { referenceName: 'queryExecute', line: 2, column: '<cfscript>'.length },
    ]);
  });
});
