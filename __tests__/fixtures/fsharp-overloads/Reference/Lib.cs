using System.Runtime.CompilerServices;
namespace Lib;
public static class T { public static string L([CallerLineNumber] int l = 0) => l.ToString(); }
public class Ins {
    public string Only(in int a) => T.L();
    public string M1(int a, object b) => T.L();
    public string M1(in int a, in int b) => T.L();
    public string M2<U>(int a, int b) => T.L();
    public string M2(in int a, in int b) => T.L();
    public string M3(in int a) => T.L();
    public string M3(object a) => T.L();
    public string M4(in int a) => T.L();
    public string M4<U>(U a) => T.L();
    public string M5(in int a) => T.L();
    public string M5(long a) => T.L();
    public string M6<U>(int a, object b) => T.L();
    public string M6(in int a, in int b) => T.L();
    public string M7(in int a) => T.L();
    public string M7(int a) => T.L();
}
