program TortureProgram;

{$APPTYPE CONSOLE}

uses
  System.SysUtils,
  Torture,
  TortureMore;

const
  BANNER_TEXT = 'torture';

var
  B: TBase;

procedure Local;
begin
  Writeln(BANNER_TEXT);
end;

begin
  B := MakeBase('main');
  B.Run;
  Local;
  Helper;
  inherited;
end.
