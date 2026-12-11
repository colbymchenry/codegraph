// Every rewrite of Objective-C's pre-parse hook, for the kernel's port of it
// (kernel-preparse-parity.test.ts): React Native extern shims, Foundation enum
// macros and macros alone on their lines.
#import <Foundation/Foundation.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTViewManager.h>

NS_ASSUME_NONNULL_BEGIN

typedef NS_ENUM(NSInteger, CaptureMode) {
  CaptureModePhoto,
  CaptureModeVideo,
};

typedef NS_OPTIONS(NSUInteger, CaptureFlags) {
  CaptureFlagNone = 0,
  CaptureFlagFlash = 1 << 0,
};

typedef NS_ERROR_ENUM (CaptureErrorDomain, CaptureError) {
  CaptureErrorBusy = 1,
};

// @interface RCT_EXTERN_MODULE(Mentioned, NSObject) is only a comment.
static NSString *const kHead = @"@interface RCT_EXTERN_MODULE(InAString, NSObject)";

@interface RCT_EXTERN_MODULE(CaptureModule, RCTEventEmitter)

RCT_EXTERN_METHOD(start:(NSString *)name
                  resolver:(RCTPromiseResolveBlock)resolve
                  rejecter:(RCTPromiseRejectBlock)reject)
RCT_EXTERN_METHOD(stop)
RCT_EXTERN__BLOCKING_SYNCHRONOUS_METHOD(currentValue)
_RCT_EXTERN_REMAP_METHOD(capture, captureWithOptions:(NSDictionary *)options, NO);

+ (BOOL)requiresMainQueueSetup
{
  RCT_LOG_INFO(@"inside a method: stays");
  return NO;
}

- (NSArray<NSString *> *)supportedEvents
{
  return @[@"onCapture", @"@end"];
}

@end

@interface RCT_EXTERN_REMAP_MODULE (CaptureView, CaptureViewManager, RCTViewManager)

// Properties
RCT_EXPORT_VIEW_PROPERTY(isActive, BOOL);
RCT_EXPORT_VIEW_PROPERTY(onError, RCTDirectEventBlock) ;
RCT_REMAP_VIEW_PROPERTY(zoom, zoomFactor, NSNumber)
RCT_CUSTOM_VIEW_PROPERTY(torch, NSString, UIView)
{
  view.torch = json;
}

RCT_EXTERN_METHOD(focus:(nonnull NSNumber *)node point:(NSDictionary *)point);

@end

@interface RCT_EXTERN_MODULE(1NotAName, NSObject)
RCT_EXTERN_METHOD(left)
@end

@interface RCT_EXTERN_MODULE(NeverClosed, NSObject)
RCT_EXTERN_METHOD(unclosed:(id)x
@end

@interface CaptureHelper : NSObject
- (void)run;
@end

@implementation CaptureHelper
OF_SINGLETON_METHODS
- (void)run
{
  [self helper];
}
- (void)helper
{
  OF_UNRECOGNIZED_SELECTOR
}
@end

NS_ASSUME_NONNULL_END
