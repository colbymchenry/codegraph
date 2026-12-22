/**
 * Pascal ignores letter case, so a bare call (`printit(nil)`) runs the
 * `PrintIt` its scope declares (#3823). It linked that only when one routine
 * of the project had the name: with a second one anywhere, written in another
 * case than the call, no strategy chose between them, and the call was left
 * unresolved, though its scope says which it is.
 */
import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import CodeGraph from '../src/index';

const FILES: Record<string, string> = {
  // Each name declared here is declared once more, or in another unit too.
  'Other.pas': `unit Other;

interface

type
  TOther = class
    procedure PrintIt(S: TObject);
    procedure Shared;
    procedure Shadow(N: Integer);
    procedure Unseen;
    procedure Within;
  end;

  TOtherToo = class
    procedure Unseen;
  end;

procedure Helper(N: Integer);
procedure Hidden;

implementation

procedure TOther.PrintIt(S: TObject);
begin
end;

procedure TOther.Shared;
begin
end;

procedure TOther.Shadow(N: Integer);
begin
end;

procedure TOther.Unseen;
begin
end;

procedure TOther.Within;
begin
end;

procedure TOtherToo.Unseen;
begin
end;

procedure Helper(N: Integer);
begin
end;

procedure Hidden;
begin
end;

end.
`,
  'Tools.pas': `unit Tools;

interface

procedure Say(const S: string);
procedure Twin(N: Integer);

implementation

procedure Twin(N: Integer);
begin
end;

procedure Say(const S: string);
begin
end;

procedure Hidden;
begin
end;

end.
`,
  'MoreTools.pas': `unit MoreTools;

interface

procedure Say(const S: string; Color: Integer);

implementation

procedure Say(const S: string; Color: Integer);
begin
end;

end.
`,
  'Main.pas': `unit Main;

interface

uses
  Tools, MoreTools;

type
  TWriter = class
    procedure Within;
  end;

  TBase = class
    procedure Shared;
  end;

  TMain = class(TBase)
    procedure PrintIt(S: TObject);
    procedure Shadow(N: Integer);
    procedure Own;
    procedure Exact;
    procedure Inherits;
    procedure UnitRoutine;
    procedure UnitFirst;
    procedure UnitFirstExact;
    procedure UsedUnits;
    procedure Local(shadow: TProc<Integer>);
    procedure OutOfScope;
    procedure InWith(W: TWriter);
  end;

implementation

procedure Helper(N: Integer);
begin
end;

procedure Twin(N: Integer; Level: Integer = 0);
begin
end;

procedure TWriter.Within;
begin
end;

procedure TBase.Shared;
begin
end;

procedure TMain.PrintIt(S: TObject);
begin
end;

procedure TMain.Shadow(N: Integer);
begin
end;

procedure TMain.Own;
begin
  printit(nil);
end;

procedure TMain.Exact;
begin
  PrintIt(nil);
end;

procedure TMain.Inherits;
begin
  SHARED();
end;

procedure TMain.UnitRoutine;
begin
  helper(1);
end;

procedure TMain.UnitFirst;
begin
  twin(1);
end;

procedure TMain.UnitFirstExact;
begin
  Twin(1);
end;

procedure TMain.UsedUnits;
begin
  say('one');
  SAY('two', 2);
end;

procedure TMain.Local(shadow: TProc<Integer>);
begin
  shadow(1);
end;

procedure TMain.OutOfScope;
begin
  unseen();
  hidden();
end;

procedure TMain.InWith(W: TWriter);
begin
  with W do
    within();
end;

end.
`,
  // A case-sensitive language keeps telling the two apart.
  'one.py': 'class One:\n    def Fetch(self):\n        pass\n\n    def run(self):\n        fetch()\n',
  'two.py': 'class Two:\n    def Fetch(self):\n        pass\n',
};

describe('a bare Pascal call in another letter case than its routine (#3823)', () => {
  let dir: string;
  let cg: CodeGraph;

  beforeAll(async () => {
    dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-bare-case-'));
    for (const [name, text] of Object.entries(FILES)) fs.writeFileSync(path.join(dir, name), text);
    cg = await CodeGraph.init(dir, { silent: true });
    await cg.indexAll();
  });

  afterAll(() => {
    cg?.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });

  /** What `caller` calls, as `file qualifiedName:line of the call`. */
  const callsOf = (caller: string): string[] => {
    const node = cg.getNodesByName(caller.split('::').pop()!).find((n) => n.qualifiedName === caller);
    expect(node, caller).toBeDefined();
    return cg.getOutgoingEdges(node!.id).filter((e) => e.kind === 'calls').map((e) => {
      const target = cg.getNode(e.target)!;
      return `${target.filePath} ${target.qualifiedName}`;
    }).sort();
  };

  it("links the method of the caller's class, as the exact spelling does", () => {
    expect(callsOf('TMain::Exact')).toEqual(['Main.pas TMain::PrintIt']);
    expect(callsOf('TMain::Own')).toEqual(['Main.pas TMain::PrintIt']);
  });

  it('links a method the class inherits', () => {
    expect(callsOf('TMain::Inherits')).toEqual(['Main.pas TBase::Shared']);
  });

  it("links the unit's own routine, not another unit's", () => {
    expect(callsOf('TMain::UnitRoutine')).toEqual(['Main.pas Helper']);
  });

  it("links the unit's own routine before a used unit's that takes the arguments exactly", () => {
    expect(callsOf('TMain::UnitFirstExact')).toEqual(['Main.pas Twin']);
    expect(callsOf('TMain::UnitFirst')).toEqual(['Main.pas Twin']);
  });

  it('chooses between the overloads of the used units by the arguments', () => {
    expect(callsOf('TMain::UsedUnits')).toEqual(['MoreTools.pas Say', 'Tools.pas Say']);
  });

  it("links a with subject's method", () => {
    expect(callsOf('TMain::InWith')).toEqual(['Main.pas TWriter::Within']);
  });

  it('links nothing for a parameter of that name, nor for a name the scope does not declare', () => {
    expect(callsOf('TMain::Local')).toEqual([]);
    expect(callsOf('TMain::OutOfScope')).toEqual([]);
  });

  it('leaves a case-sensitive language exact', () => {
    expect(callsOf('One::run')).toEqual([]);
  });
});
