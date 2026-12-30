using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
namespace Lib;
public static class T { public static string L([CallerLineNumber] int l = 0) => l.ToString(); }
public class Animal { }
public class Cat : Animal { }
public class Text { public static implicit operator string(Text t) => ""; public static implicit operator Text(int t) => new(); }
public class SubText : Text { }
public delegate int Del(int x);
public enum Color { Red, Blue }
public interface IBase { string Do(int x) => T.L(); }
public interface ISub : IBase { string Do(string x) => T.L(); }
public abstract class Gen<TKey> {
    public virtual string Find(TKey key) => T.L();
    public virtual string Find(TKey key, bool deep) => T.L();
}
public partial class Users : Gen<int> {
    public string Find(string name) => T.L();
}
public partial class Users {
    public override string Find(int key) => T.L();
    public string Find(Cat c) => T.L();
}
public class Svc {
    public string A(string s, int times = 1) => T.L();
    public string A(object o) => T.L();
    public string B(string s, params object[] rest) => T.L();
    public string B(object s) => T.L();
    public string C(Text t) => T.L();
    public string C(object t) => T.L();
    public string D(string t) => T.L();
    public string D(Animal t) => T.L();
    public string E(long t) => T.L();
    public string E(object t) => T.L();
    public string F<U>(U a, string b) => T.L();
    public string F(object a, object b) => T.L();
    public string G(ref int a) => T.L();
    public string G(int a) => T.L();
    public string H(string a, out int b) { b = 0; return T.L(); }
    public string H(string a, out int b, int c) { b = 0; return T.L(); }
    public string I(Animal a) => T.L();
    public string I(IEnumerable<Animal> a) => T.L();
    public string J(int? a) => T.L();
    public string J(string a) => T.L();
    public string K(in int a) => T.L();
    public string K(string a) => T.L();
    public string L(Del a) => T.L();
    public string L(string a) => T.L();
    public string M(Color a) => T.L();
    public string M(int a) => T.L();
    public string N(params string[] a) => T.L();
    public string N(string a, string b) => T.L();
    public string N(IEnumerable<string> a) => T.L();
    public string O<U>(U a) where U : Animal => T.L();
    public string O(string a) => T.L();
    public string P(string a = "", int b = 1, bool c = false) => T.L();
    public string P(int b) => T.L();
    public string Q(string a, bool b = false, params int[] c) => T.L();
    public string Q(int a) => T.L();
    public string R(Dictionary<string, int> d) => T.L();
    public string R(int d) => T.L();
    public string S(int[] d) => T.L();
    public string S(string[] d) => T.L();
    public string Tt(decimal d) => T.L();
    public string Tt(string d) => T.L();
    public string U(Func<int, int> f) => T.L();
    public string U(Action<int> f) => T.L();
    public string V(ReadOnlySpan<char> f) => T.L();
    public string V(string f) => T.L();
    public Text Name => new();
    public SubText Sub => new();
    public int? Maybe => 1;
    public int Num = 3;
    public static string St(int a) => T.L();
    public string St(string a) => T.L();
}
public class Svc2 : Svc {
    public new string E(object t) => T.L();
    public string M(long a) => T.L();
}
public class Err : Exception {
    public string One(string s) => T.L();
    public string Two(Text s) => T.L();
    public string Three(ref int s) => T.L();
    public string Four(out int s) { s = 1; return T.L(); }
}
public static class Exts {
    public static string Shout(this Svc s, int x) => T.L();
    public static string Shout(this Svc s, string x) => T.L();
    public static string D(this Svc s, int x) => T.L();
}
