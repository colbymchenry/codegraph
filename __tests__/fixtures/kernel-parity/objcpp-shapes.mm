// Objective-C++ shapes the split reads: every way an item is found to be
// C++, every rewrite inside a C++ item, and the Objective-C around them.
#import <Foundation/Foundation.h>
#import "Shapes.h"
#include <vector>
#include <string>

NS_ASSUME_NONNULL_BEGIN

using namespace std;
using std::string;
class Forward;
@class Bridge;
@protocol Listener;
@protocol Renderer, Painter;

namespace shapes {
namespace detail {

template <typename T, int N = (2)>
struct Block {
  T items[N];
  T first() const noexcept { return items[0]; }
};

inline int twice(int x) { return x * 2; }

}  // namespace detail

class Engine : public Base {
 public:
  explicit Engine(int start) : value_{start}, name_("engine") {}
  virtual ~Engine() override {}
  int increment() { return ++value_; }
  Engine& operator<<(int x) { value_ += x; return *this; }
  bool operator()(int a) const { return a == value_; }
  operator bool() const { return value_ != 0; }
  void report(id<Listener> listener) {
    [listener record:value_ forKey:@"engine"];
    [[Bridge alloc] initWithValue:value_];
    NSArray *list = @[@1, @2, @(value_)];
    NSDictionary *map = @{@"a": @1, @"b": list};
    SEL sel = @selector(record:forKey:);
    const char *enc = @encode(int);
    if (@available(iOS 13, *)) {
      [listener ready];
    }
  }

 private:
  int value_;
  std::string name_;
};

}  // namespace shapes

extern "C" {
int c_entry(int x);
}

extern "C" int c_linkage(void) { return shapes::detail::twice(2); }

static int counter = 0;
static NSString *const kKey = @"key";
static auto lambda = [](int x) { return x + 1; };
static std::vector<int> numbers{1, 2, 3};
constexpr int kLimit = 1'000'000;
static const char *raw = R"(raw "string" with ) and ( )";
static const char *raw2 = u8R"delim(raw )" text)delim";

int blocks(void) {
  __weak typeof(self) weakSelf = self;
  __block int total = 0;
  void (^handler)(int) = ^(int x) { total += x; };
  int (^adder)(int, int) = ^int(int a, int b) { return a + b; };
  dispatch_async(queue, ^{ [weakSelf run]; });
  for (id item in [NSArray array]) {
    total += [item intValue];
  }
  @autoreleasepool {
    total += adder(1, 2);
  }
  @synchronized(self) {
    total++;
  }
  @try {
    [NSException raise:@"x" format:@"y"];
  } @catch (NSException *e) {
    total = -1;
  } @finally {
    total = 0;
  }
  NSString *s = (__bridge NSString *)ref;
  return total + nullptr_value(nullptr);
}

void cOnly(int x) {
  printf("%d", x);
}

void plainSend(id obj) {
  [obj run];
}

#if TARGET_OS_IPHONE
int platform() { return static_cast<int>(1); }
#else
int platform() { return static_cast<int>(2); }
#endif

int guarded(int x) {
#if DEBUG
  return x + 1;
#else
  return x;
#endif
}

template <typename T>
T maximum(T a, T b) try {
  return a > b ? a : b;
} catch (...) {
  return a;
}

/// A docstring before the class.
@interface Bridge : NSObject <Listener>
@property (nonatomic, strong) NSString *label;
- (instancetype)initWithValue:(int)value;
- (void)record:(int)value forKey:(NSString *)key;
@end

@implementation Bridge {
  shapes::Engine *_engine;
}
- (instancetype)initWithValue:(int)value {
  if ((self = [super init])) {
    _engine = new shapes::Engine(value);
  }
  return self;
}
- (void)record:(int)value forKey:(NSString *)key {
  _engine->increment();
  NSLog(@"%@ %d", key, value);
}
- (void)dealloc {
  delete _engine;
}
@end

@protocol Renderer <NSObject>
- (void)draw;
@end

int afterBlocks() { auto x = shapes::detail::twice(3); return x; }

NS_ASSUME_NONNULL_END
