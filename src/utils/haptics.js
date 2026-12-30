// Small taps from the phone's haptic engine, for things a finger does on screen. Never call these for anything
// that happens by itself (the next song starting, a lock screen or remote control, sync).
// Off when the Haptics setting is off. iOS also stays silent when its own System Haptics setting is off.
import * as Haptics from 'expo-haptics';

let enabled = true;
let last = 0;
const MIN_GAP_MS = 40;   // a button inside a row, or a press handled twice, buzzes once

export const setHapticsEnabled = (on) => { enabled = !!on; };

function fire(run) {
    if (!enabled) return;
    const now = Date.now();
    if (now - last < MIN_GAP_MS) return;
    last = now;
    try { run().catch(() => { }); } catch { }
}

export const haptic = {
    tap: () => fire(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Light)),       // buttons, songs, playlists
    select: () => fire(() => Haptics.selectionAsync()),                                  // switches, tabs, grabbing a slider
    commit: () => fire(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)),   // added to or removed from the queue
    hold: () => fire(() => Haptics.impactAsync(Haptics.ImpactFeedbackStyle.Medium)),     // a hold took effect
};
