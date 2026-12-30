using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
namespace Lib;
public static class T { public static string L([CallerLineNumber] int l = 0) => l.ToString(); }
public class Bas<K> { public string Put(K x) => T.L(); }
public class Der<K> : Bas<int> { public string Put(K x) => T.L(); }
public class Q : Exception {
    public string Q1(string a, bool b = false, params int[] c) => T.L();
    public string Q2(string a, params int[] c) => T.L();
    public string Q3(string a, bool b = false, params int[] c) => T.L();
    public string Q3(string a, object b) => T.L();
}
public partial class Pt { public partial string W(int a); public string W(string a) => T.L(); }
public partial class Pt { public partial string W(int a) => T.L(); }
public class Log {
    public string Info(string m, int? code = null) => T.L();
    public string Info(object m) => T.L();
    public string Add(int k, object v) => T.L();
    public string Add<V>(int k, V v) => T.L();
    public string Eq(object a) => T.L();
    public string Eq(Log a) => T.L();
    public string Rec(Rec a) => T.L();
    public string Rec(string a) => T.L();
}
public record Rec(int A) { public static implicit operator Rec(string s) => new(1); }
public class BaseCv { public static implicit operator BaseCv(string s) => new(); }
