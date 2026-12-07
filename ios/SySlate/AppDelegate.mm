#import "AppDelegate.h"
#import <React/RCTBundleURLProvider.h>
#import <React/RCTBridge.h>
#import <React/RCTRootView.h>
#import <React/RCTLinkingManager.h>

// The whole app is portrait unless the Player asks for landscape through
// AudioEngine.setPlayerOrientation. The plist allows both landscape
// directions, and this global is what the window's supported mask actually
// reads, so changing it at runtime is enough for iOS to rotate.
UIInterfaceOrientationMask gSySlateOrientationMask = UIInterfaceOrientationMaskPortrait;

@implementation AppDelegate

- (BOOL)application:(UIApplication *)application didFinishLaunchingWithOptions:(NSDictionary *)launchOptions
{
  NSString *bundlePath = [[NSBundle mainBundle].bundlePath stringByAppendingPathComponent:@"main.jsbundle"];
  NSURL *jsURL = [NSURL fileURLWithPath:bundlePath];

  RCTBridge *bridge = [[RCTBridge alloc] initWithBundleURL:jsURL
                                             moduleProvider:nil
                                              launchOptions:launchOptions];

  RCTRootView *rootView = [[RCTRootView alloc] initWithBridge:bridge
                                                   moduleName:@"main"
                                            initialProperties:@{}];

  rootView.backgroundColor = [UIColor colorWithRed:0.04f green:0.04f blue:0.04f alpha:1.0f];

  self.window = [[UIWindow alloc] initWithFrame:[UIScreen mainScreen].bounds];
  UIViewController *rootViewController = [UIViewController new];
  rootViewController.view = rootView;
  self.window.rootViewController = rootViewController;
  [self.window makeKeyAndVisible];

  return YES;
}

// Reads the runtime mask set by AudioEngine.setPlayerOrientation. It starts
// at portrait, so every screen except the Player stays portrait just as
// before; the Player opts into landscape for its lifetime.
- (UIInterfaceOrientationMask)application:(UIApplication *)application supportedInterfaceOrientationsForWindow:(UIWindow *)window
{
  return gSySlateOrientationMask;
}

- (BOOL)application:(UIApplication *)application openURL:(NSURL *)url options:(NSDictionary<UIApplicationOpenURLOptionsKey,id> *)options
{
  return [RCTLinkingManager application:application openURL:url options:options];
}

- (BOOL)application:(UIApplication *)application continueUserActivity:(NSUserActivity *)userActivity restorationHandler:(void (^)(NSArray * _Nullable))restorationHandler
{
  return [RCTLinkingManager application:application continueUserActivity:userActivity restorationHandler:restorationHandler];
}

@end