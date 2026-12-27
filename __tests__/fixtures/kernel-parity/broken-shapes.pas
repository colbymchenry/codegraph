unit BrokenShapes;

{ Parse errors the reference reads around: a type the grammar cannot read
  that runs into the class after it, an implementation whose header a parse
  error ran into, a routine that never ends and swallows the routines after
  it (their headers and declarations are read from the source text), and a
  class member that never ends. }

interface

uses
  System.SysUtils, Generics.Collections;

type
  TPercent = 0 .. 100;
  TArea = class(TBase)
  private
    FCount: Integer;
  public
    procedure Run;
    property Count: Integer read FCount;
  end;
  TBits = set of 0..255;
  IArea = interface
    procedure Go;
  end;
  TBits2 = set of 0..255;
  TAreaHelper = class helper for TArea
    procedure Help;
  end;

const
  MAX_AREA = 100;

procedure Start;
procedure Stop;

implementation

procedure TArea.Run;
begin
  Go;
  Help;
  FCount := MAX_AREA;
end;

procedure Start;
var x: Integer = ;
begin
  Stop;
end;

procedure Stop;
begin
  Start;
end;

procedure TOne.P;
begin
  x := MAX_AREA;
procedure TTwo.Q(A: TArg; var B, C: TBC): TRes;
var
  a, b: TFoo;
  c : TBar.TBaz.;
  d := 1;
  f: procedure of object;
  { i: TNo; } j: (* k: TNo; *) Sys.TYes; // l: TNo
  procedure Inner(X: TX);
  var Y: TY;
  begin
    X.Go.On; a.Go.On; Y.Go.On;
  end;
var M: TM;
begin
  a.X.Y; b.Y.Z; c.Z.W; d.V.U; f.V.U; j.T.S; M.R.Q; Result.F.G;
  E := Handler; F := Handler; f := Handler; c := Handler;
  Helper;
  Value := 1;
  Y := Value;
  inherited;
  inherited Q(A);
end;
procedure TThree.R;
begin
  Baz;
  Qux.Run;
  with Obj do Delete(1);
end;

initialization
  Start;
  Area.Run;
end.
