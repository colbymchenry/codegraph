// Objective-C with parse errors, each kept local, read by the kernel from its
// UTF-16 tree (kernel-error-tree-parity.test.ts). Not compiled: a fixture.
#import <Foundation/Foundation.h>
#import "Widget.h"

/// Something that greets.
@protocol Greeter <NSObject>
- (void)greet;
@optional
@property (nonatomic) int volume;
@end

/// A widget.
@interface Widget : NSObject <Greeter>
@property (nonatomic, strong) NSString *name;
@property (nonatomic, copy) void (^onTap)(int);
- (void)render:(int)x;
+ (instancetype)shared;
@end

@interface Widget (Drawing)
- (void)draw;
@end

static NSString *const kWidgetKey = ;
static int kCount = 3;

typedef NS_ENUM(NSInteger, WidgetState) {
  WidgetStateIdle,
  WidgetStateBusy,
};

void helper(int a) {
  call(a;
}

static void onTimer(void) {}

@implementation Widget
static NSString *const kImplKey = @"impl";

/// Greets.
- (void)greet {
  [self render:1]
}

- (void)render:(int)x {
  [[Widget shared] reload];
  helper(x);
  dispatch_async(queue, ^{ [self draw]; });
  register_cb(onTimer, &onTimer, @selector(draw));
}

+ (instancetype)shared {
  return [[self alloc] init;
}
@end

@implementation Widget (Drawing)
- (void)draw {
  NSLog(@"%@", self.name);
}
@end

int after(void) { return helper(2), kCount; }
