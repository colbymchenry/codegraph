unit Torture;

{ The unit's interface: free routines, types, constants and variables. }

interface

uses
  System.SysUtils, System.Classes, Generics.Collections,
  Vcl.Forms;

const
  MAX_ITEMS = 64;
  DefaultName = 'torture';
  { a typed constant }
  Pairs: array[0..1] of Integer = (1, 2);

type
  TColor = (clRed, clGreen, clBlue);
  TSmall = Integer;
  TNotify = procedure(Sender: TObject) of object;
  TGetter = reference to function: Integer;
  TBase = class;

  IShape = interface
    ['{8F2B6E1A-0C4D-4B5E-9A7F-112233445566}']
    function Area: Double;
    procedure Scale(Factor: Double);
  end;

  /// A base class.
  TBase = class(TInterfacedObject, IShape)
  private
    FCount: Integer;
    FOnChange: TNotify;
  strict private
    FHidden: string;
  protected
    procedure DoChange; virtual;
    // Runs the thing.
    (* Twice. *)
    procedure Run(N: Integer); overload; virtual;
    procedure Run; overload; virtual;
    function Area: Double; virtual;
    procedure Scale(Factor: Double); virtual;
  public
    const Limit = MAX_ITEMS;
    constructor Create(const AName: string);
    destructor Destroy; override;
    class function Instance: TBase; static;
    class procedure Reset;
    property Count: Integer read FCount write FCount;
    property OnChange: TNotify read FOnChange write FOnChange;
  published
    property Hidden: string read FHidden;
  end;

  TDerived = class(TBase)
  public
    type
      TInner = class
        procedure Poke;
        function Value: Integer;
      end;
  private
    FItems: TList<Integer>;
    FInner: TInner;
  public
    procedure Run(N: Integer); override;
    procedure Run; override;
    function Area: Double; override;
    procedure Fire;
    procedure Handler(Sender: TObject);
  end;

  TBox<T> = class
  private
    FValue: T;
  public
    function Get: T;
    procedure Put(const AValue: T);
  end;

  TBaseHelper = class helper for TBase
    procedure Shout;
  end;

  TPointRec = record
    X, Y: Integer;
    function Len: Integer;
    class operator Add(const A, B: TPointRec): TPointRec;
  end;

  TRecHelper = record helper(TBaseHelper) for TPointRec
    function Twice: TPointRec;
  end;

var
  GlobalCount: Integer;
  GlobalName: string;

function MakeBase(const AName: string): TBase;
procedure Log(const Msg: string); overload;
procedure Log(const Msg: string; Level: Integer); overload;

implementation

uses
  System.Math;

const
  LocalLimit = 10;

{ TBase }

constructor TBase.Create(const AName: string);
begin
  inherited Create;
  FHidden := AName;
  FCount := MAX_ITEMS;
  Inc(GlobalCount);
end;

destructor TBase.Destroy;
begin
  inherited;
end;

class function TBase.Instance: TBase;
begin
  Result := TBase.Create(DefaultName);
end;

class procedure TBase.Reset;
begin
  GlobalCount := 0;
  Instance.Run;
  TBase.Instance.Run(1);
  TBase.Instance().Run(2);
end;

procedure TBase.DoChange;
begin
  if Assigned(FOnChange) then
    FOnChange(Self);
  OnChange := Handler2;
end;

procedure TBase.Run(N: Integer);
var
  I: Integer;
  S: TStringList;
begin
  for I := 0 to N - 1 do
    DoChange;
  S := TStringList.Create;
  try
    S.Add(IntToStr(N));
    S.Free;
  except
    on E: Exception do
      Log(E.Message);
  end;
end;

procedure TBase.Run;
begin
  Run(LocalLimit);
end;

function TBase.Area: Double;
begin
  Result := Count * 2.0;
end;

procedure TBase.Scale(Factor: Double);
begin
  Count := Round(Count * Factor);
end;

{ TDerived }

procedure TDerived.Run(N: Integer);
begin
  inherited Run(N);
  inherited;
  if Ready then
    Fire;
end;

procedure TDerived.Run;
begin
  inherited Run;
end;

function TDerived.Area: Double;
begin
  Result := inherited Area;
  Result := Result + FItems.Count;
end;

procedure TDerived.Fire;
var
  Local: TBase;
  Notify: TNotify;
begin
  Local := TBase.Create('x');
  Local.Run;
  Local.Run(3);
  Notify := Handler;
  OnChange := Handler;
  Self.OnChange := @Self.Handler;
  FInner.Poke;
  FItems.Add(FInner.Value);
  with Local do
  begin
    Run;
    OnChange := Handler;
  end;
  Log(@Handler);
  RegisterNotify(@MakeBase, Handler);
end;

procedure TDerived.Handler(Sender: TObject);
var
  Getter: TGetter;
begin
  Getter :=
    function: Integer
    var
      Tmp: Integer;
    begin
      Tmp := Count;
      Result := Tmp + LocalLimit;
    end;
  Log(IntToStr(Getter()));
  for var Item in FItems do
    Log(IntToStr(Item));
end;

procedure TDerived.TInner.Poke;
begin
  Value;
end;

function TDerived.TInner.Value: Integer;
begin
  Result := 1;
end;

{ TBox<T> }

function TBox<T>.Get: T;
begin
  Result := FValue;
end;

procedure TBox<T>.Put(const AValue: T);
begin
  FValue := AValue;
end;

{ TBaseHelper }

procedure TBaseHelper.Shout;
begin
  Log('!');
end;

{ TPointRec }

function TPointRec.Len: Integer;
begin
  Result := X + Y;
end;

class operator TPointRec.Add(const A, B: TPointRec): TPointRec;
begin
  Result.X := A.X + B.X;
  Result.Y := A.Y + B.Y;
end;

function TRecHelper.Twice: TPointRec;
begin
  Result := Self + Self;
end;

{ free routines }

function MakeBase(const AName: string): TBase;

  function Normalize(const S: string): string;
  begin
    Result := Trim(S);
  end;

  procedure Inner<T>;
  begin
  end;

begin
  Result := TBase.Create(Normalize(AName));
  Result.Run;
end;

procedure Log(const Msg: string);
begin
  Log(Msg, 0);
end;

procedure Log(const Msg: string; Level: Integer);
begin
  if Level > MAX_ITEMS then
    Exit;
  Writeln(Msg);
end;

procedure Helper;
var
  B: TBase;
begin
  B := MakeBase(DefaultName);
  B.Run;
  GlobalName := DefaultName;
  Ready;
  Value := Ready;
end;

{$IFDEF CPUX64}
procedure Fast(P: Pointer);
begin
  Helper;
end;
{$ELSE}
procedure Fast(P: Pointer);
begin
  Log('slow');
end;
{$ENDIF}

initialization
  GlobalCount := LocalLimit;
  Helper;

finalization
  Log('done');

end.
