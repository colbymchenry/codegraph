// Objective-C outside ASCII with parse errors (policy All reads it).
#import "Café.h"

/// Ein Kästchen: 漢字.
@interface Kästchen : NSObject
@property (nonatomic, strong) NSString *naïve;
- (void)zeichne:(int)größe;
@end

static NSString *const kGruß = @"grüß 😀";
static NSString *const kLeer = ;

@implementation Kästchen
- (void)zeichne:(int)größe {
  [self male:größe mit:@"é"
  hilfe(größe);
}

- (void)male:(int)a mit:(NSString *)b {
  NSLog(@"%@ 漢", b);
}
@end

void hilfe(int x) { [[Kästchen neu] zeichne:x]; }
