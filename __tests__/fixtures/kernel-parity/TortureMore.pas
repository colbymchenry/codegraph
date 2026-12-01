unit TortureMore;

interface

uses
  Classes;

const
  WIDTH_PX = 640;
  HEIGHT_PX = 480;
  SHADOWED = 1;
  Tiny = 2;

type
  PNode = ^TNode;
  TNode = record
    Next: PNode;
    Data: Integer;
    function Copy: TNode;
  end;

  TList2 = class
  private
    function GetItem(Index: Integer): Integer;
    procedure SetItem(Index: Integer; Value: Integer);
  public
    property Items[Index: Integer]: Integer read GetItem write SetItem; default;
    function GetList: TList2;
    function Count: Integer;
    procedure Free;
  end;

  TKid = class(TList2)
  public
    procedure Touch;
    procedure Number(N: Longint); overload;
    procedure Number(const S: string); overload;
    procedure Attr(const [ref] AValue: Integer; [Desc('é😀 ü')] Owner: TObject; [Weak] const Tail: string = 'ß'); // é😀 attribute
    function Pick(const Key: string; Default: Integer = 0): Integer;
  end;

{ Returns the area. }
function Area: Integer;
function Twice2: Integer;
procedure Walk(Head: PNode);
procedure Overloaded; overload;
procedure Overloaded(A: Integer); overload;

implementation

function TList2.GetItem(Index: Integer): Integer;
begin
  Result := Index;
end;

procedure TList2.SetItem(Index: Integer; Value: Integer);
begin
end;

function TList2.GetList: TList2;
begin
  Result := Self;
end;

function TList2.Count: Integer;
begin
  Result := 0;
end;

procedure TList2.Free;
begin
end;

function TNode.Copy: TNode;
begin
  Result := Self;
end;

procedure TKid.Touch;
var
  I: Integer;
  K: TKid;
  Node: PNode;
begin
  inherited Items[0] := 5;
  I := inherited Items[1];
  inherited GetList.Count;
  Items[GetIndex(I)].Free;
  GetList.Count;
  GetList[2];
  MD5FileSized(I).IsSame(I);
  TList<Integer>.Create;
  Node^.Copy;
  Node^.Next^.Copy;
  K := TKid.Create;
  K.GetList.Free;
  TKid.Create.GetList.Free;
  if K is TList2 then
    Number(I);
  if (Ready) and not Busy then
    Exit;
  while Pending do
    Step;
  repeat
    Step;
  until Done;
  case Kind of
    1: Step;
  end;
  for I := 0 to Limit do
    Step;
  for var Item in Source do
    Step;
  with K do
  begin
    Delete(1);
    Assign(K);
    GetList.Free;
    Touch;
  end;
  Inc(Counter);
  Dec(Counter, 2);
  Counter2 := Counter2 + 1;
  K.Number(Ord(I));
end;

procedure TKid.Number(N: Integer);
begin
  Number(IntToStr(N));
end;

procedure TKid.Number(const S: string);
begin
end;

procedure TKid.Attr(const [ref] AValue: Integer; [Desc('é😀 ü')] Owner: TObject; [Weak] const Tail: string); // é😀 attribute
begin
  Owner.Free;
end;

function TKid.Pick(const Key: string; Default: Integer): Integer;
begin
  Result := Default;
end;

function Area: Integer;
begin
  Result := WIDTH_PX * HEIGHT_PX;
end;

function Twice2: Integer;
begin
  Result := WIDTH_PX + SHADOWED + Tiny;
end;

procedure Walk(Head: PNode);
const
  SHADOWED = 2;
var
  P: PNode;
begin
  P := Head;
  while P <> nil do
  begin
    P^.Copy;
    P := P^.Next;
  end;
  HEIGHT_PX := SHADOWED;
end;

procedure Overloaded;
begin
  Overloaded(1);
end;

procedure Overloaded(A: Integer);
begin
  Area;
end;

procedure Stray;
begin
  Twice2;
  Area2(WIDTH_PX, HEIGHT_PX, SHADOWED, Tiny, WIDTH_PX);
end;

function Area2: Integer;
begin
  Result := Tiny + WIDTH_PX;
end;

end.
