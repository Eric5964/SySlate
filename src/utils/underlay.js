import { useEffect, useState } from 'react';
import { Animated } from 'react-native';

// Everything under the Player (the three tabs and the mini player) shares ONE
// opacity. The Player is the only landscape screen: while it opens or rotates,
// the portrait screens underneath must not be visible for a frame, and when it
// closes they must stay hidden until the app has finished rotating back to
// portrait. 150 ms is the same short fade used for the other transient
// overlays in the app.
const FADE_MS = 150;

const opacity = new Animated.Value(1);
let hidden = false;
const listeners = new Set();

export function setUnderlayHidden(next) {
    const want = !!next;
    if (want === hidden) return;
    hidden = want;
    Animated.timing(opacity, {
        toValue: want ? 0 : 1,
        duration: FADE_MS,
        useNativeDriver: true,
    }).start();
    listeners.forEach(fn => fn(hidden));
}

export function getUnderlayHidden() {
    return hidden;
}

function subscribe(fn) {
    listeners.add(fn);
    return () => listeners.delete(fn);
}

// Used by MainLayout: the animated opacity to put on the wrapper, plus the
// current boolean (for pointerEvents / accessibility while it is hidden).
export function useUnderlayHidden() {
    const [isHidden, setIsHidden] = useState(hidden);
    useEffect(() => subscribe(setIsHidden), []);
    return { opacity, hidden: isHidden };
}
