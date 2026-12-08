unit PreParseShapes;

{ Every construct Pascal's pre-parse hook rewrites (pascal-preparse.ts), so the
  kernel's hook and the reference's are compared on each, and the extraction
  after them. }

interface

uses
  SysUtils, Classes;

type
  TAttrs = class
  public
    procedure Attr(const [ref] AValue: Integer; [Desc('a;b')] Owner: TObject; [Weak] const Tail: string = 'x');
    function Query([MVCFromQueryString('q', '')] Q: string; const [MVCFromBody] P: TObject): Boolean;
    class operator Add(const [ref] A, B: TAttrs): TAttrs;
    property OwnsObjects;
    property Cursor default crIBeam;
    class property Color stored IsColorStored;
    property Items[Index: Integer]: Integer read GetItem;
    procedure KeyUp(var Key: Word); {$IFDEF LINUX} {$ENDIF}
  end;

  TRec = class
    AlgData: record
      case Integer of
        1: (A: Integer);
        2: (B: Byte);
    end;
    Stack: array[1..32] of record First, Last: LongInt; end;
    Packed: packed record X, Y: Integer end;
    Count: Integer;
  end;

  TTable = array[0..1] of packed record A: Integer; end;

const
  Pair: record A, B: Integer; end = (A: 1; B: 2);

procedure Walk(const AList: TList);
function Get: Integer; {$IFDEF HASINLINE}inline;{$ENDIF}

implementation

procedure TAttrs.Attr(const [ref] AValue: Integer; [Desc('a;b')] Owner: TObject; [Weak] const Tail: string = 'x');
begin
  Walk(nil);
end;

function TAttrs.Query([MVCFromQueryString('q', '')] Q: string; const [MVCFromBody] P: TObject): Boolean;
begin
  Result := Q <> '';
end;

class operator TAttrs.Add(const [ref] A, B: TAttrs): TAttrs;
begin
  Result := A;
end;

procedure TAttrs.KeyUp(var Key: Word);
{$IFDEF LINUX}
var
  Code: Byte;
{$ENDIF}
begin
  Key := 0;
end;

procedure Walk(const AList: TList);
var
  N: Integer;
begin
  for var lItem in AList do
    Inc(N);
  for var lHandle: THandle in Handles do
    Close(lHandle);
  for var I: TPair<string, TList<Integer>> in Pairs do
    Use(I);
  for var J := 0 to 3 do
    Use(J);
  try
    Walk(nil);
  except
    Log;
    raise;
  end;
  if N > 0 then Exit else raise end;
  goto quit;
quit:
end;

function Get: Integer;
begin
  Result := 1;
end;

procedure Folding(Index: Integer);
{$IFDEF FOLDING}
var
  I: Integer;
begin
  I := Index;
{$ELSE}
begin
{$ENDIF}
  Walk(nil);
end;

procedure Fast(V: Pointer);
{$IFDEF WIN32_ASM}
asm
  mov eax, 1
{$ELSE}
begin
  V := nil;
{$ENDIF}
end;

procedure Cases(Op: Integer);
var
  N: Integer;
begin
  case Op of
    1: {$IFDEF UNICODE} begin Walk(nil); end; {$ELSE} while N > 0 do Dec(N); {$ENDIF}
    2: N := 2;
  end;
  if N = 0 then {$IFDEF X} N := 1 {$ELSE} N := 2 {$ENDIF} else N := 3;
end;

procedure TryOrBegin;
begin
  {$IFDEF HASFASTTRYFINALLY} try {$ELSE} begin {$ENDIF}
    Walk(nil);
  {$IFDEF HASFASTTRYFINALLY} finally end; {$ELSE} end; {$ENDIF}
end;

end.
