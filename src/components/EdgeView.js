// A plain view whose native layer has allowsEdgeAntialiasing = YES (see the
// SySlateEdgeView manager in ios/SySlate/AudioEngine.m). Used for the mini
// player's progress fill so its sub-pixel movement is smooth without turning
// on the app-wide UIViewEdgeAntialiasing key. Falls back to a normal View on
// an older build.
import React from 'react';
import { requireNativeComponent, UIManager, View } from 'react-native';

const NAME = 'SySlateEdgeView';
let NativeEdgeView = null;
try {
    if (UIManager.getViewManagerConfig && UIManager.getViewManagerConfig(NAME)) {
        NativeEdgeView = requireNativeComponent(NAME);
    }
} catch { NativeEdgeView = null; }

export default function EdgeView(props) {
    if (NativeEdgeView) return <NativeEdgeView {...props} />;
    return <View {...props} />;
}
