unit BrokenWide;

{ Characters outside ASCII where a broken tree is read from the source text:
  in comments and strings before a routine's header, in a header's comment,
  in a type's string, and a stray character that breaks a statement. Café, ΣΑΣ. }

interface

type
  TPercent = 0 .. 100; // «percent»
  TArea = class(TBase)
    procedure Run(const S: string = 'é');
    procedure Bar(a: array['Σ'..'Ω'] of Byte);
  end;

procedure Start; // démarrer

implementation

procedure TArea.Run(const S: string = 'é');
begin
  Writeln('Σ');
  Go(S);
end;

procedure TArea.{ é }Bar(a: array['Σ'..'Ω'] of Byte);
begin
  Inc(Count);
  Done;
end;

procedure TOne.P;
begin
  x := 'ΣΑΣ';
  y := 1 € 2;
procedure TTwo.Q(A: TArg); // 😀
var
  a: TFoo; // ä: TNo
  b　: TBar;
begin
  a.X.Y; b.Y.Z; A.W.V;
  Café;
end;

procedure Start;
begin
  TArea.Create.Run('é');
end;

end.
