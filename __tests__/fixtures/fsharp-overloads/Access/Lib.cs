using System.Runtime.CompilerServices;
namespace Lib;
public static class T { public static string L([CallerLineNumber] int l = 0) => l.ToString(); }
public class Base {
    protected string Go(int x) => T.L();
    public string Go(object x) => T.L();
    protected internal string Pi(int x) => T.L();
    public string Pi(object x) => T.L();
    private protected string Pp(int x) => T.L();
    public string Pp(object x) => T.L();
    internal string In(int x) => T.L();
    public string In(object x) => T.L();
    string None(int x) => T.L();
    public string None(object x) => T.L();
    protected static string St(int x) => T.L();
    public static string St(object x) => T.L();
}
public class Outer {
    protected class Inner { public string Go(int x) => T.L(); }
    public string Take(object x) => T.L();
}
