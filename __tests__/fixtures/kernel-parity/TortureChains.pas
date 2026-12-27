unit TortureChains;

interface

type
  TNode = class
    procedure Walk;
    procedure Run; virtual;
  end;
  TKid = class(TNode)
    procedure Run; override;
  end;

implementation

procedure TNode.Walk;
var
  L: TNode;
begin
  X := A.B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9().B0().B1().B2().B3().B4().B5().B6().B7().B8().B9();
  A.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9.B0.B1.B2.B3.B4.B5.B6.B7.B8.B9;
  Lst.N0(1).M1.N2(1).M3.N4(1).M5.N1(1).M0.N3(1).M2.N0(1).M4.N2(1).M6.N4(1).M1.N1(1).M3.N3(1).M5.N0(1).M0.N2(1).M2.N4(1).M4.N1(1).M6.N3(1).M1.N0(1).M3.N2(1).M5.N4(1).M0.N1(1).M2.N3(1).M4.N0(1).M6.N2(1).M1.N4(1).M3.N1(1).M5.N3(1).M0.N0(1).M2.N2(1).M4.N4(1).M6.N1(1).M1.N3(1).M3.N0(1).M5.N2(1).M0.N4(1).M2.N1(1).M4.N3(1).M6.N0(1).M1.N2(1).M3.N4(1).M5.N1(1).M0.N3(1).M2.N0(1).M4.N2(1).M6.N4(1).M1.N1(1).M3.N3(1).M5.N0(1).M0.N2(1).M2.N4(1).M4.N1(1).M6.N3(1).M1.Go(2);
  P^.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Next^.V0.Next^.V1.Next^.V2.Done;
  L.Child(0).Child(1).Child(2).Child(3).Child(4).Child(5).Child(6).Child(7).Child(8).Child(9).Child(10).Child(11).Child(12).Child(13).Child(14).Child(15).Child(16).Child(17).Child(18).Child(19).Child(20).Child(21).Child(22).Child(23).Child(24).Child(25).Child(26).Child(27).Child(28).Child(29).Child(30).Child(31).Child(32).Child(33).Child(34).Child(35).Child(36).Child(37).Child(38).Child(39).Child(40).Child(41).Child(42).Child(43).Child(44).Child(45).Child(46).Child(47).Child(48).Child(49).Child(50).Child(51).Child(52).Child(53).Child(54).Child(55).Child(56).Child(57).Child(58).Child(59).Child(60).Child(61).Child(62).Child(63).Child(64).Child(65).Child(66).Child(67).Child(68).Child(69).Child(70).Child(71).Child(72).Child(73).Child(74).Child(75).Child(76).Child(77).Child(78).Child(79).Run;
  Self.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Owner0.Owner1.Owner2.Owner3.Walk();
  with L do
    Parent.Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Sub0().Sub1().Sub2().Run;
end;

procedure TNode.Run;
begin
end;

procedure TKid.Run;
begin
  inherited Run;
  Y := inherited Make.Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0().Then1().Then2().Then0();
end;

end.
