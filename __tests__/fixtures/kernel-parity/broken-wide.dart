/// Grüße, 😀: a Dart file with a parse error and characters outside ASCII.
class Greeter {
  static const Greeting = 'Grüß Gott';

  void greet() {
    print(Greeting);
  }

  void hallo() {
    hallo2("ü😀" }

  void hallo2(String s) {
    print(s);
  }
}
