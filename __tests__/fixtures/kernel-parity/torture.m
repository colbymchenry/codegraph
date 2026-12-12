#import <Foundation/Foundation.h>
#import "TortureBase.h"
#include "c_helpers.h"
#import MACRO_HEADER
@import UIKit;

NS_ASSUME_NONNULL_BEGIN

@class Forward, Other;
@protocol ForwardProto;

typedef NS_ENUM(NSInteger, TortureMode) {
  TortureModeA,
  TortureModeB = 2,
  TortureModeC = TortureModeB << 1,
};

typedef NS_OPTIONS(NSUInteger, TortureOptions) {
  TortureOptionNone = 0,
  TortureOptionFast = 1 << 0,
};

// A plain C enum with a typedef name.
typedef enum { RedColor, GreenColor } ColorKind;
typedef struct { int x; Other *other; void (*callback)(Forward *f, int n); } AnonPoint;
typedef union NumberBits { int i; float f; } NumberBitsT;
typedef struct Opaque *OpaqueRef;
typedef void (^CompletionBlock)(NSError *_Nullable error);
typedef int (*ComparatorFn)(const void *, const void *);

/** A file-scope table of handlers. */
static const NSInteger kMaxRetries = 3;
NSString *const kTortureKey = @"torture-key";
static int counter, *counterPtr, counters[4];
int uninitialized;
extern void externPrototype(int x);
static struct { int depth; Other *top; } placeholderState;
static void handlerA(int x);
static void handlerB(int x);
static void (*handlerTable[])(int) = { handlerA, handlerB, &handlerA };
static const char *kLongInitializer = "0123456789012345678901234567890123456789012345678901234567890123456789012345678901234567😀89-and-more";

struct Inner {
  int value;
  Forward *forward;
#if TORTURE_FEATURE
  Other *featureOnly;
#endif
  struct { int nested; Other *deep; } anonymousMember;
  union { int asInt; Forward *asPtr; } u;
};

/// The greeter protocol.
/// It says hello.
@protocol Greeter <NSObject, NSCopying>
@required
- (void)greet;
- (NSString *)greetingFor:(NSString *)name times:(NSInteger)count;
@optional
@property (nonatomic, readonly) NSString *greeting;
int protocolGlobal;
@end

//! The base class, documented.
@interface TortureObject<ObjectType> : NSObject <Greeter, NSCoding> {
@public
  int _count;
  struct IvarStruct { int q; Other *owner; } ivarStruct;
@private
  NSString *_name;
}
@property (nonatomic, strong) NSString *name;
@property NSArray<NSString *> *items;
@property (nonatomic, copy, nullable) CompletionBlock completion;
@property (nonatomic) int first, second;
@property (weak) IBOutlet UIView *outletView;
@property (class, readonly) TortureObject *shared;
/* the delegate */
@property (nonatomic, weak) id<Greeter> delegate;
+ (instancetype)sharedObject;
- (nullable Other *)maybeOther;
- (NSArray<Forward *> *)forwards;
- (id<Greeter>)greeterObject;
- (Other<Greeter> *)qualifiedOther;
- (const char *)cString;
- (unsigned int)count;
- (BOOL)isReady;
- (__kindof NSObject *)kindOf;
- (void)setValue:(int)a :(int)b;
- (void)doThing:(int)x with:(NSString *)y;
static inline int interfaceHelper(int v) { return v + 1; }
@end

@interface TortureObject (Extras)
- (void)extraMethod;
@end

@interface TortureObject ()
@property (strong) NSMutableArray *privateItems;
@end

static void handlerA(int x) {
  printf("a %d\n", x);
}

static void handlerB(int x) {
  handlerA(x);
}

/** Documented C function. */
int tortureFunction(int a, ComparatorFn cmp) {
  int (*local)(int) = (int (*)(int))handlerA;
  register_handler(handlerA, &handlerB, *counterPtr, counter);
  local(a);
  (*cmp)(NULL, NULL);
  struct Point2 { int k; Other *o; } pt;
  struct { int unnamed; } unnamedLocal;
  typedef struct { int t; } LocalTypedef;
  @interface LocalClass : NSObject
  @property int localProp;
  @end
  @protocol LocalProto
  int localProtoVar;
  @end
  return a;
}

// impl comment
@implementation TortureObject
@synthesize name = _name;
static NSString *const kImplKey = @"impl";
static int implCounter = 0;

/// sharedObject doc
+ (instancetype)sharedObject {
  static TortureObject *shared = nil;
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    shared = [[TortureObject alloc] init];
  });
  return shared;
}

// greet doc line 1
// greet doc line 2
- (void)greet {
  NSLog(@"hi %@ 😀", self.name);
  [self doThing:1 with:@"x"];
  [super greet];
  [[TortureObject alloc] init];
  [TortureObject sharedObject];
  [[TortureObject sharedObject] greet];
  [[TortureObject sharedObject] doThing:2 with:@"y"];
  [[self maybeOther] description];
  [self.delegate greet];
  [self.items objectAtIndex:0];
  [@"literal" length];
  [NSString stringWithFormat:@"%d", [self count]];
  [self doThing:3 /* first */ with:/* second */ @"z"];
  helper(3, handlerA);
  self.completion(nil);
  self.delegate.greeting.length;
  [_name length];
  SEL s = @selector(greet);
  SEL t = @selector(doThing:with:);
  [self performSelector:@selector(greet) withObject:nil];
  void (^blk)(int) = ^(int z) { [self greetingFor:@"b" times:z]; handlerB(z); };
  blk(4);
  ^{ handlerA(5); }();
  struct Callbacks cbs = { .onEvent = handlerA, .onError = handlerB };
  cbs.onEvent = handlerB;
  _count = _count;
  @interface MethodLocalClass : NSObject
  @end
  @protocol MethodLocalProto
  int methodLocalProtoVar;
  @end
}

- (nullable Other *)maybeOther {
  return [Other new];
}

- (void)setValue:(int)a :(int)b {
  handlerA(a + b);
}

- (void)doThing:(int)x with:(NSString *)y {
  tortureFunction(x, NULL);
}

#if TORTURE_FEATURE
- (void)featureMethod {
  handlerB(1);
}
#endif

void implFunction(int v) {
  handlerA(v);
}

struct ImplStruct { int s; Other *o; };
typedef struct { int u; } ImplTypedef;
@end

@implementation TortureObject (Extras)
- (void)extraMethod {
  [self greet];
}
@end

@implementation Undeclared
- (void)run {
  [super run];
}
+ (void)classRun {
  [Undeclared classRun];
}
@end

@interface RCT_EXTERN_MODULE(TortureModule, RCTEventEmitter)
RCT_EXTERN_METHOD(start:(NSString *)name resolver:(RCTPromiseResolveBlock)resolve rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXPORT_VIEW_PROPERTY(isActive, BOOL);
+ (BOOL)requiresMainQueueSetup { return NO; }
@end

// The signature cut (100 UTF-16 units) falls inside the surrogate pair.
static const char *kSplitPair = "xxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxxx😀 tail";
void emojiLine(void) { NSLog(@"😀😀"); handlerA(7); }

NS_ASSUME_NONNULL_END
