// Shapes of a C++ file whose tree has errors; each error kept local.
#include <vector>

namespace outer {
namespace inner {

/** A base with a pure-virtual method. */
class Base {
 public:
  virtual ~Base();
  virtual int run() = 0;
};

class Worker : public Base, private Helper<int> {
 public:
  NODISCARD int run() override { return step(1); }
  int step(int n);
  static int count;
};

int Worker::step(int n) {
  Widget w(1, 2);
  auto k = &helper<int>;
  k(n);
  a.operator + (w);
  p->operator<<(n);
  return Capital.value + n;
}

}  // namespace inner
}  // namespace outer

/* A pure-virtual method error recovery leaves outside its class. */
class Message {
#if defined(CUSTOM_VTABLE)
  void Clear() { this->clear(); }
#else
  virtual void Clear() = 0;
#endif
  BAD_MACRO virtual size_t ByteSize() const = 0;
};

struct Config { int retries; void apply() {} } config;

int tail(int x) {
  return outer::inner::Worker().run(x;
}
