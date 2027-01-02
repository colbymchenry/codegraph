using System;
using System.Collections.Generic;
using Domain;
using static Domain.Service;

public static class Client
{
    public static string PutNumber() => Service.Put(1); // 7
    public static string PutText() => Service.Put("a"); // 8
    public static string PutVerbatim() => Service.Put(@"a"); // 8
    public static string PutRaw() => Service.Put("""a"""); // 8
    public static string PutInterpolated() => Service.Put($"a{1}"); // 8
    public static string PutImported() => Put("a"); // 8
    public static string PutNamed() => Service.Put(x: 1); // 7
    public static string SwapNumber() => Service.Swap(1); // 10
    public static string SwapText() => Service.Swap("a"); // 9
    public static string CountOne() => Service.Count(1); // 11
    public static string CountTwo() => Service.Count(1, 2); // 12
    public static string CountUnread() => Service.Count(int.Parse("1"), int.Parse("2")); // 12
    public static string RealOfWhole() => Service.Real(1); // 14
    public static string RealOfDouble() => Service.Real(1.0); // 13
    public static string RealOfSingle() => Service.Real(1f); // 14
    public static string NamedByX() => Service.Named(x: int.Parse("1")); // 17
    public static string NamedByY() => Service.Named(y: string.Empty); // 18
    public static string BuiltNumber() => Service.Built(1); // 22 20
    public static string BuiltText() => Service.Built("a"); // 24
    public static string PayMoney() => Service.Pay(new Money(1)); // 25
    public static string PayLocal() { var money = new Money(1); return Service.Pay(money); } // 25
    public static string PayGiven() => Service.Pay(Service.Same(1)); // 25
    public static string PayText() => Service.Pay("a"); // 26
    public static string SignLetter() => Service.Sign('a'); // 27
    public static string SignDecimal() => Service.Sign(1m); // 28
    public static string SignNumber() => Service.Sign(1); // 28
    public static string SignTruth() => Service.Sign(true); // 29
    public static string FillPlace() { int place = 0; return Service.Fill(ref place); } // 30
    public static string FillText() => Service.Fill("a"); // 31
    public static string SendNumber() => new Service().Send(1); // 34
    public static string SendText() { var service = new Service(); return service.Send("a"); } // 35
    public static string SendMaybe() { Service? service = new Service(); return service?.Send("a") ?? ""; } // 35
    public static string SendBoth() => new Service().Send(1, "a"); // 36
    public static string ShowText() => Service.Show("a"); // 40
    public static string ShowNumber() => Service.Show(1); // 39
    public static string PutInherited() => new Child().Put(1); // 48
    public static string PutOwn() => new Child().Put("a"); // 61
    public static string DoOverridden() => new Child().Do(1); // 64
    public static string DoInherited() { var child = new Child(); return child.Do("a"); } // 54
    public static string WideParent() => new Parent().Wide(1); // 49
    public static string MakeOwn() => Child.Make("a"); // 65
    public static string MakeUnread() => Child.Make(string.Empty); // 65
    public static string SpreadOwn() => Child.Spread(1); // 66
    public static string LevelOwn() => new Child().Level(1); // 60
    public static string LevelParent() => new Child().Level("a"); // 47
    public static string LevelGrandparent() => new Child().Level(true); // 43
    public static string GivesDrawer() => Cupboard.At(1).Line(); // 74
    public static string GivesShelf() => Cupboard.At("a").Line(); // 77
    public static string GivesInherited() => new Wardrobe().Open(1).Line(); // 74
    public static string GivesOwn() { var given = new Wardrobe().Open("a"); return given.Line(); } // 77
    public static string KeepText() => Service.Keep("a"); // 37
    public static string WideNearer() => new Child().Wide(1); // 62
    public static string DoNearer() => new Grandchild().Do(1); // 71
    public static string WholeConstant() => Service.Whole(1); // 15
    public static string FitNearer() => new Child().Fit(1); // 63

    // What the index does not know leaves the choice open.
    public static string OpenVariable() { var x = int.Parse("1"); return Service.Put(x); } // 7
    public static string OpenHandedOn() { Func<int, string> put = Service.Put; return put(1); } // 7
    public static string OpenInherited() => new Child().Put(int.Parse("1")); // 48
    public static string OpenMatch() { var word = string.Empty; return new Child().Do(word); } // 54

