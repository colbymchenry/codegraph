//
//  TortureHeader.h
//  A header the indexer reads as Objective-C (detectLanguage, by content).
//

#import <Foundation/Foundation.h>
#import "TortureBase.h"

NS_ASSUME_NONNULL_BEGIN

FOUNDATION_EXPORT NSString *const TortureHeaderErrorDomain;
FOUNDATION_EXPORT double TortureHeaderVersionNumber;

typedef NS_ERROR_ENUM(TortureHeaderErrorDomain, TortureHeaderError) {
  TortureHeaderErrorUnknown = -1,
  TortureHeaderErrorBadInput = 1,
};

typedef void (^TortureHeaderHandler)(NSData *_Nullable data, NSError *_Nullable error);

@class TortureSession;

/**
 * A delegate.
 *
 * Multi-line block comment with continuation stars.
 */
@protocol TortureHeaderDelegate <NSObject>
- (void)session:(TortureSession *)session didFinishWithError:(nullable NSError *)error;
@optional
- (BOOL)sessionShouldRetry:(TortureSession *)session;
@end

/// The session: 😀 emoji in a docstring.
@interface TortureSession : NSObject <NSSecureCoding>
@property (nonatomic, weak, nullable) id<TortureHeaderDelegate> delegate;
@property (readonly, copy) NSDictionary<NSString *, id> *userInfo;
@property (nonatomic, assign, getter=isActive) BOOL active;
- (instancetype)initWithIdentifier:(NSString *)identifier NS_DESIGNATED_INITIALIZER;
- (instancetype)init NS_UNAVAILABLE;
+ (nullable instancetype)sessionWithURL:(NSURL *)url;
- (void)startWithHandler:(TortureHeaderHandler)handler;
@end

static inline NSString *TortureHeaderDescribe(TortureSession *session) {
  return [NSString stringWithFormat:@"%@ 😀 %@", session, [session userInfo]]; NSLog(@"x");
}

NS_ASSUME_NONNULL_END
