//
// Use this file to import your target's public headers that you would like to expose to Swift.
//

#import <UIKit/UIKit.h>
#import <React/RCTBridgeModule.h>
#import <React/RCTEventEmitter.h>

// Defined in AppDelegate.mm. AudioEngine.setPlayerOrientation changes this
// to let only the Player rotate.
extern UIInterfaceOrientationMask gSySlateOrientationMask;
