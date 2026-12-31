import { beforeAll, describe, expect, it } from 'vitest';
import { initGrammars, loadGrammarsForLanguages } from '../src/extraction/grammars';
import { extractFromSource } from '../src/extraction/tree-sitter';

beforeAll(async () => {
  await initGrammars();
  await loadGrammarsForLanguages(['cfml']);
});

function calls(source: string) {
  const result = extractFromSource('Report.cfc', source, 'cfml');
  expect(result.errors).toEqual([]);
  const owners = new Map(result.nodes.map(node => [node.id, node.qualifiedName]));
  expect([...owners.values()]).toEqual(['Report.cfc', 'Report.cfc::Report', 'Report::run', 'Report::later']);
  return result.unresolvedReferences.map(ref => [
    ref.referenceKind, ref.referenceName, ref.line, ref.column, owners.get(ref.fromNodeId),
  ]);
}

function component(sql: string, newline: string) {
  return [
    'component {',
    '  function run() {',
    '    beforeIt();',
    `    queryExecute("select é😀 ${sql}, #tail()#", [outerBind()]);`,
    '    afterIt();',
    '  }',
    '  function later() { lastIt(); }',
    '}',
  ].join(newline);
}

// Each name occurs once. JS string lengths give the original UTF-16 columns.
function expected(source: string, ...interpolated: string[]) {
  return ['beforeIt', 'outerBind', 'afterIt', 'lastIt', ...interpolated, 'tail'].map(name => {
    const lines = source.slice(0, source.indexOf(name + '(')).split('\n');
    return ['calls', name, lines.length, lines[lines.length - 1].length, name === 'lastIt' ? 'Report::later' : 'Report::run'];
  });
}

describe('comments in nested CFML query expressions', () => {
  const nested = (comment: string) =>
    `#wrap(queryExecute('select #inner(${comment} leaf())#, #more()#', [innerBind()]), sibling())#`;

  it('emits script and bind calls before the corresponding query expressions without comments', () => {
    const source = component(nested(''), '\n');
    expect(calls(source)).toEqual(expected(source, 'wrap', 'innerBind', 'sibling', 'inner', 'leaf', 'more'));
  });

  it.each([
    ['/* # */', '\n'],
    ["/* don't # */", '\r\n'],
    ["// ' #\r\n      ", '\r\n'],
    ["<!--- # <!--- #hidden()# ---> ' --->", '\n'],
    ["/* # '), queryExecute('select #hidden()#'), ' */", '\r\n'],
  ])('ignores delimiters in %j and keeps the original call positions and order', (comment, newline) => {
    const source = component(nested(comment), newline);
    const control = component(nested(comment.replace(/['"#]/g, ' ')), newline);
    const reference = calls(control);
    expect(reference).toEqual(expected(source, 'wrap', 'innerBind', 'sibling', 'inner', 'leaf', 'more'));
    expect(calls(source)).toEqual(reference);
  });

  it('keeps the nested query when a broken neighbor forces the joined expression to split', () => {
    const source = component(`#bad(# FROM sqlOnly() LIMIT ${nested('/* # */')} OFFSET #)#`, '\r\n');
    expect(calls(source)).toEqual(expected(source, 'wrap', 'innerBind', 'sibling', 'inner', 'leaf', 'more'));
  });
});