    // C# compares what each argument converts to, whichever of the methods is declared first.
    public static string WriteNumber() => Widest.Write(5); // 98
    public static string WriteNumberTurned() => Narrowest.Write(5); // 111
    public static string WriteLetter() => Widest.Write('c'); // 98
    public static string WriteLetterTurned() => Narrowest.Write('c'); // 111
    public static string WriteSingle() => Widest.Write(1f); // 99
    public static string WriteDecimal() => Widest.Write(1m); // 100
    public static string WriteTruth() => Widest.Write(true); // 100
    public static string WriteText() => Narrowest.Write("a"); // 109
    public static string AddNumber() => Widest.Add(5); // 101
    public static string AddNumberTurned() => Narrowest.Add(5); // 113
    public static string AddLetter() => Widest.Add('c'); // 101
    public static string AddDouble() => Widest.Add(1.0); // 102
    public static string AddText() => Narrowest.Add("a"); // 113
    public static string BothNumbers() => Widest.Both(1, 2); // 105
    public static string BothText() => Widest.Both(1, "a"); // 103
    public static string SignOfLetter() => Counts.Sign('c'); // 117
    public static string RealOfNumber() => Counts.Real(5); // 118
    public static string RealOfReal() => Counts.Real(1.0); // 119
    public static string MaybeNumber() => Counts.Maybe(5); // 120
    public static string MaybeText() => Counts.Maybe("a"); // 121
    public static string ItemSame() => Counts.Item(1, 2); // 122
    public static string ItemWider() => Counts.Item(1, 2.0); // 122
    public static string ItemApart() => Counts.Item(1, "a"); // 123
    public static string ManyOne() => Rest.Many(5); // 126
    public static string ManyThree() => Rest.Many(1, 2, 3); // 126
    public static string SomeOne() => Rest.Some(5); // 128
    public static string SomeText() => Rest.Some("a"); // 129
    public static string FewerRest() => Rest.Fewer(1, 2, 3); // 130
    public static string FewerNone() => Rest.Fewer(1); // 131
    public static string KindText() => Rest.Kind("a", "b"); // 133
    public static string KindNumber() => Rest.Kind(1, 2); // 132
    public static string LeftNumber() => Defaults.Left(5); // 136
    public static string SameText() => Defaults.Same("a"); // 139
    public static string GenericText() => Defaults.Generic("a"); // 141
    public static string OfFsharpText() => Defaults.OfFsharp("a"); // 143
    public static string FigureCircle() => Values.Figure(new Circle()); // 149
    public static string FigureText() => Values.Figure("a"); // 150
    public static string OperatorValue() => Values.Operator(new Wrapped(1)); // 153
    public static string OptionNumber() => Values.Option(5); // 155
    public static string ReadNumber() => Values.Read(5); // 157
    public static string EqualsShape() => new Near().Equals(new Circle()); // 162
    public static string SayNumber() => new Nearer().Say(5); // 169
    public static string SayText() => new Nearer().Say("a"); // 168

    // An argument is of the type the code writes for it, or of the one the operators in it make.
    private const int Limit = 5;
    private static readonly long Total = 5;
    private static string Name => "a";
    private static List<Shape> Shapes { get; } = new List<Shape>();

