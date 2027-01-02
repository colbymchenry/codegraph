using System.Runtime.CompilerServices;
namespace Lib;
public static class T { public static string L([CallerLineNumber] int l = 0) => l.ToString(); }
public class Base {
    public Base() { }
    public Base(string s) { }
    protected string Go(int x) => T.L();
    public string Go(object x) => T.L();
    public virtual string Name() => T.L();
}
