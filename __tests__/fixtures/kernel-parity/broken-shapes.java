package com.example.shapes;

import java.util.List;
import java.util.function.Supplier;
import static com.example.Util.helper;
import ;

/** A class whose members are broken one by one; each error stays local. */
@SuppressWarnings("unchecked")
public class Shapes extends Base<String> implements Runnable, Supplier<List<String>> {
  static final int MAX_ITEMS = 10;
  private static final String PARSER = "p";
  private Runnable task = this::run;
  private int missing = ;
  int a = 1, b = ;

  /** Runs it. */
  public void run() {
    helper(MAX_ITEMS);
    List<String> items = load(;
    items.forEach(Shapes::show);
    this.task = task;
    Other.PARSER.length();
    new Thread(this::run).start();
  }

  { warmUp(MAX_ITEMS); }

  public List<String> get() {
    return Factory.create().items();
  }

  void broken( {
    call();
  }

  int noBody(int x)

  static void show(String s) {
    System.out.println(s);
  }

  Runnable anon = new Runnable() {
    @Override public void run() { inner(; }
  };
}

enum Color {
  RED, GREEN(1) { int f() { return MAX; } }, BLUE(, ;
  static final int MAX = 3;
}

interface Api extends Base, {
  int LIMIT = 5;
  void call(int x;
  default void twice() { call(LIMIT); call(LIMIT); }
}

record Point(int x, int y {
  Point { check(x); }
}

@interface Marker {
  String value( default "";
}

class Trailing {
  void f() { g(
