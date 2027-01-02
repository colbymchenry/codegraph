using System;
using System.Collections.Generic;
using System.Runtime.CompilerServices;
[assembly: InternalsVisibleTo("Lib")]
namespace Low {
  public class Person {
    public string Name = "a";
    public int Age { get; set; }
    public Person() { }
    public Person(string name) { Name = name; }
    public int Older(int by) => Age + by;
    public string Older(string by) => Name + by;
    public static Person Make(string name) => new Person(name);
    internal int Hidden() => 1;
  }
  public interface IStore { Person Find(int key); }
  public enum Mode { Fast, Slow }
  public class Settings {
    public Settings() { }
    public T As<T>() where T : new() => new T();
    public T Or<T>(T other) => other;
    public List<T> All<T>(params T[] items) => new List<T>(items);
    public static T First<T>(List<T> items) => items[0];
    public TOut Read<TIn, TOut>(TIn from, Func<TIn, TOut> read) => read(from);
  }
  public class Table<TRow> {
    public TRow One;
    public Table(TRow one) { One = one; }
    public TRow Row(int at) => One;
    public TOut Map<TOut>(Func<TRow, TOut> read) => read(One);
    public Table<TOut> To<TOut>(TOut one) => new Table<TOut>(one);
  }
  public static class More {
    public static int Twice(this Person p) => p.Age * 2;
  }
}