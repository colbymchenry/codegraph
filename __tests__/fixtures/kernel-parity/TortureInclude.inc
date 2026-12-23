{$IFDEF FPC}
{$MODE DELPHI}
{$ENDIF}

procedure IncProc(const S: string);
begin
  IncOther(S);
end;

function IncOther(const S: string): Integer;
begin
  Result := Length(S);
end;

begin
  IncProc('stray');
  Counter := Counter + 1;
  Inner.Go;
end
