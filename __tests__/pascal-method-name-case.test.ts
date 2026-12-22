/**
 * Pascal names ignore case: `S.fill(1)` runs `TSquare.Fill` (#3823). The
 * method lookups behind a call through a receiver compared names exactly, so
 * a call spelled in another case linked nothing, or, when an unrelated class
 * declared that very spelling, linked that class's method. Each call here is
 * checked against its twin written as declared.
 */
import { describe, it, expect, afterAll, beforeAll } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { CodeGraph } from '../src';

let root = '';
let cg: CodeGraph;

const FILES: Record<string, string> = {
  // The issue's repro.
  'UnitA.pas': `unit UnitA;

interface

type
  TFormA = class
  public
    function BuildNumber(Kind: Integer): string;
    procedure Run;
  end;

var
  FormA: TFormA;

implementation

function TFormA.BuildNumber(Kind: Integer): string;
begin
  Result := '';
end;

procedure TFormA.Run;
begin
  BuildNumber(1);
  buildnumber(2);
end;

end.
`,
  'UnitB.pas': `unit UnitB;

interface

procedure CallerSameCase;
procedure CallerLowerCase;

implementation

uses UnitA;

procedure CallerSameCase;
begin
  FormA.BuildNumber(3);
end;

procedure CallerLowerCase;
begin
  FormA.buildnumber(4);
end;

end.
`,
  // Two classes share \`Fill\`, and spell \`Draw\` differently.
  'Shapes.pas': `unit Shapes;

interface

type
  TShape = class
  public
    procedure Move(A: Integer);
    class procedure Register(A: Integer);
  end;

  TCircle = class(TShape)
  public
    procedure Draw(A: Integer);
    procedure Fill(A: Integer);
    class function Make(A: Integer): TCircle;
    class function Boxed(A: Integer): TSquare;
  end;

  TSquare = class(TShape)
  public
    procedure DRAW(A: Integer);
    procedure Fill(A: Integer);
  end;

implementation

procedure TShape.Move(A: Integer);
begin
end;

class procedure TShape.Register(A: Integer);
begin
end;

procedure TCircle.Draw(A: Integer);
begin
end;

procedure TCircle.Fill(A: Integer);
begin
end;

class function TCircle.Make(A: Integer): TCircle;
begin
  Result := nil;
end;

class function TCircle.Boxed(A: Integer): TSquare;
begin
  Result := nil;
end;

procedure TSquare.DRAW(A: Integer);
begin
end;

procedure TSquare.Fill(A: Integer);
begin
end;

end.
`,
  // Overloads, implemented in another order than declared.
  'Response.pas': `unit Response;

interface

type
  TResponse = class
  public
    function Send(const A: TBytes): TResponse; overload;
    function Send(const A: string): TResponse; overload;
    function Send(const A: string; B: Integer): TResponse; overload;
    function Status(const A: Integer): TResponse; overload;
    function Status: Integer; overload;
  end;

implementation

function TResponse.Send(const A: string): TResponse;
begin
  Result := Self;
end;

function TResponse.Send(const A: TBytes): TResponse;
begin
  Result := Self;
end;

function TResponse.Send(const A: string; B: Integer): TResponse;
begin
  Result := Self;
end;

function TResponse.Status: Integer;
begin
  Result := 0;
end;

function TResponse.Status(const A: Integer): TResponse;
begin
  Result := Self;
end;

end.
`,
  'Sender.pas': `unit Sender;

interface

uses Response;

implementation

procedure OverloadExact(Res: TResponse; const V: string);
begin
  Res.Send(V);
  Res.Send(V, 2);
  Res.Status(200);
  Res.Send(Unknown(V));
end;

procedure OverloadOther(Res: TResponse; const V: string);
begin
  Res.send(V);
  Res.send(V, 2);
  Res.STATUS(200);
  Res.send(Unknown(V));
end;

end.
`,
  'Client.pas': `unit Client;

interface

uses Shapes;

type
  TOwner = class
    FSquare: TSquare;
    procedure Work(A: Integer);
    procedure FieldExact;
    procedure FieldOther;
    procedure SelfExact;
    procedure SelfOther;
  end;

implementation

procedure TypedExact(S: TSquare; C: TCircle);
begin
  S.Fill(1);
  C.Fill(1);
end;

procedure TypedOther(S: TSquare; C: TCircle);
begin
  S.fill(1);
  C.FILL(1);
end;

procedure SpelledByTheOther(S: TSquare; C: TCircle);
begin
  S.Draw(1);
  C.DRAW(1);
end;

procedure SpelledByNeither(S: TSquare; C: TCircle);
begin
  S.draw(1);
  C.draw(1);
end;

procedure InheritedExact(C: TCircle);
begin
  C.Move(1);
  TCircle.Register(1);
end;

procedure InheritedOther(C: TCircle);
begin
  C.move(1);
  TCircle.register(1);
end;

procedure ClassExact;
begin
  TCircle.Make(1);
end;

procedure ClassOther;
begin
  TCircle.make(1);
end;

procedure ChainExact;
begin
  TCircle.Boxed(1).Fill(1);
end;

procedure ChainOther;
begin
  TCircle.boxed(1).fill(1);
end;

procedure CastExact(O: TObject);
begin
  TSquare(O).Fill(1);
end;

procedure CastOther(O: TObject);
begin
  TSquare(O).fill(1);
end;

procedure TOwner.Work(A: Integer);
begin
end;

procedure TOwner.FieldExact;
begin
  FSquare.Fill(1);
end;

procedure TOwner.FieldOther;
begin
  FSquare.fill(1);
end;

procedure TOwner.SelfExact;
begin
  Self.Work(1);
end;

procedure TOwner.SelfOther;
begin
  Self.work(1);
end;

end.
`,
};

