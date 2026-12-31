// Objective-C++ that the Objective-C grammar gives up on inside an
// @implementation (a brace initializer, Texture's shape): the parser leaves an
// ERROR node holding the keyword, the class's name and its method
// definitions, which are read as the class's (holdsBrokenImplementation).
#import "Engine.h"

@interface Engine : NSObject
- (void)start;
@end

@implementation Engine

+ (instancetype)engineWithParts:(NSArray *)parts
{
  return [[self alloc] initWithParts:parts];
}

- (instancetype)initWithParts:(NSArray *)parts
{
  if (!(self = [super init])) {
    return nil;
  }
  _parts = parts;
  return self;
}

- (void)start
{
  const Range r = Resolve(size, {{0,0}, maxSize});
  [self tick:r];
}

- (void)tick:(Range)r
{
  log_tick(r);
}

@end

@implementation Orphan
- (void)run { [[Engine alloc] start]; }
@end

void log_tick(Range r) { printf("%d", r.x); }
