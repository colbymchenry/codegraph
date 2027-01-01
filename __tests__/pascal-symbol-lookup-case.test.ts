/**
 * Pascal ignores letter case, so `buildnumber` names the method declared as
 * `BuildNumber` (#3823). The commands that take a symbol's name compared it
 * exactly and answered "not found — did you mean: BuildNumber?". A name still
 * matches exactly in the languages that tell cases apart (#1473).
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';
import { lookupSymbolNodes } from '../src/graph/symbol-lookup';
import { ToolHandler } from '../src/mcp/tools';

const BIN = path.resolve(__dirname, '../dist/bin/codegraph.js');

const FILES: Record<string, string> = {
  'UnitA.pas': `unit UnitA;

interface

type
  TFormA = class
  public
    function BuildNumber(Kind: Integer): string;
    procedure Run;
  end;

  TFormB = class
  public
    function BUILDNUMBER(Kind: Integer): string;
  end;

procedure Refresh;

implementation

function TFormA.BuildNumber(Kind: Integer): string;
begin
  Result := '';
end;

procedure TFormA.Run;
begin
  BuildNumber(1);
end;

function TFormB.BUILDNUMBER(Kind: Integer): string;
begin
  Result := '';
end;

procedure Refresh;
begin
end;

end.
`,
  'fetch.py': `def refresh():
    return 1

def load():
    return refresh()

def Fetch():
    return 2
`,
};

let root = '';
let cg: CodeGraph;

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'codegraph-pascal-lookup-'));
  for (const [name, text] of Object.entries(FILES)) fs.writeFileSync(path.join(root, name), text);
  cg = CodeGraph.initSync(root);
  await cg.indexAll();
});

afterAll(() => {
  cg?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

const found = (symbol: string): string[] =>
  lookupSymbolNodes(cg, symbol).nodes.map((n) => `${n.language} ${n.qualifiedName}`);

const cli = (...args: string[]): string =>
  spawnSync(process.execPath, [BIN, ...args], { cwd: root, encoding: 'utf8', env: { ...process.env, NO_COLOR: '1' } }).stdout;

const tool = async (name: string, args: Record<string, unknown>): Promise<string> =>
  (await new ToolHandler(cg).execute(name, args)).content.map((c) => c.text ?? '').join('\n');

describe('a Pascal symbol named in another letter case', () => {
  it('is found by its bare name, whichever case each class wrote it in', () => {
    const both = ['pascal TFormA::BuildNumber', 'pascal TFormB::BUILDNUMBER'];
    for (const name of ['buildnumber', 'BuildNumber', 'BUILDNUMBER']) expect(found(name).sort()).toEqual(both);
  });

  it('is found by a qualified name, by class and by unit', () => {
    expect(found('tforma.buildnumber')).toEqual(['pascal TFormA::BuildNumber']);
    expect(found('TFormB::BuildNumber')).toEqual(['pascal TFormB::BUILDNUMBER']);
    expect(found('unita.refresh')).toEqual(['pascal Refresh']);
    expect(found('tformc.buildnumber')).toEqual([]);
  });

  it('leaves languages that tell cases apart exact', () => {
    expect(found('fetch')).not.toContain('python Fetch');
    expect(found('Refresh')).toEqual(['pascal Refresh']);
    // The exact spelling comes first.
    expect(found('refresh')).toEqual(['python refresh', 'pascal Refresh']);
  });

  it.each([
    ['callers', 'BuildNumber', 'Run'],
    ['callees', 'Run', 'BuildNumber'],
    ['impact', 'BuildNumber', 'Run'],
  ])('codegraph %s answers as for the declared spelling', (command, name, other) => {
    const { symbol: _a, ...expected } = JSON.parse(cli(command, `TFormA.${name}`, '--json'));
    const { symbol: _b, ...actual } = JSON.parse(cli(command, `tforma.${name.toLowerCase()}`, '--json'));
    expect(JSON.stringify(expected)).toContain(`"${other}"`);
    expect(actual).toEqual(expected);
    expect(cli(command, name.toLowerCase())).toContain(other);
  });

  it('codegraph callers lists the caller', () => {
    expect(cli('callers', 'buildnumber')).toContain('UnitA.pas:28');
  });

  it.each([
    ['codegraph_callers', 'buildnumber', 'Run'],
    ['codegraph_callees', 'run', 'BuildNumber'],
    ['codegraph_impact', 'buildnumber', 'Run'],
    ['codegraph_node', 'buildnumber', 'BuildNumber'],
  ])('%s finds it', async (name, symbol, other) => {
    for (const written of [symbol, `tforma.${symbol}`]) {
      const text = await tool(name, { symbol: written });
      expect(text).not.toMatch(/not found/);
      expect(text).toContain(other);
    }
    // Every definition, not the search's best guess.
    if (name === 'codegraph_node') expect(await tool(name, { symbol })).toContain('BUILDNUMBER');
  });
});
