using System.Runtime.CompilerServices;
namespace Lib;
public static class T { public static string L([CallerLineNumber] int l = 0) => l.ToString(); }
public class Par<K> {
    public string Save(object a, int b = 1) => T.L();
    public string Save(float a, K b, params int[] c) => T.L();
    public string Keep(object a, int b) => T.L();
    public string Keep(float a, int b, params int[] c) => T.L();
    public string Hold(float a, int b = 1) => T.L();
    public string Hold(float a, int b, params int[] c) => T.L();
    public string Take(object a) => T.L();
    public string Take(float a, int b = 1) => T.L();
    public string Put(K a) => T.L();
    public string Put(object a) => T.L();
}
public class Kid : Par<int> { }
public class Item { }
public class Repo {
    public class Item { }
    public string Go(Item x) => T.L();
    public string Go(object x) => T.L();
}
public class Sub : Repo {
    public string Ho(Item x) => T.L();
    public string Ho(object x) => T.L();
}
