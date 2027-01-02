using System.Runtime.CompilerServices;
namespace Lib;
public static class T { public static string L([CallerLineNumber] int l = 0) => l.ToString(); }
public class Can {
    public string Go(object x) => T.L();
    public string Ho(long x) => T.L();
    public string Jo<U>(U x) => T.L();
    public string Ko(int x) => T.L();
    public string Lo(System.IComparable x) => T.L();
}
public static class More {
    public static string Go(this Can c, int x) => T.L();
    public static string Ho(this Can c, int x) => T.L();
    public static string Jo(this Can c, int x) => T.L();
    public static string Ko(this Can c, int x) => T.L();
    public static string Lo(this Can c, int x) => T.L();
}
