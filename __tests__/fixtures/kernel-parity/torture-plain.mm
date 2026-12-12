#import <UIKit/UIKit.h>
#import "PlainView.h"

static NSString *const kPlainIdentifier = @"plain";

// A view with no C++ in its file.
@implementation PlainView

- (instancetype)initWithFrame:(CGRect)frame {
  self = [super initWithFrame:frame];
  if (self) {
    [self setupWithIdentifier:kPlainIdentifier];
  }
  return self;
}

- (void)setupWithIdentifier:(NSString *)identifier {
  self.accessibilityIdentifier = identifier;
  [self.layer setCornerRadius:4.0];
  dispatch_async(dispatch_get_main_queue(), ^{
    [self setNeedsLayout];
  });
}

@end
