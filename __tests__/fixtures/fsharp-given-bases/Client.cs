using static Lib.Types;

class Failed : Boom { }

static class Client
{
    static int Exception() => ByException.Of(new Boom("a")); // 93
    static int ExceptionTyped(Boom x) => ByException.Of(x); // 93
    static int ExceptionInherited() => ByException.Of(new Failed()); // 93
    static int ExceptionStructure() => ByStructure.Of(new Boom("a")); // 63
    static int ExceptionUnequal(Unequal x) => ByStructure.Of(x); // 64
    static int ExceptionCompared() => ByComparable.Of(new Boom("a")); // 61
    static int Record(Row x) => ByComparable.Of(x); // 60
    static int RecordRuns(Runs x) => ByComparable.Of(x); // 61
    static int RecordUncompared(Uncompared x) => ByComparable.Of(x); // 61
    static int RecordHolds(Holds<int> x) => ByComparable.Of(x); // 60
    static int Union(Tag x) => ByComparable.Of(x); // 60
    static int Struct(Place x) => ByComparable.Of(x); // 60
    static int Enum(Mode x) => ByComparable.Of(x); // 60
    static int EqualRecord(Row x) => ByStructure.Of(x); // 63
    static int EqualRuns(Runs x) => ByStructure.Of(x); // 64
    static int EnumBase(Mode x) => ByEnum.Of(x); // 76
    static int ValueStruct(Point x) => ByValue.Of(x); // 79
    static int DelegateBase(Change x) => ByDelegate.Of(x); // 82
    static int OfItself(Row x) => ByRow.Of(x); // 69
    static int OfItselfUnion(Tag x) => ByRow.Of(x); // 70
    static int OfItselfGeneric(Holds<string> x) => ByHolds.Of(x); // 74
    static int Format(Mode x) => ByFormat.Of(x); // 85
}
