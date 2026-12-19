// Tiny bridge for the play-credit hook in PlaybackContext.js.
// When the feature is OFF (the default) `isActive()` is synchronously false
// and PlaybackContext takes its original code path unchanged.

let hooks = null;

export function setSyncPlaybackHooks(next) {
    hooks = next || null;
}

export function isSyncPlaybackHooksActive() {
    return !!(hooks && hooks.active === true);
}

export async function syncBeforeLocalPlay(song, libSong) {
    if (!hooks || hooks.active !== true) return null;
    try { return await hooks.before(song, libSong); } catch { return null; }
}

export async function syncAfterLocalPlay(song, libSong, durationSec) {
    if (!hooks || hooks.active !== true) return;
    try { await hooks.after(song, libSong, durationSec); } catch { }
}
