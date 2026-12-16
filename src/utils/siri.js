import { NativeModules } from 'react-native';

// Siri & Shortcuts (App Intents). The settings live in the app's own storage (see getSiriSettings in storage.js) and are
// mirrored to the native side whenever they load or change, because an intent can run while the app's JavaScript is not
// running at all, and has to be able to read them there.
//
// The native side (AudioEngine.setSiriSettings, read by SiriIntents.swift) stores them in UserDefaults. Only the on/off
// choices below are sent, never anything about the library, the queue or what is playing. If the method is missing
// (an older native build) this does nothing and the settings still work in the app.
export function syncSiriSettings(siri) {
    try {
        const m = NativeModules.AudioEngine;
        if (m && typeof m.setSiriSettings === 'function') m.setSiriSettings(JSON.stringify(siri));
    } catch { /* settings still work in the app without the native side */ }
}
