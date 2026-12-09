import { useEffect, useState } from 'react';
import {
    getCachedDeviceOrientation,
    getDeviceOrientation,
    subscribeDeviceOrientation,
} from '../native/deviceOrientation';

// Physical device orientation: 'portrait' | 'landscapeLeft' | 'landscapeRight'.
// The app itself never rotates; the Player uses this to decide whether to draw
// its content sideways. Native ignores face-up/face-down/unknown and keeps the
// last stable value, so this never flickers to a meaningless state.
export default function useDeviceOrientation() {
    const [orientation, setOrientation] = useState(getCachedDeviceOrientation);

    useEffect(() => {
        let alive = true;
        const unsubscribe = subscribeDeviceOrientation((value) => {
            if (alive) setOrientation(value);
        });
        getDeviceOrientation().then((value) => {
            if (alive && value) setOrientation(value);
        });
        return () => {
            alive = false;
            unsubscribe();
        };
    }, []);

    return orientation;
}
