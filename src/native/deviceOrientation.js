import { NativeModules, NativeEventEmitter } from 'react-native';

// Thin wrapper around the native device-orientation report (AudioEngine's
// getDeviceOrientation / DeviceOrientationChanged event). This is the physical
// orientation of the phone, not the app's interface orientation: the app is
// portrait-only, so the Player can use this to know when to draw its own
// content sideways.
const { AudioEngine } = NativeModules;
const emitter = AudioEngine ? new NativeEventEmitter(AudioEngine) : null;

const LANDSCAPE = new Set(['landscapeLeft', 'landscapeRight']);
const VALID = new Set(['portrait', 'landscapeLeft', 'landscapeRight']);

let lastKnown = 'portrait';

export function isLandscapeOrientation(value) {
    return LANDSCAPE.has(value);
}

// Last value seen, so a screen opened right after a change can start on the
// right frame instead of flashing the old one.
export function getCachedDeviceOrientation() {
    return lastKnown;
}

export async function getDeviceOrientation() {
    try {
        const value = await AudioEngine?.getDeviceOrientation?.();
        if (VALID.has(value)) lastKnown = value;
    } catch (e) { }
    return lastKnown;
}

export function subscribeDeviceOrientation(listener) {
    if (!emitter) return () => { };
    const sub = emitter.addListener('DeviceOrientationChanged', (event) => {
        const value = event?.orientation;
        if (!VALID.has(value)) return;
        lastKnown = value;
        listener(value);
    });
    return () => sub.remove();
}
