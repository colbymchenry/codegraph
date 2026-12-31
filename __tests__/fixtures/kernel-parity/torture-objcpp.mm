#import <Foundation/Foundation.h>
#include <vector>
#import "Engine.h"

namespace engine {

class Counter {
 public:
  explicit Counter(int start) : value_(start) {}
  int increment() { return ++value_; }
  void report(id<Sink> sink) {
    [sink record:value_ forKey:@"counter"];
  }

 private:
  int value_;
};

}  // namespace engine

static int helperCount = 0;

/// Bridges the engine to Objective-C.
@interface EngineBridge : NSObject
@property (nonatomic, strong) NSString *label;
- (void)run;
- (NSInteger)countWith:(NSInteger)start;
@end

@implementation EngineBridge
- (void)run {
  [self countWith:3];
  [[EngineBridge alloc] init];
  NSLog(@"ran %@", self.label);
}

- (NSInteger)countWith:(NSInteger)start {
  helperCount++;
  return start + 1;
}
@end