    public static string GivenLocal() { long given = 5; return Given.Of(given); } // 174
    public static string GivenVar() { var given = 5L; return Given.Of(given); } // 174
    public static string GivenVarOfVar() { var first = "a"; var given = first; return Given.Of(given); } // 181
    public static string GivenParameter() { string By(uint given) => Given.Of(given); return By(1); } // 175
    public static string GivenRest() { string By(params int[] given) => Given.Of(given); return By(1, 2); } // 183
    public static string GivenField() => Given.Of(Total); // 174
    public static string GivenConstant() => Given.Of(Limit); // 173
    public static string GivenProperty() => Given.Of(Name); // 181
    public static string GivenList() => Given.Of(Shapes); // 184
    public static string GivenNullable() { int? given = 5; return Given.Of(given); } // 182
    public static string GivenText() { string given = "a"; return Given.Of(given!); } // 181
    public static string GivenPattern() { object some = 5; return some is int given ? Given.Of(given) : ""; } // 173
    public static string GivenObject() { object given = 5; return Given.Of(given); } // 188
    public static string GivenCast() => Given.Of((byte)5); // 177
    public static string GivenAs() { object some = "a"; return Given.Of(some as string); } // 181
    public static string GivenNew() => Given.Of(new List<Shape>()); // 184
    public static string GivenNewLibrary() => Given.Of(new Version(1, 2)); // 188
    public static string GivenArray() => Given.Of(new int[] { 1 }); // 183
    public static string GivenItem() { int[] some = { 1 }; return Given.Of(some[0]); } // 173
    public static string GivenCircle() { Circle given = new(); return Given.Of(given); } // 186
    public static string GivenShape() { Shape given = new Circle(); return Given.Of(given); } // 187
    public static string GivenNegative() => Given.Of(-5); // 173
    public static string GivenLeast() => Given.Of(-2147483648); // 173
    public static string GivenHex() => Given.Of(0xFFFFFFFF); // 175
    public static string GivenLong() => Given.Of(5_000_000_000); // 174
    public static string GivenUnsigned() => Given.Of(5UL); // 176
    public static string GivenSum() => Given.Of(1 + 2); // 173
    public static string GivenWiderSum() { byte some = 1; return Given.Of(some + some); } // 173
    public static string GivenMixedSum() { uint some = 1; return Given.Of(some + 1); } // 175
    public static string GivenSignedSum() { uint some = 1; int other = 1; return Given.Of(some + other); } // 174
    public static string GivenUnsignedSum() { byte some = 1; uint other = 1; return Given.Of(some * other); } // 175
    public static string GivenLetterSum() { ulong some = 1; return Given.Of('c' + some); } // 176
    public static string GivenQuotient() => Given.Of(1 / 2.0); // 178
    public static string GivenJoined() { int some = 1; return Given.Of("a" + some); } // 181
    public static string GivenComparison() { int some = 1; return Given.Of(some < 2); } // 180
    public static string GivenDenial() { bool some = true; return Given.Of(!some); } // 180
    public static string GivenTest() { object some = 1; return Given.Of(some is string); } // 180
    public static string GivenChoice() { bool some = true; return Given.Of(some ? "a" : "b"); } // 181
    public static string GivenElse() { int? some = null; return Given.Of(some ?? 1); } // 173
    public static string GivenName() => Given.Of(nameof(Limit)); // 181
    public static string GivenType() => Given.Of(typeof(int)); // 185
    public static string GivenDefault() => Given.Of(default(long)); // 174
    public static string FitsByte() => Given.Fits(5); // 189
    public static string FitsNoByte() => Given.Fits(300); // 190
    public static string FitsConstant() => Given.Fits(Limit); // 189
    public static string FitsConstantLocal() { const int given = 5; return Given.Fits(given); } // 189
    public static string FitsNoVariable() { int given = 5; return Given.Fits(given); } // 190
    public static string FitsSum() => Given.Fits(2 + 3); // 189
    public static string SignedNegative() => Given.Signed(-5); // 191
    public static string SignedLarge() => Given.Signed(200); // 192
    public static string ExtendsType() => new Money(1).Line(); // 198
    public static string ExtendsText() => "a".Line(); // 199
    public static string ExtendsBoxed() => 5.Line(); // 200
    public static string ExtendsWith() => new Money(1).Line(2); // 201
    public static string LongLast() => Long.Of(new Tuple<int, int, int, int, int, int, int, Tuple<string>>(1, 2, 3, 4, 5, 6, 7, new Tuple<string>("8"))); // 206
    public static string OperatorNoInterface() => Seen.Ordered(new Wrapped(1)); // 215
    public static string OperatorBoxed() => Seen.Boxed(new Wrapped(1)); // 218
    public static string OperatorOfInterface() => Seen.Mark(new Marked()); // 219
    public static string OperatorFromInterface() { IMark some = new Mark(); return Seen.OfMark(some); } // 221
    public static string OperatorTakesInterface() => Seen.OfMark(new Mark()); // 222
    public static string OperatorFromHeir() { INearMark some = new NearMark(); return Seen.OfMark(some); } // 221
}
