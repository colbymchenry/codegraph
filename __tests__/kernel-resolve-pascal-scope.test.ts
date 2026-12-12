/**
 * pascal-scope.ts in the native kernel (codegraph-kernel/src/resolve/pascal_scope.rs,
 * pascal_with.rs, pascal_text.rs), held to the TypeScript reference
 * (docs/design/kernel-resolution.md, "Pascal's scope rules"):
 *
 * - every project the reference's own Pascal suites index (`pascal-*`, captured as
 *   written: fixtures/kernel-resolve/pascal-scope-projects.json) and the written
 *   projects below, indexed in check mode, as written and with CRLF: every call of
 *   the eight routed functions answered by both engines and compared (a difference
 *   throws), the gate kept honest (a reference it keeps back must be the
 *   function's `notMine`), the `rememberNode` hand-overs compared in order;
 * - `gatePascalCall`, routed in the gate form: in the same check-mode runs both engines
 *   on every call, and its debug step against the reference on every `(result, ref)`
 *   the resolver hands it while those projects index;
 * - every reader of a text, against the reference's own function or pattern, on
 *   written texts (with CRLF and a lone `\r`) and a small enumeration;
 * - the memos' lifetime: a unit edited and synced on one resolver;
 * - `rememberNode`: the node read back within the same call, and a context that
 *   answers null for a node the run remembered (the call defers);
 * - the route on, off and in check mode give the same graph;
 * - the System unit's names are the extractor's table;
 * - the branches every routed function answered through;
 * - growth: three sizes of the shapes where the reference reads more than the text.
 */
import { describe, it, expect, afterEach, beforeEach } from 'vitest';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { createRequire } from 'module';
import { PASCAL_SYSTEM_NAMES } from '../src/extraction/languages/pascal-system';
import type { ResolutionContext, ResolvedRef, UnresolvedRef } from '../src/resolution/types';
import type { Node } from '../src/types';
// @ts-expect-error: an ES module script without types.
import { compare, READERS, STRIP_IDS, arity } from '../scripts/resolve-pascal-readers.mjs';
// @ts-expect-error: an ES module script without types.
import { VOCAB, argsFor, enumerate, rng, randomText } from '../scripts/resolve-pascal-readers-proof.mjs';
// @ts-expect-error: an ES module script without types.
import { installGateReplay } from '../scripts/resolve-pascal-gate-lib.mjs';

// Every test here reaches the engine through the build (dist/): the gate's replay wraps the reference
// there, and a break of the compiled reference (dist/resolution/pascal-scope.js) is what each test is held
// against (the route's counts, the routed functions and the reference functions are dist's own).
const DIST = path.join(__dirname, '..', 'dist');
const dreq = createRequire(path.join(DIST, 'index.js'));
const { CodeGraph } = dreq(path.join(DIST, 'index.js')) as typeof import('../src');
const { getKernel } = dreq(path.join(DIST, 'extraction/kernel/loader.js')) as typeof import('../src/extraction/kernel/loader');
const {
  bindKernelContext, createKernelSession, kernelDeferralReasons, kernelPascalMemoSizes, kernelRouteCounts, kernelSessionIdOf, kernelViewIdOf,
  resetKernelRouteCounts,
} = dreq(path.join(DIST, 'resolution/kernel-route.js')) as typeof import('../src/resolution/kernel-route');
const pascal = dreq(path.join(DIST, 'resolution/pascal-scope.js')) as typeof import('../src/resolution/pascal-scope');
type CodeGraph = import('../src').CodeGraph;
const kernel = getKernel();
const ready = !!kernel?.debugResolvePascalGate && (kernel.contractInfo?.().resolve ?? []).includes('matchPascalHelperCall');
const run = ready ? describe : describe.skip;

