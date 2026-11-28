import React from 'react';
import { View } from 'react-native';

// No longer has a gesture of its own. Going back by swiping is the navigation stack's own gesture, answering on the
// whole width of the screen (App.js), exactly like the Player's swipe-down but sideways. This stays as a plain View
// so the screens that wrap their blank areas in it need no change.
export default function BackSwipeZone({ onBack, navigation, dragX, children, ...rest }) {
    return <View collapsable={false} {...rest}>{children}</View>;
}
