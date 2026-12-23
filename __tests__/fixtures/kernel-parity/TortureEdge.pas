unit TortureEdge;

interface

type
  TA = class
  public
    procedure Foo;
    procedure Bar;
    procedure Gen<T>(const X: T);
    procedure Tie(A: Integer; B: string); overload;
    procedure Tie(A: Integer; B: Integer); overload;
    procedure Same; overload;
    procedure Same(A: Integer); overload;
  end;

  TB = class(TA)
  public
    FOnClick: TNotifyEvent;
    procedure Baz;
    procedure Nest(N: Integer);
  end;

implementation

procedure TA.Foo;
begin
  Total := 1 + Later;
  Helper;
end;

var
  Later: Integer;

procedure TA.Bar;
begin
  Total := Later + 2;
end;

procedure TB.Baz;
var
  Run: TProc;
begin
  Total := Later + 3;
  Run :=
    procedure
    begin
      inherited Baz;
      inherited;
    end;
  Self.OnClick := ButtonClick;
  FOnClick := ButtonClick;
  Self.FOnClick := @Self.ButtonClick;
end;

procedure TB.Nest(N: Integer);

  procedure Deeper(A, B: Integer);
  begin
    inherited;
    Nest(A);
  end;

begin
  Deeper(1, 2);
end;

procedure TA.Gen<T>(const X: T);
begin
  inherited;
end;

procedure TA.Tie(A: Longint; B: Cardinal);
begin
end;

procedure TA.Same;
begin
  Same(1);
end;

procedure TA.Same(A: Integer);
begin
end;

procedure TOther.Ghost(K: Integer);

  procedure Inside;
  begin
    Ghost(K);
  end;

begin
  Inside;
  inherited;
end;

procedure Twin;
begin
  Total := 1;
end;

const
  Between = 0;

procedure Twin;
begin
  Total := 2;
end;

procedure TA.Foo;
begin
  Foo2;
end;

end.