// The route is opt-in (unset is the reference). These tests mean the route on, so each one sets it
// (and puts the file's own value back after), unless it sets the switch itself.
const routeSwitchBeforeFile = process.env.CODEGRAPH_KERNEL_RESOLVE;
beforeEach(() => {
  process.env.CODEGRAPH_KERNEL_RESOLVE = '1';
});
afterEach(() => {
  if (routeSwitchBeforeFile === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
  else process.env.CODEGRAPH_KERNEL_RESOLVE = routeSwitchBeforeFile;
});

type Files = Record<string, string>;
const FUNCTIONS = ['isPascalParenlessRef', 'matchPascalParenlessRef', 'isPascalSystemCall', 'matchPascalSystemCall', 'isPascalInheritedCall',
  'matchPascalInheritedCall', 'matchPascalNestedCall', 'matchPascalHelperCall'];

const CAPTURED: { name: string; files: Files }[] = JSON.parse(fs.readFileSync(path.join(__dirname, 'fixtures/kernel-resolve/pascal-scope-projects.json'), 'utf8')).projects;

/** Written projects for the shapes the captured ones reach seldom or never (each quirk the port keeps). */
const WRITTEN: { name: string; files: Files }[] = [
  {
    name: 'modes, chains, targets, helpers in and out of scope, overloads, inherited with a depth, nested two deep, with',
    files: {
      'Base.pas': [
        'unit Base;', '', 'interface', '', 'type',
        '  TNotifyEvent = procedure(Sender: TObject) of object;', '  TGet = function: Integer of object;',
        '  TBase = class', '  private', '    FOnChange: TNotifyEvent;', '    FHandler: TProc;', '    FCount: Integer;', '  protected',
        '    procedure Changed; virtual;', '    function GetCount: Integer; virtual;', '  public', '    constructor Create; virtual;',
        '    procedure Run(N: Integer); overload; virtual;', '    procedure Run(A, B: Integer); overload; virtual;', '    procedure Run; overload;',
        '    function Next: TBase;', '    function Getter: TGet;', '    property OnChange: TNotifyEvent read FOnChange write FOnChange;',
        '    property Count: Integer read GetCount;', '  end;', '',
        '  TBaseHelper = class helper for TBase', '    function Doubled: Integer;', '    procedure Reset(N: Integer = 0); overload;', '    procedure Reset(A, B: Integer); overload;', '  end;', '',
        'function Max(A, B: Integer): Integer;', 'procedure Log(const S: string);', 'procedure Delete(I: Integer);', '',
        'implementation', '',
        'constructor TBase.Create;', 'begin', '  inherited Create;', 'end;', '',
        'procedure TBase.Changed;', 'begin', '  if Assigned(FOnChange) then FOnChange(Self);', '  FHandler;', '  Next.Next.Run;', '  Next.Next.Next.Run(1);', 'end;', '',
        'function TBase.GetCount: Integer;', 'begin', '  Result := FCount;', 'end;', '',
        'procedure TBase.Run(N: Integer);', 'begin', '  Changed;', 'end;', '',
        'procedure TBase.Run(A, B: Integer);', 'begin', '  Run(A + B);', 'end;', '',
        'procedure TBase.Run;', 'begin', '  Run(1);', 'end;', '',
        'function TBase.Next: TBase;', 'begin', '  Result := Self;', 'end;', '',
        'function TBase.Getter: TGet;', 'begin', '  Result := GetCount;', 'end;', '',
        'function TBaseHelper.Doubled: Integer;', 'begin', '  Result := Count * 2;', 'end;', '',
        'procedure TBaseHelper.Reset(N: Integer);', 'begin', '  Run(N);', 'end;', '',
        'procedure TBaseHelper.Reset(A, B: Integer);', 'begin', '  Reset(A);', 'end;', '',
        'function Max(A, B: Integer): Integer;', 'begin', '  if A > B then Result := A else Result := B;', 'end;', '',
        'procedure Log(const S: string);', 'begin', '  WriteLn(S);', 'end;', '',
        'procedure Delete(I: Integer);', 'begin', 'end;', '', 'end.', '',
      ].join('\n'),
      'Shapes.pas': [
        'unit Shapes;', '', 'interface', '', 'uses Base;', '', 'type',
        '  TShape = class(TBase)', '  private', '    FArea: Double;', '    FOnGet: TGet;', '  protected', '    procedure Changed; override;', '  public',
        '    procedure Draw;', '    function Area: Double;', '    procedure Run(N: Integer); override;', '    function Make: TBase;', '  end;', '',
        '  TSquare = class(TShape)', '  public', '    procedure Run(N: Integer); override;', '  end;', '',
        '// A unit routine of a member\'s name: a method\'s bare call is its class\'s member first.',
        'procedure Changed;', 'function Area(N: Integer): Double;', '',
        'implementation', '',
        'procedure Changed;', 'begin', 'end;', '', 'function Area(N: Integer): Double;', 'begin', '  Result := N;', 'end;', '',
        'procedure TShape.Changed;', 'begin', '  inherited;', '  Draw;', 'end;', '',
        'procedure TShape.Draw;', 'var', '  Local: TBase;', '  Log: TProc<string>;', '',
        '  procedure Inner(N: Integer);', '    procedure Deeper;', '    begin', '      Inner(1);', '      Changed;', '      Deeper;', '    end;',
        '  begin', '    Deeper;', '    Area;', '  end;', '',
        'begin',
        '  Inner(2);', '  Area;', '  Run(1, 2);', '  inherited Run(3);', '  SizeOf(FArea);', '  Max(1, 2);', '  Log(\'x\');',
        '  Local := Make;', '  Local.Doubled;', '  Local.Reset(1);', '  Local.Reset(1, 2);', '  Make.Run(1);', '  Make.Next.Run;',
        '  with Local do', '  begin', '    Run(5);', '    Doubled;', '    Reset(1, 2);', '  end;',
        '  with Make, Self do', '    Changed;', '  with Self, Make do', '    Area();', '  with Local do', '    Next.Doubled;',
        '  OnChange := Changed;', '  FOnGet := GetCount;', '  FOnGet := Getter;', '  if Count > 0 then Changed;', '  Self.Draw;', '  Delete(1);', '  Length(\'x\');',
        'end;', '',
        'function TShape.Area: Double;', 'begin', '  Result := FArea;', 'end;', '',
        'procedure TShape.Run(N: Integer);', 'begin', '  inherited Run(N);', '  inherited Changed;', '  inherited Run(1, 2);', 'end;', '',
        'function TShape.Make: TBase;', 'begin', '  Result := TBase.Create;', '  Result.Run(1);', '  Result.Doubled;', 'end;', '',
        'procedure TSquare.Run(N: Integer);', 'begin', '  inherited;', '  inherited Run(N);', 'end;', '',
        'end.', '',
      ].join('\n'),
      'Other.pas': [
        'unit Other;', '', 'interface', '', 'uses Base;', '', 'type', '  TOtherHelper = class helper for TBase', '    procedure Spin;', '  end;', '',
        'implementation', '', 'procedure TOtherHelper.Spin;', 'begin', 'end;', '', 'end.', '',
      ].join('\n'),
      'App.dpr': [
        'program App;', '', 'uses', '  Base, Shapes;', '',
        '{$IFDEF LEGACY}', 'function Pos(const S: string): Integer;', 'begin', '  Result := 0;', 'end;', '{$ENDIF}', '',
        'procedure Main;', 'var', '  S: TShape;', '  B: TBase;', 'begin', '  S := TShape.Create;', '  S.Draw;', '  S.Doubled;', '  S.Reset;',
        '  B.Spin;', '  Pos(\'a\');', '  Max(1, 2);', '  Log(\'x\');', '  Shapes.TShape.Create.Draw;', '  Delete(3);', '  Base.Max(1, 2);',
        'end;', '', 'begin', '  Main;', 'end.', '',
      ].join('\n'),
    },
  },
  {
    name: 'a forward nested routine, a with subject typed by its first reference, a cast subject, an indexed default property',
    files: {
      'Items.pas': [
        'unit Items;', '', 'interface', '', 'type',
        '  TItem = class', '  public', '    procedure Touch;', '    function Name: string;', '  end;',
        '  TItems = class', '  private', '    function GetItem(I: Integer): TItem;', '  public',
        '    property Items[I: Integer]: TItem read GetItem; default;', '  end;',
        '  TItemArray = array of TItem;', '',
        'implementation', '',
        'procedure TItem.Touch;', 'begin', 'end;', '', 'function TItem.Name: string;', 'begin', '  Result := \'\';', 'end;', '',
        'function TItems.GetItem(I: Integer): TItem;', 'begin', '  Result := nil;', 'end;', '',
        'procedure Work(L: TItems; A: TItemArray; Sender: TObject);', '', '  procedure Late; forward;', '',
        '  procedure Early;', '  begin', '    Late;', '  end;', '',
        '  procedure Late;', '  begin', '    Early;', '  end;', '',
        'begin',
        '  with L[0] do', '    Touch;', '  with A[1] do', '  begin', '    Touch;', '    Name;', '  end;',
        '  with Sender as TItem do', '    Touch;', '  with (Sender as TItem) do', '    Name;',
        '  Late;', 'end;', '', 'end.', '',
      ].join('\r\n'),
    },
  },
  {
    name: 'overloads with defaults through inherited, overloads across units and a shared include file, a comment inside a declaration',
    files: {
      'AA.pas': ['unit AA;', '', 'interface', '', 'procedure ConsoleWrite(const S: string; const T: string = \'\');', 'procedure Put2(N: Integer);', '', 'implementation', '',
        'procedure ConsoleWrite(const S: string; const T: string);', 'begin', 'end;', '', 'procedure Put2(N: Integer);', 'begin', 'end;', '', 'end.', ''].join('\n'),
      // An include file whose first header is a method: a call in it from no routine node finds its class by the header.
      'tq_extra.inc': [
        'function TQ.Value: Integer;', 'begin', '  Result := 0;', 'end;', '',
        'procedure TQ.Extra;', 'var', '  L: TP;', '  Q: TQ;', '  E: TExt;', '  V: TLate;', '  X: Integer;', '  Begin1: Integer;', 'begin', '  Q.Shout;', '  Shout;', '  X := Self.Value;', '  with (Q) as TP do Put(5);', '  with L.Peer do Put(9);', '  with L do Put(7); Put(8);', '  with L do with E do Put(6);', '  with Q.Owner2 do Put(11);', '  with V do Put(12);', '  with V[0] do Put(13);', '  with MaxQ do Put(15);', '  with L do begin if X = 0 then Put(16) else Put(17); end;', '  with L do', '  begin', '    Begin1 := 0;', '    Put(1);', '  end;', '  Put(1);',
        '  with (**)L do Put(2);', '  with (L).Peer do Put(3);', '  Self.Extra;', 'end;', '',
        // A with subject typed by the first reference in it (an inline declaration between two calls changes nothing).
        'procedure TQ.Later2;', 'var', '  Item: TP;', 'begin', '  with Item do', '  begin', '    Put(1);', '    var Item: TQ;', '    Put(2);', '  end;', 'end;', '',
      ].join('\n'),
      'G.pas': [
        'unit G;', '', 'interface', '', 'type', '  TOnRun = procedure of object;', '', 'function Make: TOnRun;', 'function GetIt: Integer;', '', 'implementation', '',
        'function GetIt: Integer;', 'begin', '  Result := 1;', 'end;', '', 'function Make: TOnRun;', 'begin', '  Make := GetIt;', 'end;', '', 'end.', '',
      ].join('\n'),
      // A unit declaring data and a routine of one System name: data first, which runs nothing.
      'M.pas': ['unit M;', '', 'interface', '', 'var', '  Copy: Integer;', '', 'function Copy(const S: string): string;', '', 'implementation', '',
        'function Copy(const S: string): string;', 'begin', '  Result := S;', 'end;', '', 'end.', ''].join('\n'),
      'N.pas': ['unit N;', '', 'interface', '', 'uses M;', '', 'procedure Take;', '', 'implementation', '',
        'procedure Take;', 'var', '  X: string;', 'begin', '  X := Copy(\'a\');', '  Copy(X);', 'end;', '', 'end.', ''].join('\n'),
      'HH.pas': ['unit HH;', '', 'interface', '', 'uses H;', '', 'procedure Use;', '', 'implementation', '', 'procedure Use;', '  procedure Again(N: Integer); begin if N > 0 then Again(N - 1); end;', 'begin', '  Count;', '  Count();', '  Hook;', '  Hook();', '  Again(2);', 'end;', '', 'end.', ''].join('\n'),
      'H.pas': [
        'unit H;', '', 'interface', '', 'var', '  Count: Integer;', '', 'procedure Outer;', 'procedure Other;', 'procedure Outer2;', 'procedure Outer3;', '', 'implementation', '',
        'procedure Outer;', '  procedure Count;', '  begin', '  end;', 'begin', '  Count;', 'end;', '',
        'procedure Other;', 'begin', '  Count;', 'end;', '',
        'procedure Outer2;', '  procedure Later(N: Integer); (* x *) forward; (* y *)', '  procedure First;', '  begin', '    Later(1);', '  end;',
        '  procedure Later(N: Integer);', '  begin', '  end;', 'begin', '  First;', 'end;', '',
        // Forward declarations whose parameters go on to the next line, a comment there.
        'procedure Outer3;', '  procedure Later3(A: Integer; (* a *)', '    B: Integer); (* b *) forward; (* c *)',
        '  procedure Later4(A: Integer;', '    B: Integer); (* b *)forward;', '  procedure Later5(A: Integer;', '    B: Integer); (**) forward; *)',
        '  procedure Later6(A: Integer;', '    B: Integer); (* not forward; *)',
        '  procedure First3;', '  begin', '    Later3(1, 2);', '    Later4(1, 2);', '    Later5(1, 2);', '    Later6(1, 2);', '  end;',
        '  procedure Later3(A: Integer; B: Integer);', '  begin', '  end;', '  procedure Later4(A: Integer; B: Integer);', '  begin', '  end;',
        '  procedure Later5(A: Integer; B: Integer);', '  begin', '  end;', '  procedure Later6(A: Integer; B: Integer);', '  begin', '  end;', 'begin', '  First3;', 'end;', '', 'end.', '',
      ].join('\n'),
      'A.pas': [
        'unit A;', '', 'interface', '', 'type', '  TP = class', '    procedure Put(N: Integer = 0); overload; virtual;', '    procedure Put(N: Integer; M: Integer = 0); overload; virtual;', '    Peer: TP;', '    property Owner2: TP read Peer;', '  end;',
        // An alias whose type is on its fourth line: the alias's text reads three.
        '  TLate =', '', '', '    TP;',
        '  TQ = class(TP)', '    procedure Put(N: Integer); override;', '    procedure Extra;', '    procedure Later2;', '    function Value: Integer;', '    property Owner2;', '  end;',
        '  TQHelper = class helper for TQ', '    procedure Shout;', '  end;',
        '  TExt = class(TComponent, IFoo)', '    procedure Other2;', '  end;',
        '  TA1 = class', '    Item: TP;', '  end;', '  TA2 = class', '    Item: TQ;', '  end;', '',
        'const', '  MaxQ = 10;', '',
        'procedure ConsoleWrite(const S: string);', 'procedure Log(const S: string);', '', 'implementation', '', '{$I common.inc}', '{$I tq_extra.inc}', '',
        'procedure Pair(N: Integer);', 'begin', 'end;', '', 'procedure TQHelper.Shout;', 'begin', 'end;', '', 'procedure TExt.Other2;', 'begin', 'end;', '',
        // One subject name typed by the subject around it, in two statements around it differently.
        'procedure TwoWiths;', 'var', '  A1: TA1;', '  A2: TA2;', 'begin', '  with A1 do with Item do Put(1);', '  with A2 do with Item do Put(2);', 'end;', '', 'procedure TP.Put(N: Integer = 0);', 'begin', 'end;', '', 'procedure TP.Put(N: Integer; M: Integer = 0);', 'begin', 'end;', '',
        'procedure Log(const S: string);', 'begin', 'end;', '',
        'procedure TQ.Put(N: Integer);', 'var', '  Log { the log }: TProc<string>;', 'begin', '  inherited Put(1);', '  inherited Put(1, 2);', '  inherited;', '  Log(\'x\');', '  Shared(1, 2);', 'end;', '',
        'procedure ConsoleWrite(const S: string);', 'begin', 'end;', '', 'end.', '',
      ].join('\n'),
      'B.pas': [
        'unit B;', '', 'interface', '', 'procedure ConsoleWrite(const S, T: string);', 'procedure Run;', 'procedure Log(const S: string);', 'procedure Twice(A: Integer);', '', 'implementation', '', '{$I common.inc}', '',
        'procedure ConsoleWrite(const S, T: string);', 'begin', 'end;', '', 'procedure Log(const S: string);', 'begin', 'end;', '', 'procedure Twice(A: Integer);', 'begin', 'end;', '',
        'procedure Run;', 'begin', '  Twice(1, 2);', '  Shared(1);', '  Shared(1, 2);', '  ConsoleWrite(\'a\', \'b\');', '  ConsoleWrite(\'a\');', 'end;', '', 'end.', '',
      ].join('\n'),
      'D.pas': [
        'unit D;', '', 'interface', '', 'procedure Fast;', 'procedure UseFast;', '', 'implementation', '',
        '{$ifdef PUREPASCAL}', 'procedure Fast;', 'begin', 'end;', '{$else}', '{$I fast.inc}', '{$endif}', '',
        'procedure UseFast;', 'begin', '  Fast(1);', '  Fast;', 'end;', '', 'end.', '',
      ].join('\n'),
      'fast.inc': ['procedure Fast;', 'begin', 'end;', ''].join('\n'),
      'E.pas': [
        'unit E;', '', 'interface', '', 'procedure Pick(A, B, C: Integer); overload;', 'procedure Pick(A: Integer; B: Integer = 0); overload;', 'procedure Pick(A: Integer); overload;',
        'procedure Go;', '', 'implementation', '',
        'procedure Pick(A, B, C: Integer);', 'begin', 'end;', '', 'procedure Pick(A: Integer; B: Integer = 0);', 'begin', 'end;', '', 'procedure Pick(A: Integer);', 'begin', 'end;', '',
        'procedure Go;', 'begin', '  Pick(1);', '  Pick(1, 2);', '  Pick(1, 2, 3);', '  Pick((**)1, 2);', '  Pick((* x *)1);',
        // An argument list closed on the forty-first line after the call's (the count reads forty).
        '  Pick(1,', ...Array.from({ length: 39 }, () => ''), '    2);', '  Pick(1,', ...Array.from({ length: 40 }, () => ''), '    2);', '  Pick(4 / 2, 1);', 'end;', '', 'end.', '',
      ].join('\n'),
      // A System name the unit declares, indented below a line that opens and closes a condition before its column.
      'F.pas': [
        'unit F;', '', 'interface', '', 'procedure Run;', '', 'implementation', '',
        '{$ifdef NEVER}{$endif}', '          procedure Delete(var S: string; I, N: Integer);', 'begin', 'end;', '',
        'procedure Run;', 'var', '  S: string;', 'begin', '  Delete(S, 1, 2);', 'end;', '', 'end.', '',
      ].join('\n'),
      'common.inc': ['procedure Pair(N: Integer);', 'begin', 'end;', '', 'procedure Twice(A, B: Integer);', 'begin', '  Pair(1);', 'end;', '', 'procedure Shared(A: Integer);', 'begin', 'end;', '', 'procedure Shared(A, B: Integer);', 'begin', 'end;', ''].join('\n'),
      'C.pas': [
        'unit C;', '', 'interface', '', 'uses A, AA;', '', 'procedure Go;', '', 'implementation', '',
        'procedure Go;', 'begin', '  ConsoleWrite(\'a\', \'b\');', '  ConsoleWrite(\'a\');', '  ConsoleWrite();', '  Put2(1);', 'end;', '',
        '// A method of a class another unit declares.', 'procedure TP.Foo;', 'begin', '  Put(1);', '  Peer.Put(2);', 'end;', '', 'end.', '',
      ].join('\n'),
    },
  },
  {
    name: 'a manual mock beside its unit: production code is resolved in the view without it, test code in the whole graph',
    files: {
      '__mocks__/Store.pas': ['unit Store;', '', 'interface', '', 'procedure Save(N: Integer);', 'procedure MockOnly;', '', 'implementation', '',
        'procedure Save(N: Integer);', 'begin', 'end;', '', 'procedure MockOnly;', 'begin', 'end;', '', 'end.', ''].join('\n'),
      'Store.pas': ['unit Store;', '', 'interface', '', 'procedure Save(N: Integer);', '', 'implementation', '', 'procedure Save(N: Integer);', 'begin', 'end;', '', 'end.', ''].join('\n'),
      // A unit only a mock declares: production code sees no such unit, test code its routine.
      '__mocks__/OnlyMock.pas': ['unit OnlyMock;', '', 'interface', '', 'procedure MockProc;', '', 'implementation', '', 'procedure MockProc;', 'begin', 'end;', '', 'end.', ''].join('\n'),
      'App.pas': ['unit App;', '', 'interface', '', 'uses Store, OnlyMock;', '', 'procedure Run;', '', 'implementation', '',
        'procedure Run;', 'begin', '  Save(1);', '  MockOnly;', '  MockOnly();', '  MockProc;', '  MockProc();', 'end;', '', 'end.', ''].join('\n'),
      'tests/AppTests.pas': ['unit AppTests;', '', 'interface', '', 'uses Store, OnlyMock;', '', 'procedure Check;', '', 'implementation', '',
        'procedure Check;', 'begin', '  Save(2);', '  MockOnly;', '  MockOnly();', '  MockProc;', '  MockProc();', 'end;', '', 'end.', ''].join('\n'),
      'App2.pas': ['unit App2;', '', 'interface', '', 'uses Store;', '', 'procedure Run2;', '', 'implementation', '',
        'procedure Run2;', 'begin', '  MockOnly;', '  Save(3);', 'end;', '', 'end.', ''].join('\n'),
    },
  },
  {
    name: 'scope corners: a seven-line header, an include four deep, an indented unit routine, a unit named apart from its file, two units declaring one class, aliases three deep and in a cycle',
    files: {
      'R.pas': ['unit R;', '', 'interface', '', 'type', '  TBox = class', '    procedure Put(N: Integer);', '  end;', '  TCrate = class', '    procedure Put(N: Integer);', '  end;', '  TOnA = TOnB;', '  TOnB = TOnC;', '  TOnC = TOnD;', '  TOnD = procedure of object;', '  TLoopA = TLoopB;', '  TLoopB = TLoopA;', '', 'var', '  Hook: TOnA;', '  Spin: TLoopA;', '', '// A routine header over seven lines, its result type on the last.', 'function MakeBox(', '  A: Integer;', '  B: Integer;', '  C: Integer;', '  D: Integer;', '  E: Integer', '  ): TBox;', 'procedure Show(Hidden2: Integer);', 'procedure\tTabbed;', 'function MakeHook: TOnA;', 'procedure Run;', '', 'implementation', '', '{$I deep4.inc}', '', 'procedure TBox.Put(N: Integer);', 'begin', 'end;', '', 'procedure TCrate.Put(N: Integer);', 'begin', 'end;', '', 'procedure Tabbed;', 'begin', 'end;', '', 'function MakeHook: TOnA;', 'begin', 'end;', '', 'function MakeBox(', '  A: Integer;', '  B: Integer;', '  C: Integer;', '  D: Integer;', '  E: Integer', '  ): TBox;', 'begin', '  with Result do Put(1);', '  Result.Put(2);', 'end;', '', 'procedure Show(Hidden2: Integer);', 'begin', 'end;', '', 'procedure Hidden2;', 'begin', 'end;', '', 'procedure Run;', 'var', '  B: TBox;', 'begin', '  Hook;', '  Hook();', '  Hook := MakeHook;', '  Spin;', '  Spin();', '  B.Put((**)1);', '  B.Put((* x *)1, 2);', '  with B.Items[0 do Put(3);', '  QOwn;', 'end;', '', 'procedure QOwn;', 'begin', 'end;', '', 'end.', ''].join('\n'),
      'deep4.inc': ['{$I deep3.inc}', ''].join('\n'),
      'deep3.inc': ['{$I deep2.inc}', ''].join('\n'),
      'deep2.inc': ['{$I deep1.inc}', ''].join('\n'),
      'deep1.inc': ['procedure Deepest;', 'begin', '  QOwn;', '  Run;', 'end;', ''].join('\n'),
      'K.pas': ['unit K;', '', 'interface', '', 'procedure Indented;', '', 'implementation', '', '  procedure Indented;', '  begin', '  end;', '', 'end.', ''].join('\n'),
      'L.pas': ['unit L;', '', 'interface', '', 'uses K, R, Other1;', '', 'procedure Go;', '', 'implementation', '', 'procedure Go;', 'var', '  T: TTwin;', '  X: Integer;', 'begin', '  Indented;', '  Hidden2;', '  Show(1);', '  Lone;', '  T.Twin;', '  X := T.Size;', '  Tabbed;', 'end;', '', 'end.', ''].join('\n'),
      // Procedural data of a unit this one does not use, the one node of its name.
      'HK.pas': ['unit HK;', '', 'interface', '', 'procedure Use;', '', 'implementation', '', 'procedure Use;', 'begin', '  Hook;', '  Hook();', 'end;', '', 'end.', ''].join('\n'),
      // A unit whose file name holds .inc before its extension.
      'Lib.inc.pas': ['unit LibInc;', '', 'interface', '', 'procedure P9;', '', 'implementation', '', 'procedure P9;', 'begin', '  Lone(1);', '  Twin;', 'end;', '', 'end.', ''].join('\n'),
      'L2.pas': ['unit L2;', '', 'interface', '', 'uses X1;', '', 'procedure Go2;', '', 'implementation', '', 'procedure Go2;', 'begin', '  Lone;', '  Lone();', 'end;', '', 'end.', ''].join('\n'),
      'X1.pas': ['unit Other1;', '', 'interface', '', 'procedure Lone;', '', 'implementation', '', 'procedure Lone;', 'begin', 'end;', '', 'end.', ''].join('\n'),
      'Twin1.pas': ['unit Twin1;', '', 'interface', '', 'type', '  TTwin = class', '    procedure Twin;', '    function Size: Integer;', '  end;', '', 'implementation', '', 'procedure TTwin.Twin;', 'begin', 'end;', '', 'function TTwin.Size: Integer;', 'begin', '  Result := 0;', 'end;', '', 'end.', ''].join('\n'),
      'Twin2.pas': ['unit Twin2;', '', 'interface', '', 'type', '  TTwin = class', '    procedure Twin;', '    function Size: Integer;', '  end;', '', 'implementation', '', 'procedure TTwin.Twin;', 'begin', 'end;', '', 'function TTwin.Size: Integer;', 'begin', '  Result := 0;', 'end;', '', 'end.', ''].join('\n'),
    },
  },
  {
    name: 'one include file of two units in two folders (its includer by the path they share), a stray {$else} in an interface, a uses clause from an include file',
    files: {
      'lib/x.inc': ['procedure XInc;', 'begin', '  XOwn;', 'end;', ''].join('\n'),
      'lib/xa.pas': ['unit XA;', '', 'interface', '', 'procedure UseA;', '', 'implementation', '', 'procedure XOwn;', 'begin', 'end;', '', '{$I x.inc}', '', 'procedure UseA;', 'begin', '  XInc;', 'end;', '', 'end.', ''].join('\n'),
      'lib/xy/a.pas': ['unit XY;', '', 'interface', '', 'procedure UseB;', '', 'implementation', '', 'procedure XOwn;', 'begin', 'end;', '', '{$I ..\\x.inc}', '', 'procedure UseB;', 'begin', '  XInc;', 'end;', '', 'end.', ''].join('\n'),
      'Z.pas': ['unit Z;', '', 'interface', '', '{$else}', 'procedure AfterElse;', '{$endif}', '', 'implementation', '', 'procedure Private1;', 'begin', 'end;', '', 'procedure AfterElse;', 'begin', '  Private1;', 'end;', '', 'end.', ''].join('\n'),
      'wuses.inc': ['{}Z,', '(**)K', ''].join('\n'),
      'W.pas': ['unit W;', '', 'interface', '', 'uses {$I wuses.inc};', '', 'procedure Go;', '', 'implementation', '', 'procedure Go;', 'begin', '  AfterElse;', '  AfterElse();', '  Private1;', '  Indented;', 'end;', '', 'end.', ''].join('\n'),
    },
  },
  // The shapes of breaks a review found the file did not see (each file a unit of them; see the document).
  {
    name: 'the breaks a review found unseen: tables, inherited, paren-less modes, system calls, the gate',
    files: {
      'BkLib.pas': [
        'unit BkLib;', '', 'interface', '', 'procedure Beep;', 'procedure Beep2;', 'procedure Beep3(A: Integer);',
        'procedure Tick(A: Integer);', 'procedure Shared(A: Integer);', 'procedure Calc(A: Integer); overload;',
        'procedure Calc(A, B: Integer); overload;', 'procedure DoWork;', 'procedure Count;', 'procedure TE(A: Integer);',
        'procedure Max(A: Integer);', 'procedure Counter(A: Integer);', 'procedure Fn(A, B, C: Integer);', '{$IFDEF FAST}',
        'procedure TockOne; {$ENDIF}', 'procedure TockThree; {$IFDEF FAST}', '{$ENDIF}', '{$IFDEF FAST} procedure TockTwo; {$ENDIF}',
        'procedure Q3(S: string; N: Integer);', 'procedure Q3(S: string);', '', 'type', '  TLgA = class', '    procedure Pa;', '  end;', '',
        'var', '  GlobL: Integer;', '  Lg: TLgA;', '', 'implementation', '', 'procedure Beep;', 'begin', 'end;', '', 'procedure Beep2;',
        'begin', 'end;', '', 'procedure Beep3(A: Integer);', 'begin', 'end;', '', 'procedure Tick(A: Integer);', 'begin', 'end;', '',
        'procedure Shared(A: Integer);', 'begin', 'end;', '', 'procedure Calc(A: Integer);', 'begin', 'end;', '',
        'procedure Calc(A, B: Integer);', 'begin', 'end;', '', 'procedure DoWork;', 'begin', 'end;', '', 'procedure Count;', 'begin',
        'end;', '', 'procedure TE(A: Integer);', 'begin', 'end;', '', 'procedure Max(A: Integer);', 'begin', 'end;', '',
        'procedure Counter(A: Integer);', 'begin', 'end;', '', 'procedure Fn(A, B, C: Integer);', 'begin', 'end;', '', 'procedure TLgA.Pa;',
        'begin', 'end;', '', 'procedure Q3(S: string; N: Integer);', 'begin', 'end;', '', 'procedure Q3(S: string);', 'begin', 'end;', '',
        'end.', '',
      ].join('\n'),
      'BkTypes.pas': [
        'unit BkTypes;', '', 'interface', '', 'uses BkLib, BkLib2, BkCnt, Gp;', '', 'type', '  IFoo = interface', '    procedure Run;',
        '  end;', '  TRec = record', '    function Total: Integer;', '  end;', '  TAnyHelper = class helper for TObject',
        '    procedure Run;', '    function Total: Integer;', '  end;', '  TE = (Beep2, Other);', '  TAncestorBase = class',
        '    procedure Adjust(var A: Integer);', '    procedure Adjust(const A: Integer);', '  end;', '  TDescendantBase = class(TAncestorBase)',
        '    procedure Adjust(Const A: Integer);', '  end;', '  TVec = class', '  end;', '  TBoxHelp = class helper for TBox',
        '    property HelpVec: TVec read FHelpVec;', '  end;', '  TVecHelper1 = class helper for TVec', '    procedure Ping;',
        '    procedure Ping2(A: Integer; B: Integer = 0);', '    procedure Ping2(A, B: Integer);', '  end;',
        '  TVecHelper2 = class helper(TAnyHelper) for TVec', '    procedure Pong;', '  end;', '  Beep3 = Integer;', '  TPanel = class',
        '    OnClick: TProc;', '  end;', '  THolder = class', '    Inner: TPanel;', '  end;', '  TBox = class', '    procedure Put;',
        '    procedure Shared(A, B: Integer);', '    property Put: Integer read FPut;', '    procedure DoWork;', '  end;', '  TFrm = class',
        '  const', '    Max = 3;', '  class var', '    Counter: Integer;', '  public', '    FHold: THolder;', '    procedure Go;',
        '    procedure WriteLn(A: Integer);', '  end;', 'const', '  Beep = 1;', 'var', '  OnVBoolean: Boolean;', '  OnVByteBool: ByteBool;',
        '  OnVWordBool: WordBool;', '  OnVLongBool: LongBool;', '  OnVInteger: Integer;', '  OnVCardinal: Cardinal;',
        '  OnVShortInt: ShortInt;', '  OnVSmallInt: SmallInt;', '  OnVLongInt: LongInt;', '  OnVLongWord: LongWord;', '  OnVInt8: Int8;',
        '  OnVInt16: Int16;', '  OnVInt32: Int32;', '  OnVInt64: Int64;', '  OnVUInt8: UInt8;', '  OnVUInt16: UInt16;',
        '  OnVUInt32: UInt32;', '  OnVUInt64: UInt64;', '  OnVByte: Byte;', '  OnVWord: Word;', '  OnVDWord: DWord;',
        '  OnVNativeInt: NativeInt;', '  OnVNativeUInt: NativeUInt;', '  OnVSingle: Single;', '  OnVDouble: Double;',
        '  OnVExtended: Extended;', '  OnVReal: Real;', '  OnVCurrency: Currency;', '  OnVComp: Comp;', '  OnVChar: Char;',
        '  OnVAnsiChar: AnsiChar;', '  OnVWideChar: WideChar;', '  OnVString: String;', '  OnVAnsiString: AnsiString;',
        '  OnVWideString: WideString;', '  OnVUnicodeString: UnicodeString;', '  OnVShortString: ShortString;',
        '  OnVRawByteString: RawByteString;', '  OnVUTF8String: UTF8String;', '  OnVPChar: PChar;', '  OnVPAnsiChar: PAnsiChar;',
        '  OnVPWideChar: PWideChar;', '  OnVPointer: Pointer;', '  OnVVariant: Variant;', '  OnVOleVariant: OleVariant;',
        '  OnVTDateTime: TDateTime;', '  OnVTDate: TDate;', '  OnVTTime: TTime;', '  P9: TProc;', '  P0: TProc;', '  P1: TFunc<Integer>;',
        '  P2: TPredicate<Integer>;', '  P3: TComparison<Integer>;', '  P4: TThreadProcedure;', '  P5: TListSortCompare;',
        '  P6: TStringListSortCompare;', 'function GetIt: Integer;', 'procedure Proc;', 'procedure UseAll(const F: IFoo; R: TRec);',
        'procedure Single1;', '', 'implementation', '', 'function GetIt: Integer;', 'begin', '  Result := 1;', 'end;', '',
        'procedure Proc;', 'begin', 'end;', '', 'procedure TBox.Put;', 'begin', 'end;', '', 'procedure TBox.DoWork;', 'begin', '  Put();',
        '  HelpVec.Ping();', 'end;', '', 'procedure TVecHelper1.Ping;', 'begin', 'end;', '',
        'procedure TVecHelper1.Ping2(A: Integer; B: Integer = 0);', 'begin', 'end;', '', 'procedure TVecHelper1.Ping2(A, B: Integer);',
        'begin', 'end;', '', 'procedure TVecHelper2.Pong;', 'begin', 'end;', '', 'procedure TAncestorBase.Adjust(var A: Integer);', 'begin',
        'end;', '', 'procedure TAncestorBase.Adjust(const A: Integer);', 'begin', 'end;', '', 'procedure TDescendantBase.Adjust(Const A: Integer);',
        'begin', '  inherited;', 'end;', '', 'procedure ScanParentCall;', 'var', '  V: TVec;', 'begin', '  V.Ping();', '  V.Pong();', '  V.Run();',
        '  V.Ping2(1, 2);', 'end;', '', 'procedure TBox.Shared(A, B: Integer); begin Put(); end;', '',
        'procedure TFrm.WriteLn(A: Integer);', 'begin', 'end;', '', 'procedure TFrm.Go;', 'var', '  X: Integer;', '  B: TBox;', 'begin',
        '  FHold.Inner.OnClick(Self);', '  OnUnknown := FHold.Inner.OnClick;', '  OnUnknown := GetIt;', '  X := Proc[1];', '  WriteLn(X);',
        '  Max(1);', '  Counter(2);', '  X := GlobL;', '  Shared(1, 2);', '  Calc(1, 2);', '  with B do', '  begin', '    DoWork();',
        '    Put();', '  end;', 'end;', '', 'procedure UseAll(const F: IFoo; R: TRec);', 'var', '  N: Integer;',
        '  procedure _Helper(A: Integer);', '  begin', '  end;', '{$IFDEF FAST}', '  procedure Inc(A: Integer);', '  begin', '  end;',
        '{$ENDIF}', '  procedure Inner(A: Integer); overload;', '  begin', '  end;', '  procedure Inner(A, B: Integer); overload;',
        '  begin', '  end;', '  procedure Shared(A, B: Integer);', '  begin', '  end;', 'begin', '  F.Run;', '  R.Total;', '  Beep();',
        '  Beep2();', '  Beep3(1);', '  TE(1);', '  _Helper(1);', '  Inc(1);', '  Inner(1, 2);', '  Shared(1, 2);', '  Calc(1);',
        '  Calc(1, 2);', '  OnVBoolean := GetIt;', '  OnVByteBool := GetIt;', '  OnVWordBool := GetIt;', '  OnVLongBool := GetIt;',
        '  OnVInteger := GetIt;', '  OnVCardinal := GetIt;', '  OnVShortInt := GetIt;', '  OnVSmallInt := GetIt;', '  OnVLongInt := GetIt;',
        '  OnVLongWord := GetIt;', '  OnVInt8 := GetIt;', '  OnVInt16 := GetIt;', '  OnVInt32 := GetIt;', '  OnVInt64 := GetIt;',
        '  OnVUInt8 := GetIt;', '  OnVUInt16 := GetIt;', '  OnVUInt32 := GetIt;', '  OnVUInt64 := GetIt;', '  OnVByte := GetIt;',
        '  OnVWord := GetIt;', '  OnVDWord := GetIt;', '  OnVNativeInt := GetIt;', '  OnVNativeUInt := GetIt;', '  OnVSingle := GetIt;',
        '  OnVDouble := GetIt;', '  OnVExtended := GetIt;', '  OnVReal := GetIt;', '  OnVCurrency := GetIt;', '  OnVComp := GetIt;',
        '  OnVChar := GetIt;', '  OnVAnsiChar := GetIt;', '  OnVWideChar := GetIt;', '  OnVString := GetIt;', '  OnVAnsiString := GetIt;',
        '  OnVWideString := GetIt;', '  OnVUnicodeString := GetIt;', '  OnVShortString := GetIt;', '  OnVRawByteString := GetIt;',
        '  OnVUTF8String := GetIt;', '  OnVPChar := GetIt;', '  OnVPAnsiChar := GetIt;', '  OnVPWideChar := GetIt;',
        '  OnVPointer := GetIt;', '  OnVVariant := GetIt;', '  OnVOleVariant := GetIt;', '  OnVTDateTime := GetIt;', '  OnVTDate := GetIt;',
        '  OnVTTime := GetIt;', '  P0 := GetIt;', '  P1 := GetIt;', '  P2 := GetIt;', '  P3 := GetIt;', '  P4 := GetIt;', '  P5 := GetIt;',
        '  P6 := GetIt;', '  P0(1);', '  P1(1);', '  P2(1);', '  P3(1);', '  P4(1);', '  P5(1);', '  P6(1);', 'end;', '',
        'procedure Single1; var Tick: Integer; begin Tick(1); end;', '', 'procedure Counted;', 'var', '  Count: Integer;',
        '  procedure Count;', '  begin', '  end;', 'begin', '  Count();', 'end;', '', 'procedure ScanCountNested;', '  procedure NestedCounter;',
        '  var', '    Count: Integer;', '  begin', '  end;', 'begin', '  Count();', 'end;', '', 'procedure ScanCountField;', 'var', '  S: string;',
        'begin', '  S := \'Count: %d\';', '  Count();', 'end;', '', 'procedure ScanCountArgs;', 'begin', '  Count(1);', 'end;', '',
        'procedure ScanFnArgs;', 'begin', '  Fn(1, 2);', 'end;', '', 'procedure ScanParenlessGlobals;', 'begin', '  Gv();', '  Gp();', 'end;', '',
        'procedure ScanTickParamPrevious;', 'var', '  Tick: Integer;', 'begin', 'end;', '', 'procedure ScanTickParam; begin Tick(1); end;', '',
        'procedure ScanTockLevels;', 'begin', '  TockOne();', '  TockTwo();', '  TockThree();', 'end;', '', 'procedure ScanIfdefTock;', 'var',
        '  _do: TBox;', 'begin', '  with _do do', '    Put();', 'end;', '', 'procedure ScanWithSubject;', '  procedure NestedPlainCall;', '  begin',
        '    P9();', '  end;', 'begin', '  P9 := GetIt;', '  NestedPlainCall;', 'end;', '', 'procedure ScanForwardOnly;',
        '  procedure LateForwardOnly(A: Integer);', '  forward;', '  procedure OuterForwardOnly;', '  begin', '    LateForwardOnly(1);', '  end;',
        '  procedure LateForwardOnly(A: Integer);', '  begin', '  end;', 'begin', '  OuterForwardOnly;', 'end;', '', 'procedure ScanManyArgs;',
        '  procedure LateManyArgs(A: Integer;', '    B: Integer;', '    C: Integer;', '    D: Integer;', '    E: Integer); forward;',
        '  procedure OuterManyArgs;', '  begin', '    LateManyArgs(1, 2, 3, 4, 5);', '  end;',
        '  procedure LateManyArgs(A: Integer; B: Integer; C: Integer; D: Integer; E: Integer);', '  begin', '  end;', 'begin', '  OuterManyArgs;',
        'end;', '', 'procedure PreviousRoutine;', '  procedure LateAfterCall(A: Integer); forward;', '  procedure LateAfterCall(A: Integer);', '  begin',
        '  end;', 'begin', 'end;', '', 'procedure ScanNestedLate;', '  procedure OuterAfterLate;', '  begin', '    LateAfterCall(1);', '  end;',
        '  procedure LateAfterCall(A: Integer);', '  begin', '  end;', 'begin', '  OuterAfterLate;', 'end;', '', 'procedure ScanNestedNamed;',
        '  procedure OuterNamedNested;', '    procedure LateNamedNested(A: Integer); forward;', '  begin', '    LateNamedNested(1);', '  end;',
        '  procedure LateNamedNested(A: Integer);', '  begin', '  end;', 'begin', '  OuterNamedNested;', 'end;', '', 'procedure ScanOuterFirst;',
        '  procedure OuterDeclares;', '    procedure LateDeclared(A: Integer); forward; begin LateDeclared(1); end;', '  begin', '  end;',
        '  procedure LateDeclared(A: Integer);', '  begin', '  end;', 'begin', '  OuterDeclares;', 'end;', '', 'procedure RunForwardCaller;',
        '  procedure NestedHelperRoutine;', '  begin', '  end;', 'begin', 'end;', '', 'procedure RunForwardCallerAll;', 'begin', '  NestedHelperRoutine;', 'end;', '',
        'procedure ScanNamespaceCall;', 'begin', '  BkNs.Sub.NsFoo();', 'end;', '', 'procedure ScanPropertyCall;', 'begin', '  Lg.Pa();', 'end;', '',
        'procedure ScanQuotedString;', 'begin', '  Q3(\'it\'\'s, ok\', 2);', 'end;', '', 'procedure ScanUnderscoreNames;', 'begin', '  Fz(1);', '  _Fq(1, 2);',
        'end;', '', 'procedure ScanCountWrapped;', 'begin', '  Count(', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,',
        '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,',
        '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,',
        '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1,', '    1);', 'end;', '', 'end.', '',
      ].join('\n'),
      'BkInh.pas': [
        'unit BkInh;', '', 'interface', '', 'uses BkTypes;', '', 'type', '  TB0 = class', '    constructor Create;',
        '    destructor Destroy; override;', '    procedure Run(A: Integer; B: Integer = 0); overload; virtual;',
        '    procedure Run(A: Integer; B: Integer = 0; C: Integer = 0); overload; virtual;', '    procedure Shade; virtual;', '  end;',
        '  TB1 = class(TB0)', '    property Shade: Integer read FShade;', '  end;', '  TKid = class(TB1)', '    class constructor Create;',
        '    class destructor Destroy;', '    procedure Shade; override;', '    procedure Run(A: Integer); override;',
        '    procedure Gone;', '  end;', '  TImpl = class(IFoo)', '    procedure Run;', '  end;', '  TRecKid = class(TRec)',
        '    function Total: Integer;', '  end;', '  TA1 = class', '    procedure Lvl1;', '  end;', '  TA2 = class(TA1)',
        '    procedure Lvl2;', '  end;', '  TA3 = class(TA2)', '    procedure Lvl3;', '  end;', '  TA4 = class(TA3)', '    procedure Lvl4;',
        '  end;', '  TA5 = class(TA4)', '    procedure Lvl5;', '  end;', '  TA6 = class(TA5)', '    procedure Lvl6;', '  end;',
        '  TA7 = class(TA6)', '    procedure Lvl7;', '  end;', '  TA8 = class(TA7)', '    procedure Lvl8;', '  end;', '  TA9 = class(TA8)',
        '    procedure Lvl9;', '  end;', '  TA10 = class(TA9)', '    procedure Lvl10;', '  end;', '  TDeep = class(TA10)',
        '    procedure Lvl3;', '    procedure Lvl2;', '  end;', '  THelpA = class helper for TB0', '    procedure Shade;', '  end;',
        '  THelpB = class helper(THelpA) for TB0', '    procedure Shade;', '  end;', '  TFarHelp = class helper for TFar',
        '    procedure Far;', '  end;', '', 'implementation', '', 'class constructor TKid.Create;', 'begin', '  inherited;',
        '  inherited Create;', 'end;', '', 'class destructor TKid.Destroy;', 'begin', '  inherited;', '  inherited Destroy;', 'end;', '',
        'procedure TKid.Shade;', 'begin', '  inherited Shade;', 'end;', '', 'procedure TKid.Run(A: Integer);', 'begin',
        '  inherited Run(A);', 'end;', '', 'procedure TKid.Gone;', 'begin', '  inherited Gone;', 'end;', '', 'procedure TImpl.Run;',
        'begin', '  inherited Run;', 'end;', '', 'function TRecKid.Total: Integer;', 'begin', '  inherited Total;', 'end;', '',
        'procedure TDeep.Lvl3;', 'begin', '  inherited Lvl3;', '  inherited Lvl2;', 'end;', '', 'procedure TDeep.Lvl2;', 'begin',
        '  inherited Lvl2;', 'end;', '', 'procedure THelpB.Shade;', 'begin', '  inherited Shade;', 'end;', '', 'procedure TFarHelp.Far;',
        'begin', '  inherited Far;', 'end;', '', 'end.', '',
      ].join('\n'),
      'BkOther.pas': [
        'unit BkOther;', '', 'interface', '', 'var', '  Gv: Integer;', '  Gp: TProc;', '', 'type', '  TB0 = class', '    procedure Gone;',
        '  end;', '  TFar = class', '    procedure Far;', '  end;', '', 'implementation', '', 'procedure TB0.Gone;', 'begin', 'end;', '',
        'procedure TFar.Far;', 'begin', 'end;', '', 'end.', '',
      ].join('\n'),
      'BkLib2.pas': [
        'unit BkLib2;', '', 'interface', '', 'procedure Calc(A, B, C: Integer);', 'procedure Tick(A: Integer);',
        'procedure Count(X: Integer);', 'procedure Pick(A: Integer; B: Integer = 0);', 'procedure Pick(A: Integer);',
        'procedure Fn(A: Integer; B: Integer = 0);', 'procedure Fn(A, B: Integer);', 'procedure _Fq(A: Integer);',
        'procedure _Fq(A, B: Integer);', 'procedure Fz;', 'procedure Fz(A: Integer; B: Integer = 0);',
        'procedure Fz(A, B, C: Integer = 0);', '', 'type', '  TLgB = class', '    procedure Pb;', '  end;', '', 'var', '  Lg: TLgB;', '',
        'implementation', '', 'procedure TLgB.Pb;', 'begin', 'end;', '', 'procedure Calc(A, B, C: Integer);', 'begin', 'end;', '',
        'procedure Tick(A: Integer);', 'begin', 'end;', '', 'procedure Count(X: Integer);', 'begin', 'end;', '',
        'procedure Pick(A: Integer; B: Integer = 0);', 'begin', 'end;', '', 'procedure Pick(A: Integer);', 'begin', 'end;', '',
        'procedure Fn(A: Integer; B: Integer = 0);', 'begin', 'end;', '', 'procedure Fn(A, B: Integer);', 'begin', 'end;', '',
        'procedure _Fq(A: Integer);', 'begin', 'end;', '', 'procedure _Fq(A, B: Integer);', 'begin', 'end;', '', 'procedure Fz;', 'begin',
        'end;', '', 'procedure Fz(A: Integer; B: Integer = 0);', 'begin', 'end;', '', 'procedure Fz(A, B, C: Integer = 0);', 'begin',
        'end;', '', 'end.', '',
      ].join('\n'),
      'BkCnt.pas': [
        'unit BkCnt;', '', 'interface', '', 'procedure Count;', 'procedure Fn;', '', 'implementation', '', 'procedure Count;', 'begin',
        'end;', '', 'procedure Fn;', 'begin', 'end;', '', 'procedure Count(A: Integer);', 'begin', 'end;', '',
        'procedure Count(A, B: Integer);', 'begin', 'end;', '', 'end.', '',
      ].join('\n'),
      'OrphanFile.INC': [
        'procedure CallsTick;', 'begin', '  Tick(1);', 'end;', '',
      ].join('\n'),
      'BkNs.Sub.pas': [
        'unit BkNs.Sub;', '', 'interface', '', 'procedure NsFoo;', '', 'implementation', '', 'procedure NsFoo;', 'begin', 'end;', '',
        'end.', '',
      ].join('\n'),
    },
  },
  {
    name: 'interface sections, includes, with statements and the outline of a unit',
    files: {
      'StatementCalls.pas': [
        'unit StatementCalls;', '', 'interface', '',
        'uses IfNdef, IfBranch, IfElseif, IfState, IfBoth, IfNoElse, IfEnd, IfDeep, IfWord, IfNoDot, IncImpl, IncAmp, IndentU;', '',
        'procedure CallsAll;', '', 'implementation', '', 'procedure CallsAll;', 'begin', '  NdefAfter;', '  IfAfter;', '  ElseifShown;',
        '  StateA;', '  StateB;', '  BothAfter;', '  NoElseAfter;', '  IfEndAfter;', '  DeepShown;', '  WordShown;', '  NoDotShown;',
        '  ImplPub;', '  ImplHidden;', '  ImplAfter;', '  Item;', '  IndentedPub;', '  TopPub;', 'end;', '', 'end.',
      ].join('\n'),
      'IfBoth.pas': [
        'unit IfBoth;', '', 'interface', '', '{$IFDEF DefineFast}', 'implementation', '{$ELSE}', 'implementation', '{$ENDIF}',
        'procedure BothAfter;', '', 'implementation', '', 'procedure BothAfter;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'IfBranch.pas': [
        'unit IfBranch;', '', 'interface', '', '{$IF Defined(DefineFast)}', 'procedure IfShown;', '{$ELSE}', 'implementation', '{$IFEND}',
        'procedure IfAfter;', '', 'implementation', '', 'procedure IfShown;', 'begin', 'end;', '', 'procedure IfAfter;', 'begin', 'end;',
        '', 'end.',
      ].join('\n'),
      'IfDeep.pas': [
        'unit IfDeep;', '', 'interface', '', '{$I hdeep1.inc}', '', 'implementation', '', 'procedure DeepShown;', 'begin', 'end;', '',
        'end.',
      ].join('\n'),
      'IfElseif.pas': [
        'unit IfElseif;', '', 'interface', '', '{$IF Defined(DefineFast)}', 'implementation', '{$ELSEIF Defined(DefineFastTwo)}',
        'procedure ElseifShown;', '{$ENDIF}', '', 'implementation', '', 'procedure ElseifShown;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'IfEnd.pas': [
        'unit IfEnd;', '', 'interface', '', '{$IF Defined(DefineFast)}', 'implementation', '{$IFEND}', 'procedure IfEndAfter;', '',
        'implementation', '', 'procedure IfEndAfter;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'IfNdef.pas': [
        'unit IfNdef;', '', 'interface', '', '{$IFNDEF DefineFast}', 'procedure NdefShown;', '{$ELSE}', 'implementation', '{$ENDIF}',
        'procedure NdefAfter;', '', 'implementation', '', 'procedure NdefShown;', 'begin', 'end;', '', 'procedure NdefAfter;', 'begin',
        'end;', '', 'end.',
      ].join('\n'),
      'IfNoDot.pas': [
        'unit IfNoDot;', '', 'interface', '', '{$I hnodot}', '', 'implementation', '', 'procedure NoDotShown;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'IfNoElse.pas': [
        'unit IfNoElse;', '', 'interface', '', '{$IFDEF DefineFast}', 'implementation', '{$ENDIF}', 'procedure NoElseAfter;', '',
        'implementation', '', 'procedure NoElseAfter;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'IfState.pas': [
        'unit IfState;', '', 'interface', '', '{$IFDEF DefineFast}', 'procedure StateA;', '{$ELSE}', 'implementation', '{$ENDIF}',
        'procedure StateB;', '', 'implementation', '', 'procedure StateA;', 'begin', 'end;', '', 'procedure StateB;', 'begin', 'end;', '',
        'end.',
      ].join('\n'),
      'IfWord.pas': [
        'unit IfWord;', '', 'interface', '', '{$INCLUDE hwordinc.inc}', '', 'implementation', '', 'procedure WordShown;', 'begin', 'end;',
        '', 'end.',
      ].join('\n'),
      'IncAmp.pas': [
        'unit IncAmp;', '', 'interface', '', 'procedure &Item;', '', 'implementation', '', 'procedure Item;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'IncImpl.pas': [
        'unit IncImpl;', '', 'interface', '', 'procedure ImplPub;', '{$I himpl.inc}', 'procedure ImplAfter;', '', 'end.',
      ].join('\n'),
      'IndentU.pas': [
        'unit IndentU;', '', 'interface', '', 'procedure IndentedPub;', 'procedure TopPub;', '', 'implementation', '',
        '  procedure IndentedPub;', 'begin', 'end;', '', 'procedure TopPub;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'UsesA.pas': [
        'unit UsesA;', '', 'interface', '', 'procedure DupRoutine;', '', 'implementation', '', 'procedure DupRoutine;', 'begin', 'end;', '',
        'end.',
      ].join('\n'),
      'UsesB.pas': [
        'unit UsesB;', '', 'interface', '', 'procedure DupRoutine;', '', 'implementation', '', 'procedure DupRoutine;', 'begin', 'end;', '',
        'end.',
      ].join('\n'),
      'UsesHost.pas': [
        'unit UsesHost;', '', 'interface', '', 'uses UsesA;', '', 'procedure HostCall;', '', 'implementation', '', 'uses UsesB;', '',
        'procedure HostCall;', 'begin', '  DupRoutine;', 'end;', '', 'end.',
      ].join('\n'),
      'WithA.pas': [
        'unit WithA;', '', 'interface', '', 'type', '  TWithObj = class', '    procedure Bar;', '    procedure Baz;',
        '    procedure Qux(A: Integer);', '    function Rng: TWithObj;', '    function Ready: Boolean;', '  end;', '',
        '  TWithOther = class', '    procedure Baz;', '  end;', '', '  TWithOther2 = class', '    procedure Qux;', '  end;', '',
        '  TWithHolder = class', '    Other: TWithOther2;', '    Inner: TWithOther;', '    procedure Bar;', '  end;', '', 'var',
        '  Obj: TWithObj;', '  Holder: TWithHolder;', '  Other: TWithOther;', '  K: Integer;', '  Flag: Boolean;', '', 'implementation', '',
        'procedure TWithObj.Bar;', 'begin', 'end;', '', 'procedure TWithObj.Baz;', 'begin', 'end;', '',
        'procedure TWithObj.Qux(A: Integer);', 'begin', 'end;', '', 'function TWithObj.Rng: TWithObj;', 'begin', '  Result := Self;',
        'end;', '', 'function TWithObj.Ready: Boolean;', 'begin', '  Result := True;', 'end;', '', 'procedure TWithOther.Baz;', 'begin',
        'end;', '', 'procedure TWithOther2.Qux;', 'begin', 'end;', '', 'procedure TWithHolder.Bar;', 'begin', 'end;', '',
        'procedure StrayParen;', 'begin', '  with Obj do', '  begin', '    Bar();', '    K := 1);', '    Bar();', '  end;', 'end;', '',
        'procedure SemiInParens;', 'begin', '  with Obj do Qux(1; Baz());', 'end;', '', 'procedure DotEnd;', 'begin', '  with Obj do',
        '  begin', '    Rng.End;', '    Baz();', '  end;', 'end;', '', 'procedure AmpEnd;', 'begin', '  with Obj do', '  begin',
        '    &End;', '    Baz();', '  end;', 'end;', '', 'procedure AsmWith;', 'asm', '  with Obj do Baz();', 'end;', '',
        'procedure CaseWith;', 'begin', '  with Obj do', '    case K of', '      1: Bar();', '      2: Baz();', '    end;', 'end;', '',
        'procedure RepeatWith;', 'begin', '  with Obj do', '    repeat', '      Bar();', '      Baz();', '    until Ready();', 'end;', '',
        'procedure UntilWith;', 'begin', '  with Obj do', '  begin', '    Bar();', '    until Ready();', '    Baz();', '  end;', 'end;', '',
        'procedure EndWith;', 'begin', '  if Flag then begin with Obj do Baz() end Bar();', 'end;', '', 'procedure ParenIf;', 'begin',
        '  if Flag then with Obj do Qux(if K > 0 then 1 else 2) else Baz();', 'end;', '', 'procedure ParenElse;', 'begin',
        '  with Obj do Qux(if K > 0 then 1 else Baz());', 'end;', '', 'procedure DoubleParen;', 'begin', '  with ((Obj)) do Baz();', 'end;',
        '', 'procedure OuterInner;', 'begin', '  with Inner, Obj as TWithHolder do Baz();', 'end;', '', 'end.',
      ].join('\n'),
      'WithLeft.pas': [
        'unit WithLeft;', '', 'interface', '', 'uses WithA;', '', 'implementation', '', 'procedure LeftAsm;', 'asm', '  nop', '',
        'procedure AfterAsm;', 'begin', '  with Obj do', '    Ready();', 'end;', '', 'end.',
      ].join('\n'),
      'WithLong.pas': [
        'unit WithLong;', '', 'interface', '', 'uses WithA;', '', 'implementation', '', 'procedure LongSubj;', 'begin',
        '  with Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj, Obj do',
        '    Baz();', 'end;', '', 'end.',
      ].join('\n'),
      'hdeep1.inc': [
        '{$I hdeep2.inc}',
      ].join('\n'),
      'hdeep2.inc': [
        '{$I hdeep3.inc}',
      ].join('\n'),
      'hdeep3.inc': [
        'procedure DeepShown;',
      ].join('\n'),
      'himpl.inc': [
        'implementation', '', 'procedure ImplPub;', 'begin', 'end;', '', 'procedure ImplHidden;', 'begin', 'end;', '',
        'procedure ImplAfter;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'hnodot.inc': [
        'procedure NoDotShown;',
      ].join('\n'),
      'hwordinc.inc': [
        'procedure WordShown;',
      ].join('\n'),
    },
  },
  {
    name: 'value types of receivers: local and inline variables, with subjects, indexed and default properties, aliases, routine-typed fields',
    files: {
      'BagDefault.pas': [
        'unit BagDefault;', '', 'interface', '', 'uses BagTypes;', '', 'type', '  TBagIndexed = class', '    FVals: TBagList;',
        '    property Items[I: Integer]: TBagItem read GetAt;', '    default;', '    function GetAt(I: Integer): TBagItem;', '  end;', '',
        '  TBagIndexed2 = class(TBagIndexed)', '    property Items[I: Integer]: TBagOther read GetOther;', '    default;', '  end;', '',
        '  TBagPlain = class', '    FVal: TBagItem;', '  end;', '', 'implementation', '',
        'function TBagIndexed.GetAt(I: Integer): TBagItem;', 'begin', '  Result := nil;', 'end;', '', 'end.',
      ].join('\n'),
      'BagFirst.pas': [
        'unit BagFirst;', '', 'interface', '', 'uses BagTypes;', '', 'var', '  Shared: TBagItem;', '', 'implementation', '', 'end.',
      ].join('\n'),
      'BagHidden.pas': [
        'unit BagHidden;', '', 'interface', '', 'uses BagTypes;', '', 'type', '  bagplain = class', '    Fld: TBag;', '  end;', '',
        '  TBagHidden = class(TStringList)', '    procedure Wipe;', '  end;', '', 'implementation', '', 'procedure TBagHidden.Wipe;',
        'begin', 'end;', '', 'end.',
      ].join('\n'),
      'BagImpl.pas': [
        'unit BagImpl;', '', 'interface', '', 'uses BagTypes;', '', 'implementation', '', 'function ImplMake: TBagItem;', 'begin',
        '  Result := nil;', 'end;', '', 'procedure UseImpl;', 'begin', '  ImplMake.Make.Poke();', '  ImplMake.Poke();', 'end;', '', 'end.',
      ].join('\n'),
      'BagOutside.pas': [
        'unit BagOutside;', '', 'interface', '', 'uses BagTypes;', '', 'type', '  TBagOutside = class(TStringList)', '    procedure Wipe;',
        '  end;', '', 'implementation', '', 'procedure TBagOutside.Wipe;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'BagSecond.pas': [
        'unit BagSecond;', '', 'interface', '', 'uses BagTypes;', '', 'var', '  Shared: TBag;', '', 'implementation', '', 'end.',
      ].join('\n'),
      'BagTypes.pas': [
        'unit BagTypes;', '', 'interface', '', 'type', '  TBagItem = class', '    procedure Go;', '    function Make: TBagItem;',
        '    function Name: string;', '    function Spare: TBagItem;', '  end;', '', '  TBagOther = class', '    procedure Stop;', '  end;',
        '', '  TBagList = array of TBagItem;', '  TBagAlias1 = TBagItem;', '  TBagAlias2 = TBagAlias1;', '  TBagAlias3 = TBagAlias2;',
        '  TArrAlias1 = TBagList;', '  TArrAlias2 = TArrAlias1;', '  TArrAlias3 = TArrAlias2;', '  TBagCount = Integer;', '  TBagWork =',
        '    // the callback\'s type, written on the third line', '    procedure(Sender: TObject) of object;',
        '  TBagOld = {old} procedure of object;', '', '  TBag = class', '    FItems: TBagList;', '    FItem: TBagItem;',
        '    FDeep: TBagAlias3;', '    FDeepArr: TArrAlias3;', '    FDotted: BagTypes.TBagItem;', '    FOther: TBagOther;',
        '    FHook: {event} TNotifyEvent;', '    FProc: System.SysUtils.TProc;', '    FCount: TBagCount;', '    FName: string;',
        '    FWhen: TDateTime;', '    FData: Pointer;', '    FOnName: string;', '    FOnCount: TBagCount;', '    FOnWhen: TDateTime;',
        '    FOnData: Pointer;', '    FWork: TBagWork;', '    FOld: TBagOld;', '    procedure Run;', '    function GetItem: TBagItem;',
        '    function GetList: TBagList;', '    function Hold: TBag;', '    function GetCount: Integer;', '    function GetName: string;',
        '    function GetNow: TDateTime;', '    function GetData: Pointer;', '    procedure OnHook;', '  end;', '',
        '  TBagHelper = class helper for TBag', '    procedure Wipe;', '  end;', '', '  TBagItemHelper = class helper for TBagItem',
        '    procedure Poke;', '  end;', '', '  TBagOtherHelper = class helper for TBagOther', '    procedure Poke;', '  end;', '',
        'implementation', '', 'procedure TBagItem.Go;', 'begin', 'end;', '', 'function TBagItem.Make: TBagItem;', 'begin',
        '  Result := Self;', 'end;', '', 'function TBagItem.Name: string;', 'begin', '  Result := \'\';', 'end;', '', 'function',
        '  TBagItem.Spare: TBagItem;', 'begin', '  Result := Self;', 'end;', '', 'procedure TBagOther.Stop;', 'begin', 'end;', '',
        'procedure TBag.Run;', 'begin', '  FHook(Self);', '  FProc(1);', '  FWork(Self);', '  FOld(Self);', '  FDotted.Make.Poke();',
        '  FItem.Make.Poke();', '  FCount := GetCount;', '  FName := GetName;', '  FWhen := GetNow;', '  FData := GetData;',
        '  FOnName := GetName;', '  FOnCount := GetCount;', '  FOnWhen := GetNow;', '  FOnData := GetData;', '  FItem.Spare;',
        '  FName := FItem.Spare;', 'end;', '', 'function TBag.GetItem: TBagItem;', 'begin', '  Result := FItem;', 'end;', '',
        'function TBag.GetList: TBagList;', 'begin', '  Result := FItems;', 'end;', '', 'function TBag.Hold: TBag;', 'begin',
        '  Result := Self;', 'end;', '', 'function TBag.GetCount: Integer;', 'begin', '  Result := 0;', 'end;', '',
        'function TBag.GetName: string;', 'begin', '  Result := \'\';', 'end;', '', 'function TBag.GetNow: TDateTime;', 'begin',
        '  Result := 0;', 'end;', '', 'function TBag.GetData: Pointer;', 'begin', '  Result := nil;', 'end;', '', 'procedure TBag.OnHook;',
        'begin', 'end;', '', 'procedure TBagHelper.Wipe;', 'begin', 'end;', '', 'procedure TBagItemHelper.Poke;', 'begin', 'end;', '',
        'procedure TBagOtherHelper.Poke;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'BagUse.pas': [
        'unit BagUse;', '', 'interface', '', 'uses BagTypes, BagFirst, BagSecond, BagOutside, BagDefault;', '', 'type',
        '  TBagUser = class', '    Obj: TBagItem;', '    procedure Consume;', '  end;', '', 'var', '  Obj: TBag;', '',
        'function GetBag: TBag;', 'function ListBags: TBagList;', 'procedure HeadWithCall;', 'procedure NestedWithCall;', 'procedure WipeShared;',
        'procedure PlainFieldCall;', 'procedure ClassFieldWipe;', 'procedure OutsideResult;', 'procedure IndexedChain;', 'procedure CastSubject;',
        'procedure AliasSubject;', 'procedure NoParenSubject;', 'procedure ArraySubject;', 'procedure ChainOfAliases;', 'procedure DefaultIndexer;',
        'procedure IndexedChild;', 'procedure NoDefaultIndex;', 'procedure InlineVarSubject;', 'procedure ShadowedLocal;', 'procedure CommentedType;', '',
        'implementation', '', 'function GetBag: TBag;', 'begin', '  Result := nil;', 'end;', '', 'function ListBags: TBagList;', 'begin',
        '  with Result[0] do Poke();', '  Result := nil;', 'end;', '', 'procedure TBagUser.Consume;', 'begin', '  Obj.Wipe();', 'end;', '',
        'procedure HeadWithCall;', 'var', '  GetBag: TBagItem;', 'begin', '  with GetBag() do Wipe();', 'end;', '', 'procedure NestedWithCall;',
        '  function Inner: TBag;', '  begin', '    Result := nil;', '  end;', 'begin', '  with Inner() do Wipe();', 'end;', '',
        'procedure WipeShared;', 'begin', '  Shared.Wipe();', 'end;', '', 'procedure PlainFieldCall;', 'begin',
        '  with bagplain.Fld do Wipe();', 'end;', '', 'procedure ClassFieldWipe;', 'var', '  X: TBagItem;', 'begin',
        '  with TBagHidden(X).Create do Wipe();', 'end;', '', 'function SevenLineHeader(', '  A: Integer;', '  B: Integer;', '  C: Integer;',
        '  D: Integer;', '  E: Integer): TBagItem;', 'begin', '  with Result do Poke();', 'end;', '', 'function ResultTypeLast(A: Integer;',
        '  B: Integer): TBagItem;', 'begin', '  with Result do Poke();', 'end;', '', 'procedure OutsideResult;', 'begin',
        '  TBagOutside.Create.Wipe();', 'end;', '', 'procedure IndexedChain;', 'var', '  H: TBag;', 'begin', '  with H.FItems[0] do Poke();',
        'end;', '', 'procedure CastSubject;', 'var', '  X: TBagItem;', 'begin', '  with TBagItem(X).Create do Poke();', 'end;', '',
        'procedure AliasSubject;', 'begin', '  with TBagAlias1.Create do Poke();', 'end;', '', 'procedure NoParenSubject;', 'var', '  X: TBag;',
        'begin', '  with X.GetItem do Poke();', 'end;', '', 'procedure ArraySubject;', 'var', '  H: TBag;', 'begin',
        '  with H.FDeepArr[0] do Poke();', 'end;', '', 'procedure ChainOfAliases;', 'var', '  X: TBagAlias3;', 'begin', '  with X do Poke();',
        'end;', '', 'procedure DefaultIndexer;', 'var', '  Idx: TBagIndexed;', 'begin', '  with Idx[0] do Poke();', 'end;', '',
        'procedure IndexedChild;', 'var', '  Idx: TBagIndexed2;', 'begin', '  with Idx[0] do Poke();', 'end;', '', 'procedure NoDefaultIndex;',
        'var', '  Plain: TBagPlain;', 'begin', '  with Plain[0] do Poke();', 'end;', '', 'procedure InlineVarSubject;', 'begin',
        '  var L := TBagItem.Create;', '  with L do Poke();', 'end;', '', 'procedure ShadowedLocal;', 'begin', '  begin',
        '    var L := TBagItem.Create;', '    L.Go();', '  end;', '  begin', '    var L := TBagOther.Create;', '    with L do Poke();',
        '  end;', 'end;', '', 'procedure CommentedType;', 'var', '  L: {old} TBagItem;', 'begin', '  with L do Poke();', 'end;', '', 'end.',
      ].join('\n'),
    },
  },
  {
    name: 'classes and their ancestors: hierarchy roots, helpers and their chains, self calls, nested and duplicate classes, aliases and with subjects',
    files: {
      'ChainAliasUse.pas': [
        'unit ChainAliasUse;', '', 'interface', '', 'uses', '  ChainPickAlias, ChainPickZ;', '', 'procedure UseAlias;', '',
        'implementation', '', 'procedure UseAlias;', 'var', '  A: TChainPickAlias;', 'begin', '  with A do FromX();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainCountBase.pas': [
        'unit ChainCountBase;', '', 'interface', '', 'type', '  TCountBase = class', '    procedure Base;', '  end;', '',
        '  TCountHelper = class helper for TCountBase', '    function Count: Integer;', '  end;', '', '  TCountChild = class(TCountBase)',
        '    FCount: Integer;', '    property Count: Integer read FCount;', '  end;', '', 'implementation', '',
        'procedure TCountBase.Base;', 'begin', 'end;', '', 'function TCountHelper.Count: Integer;', 'begin', '  Result := 0;', 'end;', '',
        'end.',
      ].join('\n'),
      'ChainCountUse.pas': [
        'unit ChainCountUse;', '', 'interface', '', 'uses', '  ChainCountBase;', '', 'procedure UseCount;', '', 'implementation', '',
        'procedure UseCount;', 'var', '  C: TCountChild;', 'begin', '  C.Count();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainDepth.pas': [
        'unit ChainDepth;', '', 'interface', '', 'type', '  TDepthBase = class', '    procedure DeepOnly;', '  end;', '',
        '  TDepthOne = class(TDepthBase)', '  end;', '', '  TDepthTwo = class(TDepthOne)', '  end;', '', '  TDepthThree = class(TDepthTwo)',
        '  end;', '', '  TDepthFour = class(TDepthThree)', '  end;', '', '  TDepthFive = class(TDepthFour)', '  end;', '',
        '  TDepthSix = class(TDepthFive)', '  end;', '', '  TDepthSeven = class(TDepthSix)', '  end;', '', 'implementation', '',
        'procedure TDepthBase.DeepOnly;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainDottedUse.pas': [
        'unit ChainDottedUse;', '', 'interface', '', 'uses', '  ChainQualDecl;', '', 'procedure UseDotted;', '', 'implementation', '',
        'procedure UseDotted;', 'var', '  Q: ChainQualDecl.TChainQualified;', 'begin', '  with Q do Ping();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainDup.pas': [
        'unit ChainDup;', '', 'interface', '', 'type', '  TDupFirstBase = class', '    procedure OnlyFirst;', '  end;', '',
        '  TDupSecondBase = class', '    procedure OnlySecond;', '  end;', '', '  TDupClass = class(TDupFirstBase)', '    procedure Keep;',
        '  end;', '', '  TDupClass = class(TDupSecondBase)', '    procedure Keep;', '  end;', '', 'implementation', '', 'end.',
      ].join('\n'),
      'ChainDupUse.pas': [
        'unit ChainDupUse;', '', 'interface', '', 'uses', '  ChainDup;', '', 'procedure UseDup;', '', 'implementation', '',
        'procedure UseDup;', 'var', '  D: TDupClass;', 'begin', '  with D do OnlyFirst();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainFar.pas': [
        'unit ChainFar;', '', 'interface', '', 'uses', '  ChainSub;', '', 'type', '  TChainFar = class', '    Deep: TChainSub;',
        '    procedure Far;', '  end;', '', 'implementation', '', 'procedure TChainFar.Far;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainFarHelper.pas': [
        'unit ChainFarHelper;', '', 'interface', '', 'uses', '  ChainFar;', '', 'type', '  TChainFarHelper = class helper for TChainFar',
        '    procedure Foo;', '  end;', '', 'implementation', '', 'procedure TChainFarHelper.Foo;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainHelperBase.pas': [
        'unit ChainHelperBase;', '', 'interface', '', 'type', '  TChainHelped = class', '    procedure Base;', '  end;', '',
        'implementation', '', 'procedure TChainHelped.Base;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainHelperOne.pas': [
        'unit ChainHelperOne;', '', 'interface', '', 'uses', '  ChainHelperBase;', '', 'type',
        '  TOneHelper = class helper for TChainHelped', '    function Pick: Integer;', '  end;', '', 'implementation', '',
        'function TOneHelper.Pick: Integer;', 'begin', '  Result := 1;', 'end;', '', 'end.',
      ].join('\n'),
      'ChainHelperTwo.pas': [
        'unit ChainHelperTwo;', '', 'interface', '', 'uses', '  ChainHelperBase;', '', 'type',
        '  TTwoHelper = class helper for TChainHelped', '    function Pick: Integer;', '  end;', '', 'implementation', '',
        'function TTwoHelper.Pick: Integer;', 'begin', '  Result := 2;', 'end;', '', 'end.',
      ].join('\n'),
      'ChainHelperUse.pas': [
        'unit ChainHelperUse;', '', 'interface', '', 'uses', '  ChainRoots, ChainTarget, ChainParentHelper, ChainLeafHelper;', '',
        'procedure UseRootFetch;', 'procedure UseLeafWith;', '', 'implementation', '', 'procedure UseRootFetch;', 'var',
        '  T: TRootTarget;', 'begin', '  T.Fetch();', 'end;', '', 'procedure UseLeafWith;', 'var', '  Holder: TRootOuterHolder;',
        '  Leaf: TRootLeafHelper;', 'begin', '  with Holder, Leaf do OuterOnly();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainHidden.pas': [
        'unit ChainHidden;', '', 'interface', '', 'type', '  TRootHidden = class', '    procedure Veiled;', '  end;', '', 'implementation',
        '', 'procedure TRootHidden.Veiled;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainInnerCover.pas': [
        'unit ChainInnerCover;', '', 'interface', '', 'type', '  TChainInner = class', '    procedure Zed;', '  end;', '', 'implementation',
        '', 'procedure TChainInner.Zed;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainIntfs.pas': [
        'unit ChainIntfs;', '', 'interface', '', 'type', '  IChainExtra = interface', '    procedure Extra;', '  end;', '',
        '  TChainBaseImpl = class', '    procedure BaseWork;', '  end;', '', '  TChainImpl = class(TChainBaseImpl, IChainExtra)',
        '    procedure OwnWork;', '  end;', '', 'implementation', '', 'procedure TChainBaseImpl.BaseWork;', 'begin', 'end;', '',
        'procedure TChainImpl.OwnWork;', 'begin', '  Extra();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainLeadHelper.pas': [
        'unit ChainLeadHelper;', '', 'interface', '', 'uses', '  ChainLeads;', '', 'type', '  TLeadOneHelper = class helper for TLeadOne',
        '    procedure Shine;', '  end;', '', 'implementation', '', 'procedure TLeadOneHelper.Shine;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainLeads.pas': [
        'unit ChainLeads;', '', 'interface', '', 'type', '  TLeadOne = class', '    procedure Shine;', '  end;', '', '  TLeadTwo = class',
        '    procedure Shine;', '  end;', '', 'implementation', '', 'procedure TLeadOne.Shine;', 'begin', 'end;', '',
        'procedure TLeadTwo.Shine;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainLeafHelper.pas': [
        'unit ChainLeafHelper;', '', 'interface', '', 'uses', '  ChainTarget;', '', 'type',
        '  TRootLeafHelper = class helper(TRootParentHelper) for TRootTarget', '    function Leafy: Integer;', '  end;', '',
        'implementation', '', 'function TRootLeafHelper.Leafy: Integer;', 'begin', '  Result := 1;', 'end;', '', 'end.',
      ].join('\n'),
      'ChainLonely.pas': [
        'unit ChainLonely;', '', 'interface', '', 'type', '  TChainLonely = class', '    procedure Solo;', '  end;', '', 'implementation',
        '', 'procedure TChainLonely.Solo;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainLonelyUse.pas': [
        'unit ChainLonelyUse;', '', 'interface', '', 'procedure UseLonely;', '', 'implementation', '', 'procedure UseLonely;', 'var',
        '  L: TChainLonely;', 'begin', '  L.Solo();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainNest.pas': [
        'unit ChainNest;', '', 'interface', '', 'type', '  TNestHost = class', '    procedure Other;', '  type', '    TNestInside = class',
        '      procedure Run;', '      procedure Inner;', '    end;', '  end;', '', 'implementation', '', 'procedure TNestHost.Other;',
        'begin', 'end;', '', '  procedure TNestHost.TNestInside.Run;', '  begin', '    Inner();', '  end;', '',
        'procedure TNestHost.TNestInside.Inner;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainNestOuter.pas': [
        'unit ChainNestOuter;', '', 'interface', '', 'type', '  TChainOuter = class', '    procedure Other;', '  type',
        '    TChainInner = class', '      procedure Ping;', '      procedure Pong;', '    end;', '  end;', '', 'implementation', '',
        'procedure TChainOuter.Other;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainNestUse.pas': [
        'unit ChainNestUse;', '', 'interface', '', 'uses', '  ChainNestOuter, ChainInnerCover;', '', 'implementation', '',
        'procedure TChainOuter.TChainInner.Ping;', 'begin', '  Pong();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainOrderBase.pas': [
        'unit ChainOrderBase;', '', 'interface', '', 'type', '  TOrderClass = class', '    procedure Base;', '  end;', '', 'implementation',
        '', 'procedure TOrderClass.Base;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainOrderHelpers.pas': [
        'unit ChainOrderHelpers;', '', 'interface', '', 'uses', '  ChainOrderBase;', '', 'type',
        '  TOrderEarlyHelper = class helper for TOrderClass', '    function Rank: Integer;', '  end;', '',
        '  TOrderLateHelper = class helper for TOrderClass', '    function Rank: Integer;', '  end;', '', 'implementation', '',
        'function TOrderEarlyHelper.Rank: Integer;', 'begin', '  Result := 1;', 'end;', '', 'function TOrderLateHelper.Rank: Integer;',
        'begin', '  Result := 2;', 'end;', '', 'end.',
      ].join('\n'),
      'ChainOrderUse.pas': [
        'unit ChainOrderUse;', '', 'interface', '', 'uses', '  ChainOrderBase, ChainOrderHelpers;', '', 'procedure UseRank;', '',
        'implementation', '', 'procedure UseRank;', 'var', '  O: TOrderClass;', 'begin', '  O.Rank();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainOrphanHelper.pas': [
        'unit ChainOrphanHelper;', '', 'interface', '', 'type', '  TOrphanHelper = class helper for TOrphanTarget',
        '    function Orphan: Integer;', '  end;', '', 'implementation', '', 'function TOrphanHelper.Orphan: Integer;', 'begin',
        '  Result := 0;', 'end;', '', 'end.',
      ].join('\n'),
      'ChainOrphanTarget.pas': [
        'unit ChainOrphanTarget;', '', 'interface', '', 'type', '  TOrphanTarget = class', '    procedure Plain;', '  end;', '',
        'implementation', '', 'procedure TOrphanTarget.Plain;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainOrphanUse.pas': [
        'unit ChainOrphanUse;', '', 'interface', '', 'uses', '  ChainOrphanHelper, ChainOrphanTarget;', '', 'procedure UseOrphan;', '',
        'implementation', '', 'procedure UseOrphan;', 'var', '  X: TOrphanTarget;', 'begin', '  X.Orphan();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainOwner.pas': [
        'unit ChainOwner;', '', 'interface', '', 'uses', '  ChainFar;', '', 'type', '  TChainOwner = class', '    Child: TChainFar;',
        '  end;', '', 'implementation', '', 'end.',
      ].join('\n'),
      'ChainOwnerUse.pas': [
        'unit ChainOwnerUse;', '', 'interface', '', 'uses', '  ChainOwner, ChainFarHelper, ChainSubHelper;', '', 'procedure UseOwnerChild;',
        '', 'implementation', '', 'procedure UseOwnerChild;', 'var', '  Own: TChainOwner;', 'begin', '  with Own do Child.Deep.Foo();',
        'end;', '', 'end.',
      ].join('\n'),
      'ChainParentHelper.pas': [
        'unit ChainParentHelper;', '', 'interface', '', 'uses', '  ChainTarget;', '', 'type',
        '  TRootParentHelper = class helper for TRootTarget', '    function Fetch: Integer;', '  end;', '', 'implementation', '',
        'function TRootParentHelper.Fetch: Integer;', 'begin', '  Result := 0;', 'end;', '', 'end.',
      ].join('\n'),
      'ChainPartDecl.inc': [
        'type', '  TChainPart = class', '    procedure OnlyInc;', '  end;',
      ].join('\n'),
      'ChainPartUnit.pas': [
        'unit ChainPartUnit;', '', 'interface', '', 'type', '  TChainPart = class', '    procedure OnlyUnit;', '    procedure Run;',
        '  end;', '{$I ChainPartDecl.inc}', '', 'implementation', '', 'procedure TChainPart.OnlyUnit;', 'begin', 'end;', '',
        'procedure TChainPart.Run;', 'begin', '  OnlyUnit();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainPickAlias.pas': [
        'unit ChainPickAlias;', '', 'interface', '', 'uses', '  ChainPickX;', '', 'type', '  TChainPickAlias = TChainPick;', '',
        'implementation', '', 'end.',
      ].join('\n'),
      'ChainPickUse.pas': [
        'unit ChainPickUse;', '', 'interface', '', 'uses', '  ChainHelperBase, ChainHelperOne, ChainHelperTwo;', '', 'procedure UsePick;',
        '', 'implementation', '', 'procedure UsePick;', 'var', '  P: TChainHelped;', 'begin', '  P.Pick();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainPickX.pas': [
        'unit ChainPickX;', '', 'interface', '', 'type', '  TChainPick = class', '    procedure FromX;', '  end;', '', 'implementation', '',
        'procedure TChainPick.FromX;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainPickZ.pas': [
        'unit ChainPickZ;', '', 'interface', '', 'type', '  TChainPick = class', '    procedure FromZ;', '  end;', '', 'implementation', '',
        'procedure TChainPick.FromZ;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainQnBase.pas': [
        'unit ChainQnBase;', '', 'interface', '', 'type', '  TChainQnBase = class', '    procedure FromBase;', '  end;', '',
        'implementation', '', 'procedure TChainQnBase.FromBase;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainQualDecl.pas': [
        'unit ChainQualDecl;', '', 'interface', '', 'type', '  TChainQualified = class', '    procedure Ping;', '  end;', '',
        'implementation', '', 'procedure TChainQualified.Ping;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainQualInner.pas': [
        'unit ChainQualInner;', '', 'interface', '', 'type', '  TQualInner = class', '    procedure Pong;', '  end;', '', 'implementation',
        '', 'procedure TQualInner.Pong;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainQualOuter.pas': [
        'unit ChainQualOuter;', '', 'interface', '', 'type', '  TQualOuter = class', '    procedure Other;', '  end;', '', 'implementation',
        '', 'procedure TQualOuter.Other;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainQualUse.pas': [
        'unit ChainQualUse;', '', 'interface', '', 'uses', '  ChainQualInner, ChainQualOuter;', '', 'implementation', '',
        'procedure TQualOuter.TQualInner.Ping;', 'begin', '  Pong();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainRoots.pas': [
        'unit ChainRoots;', '', 'interface', '', 'type', '  TRootPlain = class(TObject)', '    FTag: Integer;', '  end;', '',
        '  TRootIntf = class(TInterfacedObject)', '    FKind: Integer;', '  end;', '', '  IRootInterface = interface(IInterface)',
        '    procedure Ping;', '  end;', '', '  IRootUnknown = interface(IUnknown)', '    procedure Pong;', '  end;', '',
        '  IRootDispatch = interface(IDispatch)', '    procedure Pang;', '  end;', '',
        '  TRootForeignFirst = class(IRootForeign, IRootInterface)', '    procedure Ring;', '  end;', '',
        '  TRootNeedsVisible = class(TRootHidden)', '    procedure Nudge;', '  end;', '', '  IRootSplit = interface',
        '    (IRootSplitForeign)', '    procedure Hush;', '  end;', '', '  TRootOuterHolder = class', '    procedure OuterOnly;', '  end;',
        '', 'implementation', '', 'procedure TRootOuterHolder.OuterOnly;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainSameA.pas': [
        'unit ChainSameA;', '', 'interface', '', 'type', '  TSameName = class', '    procedure Keep;', '    procedure Bar;', '  end;', '',
        'implementation', '', '  procedure TSameName.Keep;', '  begin', '  Bar();', '  end;', '', 'procedure TSameName.Bar;', 'begin',
        'end;', '', 'end.',
      ].join('\n'),
      'ChainSameB.pas': [
        'unit ChainSameB;', '', 'interface', '', 'type', '  TSameName = class', '    procedure Other;', '    procedure Another;',
        '    procedure Third;', '    procedure Fourth;', '    procedure Fifth;', '    procedure Sixth;', '  end;', '', 'implementation', '',
        'procedure TSameName.Other;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainSelf.pas': [
        'unit ChainSelf;', '', 'interface', '', 'type', '  TSelfClass = class', '    procedure Base;', '  end;', '',
        '  TSelfHelperOne = class helper for TSelfClass', '    procedure Alpha;', '  end;', '',
        '  TSelfHelperTwo = class helper for TSelfClass', '    procedure BetaOnly;', '  end;', '', 'implementation', '',
        'procedure TSelfHelperOne.Alpha;', 'begin', '  BetaOnly();', 'end;', '', 'procedure TSelfHelperTwo.BetaOnly;', 'begin', 'end;', '',
        'end.',
      ].join('\n'),
      'ChainShadow.pas': [
        'unit ChainShadow;', '', 'interface', '', 'procedure ChainShadowTask;', '', 'type', '  TChainHost = class', '    procedure Run;',
        '  type', '    ChainShadowTask = class', '    end;', '  end;', '', 'implementation', '', 'procedure ChainShadowTask;', 'begin',
        'end;', '', 'procedure TChainHost.Run;', 'begin', '  ChainShadowTask();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainStampBase.pas': [
        'unit ChainStampBase;', '', 'interface', '', 'type', '  TStampClass = class', '    procedure Mark;', '  end;', '', 'implementation',
        '', 'procedure TStampClass.Mark;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainStampHelpers.pas': [
        'unit ChainStampHelpers;', '', 'interface', '', 'uses', '  ChainStampBase;', '', 'type',
        '  TStampParentHelper = class helper for TStampClass', '    procedure Mark;', '  end;', '',
        '  TStampChildHelper = class helper(TStampParentHelper) for TStampClass', '  end;', '', 'implementation', '',
        'procedure TStampParentHelper.Mark;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainStampUse.pas': [
        'unit ChainStampUse;', '', 'interface', '', 'uses', '  ChainStampBase, ChainStampHelpers;', '', 'procedure UseStamp;', '',
        'implementation', '', 'procedure UseStamp;', 'var', '  H: TStampChildHelper;', 'begin', '  H.Mark();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainSub.pas': [
        'unit ChainSub;', '', 'interface', '', 'type', '  TChainSub = class', '    procedure Sub;', '  end;', '', 'implementation', '',
        'procedure TChainSub.Sub;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainSubHelper.pas': [
        'unit ChainSubHelper;', '', 'interface', '', 'uses', '  ChainSub;', '', 'type', '  TChainSubHelper = class helper for TChainSub',
        '    procedure Foo;', '  end;', '', 'implementation', '', 'procedure TChainSubHelper.Foo;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainSubjectUse.pas': [
        'unit ChainSubjectUse;', '', 'interface', '', 'uses', '  ChainWithSubjects, ChainLeadHelper, ChainLeads;', '',
        'procedure UseSubjects;', '', 'implementation', '', 'procedure UseSubjects;', 'var', '  SA: TSubjA;', '  SB: TSubjB;', 'begin',
        '  with SA, SB do Lead.Shine();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainTarget.pas': [
        'unit ChainTarget;', '', 'interface', '', 'type', '  TRootTarget = class', '    procedure Own;', '  end;', '', 'implementation', '',
        'procedure TRootTarget.Own;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainTwinOne.pas': [
        'unit ChainTwinOne;', '', 'interface', '', 'type', '  TChainTwin = class', '    procedure OnlyOne;', '  end;', '', 'implementation',
        '', 'procedure TChainTwin.OnlyOne;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainTwinTwo.pas': [
        'unit ChainTwinTwo;', '', 'interface', '', 'type', '  TChainTwin = class', '    procedure OnlyTwo;', '  end;', '', 'implementation',
        '', 'procedure TChainTwin.OnlyTwo;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'ChainTwinUse.pas': [
        'unit ChainTwinUse;', '', 'interface', '', 'uses', '  ChainTwinOne, ChainTwinTwo;', '', 'procedure UseTwins;', '', 'implementation',
        '', 'procedure UseTwins;', 'var', '  T: TChainTwin;', 'begin', '  with T do OnlyOne();', '  with T do OnlyTwo();', 'end;', '',
        'end.',
      ].join('\n'),
      'ChainUse.pas': [
        'unit ChainUse;', '', 'interface', '', 'uses', '  ChainRoots, ChainIntfs, ChainDepth;', '', 'procedure UseObjRoot;',
        'procedure UseIntfClassRoot;', 'procedure UseInterfaceRoot;', 'procedure UseUnknownRoot;', 'procedure UseDispatchRoot;',
        'procedure UseForeignRoot;', 'procedure UseNeedsVisibleRoot;', 'procedure UseSplitRoot;', 'procedure UseImplExtra;',
        'procedure UseDeepChain;', '', 'implementation', '', 'procedure UseObjRoot;', 'var', '  Holder: TRootOuterHolder;',
        '  O: TRootPlain;', 'begin', '  with Holder, O do OuterOnly();', 'end;', '', 'procedure UseIntfClassRoot;', 'var',
        '  Holder: TRootOuterHolder;', '  T: TRootIntf;', 'begin', '  with Holder, T do OuterOnly();', 'end;', '',
        'procedure UseInterfaceRoot;', 'var', '  Holder: TRootOuterHolder;', '  I: IRootInterface;', 'begin',
        '  with Holder, I do OuterOnly();', 'end;', '', 'procedure UseUnknownRoot;', 'var', '  Holder: TRootOuterHolder;',
        '  U: IRootUnknown;', 'begin', '  with Holder, U do OuterOnly();', 'end;', '', 'procedure UseDispatchRoot;', 'var',
        '  Holder: TRootOuterHolder;', '  D: IRootDispatch;', 'begin', '  with Holder, D do OuterOnly();', 'end;', '',
        'procedure UseForeignRoot;', 'var', '  Holder: TRootOuterHolder;', '  F: TRootForeignFirst;', 'begin',
        '  with Holder, F do OuterOnly();', 'end;', '', 'procedure UseNeedsVisibleRoot;', 'var', '  Holder: TRootOuterHolder;',
        '  N: TRootNeedsVisible;', 'begin', '  with Holder, N do OuterOnly();', 'end;', '', 'procedure UseSplitRoot;', 'var',
        '  Holder: TRootOuterHolder;', '  S: IRootSplit;', 'begin', '  with Holder, S do OuterOnly();', 'end;', '',
        'procedure UseImplExtra;', 'var', '  I: TChainImpl;', 'begin', '  with I do Extra();', 'end;', '', 'procedure UseDeepChain;', 'var',
        '  D: TDepthSeven;', 'begin', '  with D do DeepOnly();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainWithSubjects.pas': [
        'unit ChainWithSubjects;', '', 'interface', '', 'uses', '  ChainLeads;', '', 'type', '  TSubjA = class', '    Lead: TLeadOne;',
        '  end;', '', '  TSubjB = class', '    Lead: TLeadTwo;', '  end;', '', 'implementation', '', 'end.',
      ].join('\n'),
      'TChainQn.pas': [
        'unit TChainQn;', '', 'interface', '', 'uses', '  ChainQnBase;', '', 'type', '  TChainQn = class(TChainQnBase)',
        '    procedure Run;', '  end;', '', 'implementation', '', 'procedure TChainQn.Run;', 'begin', '  FromBase();', 'end;', '', 'end.',
      ].join('\n'),
    },
  },
  {
    name: 'units and files: include files nested and in capitals, programs and their includes, headless units, uses clauses that name include files, routines seen across includes, overloads, enum members and variables of one name',
    files: {
      'Digit9Holder.pas': [
        'unit Digit9Holder;', '', 'interface', '', 'procedure Digit9Shown;', '', 'implementation', '', 'procedure Digit;', 'begin', 'end;',
        '', 'procedure Digit9Shown;', 'begin', '  Digit();', 'end;', '', 'end.',
      ].join('\n'),
      'Digit9User.pas': [
        'unit Digit9User;', '', 'interface', '', 'uses', '  Digit9Holder;', '', 'procedure UseDigit;', '', 'implementation', '',
        'procedure UseDigit;', 'begin', '  Digit();', 'end;', '', 'end.',
      ].join('\n'),
      'EnumRoutines.pas': [
        'unit EnumRoutines;', '', 'interface', '', 'procedure EnumRed;', '', 'implementation', '', 'procedure EnumRed;', 'begin', 'end;',
        '', 'end.',
      ].join('\n'),
      'EnumColors.pas': [
        'unit EnumColors;', '', 'interface', '', 'type', '  TEnumColor = (EnumRed, EnumBlue);', '', 'implementation', '', 'end.',
      ].join('\n'),
      'EnumUser.pas': [
        'unit EnumUser;', '', 'interface', '', 'uses', '  EnumRoutines, EnumColors;', '', 'procedure UseEnum;', '', 'implementation', '',
        'procedure UseEnum;', 'begin', '  EnumRed();', 'end;', '', 'end.',
      ].join('\n'),
      'OverloadPicks.pas': [
        'unit OverloadPicks;', '', 'interface', '', 'procedure PickOne(Value: Integer);', 'procedure PickOne;', '', 'implementation', '',
        'procedure PickOne(Value: Integer);', 'begin', 'end;', '', 'procedure PickOne;', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'OverloadUser.pas': [
        'unit OverloadUser;', '', 'interface', '', 'uses', '  OverloadPicks;', '', 'procedure UseOverload;', '', 'implementation', '',
        'procedure UseOverload;', 'begin', '  PickOne();', 'end;', '', 'end.',
      ].join('\n'),
      'SharedVarUnit.pas': [
        'unit SharedVarUnit;', '', 'interface', '', 'function SharedName: Integer;', '', 'var', '  SharedName: Integer;', '',
        'implementation', '', 'function SharedName: Integer;', 'begin', '  Result := 0;', 'end;', '', 'end.',
      ].join('\n'),
      'SharedVarUser.pas': [
        'unit SharedVarUser;', '', 'interface', '', 'uses', '  SharedVarUnit;', '', 'procedure UseShared;', '', 'implementation', '',
        'procedure UseShared;', 'var', '  Local: Integer;', 'begin', '  Local := SharedName;', 'end;', '', 'end.',
      ].join('\n'),
      'QualUnit.pas': [
        'unit QualUnit;', '', 'interface', '', 'procedure QualPublic;', 'procedure QualShadow(Value: Integer);', '', 'implementation', '',
        '{$I QualParts.inc}', '', 'procedure QualSecret;', 'begin', 'end;', '', 'procedure QualShadow(Value: Integer);', 'begin', 'end;',
        '', 'procedure QualPublic;', 'begin', '  QualSecret();', 'end;', '', 'end.',
      ].join('\n'),
      'QualParts.inc': [
        'procedure QualPart;', 'var', '  Value: Integer;', 'begin', '  Value := QualUnit.QualSecret;', 'end;', '', 'procedure QualShadow;',
        'begin', 'end;',
      ].join('\n'),
      'QualHelperUnit.pas': [
        'unit QualHelperUnit;', '', 'interface', '', 'procedure QualPart(Value: Integer);', '', 'implementation', '',
        'procedure QualPart(Value: Integer);', 'begin', 'end;', '', 'end.',
      ].join('\n'),
      'QualUser.pas': [
        'unit QualUser;', '', 'interface', '', 'uses', '  QualUnit, QualHelperUnit;', '', 'procedure UseQual;', '', 'implementation', '',
        'procedure UseQual;', 'begin', '  QualPart();', '  QualShadow();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainRootUnit.pas': [
        'unit ChainRootUnit;', '', 'interface', '', 'procedure ChainPublic;', '', 'implementation', '', '{$I ChainLevelA.inc}', '',
        'procedure ChainPublic;', 'begin', '  ChainDeep();', 'end;', '', 'end.',
      ].join('\n'),
      'ChainLevelA.inc': [
        '{$I ChainLevelB.inc}',
      ].join('\n'),
      'ChainLevelB.inc': [
        'procedure ChainDeep;', 'begin', 'end;', '', '{$I CHAINLEVELC.INC}',
      ].join('\n'),
      'CHAINLEVELC.INC': [
        'procedure ChainLeaf;', 'begin', '  ChainPublic();', 'end;',
      ].join('\n'),
      'CapUnit.pas': [
        'unit CapUnit;', '', 'interface', '', 'procedure CapRun;', '', 'implementation', '', '{$I IncludeFirst.inc}',
        '{$I IncludeSecond.inc}', '{$I IncludeThird.inc}', '{$I IncludeFourth.inc}', '{$I IncludeFifth.inc}', '{$I IncludeSixth.inc}',
        '{$I IncludeSeventh.inc}', '{$I IncludeEighth.inc}', '{$I IncludeNinth.inc}', '{$I IncludeTenth.inc}', '{$I IncludeEleventh.inc}',
        '{$I IncludeTwelfth.inc}', '{$I IncludeThirteenth.inc}', '{$I IncludeFourteenth.inc}', '{$I IncludeFifteenth.inc}',
        '{$I IncludeSixteenth.inc}', '{$I IncludeSeventeenth.inc}', '{$I IncludeEighteenth.inc}', '{$I IncludeNineteenth.inc}',
        '{$I IncludeTwentieth.inc}', '{$I IncludeTwentyFirst.inc}', '{$I IncludeTwentySecond.inc}', '{$I IncludeTwentyThird.inc}',
        '{$I IncludeTwentyFourth.inc}', '{$I IncludeTwentyFifth.inc}', '{$I IncludeTwentySixth.inc}', '{$I IncludeTwentySeventh.inc}',
        '{$I IncludeTwentyEighth.inc}', '{$I IncludeTwentyNinth.inc}', '{$I IncludeThirtieth.inc}', '', 'procedure CapRun;', 'begin',
        '  DeepHidden();', 'end;', '', 'end.',
      ].join('\n'),
      'IncludeFirst.inc': [
        '{$I IncludeDeepest.inc}',
      ].join('\n'),
      'IncludeDeepest.inc': [
        'procedure DeepHidden;', 'begin', 'end;',
      ].join('\n'),
      'IncludeSecond.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeThird.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeFourth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeFifth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeSixth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeSeventh.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeEighth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeNinth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTenth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeEleventh.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwelfth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeThirteenth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeFourteenth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeFifteenth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeSixteenth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeSeventeenth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeEighteenth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeNineteenth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwentieth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwentyFirst.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwentySecond.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwentyThird.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwentyFourth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwentyFifth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwentySixth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwentySeventh.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwentyEighth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeTwentyNinth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'IncludeThirtieth.inc': [
        '// no routines in this part',
      ].join('\n'),
      'ColumnUnit.pas': [
        'unit ColumnUnit;', '', 'interface', '', 'procedure ColumnUser;', '', 'implementation', '', '{$I ColumnParts.inc}', '',
        'procedure ColumnUser;', 'begin', '  ColumnDeep();', 'end;', '', 'end.',
      ].join('\n'),
      'ColumnParts.inc': [
        'function ColumnTop: Integer;', 'begin', '  Result := ColumnDeep();', 'end;', '', '  function ColumnDeep: Integer;', '  begin',
        '    Result := 1;', '  end;',
      ].join('\n'),
      'ColumnHeadless.pas': [
        'function HeadlessTop: Integer;', 'begin', '  Result := 0;', 'end;', '', ' function HeadlessMid: Integer;', ' begin',
        '   Result := 1;', ' end;',
      ].join('\n'),
      'HeadlessUser.pas': [
        'unit HeadlessUser;', '', 'interface', '', 'uses', '  ColumnHeadless;', '', 'procedure UseHeadless;', '', 'implementation', '',
        'procedure UseHeadless;', 'begin', '  HeadlessMid();', 'end;', '', 'end.',
      ].join('\n'),
      'ShoutHeadless.PAS': [
        'function ShoutRoutine: Integer;', 'begin', '  Result := 2;', 'end;',
      ].join('\n'),
      'ShoutUser.pas': [
        'unit ShoutUser;', '', 'interface', '', 'uses', '  ShoutHeadless;', '', 'procedure UseShout;', '', 'implementation', '',
        'procedure UseShout;', 'begin', '  ShoutRoutine();', 'end;', '', 'end.',
      ].join('\n'),
      'ProgramDpr.dpr': [
        'program ProgramDpr;', '', '{$I ProgramParts.inc}', '', 'begin', '  ProgramPart();', 'end.',
      ].join('\n'),
      'ProgramParts.inc': [
        'procedure ProgramPart;', 'begin', 'end;',
      ].join('\n'),
      'ProgramLpr.lpr': [
        'program ProgramLpr;', '', '{$I LazarusParts.inc}', '', 'begin', '  LazarusPart();', 'end.',
      ].join('\n'),
      'LazarusParts.inc': [
        'procedure LazarusPart;', 'begin', 'end;',
      ].join('\n'),
      'NoImplUnit.pas': [
        'unit NoImplUnit;', '', 'interface', '', 'type', '  NoImplThing = class', '    procedure NoImplRun;', '  end;', '',
        'procedure NoImplOpen;', '', '{$I NoImplParts.inc}', '', 'end.',
      ].join('\n'),
      'NoImplParts.inc': [
        'procedure NoImplThing.NoImplRun;', 'begin', 'end;',
      ].join('\n'),
      'NoImplUser.pas': [
        'unit NoImplUser;', '', 'interface', '', 'uses', '  NoImplUnit;', '', 'procedure UseNoImpl;', '', 'implementation', '',
        'procedure UseNoImpl;', 'var', '  Thing: NoImplThing;', 'begin', '  Thing.NoImplRun();', 'end;', '', 'end.',
      ].join('\n'),
      'UsesNamedA.pas': [
        'unit UsesNamedA;', '', 'interface', '', 'procedure UsesCallA;', '', 'implementation', '', 'procedure UsesCallA;', 'begin', 'end;',
        '', 'end.',
      ].join('\n'),
      'UsesNamedB.pas': [
        'unit UsesNamedB;', '', 'interface', '', 'procedure UsesCallB;', '', 'implementation', '', 'procedure UsesCallB;', 'begin', 'end;',
        '', 'end.',
      ].join('\n'),
      'UsesPickC.pas': [
        'unit UsesPickC;', '', 'interface', '', 'procedure UsesPick;', '', 'implementation', '', 'procedure UsesPick;', 'begin', 'end;', '',
        'end.',
      ].join('\n'),
      'UsesImportC.pas': [
        'unit UsesImportC;', '', 'interface', '', 'procedure UsesPick;', '', 'implementation', '', 'procedure UsesPick;', 'begin', 'end;',
        '', 'end.',
      ].join('\n'),
      'UsesFromInner.pas': [
        'unit UsesFromInner;', '', 'interface', '', 'procedure UsesInnerCall;', '', 'implementation', '', 'procedure UsesInnerCall;',
        'begin', 'end;', '', 'end.',
      ].join('\n'),
      'UsesListA.inc': [
        'UsesNamedA',
      ].join('\n'),
      'UsesListB.inc': [
        'UsesNamedB',
      ].join('\n'),
      'UsesListC.inc': [
        'UsesPickC',
      ].join('\n'),
      'UsesInner.inc': [
        'uses', '  UsesFromInner;',
      ].join('\n'),
      'UsesHolder.pas': [
        'unit UsesHolder;', '', 'interface', '', 'uses', '  {$INCLUDE UsesListA.inc}', '  {$I UsesListB}', '  {$I UsesListC.inc}',
        '  UsesImportC;', '', 'procedure UsesHolderRun;', '', 'implementation', '', '{$I UsesInner.inc}', '', 'procedure UsesHolderRun;',
        'begin', '  UsesCallA();', '  UsesCallB();', '  UsesPick();', '  UsesInnerCall();', 'end;', '', 'end.',
      ].join('\n'),
      'CbHolder.pas': [
        'unit CbHolder;', '', 'interface', '', 'type', '  TCbProc = procedure;', '', 'var', '  CallbackHook: TCbProc;', '',
        'implementation', '', 'end.',
      ].join('\n'),
      'CbUser.pas': [
        'unit CbUser;', '', 'interface', '', 'procedure UseHook;', '', 'implementation', '', 'procedure UseHook;', 'begin',
        '  CallbackHook();', 'end;', '', 'end.',
      ].join('\n'),
      'CallbackNamesake.cs': [
        'public class CallbackNamesake', '{', '    public void CallbackHook()', '    {', '    }', '}',
      ].join('\n'),
      'NoImplChain.pas': [
        'unit NoImplChain;', '', 'interface', '', 'procedure NoImplOpen;', '', '{$I NoImplStepA.inc}', '', 'end.',
      ].join('\n'),
      'NoImplStepA.inc': [
        '{$I NoImplStepB.inc}',
      ].join('\n'),
      'NoImplStepB.inc': [
        '{$I NoImplStepC.inc}',
      ].join('\n'),
      'NoImplStepC.inc': [
        '{$I NoImplStepD.inc}',
      ].join('\n'),
      'NoImplStepD.inc': [
        'procedure NoImplDeepest;', 'begin', 'end;',
      ].join('\n'),
      'NoImplChainUser.pas': [
        'unit NoImplChainUser;', '', 'interface', '', 'uses', '  NoImplChain;', '', 'procedure UseChain;', '', 'implementation', '',
        'procedure UseChain;', 'begin', '  NoImplDeepest();', 'end;', '', 'end.',
      ].join('\n'),
      'ImplFuncs.pas': [
        'unit ImplFuncs;', '', 'interface', '', 'procedure UseImplFuncs;', '', 'implementation', '', 'Function ImplCapital: Integer;',
        'begin', '  Result := 3;', 'end;', '', 'function\r', '  ImplSplit: Integer;', 'begin', '  Result := 4;', 'end;', '',
        'constructor\r', '  ImplBuild;', 'begin', 'end;', '', 'procedure UseImplFuncs;', 'var', '  Got: Integer;', 'begin',
        '  Got := ImplCapital;', '  Got := ImplSplit;', '  Got := ImplBuild;', 'end;', '', 'end.',
      ].join('\n'),
    },
  },
  {
    name: 'helpers and their parents, overloads, receiver chains, forward declarations, one-line routines and nested names across units',
    files: {
      'ProgramCalls.pas': [
        'program ProgramCalls;', 'type', '  TLogProc = procedure(S: string);', 'var', '  Log: TLogProc;', 'begin', '  Log(\'x\');', 'end.',
      ].join('\n'),
      'OneLiner.pas': [
        'unit OneLiner;', 'interface', 'type', '  TShowProc = procedure(S: string);', 'var', '  Shown: TShowProc;', 'implementation',
        'procedure Display(Shown: TShowProc); begin Shown(\'x\'); end;', 'end.',
      ].join('\n'),
      'NestedData.pas': [
        'unit NestedData;', 'interface', 'type', '  TLogProc = procedure(S: string);', 'var', '  Helper: TLogProc;', 'implementation',
        'procedure Other;', '  procedure Helper(S: string);', '  begin', '  end;', 'begin', '  Helper(\'a\');', 'end;', 'procedure Caller;',
        'begin', '  Helper(\'b\');', 'end;', 'end.',
      ].join('\n'),
      'PickCaller.pas': [
        'unit PickCaller;', 'interface', 'uses PickInterface, PickBodyOnly;', 'implementation', 'procedure Run;', 'begin', '  Pick(1, 2);',
        'end;', 'end.',
      ].join('\n'),
      'PickInterface.pas': [
        'unit PickInterface;', 'interface', 'procedure Pick(A: Integer);', 'implementation', 'procedure Pick(A: Integer);', 'begin', 'end;',
        'end.',
      ].join('\n'),
      'PickBodyOnly.pas': [
        'unit PickBodyOnly;', 'interface', 'implementation', 'procedure Pick(A, B: Integer);', 'begin', 'end;', 'end.',
      ].join('\n'),
      'Forward.pas': [
        'unit Forward;', 'interface', 'implementation', 'procedure Outer;', '  procedure Inner;', '  begin', '    Late(1);',
        '  procedure Late(N: Integer); forward;', '  end;', '  procedure Late(N: Integer);', '  begin', '  end;', 'begin', '  Inner;',
        'end;', 'end.',
      ].join('\n'),
      'FooUnit.pas': [
        'unit FooUnit;', 'interface', 'type', '  TFoo = class', '    Value: Integer;', '  end;', 'implementation', 'end.',
      ].join('\n'),
      'ParentHelperUnit.pas': [
        'unit ParentHelperUnit;', 'interface', 'uses FooUnit;', 'type', '  TBaseHelper = class helper for TFoo',
        '    procedure Ping(N: Integer);', '  end;', 'implementation', 'procedure TBaseHelper.Ping(N: Integer);', 'begin', 'end;', 'end.',
      ].join('\n'),
      'ChildHelperUnit.pas': [
        'unit ChildHelperUnit;', 'interface', 'uses FooUnit, ParentHelperUnit;', 'type',
        '  TChildHelper = class helper(TBaseHelper) for TFoo', '    procedure Pong;', '  end;', 'implementation',
        'procedure TChildHelper.Pong;', 'begin', 'end;', 'end.',
      ].join('\n'),
      'HiddenHelperUnit.pas': [
        'unit HiddenHelperUnit;', 'interface', 'uses FooUnit;', 'type', '  TSharedHelper = class helper for TFoo',
        '    procedure Ping(N: Integer);', '  end;', 'implementation', 'procedure TSharedHelper.Ping(N: Integer);', 'begin', 'end;', 'end.',
      ].join('\n'),
      'ChildSharedUnit.pas': [
        'unit ChildSharedUnit;', 'interface', 'uses FooUnit;', 'type', '  TSharedChild = class helper(TSharedHelper) for TFoo',
        '    procedure Ring;', '  end;', 'implementation', 'procedure TSharedChild.Ring;', 'begin', 'end;', 'end.',
      ].join('\n'),
      'HelperCaller.pas': [
        'unit HelperCaller;', 'interface', 'uses FooUnit, ChildHelperUnit, ChildSharedUnit;', 'implementation', 'procedure Use;', 'var',
        '  Obj: TFoo;', 'begin', '  Obj.Ping(1);', 'end;', 'end.',
      ].join('\n'),
      'ArityFoo.pas': [
        'unit ArityFoo;', 'interface', 'type', '  TArityFoo = class', '    Value: Integer;', '  end;', 'implementation', 'end.',
      ].join('\n'),
      'ArityHelper.pas': [
        'unit ArityHelper;', 'interface', 'uses ArityFoo;', 'type', '  TArityHelper = class helper for TArityFoo',
        '    procedure Foo(A: Integer; B: Integer = 0);', '    procedure Foo(A, B: Integer);', '    procedure Bar(A, B, C: Integer);',
        '    procedure Bar(A: Integer; B: Integer = 0);', '    property Bar[A: Integer]: Integer read GetBar;', '  end;', 'implementation',
        'end.',
      ].join('\n'),
      'ArityCaller.pas': [
        'unit ArityCaller;', 'interface', 'uses ArityFoo, ArityHelper;', 'implementation', 'procedure Use;', 'var', '  Obj: TArityFoo;',
        'begin', '  Obj.Foo(1, 2);', '  Obj.Bar(1);', '  Obj.Bar(1, 2);', 'end;', 'end.',
      ].join('\n'),
      'LogOne.pas': [
        'unit LogOne;', 'interface', 'type', '  TLogOne = class', '    Count: Integer;', '  end;', 'var', '  Log: TLogOne;',
        'implementation', 'end.',
      ].join('\n'),
      'LogTwo.pas': [
        'unit LogTwo;', 'interface', 'type', '  TLogTwo = class', '    Count: Integer;', '  end;', 'var', '  Log: TLogTwo;',
        'implementation', 'end.',
      ].join('\n'),
      'LogHelpers.pas': [
        'unit LogHelpers;', 'interface', 'uses LogOne, LogTwo;', 'type', '  TLogOneHelper = class helper for TLogOne',
        '    procedure Write(S: string);', '  end;', '  TLogTwoHelper = class helper for TLogTwo', '    procedure Write(S: string);',
        '  end;', 'implementation', 'procedure TLogOneHelper.Write(S: string);', 'begin', 'end;',
        'procedure TLogTwoHelper.Write(S: string);', 'begin', 'end;', 'end.',
      ].join('\n'),
      'LogCaller.pas': [
        'unit LogCaller;', 'interface', 'uses LogOne, LogTwo, LogHelpers;', 'implementation', 'procedure Use;', 'begin',
        '  Log.Write(\'x\');', 'end;', 'end.',
      ].join('\n'),
      'ChainLogOne.pas': [
        'unit ChainLogOne;', 'interface', 'type', '  TItemOne = class', '    procedure Write;', '  end;', '  TChainOne = class',
        '    Item: TItemOne;', '  end;', 'var', '  Chain: TChainOne;', 'implementation', 'procedure TItemOne.Write;', 'begin', 'end;',
        'end.',
      ].join('\n'),
      'ChainLogTwo.pas': [
        'unit ChainLogTwo;', 'interface', 'type', '  TItemTwo = class', '    procedure Write;', '  end;', '  TChainTwo = class',
        '    Item: TItemTwo;', '  end;', 'var', '  Chain: TChainTwo;', 'implementation', 'procedure TItemTwo.Write;', 'begin', 'end;',
        'end.',
      ].join('\n'),
      'ChainCaller.pas': [
        'unit ChainCaller;', 'interface', 'uses ChainLogOne, ChainLogTwo;', 'implementation', 'procedure RecordChain;', 'begin',
        '  Chain.Item.Write;', 'end;', 'end.',
      ].join('\n'),
      'ChainHolder.pas': [
        'unit ChainHolder;', 'interface', 'type', '  TSubPart = class', '    procedure Foo;', '  end;', '  TChainBar = class',
        '    Sub: TSubPart;', '  end;', '  THolder = class', '    FBar: TChainBar;', '    procedure Run;', '  end;',
        '  THolderHelper = class helper for THolder', '    property HelperProp: TChainBar read FBar;', '  end;', 'implementation',
        'procedure THolder.Run;', 'begin', '  HelperProp.Sub.Foo;', 'end;', 'procedure TSubPart.Foo;', 'begin', 'end;', 'end.',
      ].join('\n'),
      'ChainPanel.pas': [
        'unit ChainPanel;', 'interface', 'type', '  TNotifyProc = procedure(N: Integer) of object;', '  TChainPanel = class',
        '    OnClick: TNotifyProc;', '  end;', '  TChainApp = class', '    Panel: TChainPanel;', '  end;', 'var', '  App: TChainApp;',
        'implementation', 'end.',
      ].join('\n'),
      'ChainEvents.pas': [
        'unit ChainEvents;', 'interface', 'type', '  TGetProc = procedure(N: Integer) of object;', '  TEvents = class',
        '    FOnGet: TGetProc;', '    function GetValue: TGhostType;', '    procedure Wire;', '  end;', 'implementation',
        'function TEvents.GetValue: TGhostType;', 'begin', 'end;', 'procedure TEvents.Wire;', 'begin', '  FOnGet := GetValue;', 'end;',
        'end.',
      ].join('\n'),
      'ChainClicks.pas': [
        'unit ChainClicks;', 'interface', 'uses ChainPanel;', 'implementation', 'procedure OnClick;', 'begin', 'end;',
        'procedure ClickPanel;', 'begin', '  App.Panel.OnClick;', 'end;', 'end.',
      ].join('\n'),
      'AltNames.pas': [
        'unit AltNames;', 'interface', 'type', '  TBox = class', '    Foo: Integer;', '    procedure Run;', '  end;', 'procedure Foo;',
        'implementation', 'procedure TBox.Run;', 'begin', '  Foo(1);', 'end;', 'procedure TBox;', '  procedure Foo;', '  begin', '  end;',
        'begin', 'end;', 'end.',
      ].join('\n'),
    },
  },
];

const roots: string[] = [];
const graphs: CodeGraph[] = [];
afterEach(() => {
  for (const g of graphs.splice(0)) g.close();
  for (const r of roots.splice(0)) fs.rmSync(r, { recursive: true, force: true });
});

function writeProject(files: Files): string {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cg-pascal-scope-'));
  for (const [rel, text] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(root, rel)), { recursive: true });
    fs.writeFileSync(path.join(root, rel), text);
  }
  return root;
}

function withEnv<T>(env: Record<string, string | undefined>, fn: () => Promise<T>): Promise<T> {
  const saved: Record<string, string | undefined> = {};
  for (const k of Object.keys(env)) {
    saved[k] = process.env[k];
    if (env[k] === undefined) delete process.env[k];
    else process.env[k] = env[k];
  }
  return fn().finally(() => {
    for (const [k, v] of Object.entries(saved)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
  });
}

/** Index `files` with the route in `mode` on this thread; the graph and the route's counts of the Pascal functions. */
async function indexed(files: Files, mode: 'check' | 'on' | '0' = 'check') {
  return withEnv({ CODEGRAPH_KERNEL_RESOLVE: mode, CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }, async () => {
    resetKernelRouteCounts();
    const root = writeProject(files);
    roots.push(root);
    const cg = await CodeGraph.init(root, { index: true });
    graphs.push(cg);
    const all = kernelRouteCounts();
    const counts = Object.fromEntries(FUNCTIONS.map((f) => [f, all[f]]));
    return { cg, root, counts, defers: kernelDeferralReasons() };
  });
}

/** Every calls and references edge of the graph, as `kind from -> to`, sorted. */
function edgeList(cg: CodeGraph): string[] {
  const out: string[] = [];
  for (const kind of ['function', 'method', 'file', 'module'] as const) {
    for (const n of cg.getNodesByKind(kind)) {
      for (const e of cg.getOutgoingEdges(n.id)) {
        if (e.kind !== 'calls' && e.kind !== 'references') continue;
        out.push(`${e.kind} ${n.qualifiedName}@${n.filePath} -> ${cg.getNode(e.target)?.qualifiedName ?? '?'}`);
      }
    }
  }
  return out.sort();
}

const crlf = (files: Files): Files => Object.fromEntries(Object.entries(files).map(([k, v]) => [k, v.replace(/\r?\n/g, '\r\n')]));

/** Every branch the indexes of this file answered through (the kernel counts its own answers). */
const branchesSeen: Record<string, number> = {};
function takeBranches(): void {
  for (const [k, n] of Object.entries(JSON.parse(kernel!.debugResolvePascalBranches!()) as Record<string, number>)) branchesSeen[k] = (branchesSeen[k] ?? 0) + n;
}

run('pascal-scope.ts in the native kernel', () => {
  it("the System unit's names are the extractor's table, in the set's order", () => {
    expect(JSON.parse(kernel!.debugResolveLookup!('pascalSystemNames', Buffer.alloc(0), ''))).toEqual([...PASCAL_SYSTEM_NAMES]);
  });

  describe("check mode over the projects the reference's own suites index and the written ones, and gatePascalCall replayed on the seam's own calls", () => {
    // The captured projects in groups, each project a folder of its own (its units are the nearest of their
    // names, so each sees its own), the written ones alone: fewer indexes, the same calls.
    const groups: Files[] = [];
    for (let i = 0; i < CAPTURED.length; i += 12) {
      const g: Files = {};
      CAPTURED.slice(i, i + 12).forEach((p, k) => {
        for (const [f, t] of Object.entries(p.files)) g[`p${i + k}/${f}`] = t;
      });
      groups.push(g);
    }
    for (const p of WRITTEN) groups.push(p.files);
    for (const variant of ['as written', 'with CRLF'] as const) {
      it(`${CAPTURED.length + WRITTEN.length} projects ${variant}: no difference, no gate violation, every function answered; the gate's port the reference's every answer and hand-over`, async () => {
        // Through the build (dist/): the gate's replay wraps its reference there, and the route's counts are its own.
        const replay = installGateReplay(DIST);
        const route = replay.req(path.join(DIST, 'resolution/kernel-route.js'));
        const answered: Record<string, number> = {};
        try {
          await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check', CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }, async () => {
            for (const files of groups) {
              route.resetKernelRouteCounts();
              const root = writeProject(variant === 'as written' ? files : crlf(files));
              roots.push(root);
              const cg = await replay.CodeGraph.init(root, { index: true });
              cg.close();
              const counts = route.kernelRouteCounts();
              for (const f of [...FUNCTIONS, 'gatePascalCall']) {
                const c = counts[f];
                if (!c) continue;
                expect(c.differences + c.gateViolations + c.failed, f).toBe(0);
                answered[f] = (answered[f] ?? 0) + c.answered;
                for (const k of ['kept', 'retargeted'] as const) answered[`${f} ${k}`] = (answered[`${f} ${k}`] ?? 0) + ((c as unknown as Record<string, number>)[k] ?? 0);
              }
            }
          });
        } finally {
          replay.restore();
        }
        takeBranches();
        for (const f of FUNCTIONS) expect(answered[f] ?? 0, f).toBeGreaterThan(20);
        // The gate in its route form, both engines on every call (checkedGate), the very object kept and the spread retargeted.
        expect(answered.gatePascalCall ?? 0).toBeGreaterThan(150);
        expect(answered['gatePascalCall kept'] ?? 0).toBeGreaterThan(20);
        expect(answered['gatePascalCall retargeted'] ?? 0).toBeGreaterThan(10);
        expect(replay.examples).toEqual([]);
        expect(replay.total.differences).toBe(0);
        expect(replay.total.deferred).toBe(0);
        expect(replay.total.calls).toBeGreaterThan(150);
        expect(replay.total.changed).toBeGreaterThan(10);
        expect(replay.total.nulls).toBeGreaterThan(10);
        expect(replay.total.remembered).toBeGreaterThan(10);
      }, 120_000);
    }
  });

  describe("each reader of a text against the reference's own function or pattern", () => {
    const WRITTEN_TEXTS = [
      '', 'procedure TFoo.Bar(A: Integer); // x', "x := 'a''b' { c } (* d *) // e", '  property Items[I: Integer]: TItem read Get; default;',
      '{$IFDEF X}{$ifndef Y}{$ENDIF}{$ifend}{$IFX}', 'class helper(TBase) for TFoo', '= class sealed(TBase, IFoo)', 'with A, B(1) do Run;',
      'TList<TFoo>', 'packed array [0..1] of TBar', 'Sender as TFoo', "(const A, B: Integer; var C: string = ''): Boolean", 'uses {$I a.inc} B;',
      "{$INCLUDE 'x.inc'}", 'function Foo: TBar;', 'reference to procedure', '= ^TFoo;', '= class of TFoo;', '  Local, Other: TFoo;',
      'var X := TFoo.Create;', 'procedure Inner; forward;', 'a\rb//c', 'a//c\rb', 'end;', 'initialization', 'Foo(1, (2), [3], \'4,\', {5,} 6)',
      'x.y.Foo(a)', 'Foo<T>(1)', 'Foo [1]', "Foo('a''', 2", 'TDictionary<string, TFoo>', 'procedure A.B.x: Integer;', 'x, y, z: T;',
      'property x[I: Integer]: TFoo', 'x: T\r', 'x: T y', 'with A do with B do C;', '   procedure　Foo;',
      // A name that starts with a blank (` x`): the `\s+` before it gives the blank back.
      'var  x := T.create', 'procedure  x;', 'property  x[I: Integer]: T', 'var\t x := T.create',
      // Odd runs of colons: JavaScript splits `A:::B` left to right.
      '= class(A:::B, :::C)', '{call@A:::TBar}.Total', '{inherited@:::TBar}.Total', 'A:::B.C',
      // Paren-less names with an empty part, and one after other text.
      'x{call}.Foo', '{read=}.X', '{call@}.X', '{call}.', '{inherited@}.X', '{inherited/@A}.X',
    ];
    const rnd = rng(7);
    for (const reader of READERS as string[]) {
      it(reader, () => {
        const texts = [...WRITTEN_TEXTS, ...WRITTEN_TEXTS.map((t) => t.replace(/\n/g, '\r\n')), ...WRITTEN_TEXTS.map((t) => `${t}\r`)];
        for (const t of enumerate(VOCAB[reader], arity(reader) > 1 ? 2 : 3)) texts.push(t);
        for (let i = 0; i < 300; i++) texts.push(randomText(VOCAB[reader], rnd));
        const cases: string[][] = [];
        for (const t of texts) for (const a of argsFor(reader, t, rnd)) cases.push([t, ...a]);
        for (const id of reader === 'strip' ? STRIP_IDS : ['']) {
          const r = compare(reader, cases, id, 3);
          expect(r.bad, `${reader} ${id}`).toEqual([]);
        }
      }, 60_000);
    }
  });

  describe('the memos', () => {
    it("a unit edited and synced on one resolver: the second answer is the edited unit's (a memo kept past the sync would answer the first)", async () => {
      await withEnv({ CODEGRAPH_KERNEL_RESOLVE: 'check', CODEGRAPH_NO_PARALLEL_RESOLVE: '1' }, async () => {
        // Ready is declared in another unit, so the calling unit's references stay the same and ask for it each time.
        const declaring = (routine: boolean) => ['unit V;', '', 'interface', '', routine ? 'procedure Ready;' : 'var Ready: Boolean;', '',
          'implementation', '', ...(routine ? ['procedure Ready;', 'begin', 'end;', ''] : []), 'end.', ''].join('\n');
        const calling = ['unit U;', '', 'interface', '', 'uses V;', '', 'procedure Go;', '', 'implementation', '',
          'procedure Go;', 'begin', '  Ready;', '  if Ready then Go;', 'end;', '', 'end.', ''].join('\n');
        const root = writeProject({ 'V.pas': declaring(true), 'U.pas': calling });
        roots.push(root);
        const cg = await CodeGraph.init(root, { index: true });
        graphs.push(cg);
        const goEdges = () => edgeList(cg).filter((e) => e.startsWith('calls Go@U.pas -> Ready'));
        const linked = goEdges();
        expect(linked).toContain('calls Go@U.pas -> Ready');
        for (const routine of [false, true, false, true]) {
          fs.writeFileSync(path.join(root, 'V.pas'), declaring(routine));
          resetKernelRouteCounts();
          await cg.sync();
          // Data of the name is called by nothing; the routine is called again once it is back.
          expect(goEdges()).toEqual(routine ? linked : []);
          for (const f of FUNCTIONS) {
            const c = kernelRouteCounts()[f];
            expect((c?.differences ?? 0) + (c?.gateViolations ?? 0), f).toBe(0);
          }
          expect(kernelRouteCounts().matchPascalParenlessRef?.answered ?? 0).toBeGreaterThan(0);
        }
        const context = (cg as unknown as { resolver: { context: ResolutionContext } }).resolver.context;
        expect(kernelSessionIdOf(context)).toBeGreaterThan(0);
        // The views of a sync go with it: at most the resolver's own context and the view it resolved through hold memos.
        expect(kernelPascalMemoSizes(context).length).toBeLessThanOrEqual(2);
      });
    }, 60_000);
  });

  describe('rememberNode', () => {
    /** A context of its own bound to a kept session, over `nodes` and `files`; `cached` answers a node only once remembered. */
    function ownContext(nodes: Node[], files: Files, cached: boolean) {
      const remembered = new Map<string, Node>();
      const calls: string[] = [];
      const ctx = {
        getNodesInFile: (f: string) => nodes.filter((n) => n.filePath === f),
        getNodesByName: (n: string) => nodes.filter((x) => x.name === n),
        getNodesByQualifiedName: (q: string) => nodes.filter((x) => x.qualifiedName === q),
        getNodesByKind: (k: string) => nodes.filter((x) => x.kind === k),
        getNodesByLowerName: (l: string) => nodes.filter((x) => x.name.toLowerCase() === l),
        getFileLines: (f: string) => (files[f] === undefined ? null : files[f]!.split(/\r?\n/)),
        readFile: (f: string) => files[f] ?? null,
        getAllFiles: () => Object.keys(files).sort(),
        getNodeById: (id: string) => (cached ? remembered.get(id) ?? null : nodes.find((n) => n.id === id) ?? null),
        rememberNode: (n: Node) => {
          calls.push(n.id);
          if (!remembered.has(n.id)) remembered.set(n.id, n);
        },
        fileExists: (f: string) => f in files,
        getProjectRoot: () => '/p',
      } as unknown as ResolutionContext;
      bindKernelContext(ctx, createKernelSession(ctx));
      return { ctx, calls };
    }
    const lines = ['unit H;', 'interface', 'type', '  TRec = class', '  end;', '  TRecHelper = class helper for TRec', '    procedure Total; overload;', '    procedure Total(A: Integer); overload;', '  end;',
      'implementation', 'procedure Use(R: TRec);', 'begin', '  R.Total(3);', 'end;', 'end.'];
    const file = lines.join('\n');
    const n = (id: string, kind: Node['kind'], name: string, qn: string, line: number, extra: Partial<Node> = {}): Node =>
      ({ id, kind, name, qualifiedName: qn, filePath: 'H.pas', language: 'pascal', startLine: line, endLine: line, startColumn: 2, endColumn: 0, updatedAt: 0, ...extra });
    const nodes = [
      n('m', 'module', 'H', 'H', 1, { startColumn: 0 }), n('c', 'class', 'TRec', 'TRec', 4, { endLine: 5 }),
      n('h', 'class', 'TRecHelper', 'TRecHelper', 6, { endLine: 9, signature: 'class helper for TRec' }),
      n('t0', 'method', 'Total', 'TRecHelper::Total', 7, { signature: '' }), n('t1', 'method', 'Total', 'TRecHelper::Total', 8, { signature: '(A: Integer)' }),
      n('u', 'function', 'Use', 'Use', 11, { startColumn: 0, endLine: 14, signature: '(R: TRec)' }),
    ];
    const ref: UnresolvedRef = { fromNodeId: 'u', referenceName: 'R.Total', referenceKind: 'calls', line: 13, column: 4, filePath: 'H.pas', language: 'pascal' };
    it('the node read back within the same call: the same answer, the hand-overs in the reference\'s order (check mode)', () => {
      const { ctx, calls } = ownContext(nodes, { 'H.pas': file }, false);
      // The route's switch as this test needs it, and what was there before put back after.
      const before = process.env.CODEGRAPH_KERNEL_RESOLVE;
      const put = (v: string | undefined) => {
        if (v === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
        else process.env.CODEGRAPH_KERNEL_RESOLVE = v;
      };
      put('check');
      try {
        resetKernelRouteCounts();
        const want = pascal.matchPascalHelperCallReference({ ...ref }, ctx);
        const got = pascal.matchPascalHelperCall({ ...ref }, ctx);
        expect(got?.targetNodeId).toBe(want?.targetNodeId);
        expect(want?.targetNodeId).toBe('t1');
        const c = kernelRouteCounts().matchPascalHelperCall!;
        expect([c.answered, c.differences, c.deferred]).toEqual([1, 0, 0]);
        // The reference's own call, then the check run's reference call (the kernel's returned as effects, not made).
        expect(calls).toEqual(['t1', 't1']);
      } finally {
        put(before);
      }
      // The route on: the kernel's effect is made, once.
      calls.length = 0;
      put('on');
      try {
        const on = pascal.matchPascalHelperCall({ ...ref }, ctx);
        expect(on?.targetNodeId).toBe('t1');
        expect(calls).toEqual(['t1']);
      } finally {
        put(before);
      }
    });
    it('a context that answers null for a node the run remembered: the call defers, counted apart', () => {
      const { ctx } = ownContext(nodes, { 'H.pas': file }, true);
      // Every node the run reads by id is one it remembered first; the helper's own lookups go by name.
      resetKernelRouteCounts();
      const got = pascal.matchPascalHelperCall({ ...ref }, ctx);
      const c = kernelRouteCounts().matchPascalHelperCall!;
      expect(c.deferred).toBe(1);
      expect(Object.keys(kernelDeferralReasons().matchPascalHelperCall ?? {})).toContain('getNodeById answered null for a node this run remembered');
      expect(got?.targetNodeId).toBe(pascal.matchPascalHelperCallReference({ ...ref }, ctx)?.targetNodeId);
    });
  });

  describe('the hand-over of a view', () => {
    type HandOver = { resolvePascalHandOver: (id: number, view: number, exported: boolean) => string };
    const fns = pascal as unknown as Record<string, (r: UnresolvedRef, c: ResolutionContext) => ResolvedRef | null>;
    /**
     * n routines, each with a nested routine it calls: the kernel answers every call, and the history of the
     * view holds n entries. The deferral is a parenless reference to a variable whose name is outside ASCII
     * (the shape of the growth test "a view handed over").
     */
    function unit(n: number) {
      const lines = ['unit U;', 'interface', 'var Ä: TProc;', 'implementation'];
      const nodes: Node[] = [];
      const add = (id: string, kind: string, name: string, qn: string, startLine: number, endLine: number, startColumn = 0): void => {
        nodes.push({ id, kind, name, qualifiedName: qn, filePath: 'U.pas', language: 'pascal', startLine, endLine, startColumn, endColumn: 0, updatedAt: 0, signature: '' } as unknown as Node);
      };
      add('m', 'module', 'U', 'U', 1, 0);
      add('v', 'variable', 'Ä', 'Ä', 3, 3, 4);
      const refs: UnresolvedRef[] = [];
      for (let k = 0; k < n; k++) {
        const s = lines.length + 1;
        lines.push(`procedure P${k};`, `  procedure Inner${k};`, '  begin', '  end;', 'begin', `  Inner${k};`, 'end;');
        add(`p${k}`, 'function', `P${k}`, `P${k}`, s, s + 6);
        add(`i${k}`, 'function', `Inner${k}`, `P${k}::Inner${k}`, s + 1, s + 3, 2);
        refs.push({ fromNodeId: `p${k}`, referenceName: `Inner${k}`, referenceKind: 'calls', line: s + 5, column: 2, filePath: 'U.pas', language: 'pascal' } as UnresolvedRef);
      }
      lines.push('end.');
      (nodes[0] as { endLine: number }).endLine = lines.length;
      const deferral = { fromNodeId: 'p0', referenceName: '{read=Ä}.Inner0', referenceKind: 'references', line: 10, column: 2, filePath: 'U.pas', language: 'pascal' } as UnresolvedRef;
      return { nodes, refs, deferral, lines, text: lines.join('\n') };
    }
    /** A context over `unit(n)`, bound to a kernel session as a resolver's is. Its `getNodeById` can be deleted by the test. */
    function contextOf(u: ReturnType<typeof unit>): ResolutionContext {
      const nodes = u.nodes;
      const by = (key: (x: Node) => string): Map<string, Node[]> => {
        const m = new Map<string, Node[]>();
        for (const x of nodes) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k)!.push(x); }
        return m;
      };
      const byName = by((x) => x.name), byQn = by((x) => x.qualifiedName), byKind = by((x) => x.kind), byLower = by((x) => x.name.toLowerCase());
      const byId = new Map(nodes.map((x) => [x.id, x]));
      const ctx = {
        getNodesInFile: (f: string) => (f === 'U.pas' ? nodes : []),
        getNodesByName: (name: string) => byName.get(name) ?? [],
        getNodesByQualifiedName: (q: string) => byQn.get(q) ?? [],
        getNodesByKind: (k: string) => byKind.get(k) ?? [],
        getNodesByLowerName: (l: string) => byLower.get(l.toLowerCase()) ?? [],
        getNodeNamesOfKinds: (lang: string, kinds: string[]) => nodes.filter((x) => x.language === lang && kinds.includes(x.kind)).map((x) => x.name),
        getFileLines: (f: string) => (f === 'U.pas' ? u.lines : null),
        readFile: (f: string) => (f === 'U.pas' ? u.text : null),
        getAllFiles: () => ['U.pas'],
        getNodeById: (id: string) => byId.get(id) ?? null,
        rememberNode: () => undefined,
        fileExists: (f: string) => f === 'U.pas',
        getProjectRoot: () => '/p',
      } as unknown as ResolutionContext;
      bindKernelContext(ctx, createKernelSession(ctx));
      return ctx;
    }
    /** `f` with the route's switch set to `mode` (undefined: unset), the variable put back after. */
    function withMode<T>(mode: string | undefined, f: () => T): T {
      const before = process.env.CODEGRAPH_KERNEL_RESOLVE;
      if (mode === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
      else process.env.CODEGRAPH_KERNEL_RESOLVE = mode;
      try {
        return f();
      } finally {
        if (before === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
        else process.env.CODEGRAPH_KERNEL_RESOLVE = before;
      }
    }
    /** The texts the kernel answered for the hand-overs `f` makes: the route's own call, recorded on the module it calls. */
    function recordHandOvers<T>(f: () => T): { result: T; texts: string[] } {
      const k = kernel! as unknown as HandOver;
      const original = k.resolvePascalHandOver;
      const texts: string[] = [];
      k.resolvePascalHandOver = (...a: Parameters<HandOver['resolvePascalHandOver']>) => {
        const text = original.apply(k, a);
        texts.push(text);
        return text;
      };
      try {
        return { result: f(), texts };
      } finally {
        k.resolvePascalHandOver = original;
      }
    }
    const nestedOf = (r: UnresolvedRef, c: ResolutionContext): string | null => fns.matchPascalNestedCall!({ ...r }, c)?.targetNodeId ?? null;

    it('the second hand-over of a view answers []: the first holds the history, a direct ask and a later deferral get nothing', () => {
      const u = unit(4);
      const ctx = contextOf(u);
      withMode('on', () => {
        // The kernel answers every call, so its history of the view holds the four nested routines.
        resetKernelRouteCounts();
        const kernelAnswers = u.refs.map((r) => nestedOf(r, ctx));
        expect(kernelAnswers.every((x) => x !== null)).toBe(true);
        expect(kernelRouteCounts().matchPascalNestedCall!.answered).toBe(u.refs.length);
        // The one call that defers: its hand-over exports the history and holds entries.
        const first = recordHandOvers(() => fns.matchPascalParenlessRef!({ ...u.deferral }, ctx));
        expect(first.texts).toHaveLength(1);
        expect(JSON.parse(first.texts[0]!).length).toBeGreaterThan(0);
        // Asked a second time, the view answers nothing: a direct ask, and a later deferral of the route's.
        const view = kernelViewIdOf(ctx)!;
        expect((kernel! as unknown as HandOver).resolvePascalHandOver(kernelSessionIdOf(ctx), view, true)).toBe('[]');
        const second = recordHandOvers(() => fns.matchPascalParenlessRef!({ ...u.deferral }, ctx));
        expect(second.texts).toEqual(['[]']);
        // The calls after the hand-over are the reference's own: the same calls on a context with the route off.
        const later = u.refs.map((r) => nestedOf(r, ctx));
        const off = withMode('0', () => { const c = contextOf(u); return u.refs.map((r) => nestedOf(r, c)); });
        expect(later).toEqual(off);
        expect(later).toEqual(kernelAnswers);
      });
    });

    it('a context without getNodeById: nothing is adopted from the history, the answers are the reference\'s from an empty history, nothing throws', () => {
      const u = unit(4);
      /** The same calls as the route makes them: the answers before a deferral, the deferral, the answers after it. */
      const script = (c: ResolutionContext) => withMode('on', () => {
        const before = u.refs.map((r) => nestedOf(r, c));
        const hand = recordHandOvers(() => fns.matchPascalParenlessRef!({ ...u.deferral }, c));
        return { before, texts: hand.texts, after: u.refs.map((r) => nestedOf(r, c)) };
      });
      const withNode = script(contextOf(u));
      const bareContext = contextOf(u);
      delete (bareContext as { getNodeById?: unknown }).getNodeById;
      const bare = script(bareContext);
      const off = withMode('0', () => { const c = contextOf(u); return u.refs.map((r) => nestedOf(r, c)); });
      // The history is handed over on the bare context too (its text holds entries), but the adoption reads each
      // entry's node through getNodeById, which this context lacks, so no entry is adopted and the reference decides
      // each key itself, as from an empty history. Adoption is not visible from outside the module, so the test pins
      // the answers: on this project the bare context's answers before and after the deferral equal the route-off
      // ones, as the other context's do. Nothing differs between the two contexts' answers in this project.
      expect(JSON.parse(bare.texts[0]!).length).toBeGreaterThan(0);
      expect(bare.before).toEqual(off);
      expect(bare.after).toEqual(off);
      expect(withNode.before).toEqual(off);
      expect(withNode.after).toEqual(off);
    });
  });

  describe('odd references and every gate input on data', () => {
    // Each written project's nodes and texts as a context bound to a session that keeps (as a resolver's is),
    // every reference of its files and odd copies of each (lines and columns out of range, fractional, NaN):
    // the route on (the kernel's answer) against the reference, an exception on one side being one on the other.
    const { extractFromSource } = dreq(path.join(DIST, 'extraction/tree-sitter.js')) as typeof import('../src/extraction/tree-sitter');
    const outcome = (f: () => unknown): string => {
      try {
        const v = f();
        if (v && typeof v === 'object') {
          const { original: _o, ...rest } = v as Record<string, unknown>;
          return JSON.stringify(rest);
        }
        return String(v);
      } catch (e) {
        return `throws ${(e as Error).name}`;
      }
    };
    function projectData(files: Files) {
      const nodes: Node[] = [];
      const refs: UnresolvedRef[] = [];
      for (const [f, t] of Object.entries(files)) {
        const r = extractFromSource(f, t);
        nodes.push(...r.nodes.map((n) => ({ ...n, updatedAt: 0 })));
        for (const x of r.unresolvedReferences) {
          refs.push({ fromNodeId: x.fromNodeId, referenceName: x.referenceName, referenceKind: x.referenceKind, line: x.line, column: x.column, filePath: x.filePath ?? f, language: 'pascal' });
        }
      }
      // A class of another language with each Pascal class's qualified name, first (an index of several languages holds them).
      const twins = nodes.filter((n) => n.language === 'pascal' && n.kind === 'class').map((n) => ({ ...n, id: `twin-${n.id}`, language: 'csharp' as const, filePath: 'Twin.cs' }));
      return { nodes: [...twins, ...nodes], refs };
    }
    function boundContext(nodes: Node[], files: Files, remembered: string[], withLines: boolean): ResolutionContext {
      const ctx: Record<string, unknown> = {
        getNodesInFile: (f: string) => nodes.filter((n) => n.filePath === f),
        getNodesByName: (n: string) => nodes.filter((x) => x.name === n),
        getNodesByQualifiedName: (q: string) => nodes.filter((x) => x.qualifiedName === q),
        getNodesByKind: (k: string) => nodes.filter((x) => x.kind === k),
        getNodesByLowerName: (l: string) => nodes.filter((x) => x.name.toLowerCase() === l), // as asked: a name the caller did not lower finds nothing
        getNodeNamesOfKinds: (lang: string, kinds: string[]) => nodes.filter((x) => x.language === lang && kinds.includes(x.kind)).map((x) => x.name),
        getFileLines: (f: string) => (files[f] === undefined ? null : files[f]!.split(/\r?\n/)),
        readFile: (f: string) => files[f] ?? null,
        getAllFiles: () => Object.keys(files).sort(),
        getNodeById: (id: string) => nodes.find((n) => n.id === id) ?? null,
        rememberNode: (n: Node) => {
          remembered.push(n.id);
        },
        fileExists: (f: string) => f in files,
        getProjectRoot: () => '/p',
      };
      // Without getFileLines, both read the text and split it themselves.
      if (!withLines) delete ctx.getFileLines;
      const c = ctx as unknown as ResolutionContext;
      bindKernelContext(c, createKernelSession(c));
      return c;
    }
    const odd = (r: UnresolvedRef, lines: number): UnresolvedRef[] => [
      r, { ...r, fromNodeId: 'nobody' }, { ...r, referenceName: r.referenceName.toLowerCase() }, { ...r, referenceName: r.referenceName.toUpperCase() },
      // Odd runs of colons (JavaScript splits them left to right): `A:::B`, and one before a class name.
      { ...r, referenceName: r.referenceName.replace(/::/g, ':::') }, { ...r, referenceName: r.referenceName.replace(/@/g, '@:::') },
      { ...r, referenceName: r.referenceName.replace(/@/g, '@A:::') },
      { ...r, line: 0 }, { ...r, line: lines + 3 }, { ...r, line: r.line + 0.5 }, { ...r, line: Number.NaN }, { ...r, column: -1 },
      { ...r, column: 100000 }, { ...r, column: Number.NaN }, { ...r, column: r.column + 1 }, { ...r, column: r.column + 0.5 },
      // The other kind, another language, and a paren-less name without its class (the calling routine's then).
      { ...r, referenceKind: r.referenceKind === 'calls' ? 'references' : 'calls' }, { ...r, language: 'delphi' as UnresolvedRef['language'] },
      { ...r, referenceName: r.referenceName.replace(/@[^}]*\}/, '}') },
    ];
    for (const p of WRITTEN) {
      for (const variant of ['as written', 'with CRLF', 'read from the text', 'from no routine', 'records as struct'] as const) {
        it(`${p.name.slice(0, 60)}… ${variant}: every routed function and the gate on every reference and its odd copies`, () => {
          const files = variant === 'with CRLF' ? crlf(p.files) : p.files;
          const withLines = variant !== 'read from the text';
          const data = projectData(files);
          // A record as a C-like extractor would give it (the Pascal extractor's are classes): the struct kind's every use.
          const nodes = variant === 'records as struct'
            ? data.nodes.map((n) => (n.kind === 'class' && /^\s*\w+\s*=\s*(?:packed\s+)?record\b/i.test(files[n.filePath]?.split(/\r?\n/)[n.startLine - 1] ?? '') ? { ...n, kind: 'struct' as const } : n))
            : data.nodes;
          // From no routine node (code the graph gives the file): each reference on contexts of its own, so no
          // memo a routine's reference filled first answers for it.
          const refs = variant === 'from no routine' ? data.refs.map((r) => ({ ...r, fromNodeId: 'nobody' })) : data.refs;
          const lineCount = (f: string) => files[f]!.split(/\r?\n/).length;
          const remRef: string[] = [];
          const remPort: string[] = [];
          const ctxRef = boundContext(nodes, files, remRef, withLines);
          const ctxPort = boundContext(nodes, files, remPort, withLines);
          const routines = nodes.filter((n) => n.kind === 'method' || n.kind === 'function' || ['field', 'property', 'variable', 'constant'].includes(n.kind));
          let compared = 0;
          for (const r0 of refs) {
            for (const r of odd(r0, lineCount(r0.filePath))) {
              for (const f of FUNCTIONS) {
                const ref = (pascal as unknown as Record<string, (r: UnresolvedRef, c?: ResolutionContext) => unknown>)[`${f}Reference`]!;
                const routed = (pascal as unknown as Record<string, (r: UnresolvedRef, c?: ResolutionContext) => unknown>)[f]!;
                remRef.length = 0;
                remPort.length = 0;
                const want = outcome(() => ref({ ...r }, ctxRef));
                const got = outcome(() => routed({ ...r }, ctxPort));
                expect(got, `${f} ${JSON.stringify(r)}`).toBe(want);
                expect(remPort, `${f} remembered`).toEqual(remRef);
                compared++;
              }
              if (r.referenceKind !== 'calls') continue;
              // The gate, on results naming routines and data of the project (and a node it does not hold): the
              // reference on its context, the routed gate (the gate form, the route on) on the port's.
              for (const t of [...routines.filter((n) => n.name.toLowerCase() === r.referenceName.split('.').pop()!.toLowerCase()), { id: 'nobody' } as Node].slice(0, 6)) {
                const gateOutcome = (gate: (res: ResolvedRef, ref: UnresolvedRef, c: ResolutionContext) => ResolvedRef | null, c: ResolutionContext): string => {
                  const result = { original: r, targetNodeId: t.id, confidence: 0.7, resolvedBy: 'exact-match' as const };
                  try {
                    const v = gate(result, { ...r }, c);
                    if (v === result) return '"same"';
                    if (v === null) return 'null';
                    const { original: _o, ...rest } = v;
                    return JSON.stringify(rest);
                  } catch (e) {
                    return `throws ${(e as Error).name}`;
                  }
                };
                remRef.length = 0;
                remPort.length = 0;
                const want = gateOutcome(pascal.gatePascalCallReference, ctxRef);
                const got = gateOutcome(pascal.gatePascalCall, ctxPort);
                expect(got, `gate ${JSON.stringify(r)} -> ${t.id}`).toBe(want);
                expect(remPort, 'gate remembered').toEqual(remRef);
                compared++;
              }
            }
          }
          expect(compared).toBeGreaterThan(200);
        }, 60_000);
      }
    }
  });

  describe('the history memos after a deferral', () => {
    // `nestedInScope` and `subjectTypes` answer from history (the first reference to ask a key decides). Once a
    // call of a view defers, the view's history goes to the reference (adopted with the route on) and every later
    // call of the view defers: a sequence of calls answers as the reference alone answers it, in either order, and
    // check mode compares nothing against a kernel history that lost a run.
    type Step = { fn: string; ref: UnresolvedRef; target?: string };
    const N = (file: string) => (id: string, kind: string, name: string, qn: string, line: number, extra: Partial<Node> = {}): Node =>
      ({ id, kind, name, qualifiedName: qn, filePath: file, language: 'pascal', startLine: line, endLine: line, startColumn: 2, endColumn: 0, updatedAt: 0, ...extra }) as Node;
    function freshContext(nodes: Node[], files: Files): ResolutionContext {
      const ctx = {
        getNodesInFile: (f: string) => nodes.filter((n) => n.filePath === f),
        getNodesByName: (n: string) => nodes.filter((x) => x.name === n),
        getNodesByQualifiedName: (q: string) => nodes.filter((x) => x.qualifiedName === q),
        getNodesByKind: (k: string) => nodes.filter((x) => x.kind === k),
        getNodesByLowerName: (l: string) => nodes.filter((x) => x.name.toLowerCase() === l.toLowerCase()),
        getNodeNamesOfKinds: (lang: string, kinds: string[]) => nodes.filter((x) => x.language === lang && kinds.includes(x.kind)).map((x) => x.name),
        getFileLines: (f: string) => (files[f] === undefined ? null : files[f]!.split(/\r?\n/)),
        readFile: (f: string) => files[f] ?? null,
        getAllFiles: () => Object.keys(files).sort(),
        getNodeById: (id: string) => nodes.find((n) => n.id === id) ?? null,
        rememberNode: () => undefined,
        fileExists: (f: string) => f in files,
        getProjectRoot: () => '/p',
      } as unknown as ResolutionContext;
      bindKernelContext(ctx, createKernelSession(ctx));
      return ctx;
    }
    const fns = pascal as unknown as Record<string, (...a: unknown[]) => unknown>;
    function answer(step: Step, ctx: ResolutionContext, reference: boolean): string {
      const result = step.target === undefined ? undefined : { original: step.ref, targetNodeId: step.target, confidence: 0.7, resolvedBy: 'exact-match' };
      try {
        const v = result === undefined
          ? fns[reference ? `${step.fn}Reference` : step.fn]!({ ...step.ref }, ctx)
          : fns[reference ? 'gatePascalCallReference' : 'gatePascalCall']!(result, { ...step.ref }, ctx);
        if (result !== undefined && v === result) return 'kept';
        if (v && typeof v === 'object') {
          const { original: _o, ...rest } = v as Record<string, unknown>;
          return JSON.stringify(rest);
        }
        return String(v);
      } catch (e) {
        return `throws ${(e as Error).name}`;
      }
    }
    function sequence(nodes: Node[], files: Files, steps: Step[], mode: 'reference' | 'on' | 'check'): string[] {
      const ctx = freshContext(nodes, files);
      if (mode === 'reference') return steps.map((st) => answer(st, ctx, true));
      const before = process.env.CODEGRAPH_KERNEL_RESOLVE;
      process.env.CODEGRAPH_KERNEL_RESOLVE = mode;
      try {
        return steps.map((st) => answer(st, ctx, false));
      } finally {
        if (before === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
        else process.env.CODEGRAPH_KERNEL_RESOLVE = before;
      }
    }
    /** The sequence answered alike by the reference alone, the route on and check mode (which throws on a difference). */
    function holds(nodes: Node[], files: Files, steps: Step[], deferrals: number): void {
      const want = sequence(nodes, files, steps, 'reference');
      resetKernelRouteCounts();
      const gotOn = sequence(nodes, files, steps, 'on');
      expect(gotOn, `route on ${JSON.stringify(kernelDeferralReasons())} ${JSON.stringify(kernelRouteCounts())}`).toEqual(want);
      const on = Object.values(kernelRouteCounts()).reduce((a, c) => a + c.deferred, 0);
      resetKernelRouteCounts();
      expect(sequence(nodes, files, steps, 'check'), 'check mode').toEqual(want);
      const counts = Object.values(kernelRouteCounts());
      expect(counts.reduce((a, c) => a + c.differences, 0)).toBe(0);
      expect(counts.reduce((a, c) => a + c.deferred, 0), 'check mode deferrals').toBeGreaterThanOrEqual(deferrals);
      expect(on, 'route on deferrals').toBeGreaterThanOrEqual(deferrals);
    }

    // A unit whose nested routine Inner is declared below a call of it (no forward): from no routine node the
    // nested lookup's memo is keyed by the name alone, so the first reference to ask decides.
    const nestedFile = (dataLine: number) => {
      const lines = ['unit U;', 'interface', 'var Ä, Vz: TProc;', 'implementation', 'procedure TFoo.Run;', '  procedure Helper;', '  begin',
        '    Inner;', '    X := Inner;', '  end;', '  procedure Inner;', '  begin', '  end;', 'begin', '  X := Inner;', '  Y := Inner;', 'end;', 'end.'];
      const n = N('U.pas');
      const nodes = [
        n('m', 'module', 'U', 'U', 1, { startColumn: 0, endLine: 18 }),
        n('va', 'variable', 'Ä', 'Ä', 3, { startColumn: 4 }),
        n('vz', 'variable', 'Vz', 'Vz', dataLine, { startColumn: 7 }),
        n('h', 'function', 'Helper', 'TFoo::Run::Helper', 6, { endLine: 10, signature: '' }),
        n('i', 'function', 'Inner', 'TFoo::Run::Inner', 11, { endLine: 13, signature: '' }),
      ];
      return { nodes, files: { 'U.pas': lines.join('\n') } };
    };
    const at = (name: string, kind: string, line: number, column: number): UnresolvedRef =>
      ({ fromNodeId: 'nobody', referenceName: name, referenceKind: kind, line, column, filePath: 'U.pas', language: 'pascal' }) as UnresolvedRef;
    // Deferring calls: a target named outside ASCII (its declared type's pattern), and a data node on line 0.
    const deferA = { fn: 'matchPascalParenlessRef', ref: at('{read=Ä}.Inner', 'references', 15, 7) };
    const deferZ = { fn: 'matchPascalParenlessRef', ref: at('{read=Vz}.Inner', 'references', 16, 7) };
    const below = { fn: 'matchPascalNestedCall', ref: at('Inner', 'calls', 15, 7) };
    const above = { fn: 'matchPascalNestedCall', ref: at('Inner', 'calls', 8, 4) };
    const aboveRead = { fn: 'matchPascalParenlessRef', ref: at('{read=Ä}.Inner', 'references', 9, 9) };

    it('the same two references in both orders: the engines agree in each', () => {
      const { nodes, files } = nestedFile(3);
      holds(nodes, files, [deferA, above], 1);
      // This way round the kernel answers both (the first fills what the second would have deferred on).
      holds(nodes, files, [above, deferA], 0);
      holds(nodes, files, [deferA, below, above], 1);
      holds(nodes, files, [below, above, deferA], 0);
    });
    it('a call deferred, then one of the same key (route on and check mode): the reference\'s history answers both', () => {
      const { nodes, files } = nestedFile(3);
      holds(nodes, files, [deferA, above, below], 1);
    });
    it('a call answered by the kernel, then one of the same key deferred: the kernel\'s history goes to the reference', () => {
      const { nodes, files } = nestedFile(3);
      holds(nodes, files, [below, aboveRead, above], 1);
    });
    it('the deferral another way: a data node on line 0', () => {
      const { nodes, files } = nestedFile(0);
      holds(nodes, files, [deferZ, above], 1);
      holds(nodes, files, [below, deferZ, above], 1);
    });
    it('the gate after a deferral: a `with` subject typed by the first call to ask', () => {
      const src = ['unit W;', 'interface', 'type', '  TOnX = procedure(N: Integer) of object;', '  TBox = class', '    Ä: TOnX;', '    procedure Put(N: Integer);', '  end;',
        '  TCrate = class', '    procedure Put(N: Integer);', '  end;', 'implementation', 'procedure TBox.Put(N: Integer);', 'begin', 'end;',
        'procedure TCrate.Put(N: Integer);', 'begin', 'end;', 'procedure Go;', 'var B: TBox;', 'begin', '  with B do', '  begin', '    Zap(1);',
        '    var B: TCrate;', '    Put(2);', '  end;', 'end;', 'end.'];
      const n = N('W.pas');
      const nodes = [
        n('f', 'file', 'W.pas', 'W.pas', 1, { startColumn: 0, endLine: 29 }), n('m', 'module', 'W', 'W', 1, { startColumn: 0, endLine: 29 }),
        n('t', 'type_alias', 'TOnX', 'TOnX', 4), n('box', 'class', 'TBox', 'TBox', 5, { endLine: 8 }), n('fa', 'field', 'Ä', 'TBox::Ä', 6, { startColumn: 4 }),
        n('bp0', 'method', 'Put', 'TBox::Put', 7, { startColumn: 4, signature: '(N: Integer)' }), n('crate', 'class', 'TCrate', 'TCrate', 9, { endLine: 11 }),
        n('cp0', 'method', 'Put', 'TCrate::Put', 10, { startColumn: 4, signature: '(N: Integer)' }),
        n('bp', 'method', 'Put', 'TBox::Put', 13, { startColumn: 0, endLine: 15, signature: '(N: Integer)' }),
        n('cp', 'method', 'Put', 'TCrate::Put', 16, { startColumn: 0, endLine: 18, signature: '(N: Integer)' }),
        n('go', 'function', 'Go', 'Go', 19, { startColumn: 0, endLine: 28, signature: '' }),
      ];
      const files = { 'W.pas': src.join('\n') };
      const ref = (name: string, line: number): UnresolvedRef => ({ fromNodeId: 'go', referenceName: name, referenceKind: 'calls', line, column: 4, filePath: 'W.pas', language: 'pascal' }) as UnresolvedRef;
      const zap = { fn: 'gatePascalCall', ref: ref('Zap', 24), target: 'fa' };
      const put = { fn: 'gatePascalCall', ref: ref('Put', 26), target: 'bp' };
      holds(nodes, files, [zap, put], 1);
      holds(nodes, files, [put, zap], 0);
    });

    // Shapes no written project reaches: the extractor writes no call with two links before its name, no call on
    // a line of an asm block, and no other-kind node with a signature. Each is a hand-made reference (and, for the
    // overload cases, a hand-made node) on the same contexts as above, and each first checks that the reference
    // itself takes the path, so a case cannot pass by reaching nothing.
    const { extractFromSource: extractHand } = dreq(path.join(DIST, 'extraction/tree-sitter.js')) as typeof import('../src/extraction/tree-sitter');
    const nodesOfFiles = (files: Files): Node[] =>
      Object.entries(files).flatMap(([f, t]) => extractHand(f, t).nodes.map((n) => ({ ...n, updatedAt: 0 }) as Node));
    // The first line holding a needle, and the column the needle starts at plus an offset.
    const posOf = (files: Files, file: string, needle: string, offset = 0): { line: number; column: number } => {
      const lines = files[file]!.split('\n');
      const i = lines.findIndex((l) => l.includes(needle));
      if (i < 0) throw new Error(`${needle} is not in ${file}`);
      return { line: i + 1, column: lines[i]!.indexOf(needle) + offset };
    };
    const callAt = (file: string, pos: { line: number; column: number }, name: string, kind: 'calls' | 'references' = 'calls'): UnresolvedRef =>
      ({ fromNodeId: 'nobody', referenceName: name, referenceKind: kind, line: pos.line, column: pos.column, filePath: file, language: 'pascal' }) as UnresolvedRef;
    const methodNamed = (nodes: Node[], name: string, sig: string): Node => {
      const found = nodes.find((n) => n.kind === 'method' && n.name === name && n.signature === sig);
      if (!found) throw new Error(`no method ${name} ${sig}`);
      return found;
    };
    // A property of a helper with a signature (the extractor gives a property none), as the one of its name.
    const handProperty = (name: string, owner: string, file: string, sig: string): Node =>
      ({ id: `hand-${owner.toLowerCase()}-${name.toLowerCase()}`, kind: 'property', name, qualifiedName: `${owner}::${name}`, filePath: file,
        language: 'pascal', startLine: 9, endLine: 9, startColumn: 4, endColumn: 0, signature: sig, updatedAt: 0 }) as Node;
    // The context of freshContext without the routine-name index: a context that defines no getNodeNamesOfKinds.
    function contextWithoutNames(nodes: Node[], files: Files): ResolutionContext {
      const ctx = {
        getNodesInFile: (f: string) => nodes.filter((n) => n.filePath === f),
        getNodesByName: (n: string) => nodes.filter((x) => x.name === n),
        getNodesByQualifiedName: (q: string) => nodes.filter((x) => x.qualifiedName === q),
        getNodesByKind: (k: string) => nodes.filter((x) => x.kind === k),
        getNodesByLowerName: (l: string) => nodes.filter((x) => x.name.toLowerCase() === l.toLowerCase()),
        getFileLines: (f: string) => (files[f] === undefined ? null : files[f]!.split(/\r?\n/)),
        readFile: (f: string) => files[f] ?? null,
        getAllFiles: () => Object.keys(files).sort(),
        getNodeById: (id: string) => nodes.find((n) => n.id === id) ?? null,
        rememberNode: () => undefined,
        fileExists: (f: string) => f in files,
        getProjectRoot: () => '/p',
      } as unknown as ResolutionContext;
      bindKernelContext(ctx, createKernelSession(ctx));
      return ctx;
    }
    // sequence and holds of the history memos, on a context made by makeCtx.
    function sequenceIn(makeCtx: () => ResolutionContext, steps: Step[], mode: 'reference' | 'on' | 'check'): string[] {
      const ctx = makeCtx();
      if (mode === 'reference') return steps.map((st) => answer(st, ctx, true));
      const before = process.env.CODEGRAPH_KERNEL_RESOLVE;
      process.env.CODEGRAPH_KERNEL_RESOLVE = mode;
      try {
        return steps.map((st) => answer(st, ctx, false));
      } finally {
        if (before === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
        else process.env.CODEGRAPH_KERNEL_RESOLVE = before;
      }
    }
    function holdsIn(makeCtx: () => ResolutionContext, steps: Step[]): string[] {
      const want = sequenceIn(makeCtx, steps, 'reference');
      resetKernelRouteCounts();
      expect(sequenceIn(makeCtx, steps, 'on'), `route on ${JSON.stringify(kernelDeferralReasons())}`).toEqual(want);
      resetKernelRouteCounts();
      expect(sequenceIn(makeCtx, steps, 'check'), 'check mode').toEqual(want);
      expect(Object.values(kernelRouteCounts()).reduce((a, c) => a + c.differences, 0)).toBe(0);
      return want;
    }

    it('a call through a two-link receiver whose type is in a unit the file does not use: the helper is still reached', () => {
      const files: Files = {
        'InnerBox.pas': ['unit InnerBox;', 'interface', 'type', '  TInnerBox = class', '    Level: Integer;', '  end;', 'implementation', 'end.'].join('\n'),
        'HelpInnerUnit.pas': ['unit HelpInnerUnit;', 'interface', 'uses InnerBox;', 'type', '  THelpInner = class helper for TInnerBox', '    procedure Deep;',
          '  end;', 'implementation', 'procedure THelpInner.Deep;', 'begin', 'end;', 'end.'].join('\n'),
        'OuterBox.pas': ['unit OuterBox;', 'interface', 'uses InnerBox;', 'type', '  TOuterBox = class', '    Child: TInnerBox;', '  end;', 'implementation', 'end.'].join('\n'),
        'Chains.pas': ['unit Chains;', 'interface', 'uses OuterBox, HelpInnerUnit;', 'implementation', 'procedure UseDeep;', 'var', '  Own: TOuterBox;', 'begin',
          '  Own.Child.Deep;', 'end;', 'end.'].join('\n'),
      };
      const nodes = nodesOfFiles(files);
      const steps: Step[] = [{ fn: 'matchPascalHelperCall', ref: callAt('Chains.pas', posOf(files, 'Chains.pas', 'Own.Child.Deep'), 'Own.Child.Deep') }];
      expect(sequence(nodes, files, steps, 'reference')[0]).toContain('targetNodeId');
      holds(nodes, files, steps, 0);
    });

    it('a helper overload of another kind with the call\'s arity: the method reached stands', () => {
      const files: Files = {
        'ArityNoArgs.pas': ['unit ArityNoArgs;', 'interface', 'type', '  TNoArgsFoo = class', '    Value: Integer;', '  end;', '  THelperNoArgs = class helper for TNoArgsFoo',
          '    procedure Bar;', '    procedure Baz(A, B, C: Integer);', '    procedure Baz(A: Integer; B: Integer = 0);', '  end;', 'implementation',
          'procedure THelperNoArgs.Bar;', 'begin', 'end;', 'procedure THelperNoArgs.Baz(A, B, C: Integer);', 'begin', 'end;',
          'procedure THelperNoArgs.Baz(A: Integer; B: Integer = 0);', 'begin', 'end;', 'end.'].join('\n'),
        'NoArgsCaller.pas': ['unit NoArgsCaller;', 'interface', 'uses ArityNoArgs;', 'implementation', 'procedure UseArity;', 'var', '  Obj: TNoArgsFoo;', 'begin',
          '  Obj.Bar(1);', '  Obj.Baz(1);', 'end;', 'end.'].join('\n'),
      };
      const nodes = [...nodesOfFiles(files), handProperty('Bar', 'THelperNoArgs', 'ArityNoArgs.pas', '(A: Integer)')];
      const steps: Step[] = [{ fn: 'matchPascalHelperCall', ref: callAt('NoArgsCaller.pas', posOf(files, 'NoArgsCaller.pas', 'Obj.Bar(1)'), 'Obj.Bar') }];
      expect(sequence(nodes, files, steps, 'reference')[0]).toContain('targetNodeId');
      holds(nodes, files, steps, 0);
    });

    it('a method of a helper with overloads, one of another kind of the call\'s arity: the overloads of the method stand', () => {
      const files: Files = {
        'ArityNoArgs.pas': ['unit ArityNoArgs;', 'interface', 'type', '  TNoArgsFoo = class', '    Value: Integer;', '  end;', '  THelperNoArgs = class helper for TNoArgsFoo',
          '    procedure Bar;', '    procedure Baz(A, B, C: Integer);', '    procedure Baz(A: Integer; B: Integer = 0);', '  end;', 'implementation',
          'procedure THelperNoArgs.Bar;', 'begin', 'end;', 'procedure THelperNoArgs.Baz(A, B, C: Integer);', 'begin', 'end;',
          'procedure THelperNoArgs.Baz(A: Integer; B: Integer = 0);', 'begin', 'end;', 'end.'].join('\n'),
        'NoArgsCaller.pas': ['unit NoArgsCaller;', 'interface', 'uses ArityNoArgs;', 'implementation', 'procedure UseArity;', 'var', '  Obj: TNoArgsFoo;', 'begin',
          '  Obj.Bar(1);', '  Obj.Baz(1);', 'end;', 'end.'].join('\n'),
      };
      const nodes = [...nodesOfFiles(files), handProperty('Baz', 'THelperNoArgs', 'ArityNoArgs.pas', '(A: Integer)')];
      const target = methodNamed(nodes, 'Baz', '(A, B, C: Integer)').id;
      const steps: Step[] = [{ fn: 'gatePascalCall', ref: callAt('NoArgsCaller.pas', posOf(files, 'NoArgsCaller.pas', 'Obj.Baz(1)'), 'Obj.Baz'), target }];
      expect(sequence(nodes, files, steps, 'reference')[0]).toContain('targetNodeId');
      holds(nodes, files, steps, 0);
    });

    it('a call at the first column of a with body: inside the with, so its subject\'s member is reached', () => {
      const files: Files = {
        'WithEdge.pas': ['unit WithEdge;', 'interface', 'type', '  TItem = class', '  end;', '  THelpItem = class helper for TItem', '    procedure Deep;', '  end;',
          '  TBag = class', '    Item: TItem;', '  end;', 'var', '  Bag: TBag;', 'implementation', 'procedure THelpItem.Deep;', 'begin', 'end;', 'procedure Edges;', 'begin',
          '  with Bag do Item.Deep;', 'end;', 'end.'].join('\n'),
      };
      const nodes = nodesOfFiles(files);
      // The with statement's body starts just after its `do`: the call's column is that offset.
      const steps: Step[] = [{ fn: 'matchPascalHelperCall', ref: callAt('WithEdge.pas', posOf(files, 'WithEdge.pas', 'do Item.Deep;', 'do'.length), 'Item.Deep') }];
      expect(holdsIn(() => freshContext(nodes, files), steps)).not.toEqual(['undefined']);
    });

    it('a call at the end offset of its with statement: outside the with, which ends there', () => {
      const files: Files = {
        'WithEdge.pas': ['unit WithEdge;', 'interface', 'type', '  TItem = class', '  end;', '  THelpItem = class helper for TItem', '    procedure Deep;', '  end;',
          '  TBag = class', '    Item: TItem;', '  end;', 'var', '  Bag: TBag;', 'implementation', 'procedure THelpItem.Deep;', 'begin', 'end;', 'procedure Edges;', 'begin',
          '  with Bag do Item.Deep;', 'end;', 'end.'].join('\n'),
      };
      const nodes = nodesOfFiles(files);
      // The statement ends at its `;`, the column of that character.
      const steps: Step[] = [{ fn: 'matchPascalHelperCall', ref: callAt('WithEdge.pas', posOf(files, 'WithEdge.pas', 'do Item.Deep;', 'do Item.Deep'.length), 'Item.Deep') }];
      expect(holdsIn(() => freshContext(nodes, files), steps)).toEqual(['undefined']);
    });

    it('a call on the header line of a routine after an open with statement: the with ends where that header starts', () => {
      const files: Files = {
        'WithReset.pas': ['unit WithReset;', 'interface', 'type', '  TBag = class', '    procedure Zap(N: Integer);', '  end;', 'var', '  Bag: TBag;', 'implementation',
          'procedure TBag.Zap(N: Integer);', 'begin', 'end;', 'procedure Edges;', 'begin', '  with Bag do', '    Zap(1)', 'procedure Next(N: Integer = Zap(2)); begin end;',
          'end.'].join('\n'),
      };
      const nodes = nodesOfFiles(files);
      const target = methodNamed(nodes, 'Zap', '(N: Integer)').id;
      const steps: Step[] = [{ fn: 'gatePascalCall', ref: callAt('WithReset.pas', posOf(files, 'WithReset.pas', 'Zap(2)'), 'Zap'), target }];
      expect(holdsIn(() => freshContext(nodes, files), steps)).toEqual(['null']);
    });

    it('a with statement left open by an asm block of an earlier routine: the next routine\'s with still opens', () => {
      const files: Files = {
        'AsmLeft.pas': ['unit AsmLeft;', 'interface', 'type', '  TBag = class', '    procedure Zap(N: Integer);', '  end;', 'var', '  Bag: TBag;', 'implementation',
          'procedure TBag.Zap(N: Integer);', 'begin', 'end;', 'procedure Leftover;', 'asm', '  mov eax, 1', 'procedure Runner;', 'begin', '  with Bag do', '  begin',
          '    Zap(1);', '  end;', 'end;', 'end.'].join('\n'),
      };
      const nodes = nodesOfFiles(files);
      const target = methodNamed(nodes, 'Zap', '(N: Integer)').id;
      const steps: Step[] = [{ fn: 'gatePascalCall', ref: callAt('AsmLeft.pas', posOf(files, 'AsmLeft.pas', 'Zap(1);'), 'Zap'), target }];
      expect(holdsIn(() => freshContext(nodes, files), steps)).toEqual(['kept']);
    });

    it('a with statement written inside an asm block: the block\'s words are not statements', () => {
      const files: Files = {
        'AsmWith.pas': ['unit AsmWith;', 'interface', 'type', '  TBag = class', '    procedure Zap(N: Integer);', '  end;', 'var', '  Bag: TBag;', 'implementation',
          'procedure TBag.Zap(N: Integer);', 'begin', 'end;', 'procedure Fast;', 'asm', '  with Bag do Zap(1)', '  end;', 'end;', 'end.'].join('\n'),
      };
      const nodes = nodesOfFiles(files);
      const target = methodNamed(nodes, 'Zap', '(N: Integer)').id;
      const steps: Step[] = [{ fn: 'gatePascalCall', ref: callAt('AsmWith.pas', posOf(files, 'AsmWith.pas', 'Zap(1)'), 'Zap'), target }];
      expect(holdsIn(() => freshContext(nodes, files), steps)).toEqual(['null']);
    });

    it('a paren-less name with no index of routine names: the routine is found all the same', () => {
      const files: Files = {
        'NameIndex.pas': ['unit NameIndex;', 'interface', 'procedure Pick;', 'implementation', 'procedure Pick;', 'begin', 'end;',
          'procedure Use;', 'begin', '  Pick;', 'end;', 'end.'].join('\n'),
      };
      const nodes = nodesOfFiles(files);
      const steps: Step[] = [{ fn: 'matchPascalParenlessRef', ref: callAt('NameIndex.pas', posOf(files, 'NameIndex.pas', 'Pick;'), '{call}.Pick', 'references') }];
      const want = holdsIn(() => contextWithoutNames(nodes, files), steps);
      expect(want[0]).not.toBe('null');
    });

    it('a bare call with a routine of another used unit and a routine of an include named only in a comment: the include\'s routine stands', () => {
      const files: Files = {
        'Tools.pas': ['unit Tools;', 'interface', '// {$I extras.inc}', 'function Shown: Integer;'].join('\n'),
        'extras.inc': ['function Hidden(A: Integer): Integer;', 'begin', '  Result := A;', 'end;'].join('\n'),
        'Other.pas': ['unit Other;', 'interface', 'function Hidden: Integer;', 'implementation', 'function Hidden: Integer;', 'begin', '  Result := 0;', 'end;', 'end.'].join('\n'),
        'User.pas': ['unit User;', 'interface', 'implementation', 'uses Tools, Other;', 'procedure Run;', 'begin', '  Hidden(1);', 'end;', 'end.'].join('\n'),
      };
      const nodes = nodesOfFiles(files);
      const target = nodes.find((n) => n.name === 'Hidden' && n.filePath === 'extras.inc')!.id;
      const steps: Step[] = [{ fn: 'gatePascalCall', ref: callAt('User.pas', posOf(files, 'User.pas', 'Hidden(1)'), 'Hidden'), target }];
      expect(sequence(nodes, files, steps, 'reference')[0]).toBe('kept');
      holds(nodes, files, steps, 0);
    });

    it('a chain called with arguments that ends at a field of no routine type: no call; one whose field holds a routine: the call', () => {
      const files: Files = {
        'GaugeUnit.pas': ['unit GaugeUnit;', 'interface', 'type', '  TGauge = class', '    Level: Integer;', '    OnTick: TProc;', '  end;',
          '  TDash = class', '    Gauge: TGauge;', '    procedure Paint;', '  end;', 'implementation', 'procedure TDash.Paint;', 'begin',
          '  Gauge.Level(Self);', '  Gauge.OnTick(Self);', 'end;', 'end.'].join('\n'),
      };
      const nodes = nodesOfFiles(files);
      const paint = nodes.find((n) => n.kind === 'method' && n.name === 'Paint')!.id;
      // The extractor writes the two calls with no arguments marker; a chain called with its arguments is `{args}`.
      const chainAt = (needle: string, name: string): UnresolvedRef => ({ ...callAt('GaugeUnit.pas', posOf(files, 'GaugeUnit.pas', needle), name), fromNodeId: paint });
      const steps: Step[] = [
        { fn: 'matchPascalParenlessRef', ref: chainAt('Level(Self)', '{args}.Gauge.Level') },
        { fn: 'matchPascalParenlessRef', ref: chainAt('OnTick(Self)', '{args}.Gauge.OnTick') },
      ];
      const want = sequence(nodes, files, steps, 'reference');
      expect(want[0]).toBe('null');
      expect(want[1]).toContain('targetNodeId');
      holds(nodes, files, steps, 0);
    });
  });

  describe('the route', () => {
    it('on, off and in check mode give the same graph', async () => {
      const files = WRITTEN[0]!.files;
      const off = edgeList((await indexed(files, '0')).cg);
      const on = edgeList((await indexed(files, 'on')).cg);
      const check = edgeList((await indexed(files, 'check')).cg);
      expect(on).toEqual(off);
      expect(check).toEqual(off);
      expect(off.length).toBeGreaterThan(20);
    }, 60_000);
  });

  describe('the branches', () => {
    it('every branch of every routed function answered (by the indexes above)', () => {
      takeBranches();
      const want = [
        'parenless: {call}', 'parenless: {read}', 'parenless: {ref}', 'parenless: {recv}', 'parenless: {args}', 'parenless: a chain of two',
        'parenless: a chain of three', 'parenless: a chain of four or more', 'parenless: target of a routine type', 'parenless: target of another type',
        'parenless: one link, in a class', 'parenless: one link, free', 'parenless: no routine of the name',
        'system: the System unit\'s', 'system: shadowed in scope', 'system: declared under {$ifdef}',
        'inherited: bare', 'inherited: named', 'inherited: the nearest ancestor', 'inherited: an ancestor further up', 'inherited: the overload taking the count',
        'nested: a routine nested in scope', 'nested: a routine nested two deep', 'nested: the scope around a nested caller',
        'helper: the helper\'s method', 'helper: the type\'s own method', 'helper: the overload taking the count', 'helper: inside a with',
        'with: the innermost subject\'s member', 'with: an outer subject\'s member', 'with: a local\'s declared type', 'with: an indexed element', 'with: a cast subject',
        'overload: the one the count fits',
        'gate: a call to data', 'gate: a nested routine', 'gate: a helper in scope', 'gate: what the scope declares first', 'gate: a bare call out of every scope',
        'gate: a parameter or local of the caller',
      ];
      const missing = want.filter((b) => !branchesSeen[b]);
      expect(missing).toEqual([]);
    });
  });

  describe('growth', () => {
    // The readers' ratios (the tests "… linear from 2,500 to 10,000 to 40,000 units") are judged on
    // macOS and Linux. On Windows a reading follows the memory a call touches more than its text: a
    // buffer past a size goes back to the system when it is freed and is paged in again by the next
    // call, so the time a unit steps up at that size and stays there (routineDeclares alone on a
    // quiet machine: 2.2, 35.8 and 180.1 ms for four runs at each size, where a new process reads
    // 28.6, 29.0 and 30.3 billionths of a second a unit at the same sizes and a Mac 6.8, 8.1 and
    // 7.8). The port is one source on every platform, so its growth is held where the clock
    // measures it, and on Windows those tests keep the bound on their largest size. The tests on
    // whole projects and on a view handed over judge their ratios on every platform.
    const READER_RATIOS = process.platform !== 'win32';
    /**
     * Times at each size judged by the least of each: a step over x10 (and the
     * largest over `bound`, when one is given) is measured again until it is
     * not, six times more at most, so a machine under load does not decide.
     * `ratios` false: the steps are not judged, the bound alone.
     */
    function judgeGrowth(label: string, count: number, measure: (k: number) => number, bound?: number, ratio = 10, ratios = true): void {
      const least = Array.from({ length: count }, (_, k) => measure(k));
      for (let k = 1; ratios && k < count; k++) {
        for (let again = 0; again < 6 && least[k]! / least[k - 1]! >= ratio; again++) {
          least[k - 1] = Math.min(least[k - 1]!, measure(k - 1));
          least[k] = Math.min(least[k]!, measure(k));
        }
        expect(least[k]! / least[k - 1]!, `${label} ${least.join(' / ')} ms`).toBeLessThan(ratio);
      }
      if (bound !== undefined) {
        for (let again = 0; again < 6 && least[count - 1]! >= bound; again++) least[count - 1] = Math.min(least[count - 1]!, measure(count - 1));
        expect(least[count - 1]!, `${label} ${least.join(' / ')} ms`).toBeLessThan(bound);
      }
    }
    /** Index-free: the port's time on a text read through its debug steps, at three sizes; ratios checked with a remeasure. */
    function timed(reader: string, text: string, arg: string, extra: string[] = []): number {
      const buf = Buffer.alloc(4 + 2 * text.length + extra.reduce((a, t) => a + 4 + 2 * t.length, 0));
      let at = 0;
      for (const t of [text, ...extra]) {
        buf.writeUInt32LE(t.length, at);
        at += 4;
        for (let i = 0; i < t.length; i++, at += 2) buf.writeUInt16LE(t.charCodeAt(i), at);
      }
      return Number(kernel!.debugResolveLookup!(`time:pascal:${reader}`, buf, arg));
    }
    // Generated projects at three sizes: every routed function on every reference, and the gate on each
    // call with a target other than the name's first declaration (so it reads the calling routine's own
    // declarations), on one data context and its memos (`time:pascalRunAll`).
    const { extractFromSource } = dreq(path.join(DIST, 'extraction/tree-sitter.js')) as typeof import('../src/extraction/tree-sitter');
    const unitText = (name: string, iface: string, impl: string, uses = '') =>
      `unit ${name};\n\ninterface\n${uses ? `\nuses ${uses};\n` : ''}\n${iface}\n\nimplementation\n\n${impl}\n\nend.\n`;
    const PROJECTS: [string, number[], (n: number) => Files][] = [
      ['a unit of n routines', [500, 2000, 8000], (n) => {
        const decl: string[] = [];
        const impl: string[] = [];
        for (let i = 0; i < n; i++) {
          decl.push(`procedure P${i}(A: Integer);`);
          impl.push(`procedure P${i}(A: Integer);\nvar\n  L${i}: Integer;\nbegin\n  P${(i + 1) % n}(1);\n  Q${i % 50};\nend;`);
        }
        for (let i = 0; i < 50; i++) impl.push(`procedure Q${i};\nbegin\nend;`);
        return { 'U.pas': unitText('U', decl.join('\n'), impl.join('\n\n')) };
      }],
      ['one routine of n lines', [2500, 10000, 40000], (n) => ({
        'U.pas': unitText('U', 'procedure Foo(A: Integer);\nprocedure Main;', `procedure Foo(A: Integer);\nbegin\nend;\n\nprocedure Main;\nvar\n  X: Integer;\nbegin\n${'  Foo(1);\n'.repeat(n)}end;`),
      })],
      ['n routines nested in one', [250, 1000, 4000], (n) => {
        const inner: string[] = [];
        for (let i = 0; i < n; i++) inner.push(`  procedure N${i};\n  begin\n    ${i > 0 ? `N${i - 1};` : 'Main;'}\n  end;`);
        return { 'U.pas': unitText('U', 'procedure Main;', `procedure Main;\n${inner.join('\n')}\nbegin\n  N${n - 1};\nend;`) };
      }],
      ['n routines nested in one, each calling the one below it', [250, 1000, 4000], (n) => {
        const inner: string[] = [];
        for (let i = 0; i < n; i++) inner.push(`  procedure N${i};\n  begin\n    ${i < n - 1 ? `N${i + 1};` : 'Main;'}\n  end;`);
        return { 'U.pas': unitText('U', 'procedure Main;', `procedure Main;\n${inner.join('\n')}\nbegin\n  N0;\nend;`) };
      }],
      ['n nested routines each declaring L, n with L in the outer body', [250, 1000, 4000], (n) => {
        const inner: string[] = [];
        for (let i = 0; i < n; i++) inner.push(`  procedure Q${i};\n  var\n    L: Integer;\n  begin\n  end;`);
        return {
          'U.pas': unitText('U', 'type\n  TBox = class\n    procedure Put(N: Integer);\n  end;\nprocedure Main;',
            `procedure TBox.Put(N: Integer);\nbegin\nend;\n\nprocedure Main;\nvar\n  L: TBox;\n${inner.join('\n')}\nbegin\n${Array.from({ length: n }, (_, i) => `  with L do Put(${i});`).join('\n')}\nend;`),
        };
      }],
      ['n files, each with a helper of one type it calls', [250, 1000, 4000], (n) => {
        const files: Files = { 'Base.pas': unitText('Base', 'type\n  TBase = class\n  end;', '') };
        for (let i = 0; i < n; i++) {
          files[`H${i}.pas`] = unitText(`H${i}`, `type\n  THelp${i} = class helper for TBase\n    procedure M${i};\n  end;\nprocedure Go${i};`,
            `procedure THelp${i}.M${i};\nbegin\nend;\n\nprocedure Go${i};\nvar\n  B: TBase;\nbegin\n  B.M${i};\n  B.M0;\nend;`, 'Base');
        }
        return files;
      }],
      ['with n deep', [250, 1000, 4000], (n) => ({
        'U.pas': unitText('U', 'type\n  TItem = class\n    procedure Touch;\n  end;\nprocedure Main;',
          `procedure TItem.Touch;\nbegin\nend;\n\nprocedure Main;\nvar\n  L: TItem;\nbegin\n${'  with L do begin Touch; L.Touch;\n'.repeat(n)}${'  end;'.repeat(n)}\nend;`),
      })],
      ['a hierarchy past the depth bound, n calls', [250, 1000, 4000], (n) => {
        const decl: string[] = [];
        const impl: string[] = [];
        for (let i = 0; i < 12; i++) {
          decl.push(`  T${i} = class${i ? `(T${i - 1})` : ''}\n    procedure Run(N: Integer); virtual;\n    procedure M${i};\n  end;`);
          impl.push(`procedure T${i}.Run(N: Integer);\nbegin\n${i ? '  inherited Run(N);\n' : ''}end;\n\nprocedure T${i}.M${i};\nbegin\nend;`);
        }
        decl.push('  TLeaf = class(T11)\n    procedure Run(N: Integer); override;\n  end;');
        const body: string[] = [];
        for (let i = 0; i < n; i++) body.push(`  M${i % 12};\n  Run(${i});\n  inherited Run(${i});`);
        impl.push(`procedure TLeaf.Run(N: Integer);\nbegin\n${body.join('\n')}\nend;`);
        return { 'U.pas': unitText('U', `type\n${decl.join('\n')}`, impl.join('\n\n')) };
      }],
      ['n overloads of one name', [250, 1000, 4000], (n) => {
        const decl: string[] = [];
        const impl: string[] = [];
        for (let i = 0; i < n; i++) {
          decl.push(`procedure Run(A: T${i}); overload;`);
          impl.push(`procedure Run(A: T${i});\nbegin\nend;`);
        }
        return { 'U.pas': unitText('U', `${decl.join('\n')}\nprocedure Main;`, `${impl.join('\n')}\n\nprocedure Main;\nbegin\n${'  Run(X);\n'.repeat(n)}end;`) };
      }],
      ['a unit using n units', [50, 200, 800, 2000], (n) => {
        const files: Files = {};
        const names: string[] = [];
        const calls: string[] = [];
        for (let i = 0; i < n; i++) {
          files[`U${i}.pas`] = unitText(`U${i}`, `procedure R${i};`, `procedure R${i};\nbegin\nend;`);
          names.push(`U${i}`);
          calls.push(`  R${i};\n  R${i}();`);
        }
        files['Main.pas'] = unitText('Main', 'procedure Go;', `procedure Go;\nbegin\n${calls.join('\n')}\nend;`, names.join(', '));
        return files;
      }],
      ['a unit using n units that each declare the name it calls', [50, 200, 800], (n) => {
        const files: Files = {};
        const names: string[] = [];
        for (let i = 0; i < n; i++) {
          files[`V${i}.pas`] = unitText(`V${i}`, 'procedure R;', 'procedure R;\nbegin\nend;');
          names.push(`V${i}`);
        }
        files['Main.pas'] = unitText('Main', 'procedure Go;', `procedure Go;\nbegin\n${'  R;\n  R();\n'.repeat(n)}end;`, names.join(', '));
        return files;
      }],
      ['n helpers, each in a file of its own', [250, 1000, 4000], (n) => {
        const files: Files = { 'Base.pas': unitText('Base', 'type\n  TBase = class\n  end;', '') };
        const names: string[] = ['Base'];
        const calls: string[] = [];
        for (let i = 0; i < n; i++) {
          files[`H${i}.pas`] = unitText(`H${i}`, `type\n  THelp${i} = class helper for TBase\n    procedure M${i};\n  end;`, `procedure THelp${i}.M${i};\nbegin\nend;`, 'Base');
          names.push(`H${i}`);
          calls.push(`  B.M${i};`);
        }
        files['Main.pas'] = unitText('Main', 'procedure Go;', `procedure Go;\nvar\n  B: TBase;\nbegin\n${calls.join('\n')}\nend;`, names.join(', '));
        return files;
      }],
      ['calls on one line of n bytes', [16384, 65536, 262144], (n) => ({
        'U.pas': unitText('U', 'procedure A(N: Integer);\nprocedure Main;', `procedure A(N: Integer);\nbegin\nend;\n\nprocedure Main;\nbegin\n${'A(1); A; '.repeat(Math.floor(n / 9))}\nend;`),
      })],
      ['n routines, each with a local L and a with L (one name declared on n lines)', [2000, 8000, 32000], (n) => {
        const routines: string[] = [];
        for (let i = 0; i < n; i++) routines.push(`procedure P${i};\nvar\n  L: TItem;\nbegin\n  with L do Put(${i});\nend;`);
        return { 'U.pas': unitText('U', 'type\n  TItem = class\n    procedure Put(N: Integer);\n  end;\nprocedure Put(N: Integer);',
          `procedure TItem.Put(N: Integer);\nbegin\nend;\nprocedure Put(N: Integer);\nbegin\nend;\n\n${routines.join('\n')}`) };
      }],
    ];
    const framed = (texts: string[]) => {
      const buf = Buffer.alloc(texts.reduce((a, t) => a + 4 + 2 * t.length, 0));
      let at = 0;
      for (const t of texts) {
        buf.writeUInt32LE(t.length, at);
        at += 4;
        for (let i = 0; i < t.length; i++, at += 2) buf.writeUInt16LE(t.charCodeAt(i), at);
      }
      return buf;
    };
    function runInput(files: Files): Buffer {
      const nodes: Node[] = [];
      const refs: Record<string, unknown>[] = [];
      for (const [f, t] of Object.entries(files)) {
        const r = extractFromSource(f, t);
        nodes.push(...r.nodes.map((n) => ({ ...n, updatedAt: 0 })));
        for (const x of r.unresolvedReferences) {
          refs.push({ fromNodeId: x.fromNodeId, referenceName: x.referenceName, referenceKind: x.referenceKind, line: x.line, column: x.column, filePath: x.filePath ?? f, language: 'pascal' });
        }
      }
      // The gate's target: a routine of the file other than the call's caller and the name's own.
      const routines = nodes.filter((n) => n.kind === 'function' || n.kind === 'method');
      for (const r of refs) {
        if (r.referenceKind !== 'calls') continue;
        const last = String(r.referenceName).split('.').pop()!.toLowerCase();
        const other = routines.find((n) => n.filePath === r.filePath && n.id !== r.fromNodeId && n.name.toLowerCase() !== last);
        if (other) r.target = other.id;
      }
      return framed([JSON.stringify({ nodes, files }), JSON.stringify(refs)]);
    }
    for (const [shape, sizes, make] of PROJECTS) {
      it(`every routed function and the gate on ${shape}: linear from ${sizes.join(' to ')}`, () => {
        const inputs = sizes.map((n) => runInput(make(n)));
        const measure = (k: number) => Math.max(Number(kernel!.debugResolveLookup!('time:pascalRunAll', inputs[k]!, '')), 2);
        expect(Number(kernel!.debugResolveLookup!('pascalRunAll', inputs[0]!, ''))).toBeGreaterThan(0);
        // The ratios hold the shape; no bound on the time itself.
        judgeGrowth(shape, sizes.length, measure, undefined, shape.startsWith('n routines, each with a local L') ? 6 : 10);
      }, 120_000);
    }

    const SHAPES: [string, string, (n: number) => string, string[]][] = [
      ['withStatements', '', (n) => 'with A do begin B; end; '.repeat(n), ['']],
      ['withStatements', 'withs before one long comment', (n) => 'with '.repeat(Math.min(n, 300)) + '{' + 'x'.repeat(n * 20), ['']],
      ['headers', '', (n) => 'procedure TFoo.Bar  ' + ' '.repeat(n * 20) + ';\n', []],
      ['strip', 'locals', (n) => '{ '.repeat(n * 10), []],
      ['strip', 'clean', (n) => '(* '.repeat(n * 10), []],
      ['localDeclaration', '', (n) => 'a.'.repeat(n * 10) + 'x:', ['x']],
      ['localDeclaration', '', (n) => 'x, '.repeat(n * 10), ['x']],
      ['routineDeclares', '', (n) => 'x , '.repeat(n * 10), ['x']],
      ['declaredValue', '', (n) => 'x, '.repeat(n * 10), ['x']],
      ['resultType', '', (n) => ')'.repeat(n * 10) + ': T;', []],
      ['defaultProperty', '', (n) => 'property x ['.repeat(n * 5), []],
      ['usesClauses', '', (n) => 'uses '.repeat(n * 5), []],
      ['includesIn', '', (n) => "{$I '".repeat(n * 5), []],
      ['callArgCount', '', (n) => 'Foo(' + "'a', ".repeat(n * 5) + '\n', ['Foo', '1', '0']],
      ['classParents', '', (n) => '= class sealed ('.repeat(n * 2), []],
      ['declaredProperty', '', (n) => 'property foo: x '.repeat(n) + '\u2028', ['foo']],
      ['declaredProperty', '', (n) => 'property foo ['.repeat(n * 2), ['foo']],
      ['declaredValue', '', (n) => 'foo: x '.repeat(n * 2) + '\u2028', ['foo']],
    ];
    for (const [reader, arg, make, extra] of SHAPES) {
      it(`${reader}${arg ? ':' + arg : ''} on ${JSON.stringify(make(1).slice(0, 24))}…: linear from 2,500 to 10,000 to 40,000 units`, () => {
        const sizes = [2500, 10000, 40000];
        // Four runs summed: one run of the smallest text takes about a millisecond, the floor's size.
        const measure = (n: number) => {
          const text = make(n);
          let total = 0;
          for (let k = 0; k < 4; k++) total += timed(reader, text, arg, extra);
          return Math.max(total, 2);
        };
        // The largest takes about 100 ms (four runs) on a quiet Mac: 3 s is thirty times that.
        judgeGrowth(reader, sizes.length, (k) => measure(sizes[k]!), 3000, 10, READER_RATIOS);
      }, 120_000);
    }

    it('a view handed over: each later call costs the same (the history goes to the reference once)', () => {
      // n small routines, each with a nested routine it calls: the view's history holds n entries. The n
      // calls, one call that defers (a declared name outside ASCII), then the n calls again, the route on:
      // each of those is the reference's, and the history must not be exported again for each.
      const fns = pascal as unknown as Record<string, (r: UnresolvedRef, c: ResolutionContext) => unknown>;
      const measure = (n: number): number => {
        const lines = ['unit U;', 'interface', 'var Ä: TProc;', 'implementation'];
        const nodes: Node[] = [];
        const add = (id: string, kind: string, name: string, qn: string, startLine: number, endLine: number, startColumn = 0): void => {
          nodes.push({ id, kind, name, qualifiedName: qn, filePath: 'U.pas', language: 'pascal', startLine, endLine, startColumn, endColumn: 0, updatedAt: 0, signature: '' } as unknown as Node);
        };
        add('m', 'module', 'U', 'U', 1, 0);
        add('v', 'variable', 'Ä', 'Ä', 3, 3, 4);
        const refs: UnresolvedRef[] = [];
        for (let k = 0; k < n; k++) {
          const s = lines.length + 1;
          lines.push(`procedure P${k};`, `  procedure Inner${k};`, '  begin', '  end;', 'begin', `  Inner${k};`, 'end;');
          add(`p${k}`, 'function', `P${k}`, `P${k}`, s, s + 6);
          add(`i${k}`, 'function', `Inner${k}`, `P${k}::Inner${k}`, s + 1, s + 3, 2);
          refs.push({ fromNodeId: `p${k}`, referenceName: `Inner${k}`, referenceKind: 'calls', line: s + 5, column: 2, filePath: 'U.pas', language: 'pascal' } as UnresolvedRef);
        }
        lines.push('end.');
        (nodes[0] as { endLine: number }).endLine = lines.length;
        const by = (key: (x: Node) => string): Map<string, Node[]> => {
          const m = new Map<string, Node[]>();
          for (const x of nodes) { const k = key(x); if (!m.has(k)) m.set(k, []); m.get(k)!.push(x); }
          return m;
        };
        const byName = by((x) => x.name), byQn = by((x) => x.qualifiedName), byKind = by((x) => x.kind), byLower = by((x) => x.name.toLowerCase());
        const byId = new Map(nodes.map((x) => [x.id, x]));
        const text = lines.join('\n');
        const ctx = {
          getNodesInFile: (f: string) => (f === 'U.pas' ? nodes : []),
          getNodesByName: (name: string) => byName.get(name) ?? [],
          getNodesByQualifiedName: (q: string) => byQn.get(q) ?? [],
          getNodesByKind: (k: string) => byKind.get(k) ?? [],
          getNodesByLowerName: (l: string) => byLower.get(l.toLowerCase()) ?? [],
          getNodeNamesOfKinds: (lang: string, kinds: string[]) => nodes.filter((x) => x.language === lang && kinds.includes(x.kind)).map((x) => x.name),
          getFileLines: (f: string) => (f === 'U.pas' ? lines : null),
          readFile: (f: string) => (f === 'U.pas' ? text : null),
          getAllFiles: () => ['U.pas'],
          getNodeById: (id: string) => byId.get(id) ?? null,
          rememberNode: () => undefined,
          fileExists: (f: string) => f === 'U.pas',
          getProjectRoot: () => '/p',
        } as unknown as ResolutionContext;
        bindKernelContext(ctx, createKernelSession(ctx));
        const all = (): number => { let hit = 0; for (const r of refs) if (fns.matchPascalNestedCall!({ ...r }, ctx)) hit++; return hit; };
        const before = process.env.CODEGRAPH_KERNEL_RESOLVE;
        process.env.CODEGRAPH_KERNEL_RESOLVE = 'on';
        try {
          expect(all()).toBe(n);
          fns.matchPascalParenlessRef!({ fromNodeId: 'p0', referenceName: '{read=Ä}.Inner0', referenceKind: 'references', line: 10, column: 2, filePath: 'U.pas', language: 'pascal' } as UnresolvedRef, ctx);
          resetKernelRouteCounts();
          const started = performance.now();
          expect(all()).toBe(n);
          const ms = performance.now() - started;
          // Every one of the later calls was handed to the reference.
          const reasons = (kernelDeferralReasons() as Record<string, Record<string, number>>).matchPascalNestedCall ?? {};
          expect(Object.values(reasons).reduce((a, c) => a + c, 0)).toBe(n);
          return Math.max(ms, 2);
        } finally {
          if (before === undefined) delete process.env.CODEGRAPH_KERNEL_RESOLVE;
          else process.env.CODEGRAPH_KERNEL_RESOLVE = before;
        }
      };
      const sizes = [500, 2000, 8000];
      judgeGrowth('the calls after a hand-over', sizes.length, (k) => measure(sizes[k]!));
    }, 240_000);
  });
});