beforeAll(async () => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-method-case-'));
  for (const [rel, content] of Object.entries(FILES)) fs.writeFileSync(path.join(root, rel), content);
  cg = await CodeGraph.init(root, { index: true });
});

afterAll(() => {
  cg?.close();
  fs.rmSync(root, { recursive: true, force: true });
});

/** What the `calls` edges from `caller` reach, each with how it was resolved. */
function calls(caller: string): Array<{ target: string; line: number; how: string }> {
  const db = (cg as unknown as { db: { getDb(): { prepare(sql: string): { all(...a: unknown[]): Array<{ q: string; l: number; m: string }> } } } }).db;
  return db.getDb().prepare(`
    SELECT t.qualified_name q, t.start_line l, e.metadata m FROM edges e
    JOIN nodes s ON s.id = e.source JOIN nodes t ON t.id = e.target
    WHERE e.kind = 'calls' AND s.qualified_name = ? ORDER BY e.line, e.col`).all(caller).map((r) => {
    const { resolvedBy, confidence } = JSON.parse(r.m) as { resolvedBy: string; confidence: number };
    return { target: r.q, line: r.l, how: `${resolvedBy} ${confidence}` };
  });
}
const callees = (caller: string): string[] => calls(caller).map((c) => c.target);

describe('Pascal method names are matched without regard to case (#3823)', () => {
  it("the issue's repro: a call from another unit in another case is a caller", () => {
    expect(callees('CallerSameCase')).toEqual(['TFormA::BuildNumber']);
    expect(calls('CallerLowerCase')).toEqual(calls('CallerSameCase'));
  });

  it.each([
    ['a typed parameter', 'TypedExact', 'TypedOther', ['TSquare::Fill', 'TCircle::Fill']],
    ['an inherited method', 'InheritedExact', 'InheritedOther', ['TShape::Move', 'TShape::Register']],
    ['a class method through its class', 'ClassExact', 'ClassOther', ['TCircle::Make']],
    ['a call on what a class method returns', 'ChainExact', 'ChainOther', ['TCircle::Boxed', 'TSquare::Fill']],
    ['a typecast receiver', 'CastExact', 'CastOther', ['TSquare::Fill']],
    ['a field', 'TOwner::FieldExact', 'TOwner::FieldOther', ['TSquare::Fill']],
    ['Self', 'TOwner::SelfExact', 'TOwner::SelfOther', ['TOwner::Work']],
  ])('%s resolves as the same call written as declared', (_what, exact, other, expected) => {
    expect(callees(exact).sort()).toEqual([...expected].sort());
    expect(calls(other)).toEqual(calls(exact));
  });

  it('an overload is chosen as for the same call written as declared', () => {
    const exact = calls('OverloadExact');
    expect(exact.map((c) => c.target)).toEqual(['TResponse::Send', 'TResponse::Send', 'TResponse::Status', 'TResponse::Send']);
    // Of the overloads the arguments don't tell apart, the first in the file.
    expect(exact[3]!.line).toBe(FILES['Response.pas']!.split(/^/m).findIndex((l) => l.startsWith('function TResponse.Send(')) + 1);
    expect(calls('OverloadOther')).toEqual(exact);
  });

  it("the receiver's type decides, not which class declares the spelling written", () => {
    expect(callees('SpelledByTheOther')).toEqual(['TSquare::DRAW', 'TCircle::Draw']);
    expect(callees('SpelledByNeither')).toEqual(['TSquare::DRAW', 'TCircle::Draw']);
  });
});
