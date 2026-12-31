// The methods a file's own macros define (cpp-macro-methods.ts), one shape each.
namespace google {
namespace protobuf {
class FieldDescriptor;
class Descriptor {
 public:
  absl::string_view name() const;
  int field_count() const;
  const FieldDescriptor* field(int index) const;
};
class FieldDescriptor {
 public:
  int number() const;
  const Descriptor* containing_type() const;
};

#define PROTOBUF_DEFINE_ACCESSOR(CLASS, FIELD, TYPE) \
  inline TYPE CLASS::FIELD() const { return FIELD##_; }

/* A comment in the directive: it defines nothing else. */
#define PROTOBUF_DEFINE_NAME_ACCESSOR(CLASS) /* a comment */          \
  inline absl::string_view CLASS::name() const { return n_; } // tail \
  inline int CLASS::field_count() const { return c_; }

#define PROTOBUF_DEFINE_ARRAY_ACCESSOR(CLASS, FIELD, TYPE) \
  inline TYPE CLASS::FIELD(int index) const {              \
    return FIELD##s_ + index;                              \
  }

PROTOBUF_DEFINE_NAME_ACCESSOR(Descriptor)
PROTOBUF_DEFINE_ARRAY_ACCESSOR(Descriptor, field, const FieldDescriptor*)
PROTOBUF_DEFINE_ACCESSOR(FieldDescriptor, number, int)
PROTOBUF_DEFINE_ACCESSOR(FieldDescriptor,
                         containing_type, /* c */ const Descriptor*)
PROTOBUF_DEFINE_ACCESSOR(internal::Ext, value, int)
PROTOBUF_DEFINE_ACCESSOR(Box<T>, get, T)
PROTOBUF_DEFINE_ACCESSOR(a, b)
PROTOBUF_DEFINE_ACCESSOR((a, b), c, d)
PROTOBUF_DEFINE_ACCESSOR(Str, s, "s,") PROTOBUF_DEFINE_ACCESSOR(Str, s, 'c')

#undef PROTOBUF_DEFINE_ACCESSOR
PROTOBUF_DEFINE_ACCESSOR(FieldDescriptor, number, int)
#define PROTOBUF_DEFINE_ACCESSOR(CLASS, FIELD) inline void CLASS::Set##FIELD() {}
PROTOBUF_DEFINE_ACCESSOR(FieldDescriptor, Number)
}  // namespace protobuf
}  // namespace google

#define DEFINE_ALL(C)                                       \
  C::C() {}                                                 \
  C::~C() {}                                                \
  void C::operator()() const {}                             \
  bool C::operator==(const C& o) const noexcept { return true; } \
  C& C::operator[]=(int) { return *this; }                  \
  template <class T> T C::get() const & { return T(); }     \
  [[nodiscard]] PROTOBUF_NOINLINE int C::size() const { }   \
  auto C::begin() -> iterator { }                           \
  int C::deflt() = default;                                 \
  C::C(int x) : x_(x) { }                                   \
  ::Widget::Inner C::inner() { }                            \
  int C::locked() ABSL_LOCKS_EXCLUDED(mu_) override final { }
#define VARIADIC(...) void __VA_ARGS__::f() {}
#define PASTE(a, b) int a ## b::g() { }

class Widget { public: int size() const; };
DEFINE_ALL(Widget)
PASTE(Wid, get)
VARIADIC(Widget)

namespace outer::inner {
DEFINE_ALL(Gadget)
inline namespace v1 { PASTE(Ga, dget) }
namespace { PASTE(Hid, den) }
}
extern "C" {
PASTE(In, C)
}
struct Holder {
  PASTE(In, Class)
};
void Use() {
  PASTE(In, Body)
}
#if 0
PASTE(In, Disabled)
#endif
// PASTE(In, Comment)
const char* s = "PASTE(In, String)";
const char* r = R"x(PASTE(In, Raw))x";
int n = 1'000; PASTE(After, Digits)
PASTE(Last, One) PASTE(Last, One)
