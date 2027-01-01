import AsyncStorage from '@react-native-async-storage/async-storage';
import { splitArtists, formatArtists } from './artists';
import * as FileSystem from 'expo-file-system';
import { EQ_MIN, EQ_MAX, BAND_COUNT, clampEQBand } from './eq';
import AudioEngine from '../native/AudioEngine';
import { sanitizeCustomEQ, clampPre } from './customEQ';
import { normalizeLyricSize, DEFAULT_LYRIC_SIZE } from './lyricSize';
import { rebaseSession, rebaseLastSession, sessionKey, findOldSessionKey } from './sessionPaths';

const safe = async (fn, fallback) => { try { return await fn(); } catch { return fallback; } };

// The CURRENT EQ: whatever preset was picked last. It is the only EQ that is saved
// automatically, and it does not depend on which playlist is playing, so starting a song
// from another playlist can never change or un-select it. (Per-playlist and per-song EQs
// are separate, deliberate assignments: see getPlaylistEQ / getSongEQ and the
// "EQ per playlist and song" setting.)
// `legacyPath` is only used once, for installs from before this change: they saved the
// last pick under eq:<playlist path>, so if there is no current EQ yet, that value is
// adopted as the current EQ.
export const getEQPreset = (legacyPath) => safe(async () => {
    const global = await AsyncStorage.getItem('eq:global');
    if (global !== null) return global;
    if (legacyPath) {
        const old = await AsyncStorage.getItem(`eq:${legacyPath}`);
        if (old !== null) { await AsyncStorage.setItem('eq:global', old); return old; }
    }
    return 'flat';
}, 'flat');
export const getCrossfadeEnabled = () => safe(() => AsyncStorage.getItem('crossfade_enabled').then(v => v !== 'false'), true);
export const setCrossfadeEnabled = (v) => safe(() => AsyncStorage.setItem('crossfade_enabled', String(v)), null);
export const getCrossfadeDuration = () => safe(() => AsyncStorage.getItem('crossfade_duration').then(v => v !== null ? parseFloat(v) : 4), 4);
// setCrossfadeDuration (the writer) was removed — nothing writes the old
// combined key anymore now that Skip/EndOfTrack are separate below; the
// getter stays only as their one-time migration fallback.
// Split from the single Crossfade Duration above to match Audio Ramp's
// granularity (On Skip / End of Track each get their own duration — see
// AudioEngine.swift's advance() comment for why there's no "On Play" one
// for crossfade specifically). Each new getter falls back to the OLD
// single 'crossfade_duration' value the first time it's read (before
// either new key has ever been written), so an existing install's
// already-configured duration carries over as the starting point for
// both instead of silently resetting to a fresh default of 4.
export const getCrossfadeDurationSkip = () => safe(() => AsyncStorage.getItem('crossfade_duration_skip').then(v => v !== null ? parseFloat(v) : 2), 2);
export const setCrossfadeDurationSkip = (v) => safe(() => AsyncStorage.setItem('crossfade_duration_skip', String(v)), null);
export const getCrossfadeDurationEndOfTrack = () => safe(() => AsyncStorage.getItem('crossfade_duration_eot').then(v => v !== null ? parseFloat(v) : getCrossfadeDuration()), 4);
export const setCrossfadeDurationEndOfTrack = (v) => safe(() => AsyncStorage.setItem('crossfade_duration_eot', String(v)), null);
export const getKeepPriorityOnPlaylistSwitch = () => safe(() => AsyncStorage.getItem('keep_priority_on_switch').then(v => v !== 'false'), true);
export const setKeepPriorityOnPlaylistSwitch = (v) => safe(() => AsyncStorage.setItem('keep_priority_on_switch', String(v)), null);
// When true, Album always comes from the containing folder name, same as
// before real tag reading existed — real ALBUM tag values (when found) are
// ignored entirely, not just deprioritized. Off by default now that real
// tags are read, since a genuine ALBUM tag is normally more accurate than a
// folder name, but folder structure is sometimes the more meaningful
// grouping for how a library's actually organized, hence the toggle back.
export const getAlbumFromFolder = () => safe(() => AsyncStorage.getItem('album_from_folder').then(v => v === 'true'), false);
export const setAlbumFromFolder = (v) => safe(() => AsyncStorage.setItem('album_from_folder', String(v)), null);
// Keeps the screen from auto-locking while a song is actively playing
// (paused doesn't count) — see hooks/useScreenAwake.js for where this
// actually gets applied.
// Siri & Shortcuts (App Intents). One key per switch, 'siri_<name>'. Both start off; nothing is shared with Siri until
// the person turns it on.
//   enabled  the one Siri switch (transport, shuffle, what's playing, play and queue by name)
//   locked   allow play and queue by name while the phone is locked
export const SIRI_KEYS = ['enabled', 'locked'];
export const SIRI_DEFAULTS = { enabled: false, locked: false };
export const getSiriSettings = () => safe(async () => {
    const out = { ...SIRI_DEFAULTS };
    const rows = await AsyncStorage.multiGet(SIRI_KEYS.map(k => `siri_${k}`));
    rows.forEach(([k, v]) => { if (v === 'true' || v === 'false') out[k.slice(5)] = v === 'true'; });
    return out;
}, SIRI_DEFAULTS);
export const setSiriSetting = (key, v) => safe(() => AsyncStorage.setItem(`siri_${key}`, String(!!v)), null);
export const getKeepScreenAwake = () => safe(() => AsyncStorage.getItem('keep_screen_awake').then(v => v === 'true'), false);
export const setKeepScreenAwake = (v) => safe(() => AsyncStorage.setItem('keep_screen_awake', String(v)), null);
export const getHapticsEnabled = () => safe(() => AsyncStorage.getItem('haptics').then(v => v !== 'false'), true);
export const setHapticsEnabled = (v) => safe(() => AsyncStorage.setItem('haptics', String(v)), null);
// The iOS status bar: 'show' (everywhere), 'player' (hidden only in the
// Player), 'all' (hidden everywhere). Default: show, exactly as before.
export const getStatusBar = () => safe(() => AsyncStorage.getItem('status_bar').then(v => (v === 'player' || v === 'all') ? v : 'show'), 'show');
export const setStatusBar = (v) => safe(() => AsyncStorage.setItem('status_bar', (v === 'player' || v === 'all') ? v : 'show'), null);
export const setEQPreset = (id) => safe(() => AsyncStorage.setItem('eq:global', id), null);
// "EQ per playlist and song" (off by default). Off: the current EQ plays everywhere and the
// assignments below are ignored (not deleted). On: song EQ, then playlist EQ, then current EQ.
let eqLayering = false;
const eqLayeringSubs = new Set();
export const getEQLayering = () => safe(async () => { eqLayering = (await AsyncStorage.getItem('eq_layering')) === 'true'; return eqLayering; }, false);
export const getEQLayeringCached = () => eqLayering;
export const setEQLayering = (v) => safe(async () => {
    eqLayering = !!v;
    await AsyncStorage.setItem('eq_layering', String(!!v));
    eqLayeringSubs.forEach(f => { try { f(eqLayering); } catch { } });
}, null);
export const subscribeEQLayering = (f) => { eqLayeringSubs.add(f); return () => eqLayeringSubs.delete(f); };
// An EQ chosen on purpose for a whole playlist: { "doc:Folder": presetId } (stable path, like song_eq).
export const getPlaylistEQ = () => safe(async () => {
    const v = await AsyncStorage.getItem('playlist_eq');
    let m = null;
    if (v) { try { m = JSON.parse(v); } catch { } }
    if (!m) { const b = await readBackup(); if (b?.playlist_eq && typeof b.playlist_eq === 'object') m = b.playlist_eq; }
    const out = {};
    if (m && typeof m === 'object') for (const [k, id] of Object.entries(m)) if (typeof id === 'string' && id.length < 80) out[k] = id;
    return out;
}, {});
export const setPlaylistEQ = (map) => safe(async () => {
    await AsyncStorage.setItem('playlist_eq', JSON.stringify(map || {}));
    await writeBackup({ playlist_eq: map || {} });
}, null);
// `shuffle_mode` now holds ONLY the algorithm preference (full_cycle /
// true_random / smart) and is never written as 'off' going forward — that
// used to double as the on/off flag too, which is why picking a mode in
// Settings silently turned shuffle on. Old installs may still have 'off'
// sitting in this key from before; getShuffleMode() below treats that the
// same as "no preference yet" and falls back to the default, since the
// on/off state itself now lives separately in `shuffle_on`.
export const getShuffleMode = () => safe(async () => {
    const v = await AsyncStorage.getItem('shuffle_mode');
    return (v && v !== 'off') ? v : 'full_cycle';
}, 'full_cycle');
export const setShuffleMode = (m) => safe(() => AsyncStorage.setItem('shuffle_mode', m), null);

// Whether shuffle is currently enabled, independent of which algorithm is
// selected. Falls back to reading the legacy combined `shuffle_mode` value
// on first read after updating (old 'off' -> false, any real mode -> true,
// matching what those installs actually had turned on before) — but if
// NEITHER key has ever been written (a genuinely fresh install/session,
// nothing to fall back to), this now defaults to false. It previously fell
// through to `legacy !== 'off'` even with legacy === null, which evaluates
// true — so a brand new install started shuffled with no shuffle ever
// having been turned on anywhere, the opposite of "plays in order unless
// last left on shuffle."
export const getShuffleOn = () => safe(async () => {
    const v = await AsyncStorage.getItem('shuffle_on');
    if (v !== null) return v === 'true';
    const legacy = await AsyncStorage.getItem('shuffle_mode');
    if (legacy === null) return false;
    return legacy !== 'off';
}, false);
export const setShuffleOn = (v) => safe(() => AsyncStorage.setItem('shuffle_on', String(v)), null);
// Function names say "ramp" (there's no actual overlap between two tracks —
// see the "Crossfade" comment in SettingsScreen.js). The AsyncStorage key
// strings ('crossfade', 'skip_crossfade') are deliberately left as-is even
// though the functions are renamed — changing the key itself would silently
// reset anyone's already-saved value back to default on this update, since
// AsyncStorage.getItem would just find nothing under the new key name.
export const getEndOfTrackRamp = () => safe(() => AsyncStorage.getItem('crossfade').then(v => v !== null ? parseFloat(v) : 3.0), 3.0);
export const setEndOfTrackRamp = (s) => safe(() => AsyncStorage.setItem('crossfade', String(s)), null);
export const getSkipRamp = () => safe(() => AsyncStorage.getItem('skip_crossfade').then(v => v !== null ? parseFloat(v) : 0.5), 0.5);
export const setSkipRamp = (s) => safe(() => AsyncStorage.setItem('skip_crossfade', String(s)), null);
export const getSession = (path) => safe(async () => {
    let v = await AsyncStorage.getItem(sessionKey(path));
    if (!v) {
        const old = findOldSessionKey(await AsyncStorage.getAllKeys(), path);
        if (old) v = await AsyncStorage.getItem(old);
    }
    return v ? rebaseSession(JSON.parse(v), FileSystem.documentDirectory) : null;
}, null);
export const setSession = (path, data) => safe(() => AsyncStorage.setItem(sessionKey(path), JSON.stringify(data)), null);
// Split into two distinct features per user request: this one is the
// original per-track dynamics compressor (WITHIN a track) — kept on the
// same 'vol_norm' storage key so nobody's existing setting gets reset.
// getBetweenTrackNorm/getSilenceTrim below are the new ones, both new
// keys defaulting off.
export const getWithinTrackNorm = () => safe(() => AsyncStorage.getItem('vol_norm').then(v => v === 'true'), false);
export const setWithinTrackNorm = (v) => safe(() => AsyncStorage.setItem('vol_norm', String(v)), null);

// Pre-amp: a single broadband gain in dB (-12 to +12), applied on top of
// whatever the current EQ preset already does — see AudioEngine.swift's
// setPreAmp for why this is its own native global-gain stage rather than
// an 11th band. 0 = off/unity, same meaning as a flat EQ preset.
export const getPreAmp = () => safe(() => AsyncStorage.getItem('preamp_db').then(v => v !== null ? parseFloat(v) : 0), 0);
export const setPreAmp = (v) => safe(() => AsyncStorage.setItem('preamp_db', String(v)), null);
// Spatial: stereo width in percent (100 = as recorded) and balance in percent (0 = centre, -100 left, 100 right).
export const getSpatialWidth = () => safe(() => AsyncStorage.getItem('spatial_width').then(v => { const n = v !== null ? parseFloat(v) : 100; return Number.isFinite(n) ? n : 100; }), 100);
export const setSpatialWidth = (v) => safe(() => AsyncStorage.setItem('spatial_width', String(v)), null);
export const getSpatialBalance = () => safe(() => AsyncStorage.getItem('spatial_balance').then(v => { const n = v !== null ? parseFloat(v) : 0; return Number.isFinite(n) ? n : 0; }), 0);
export const setSpatialBalance = (v) => safe(() => AsyncStorage.setItem('spatial_balance', String(v)), null);
// Mono: both ears get the same sound (the Spatial effect with its width at zero), whatever the Width slider says.
export const getMonoAudio = () => safe(() => AsyncStorage.getItem('mono_audio').then(v => v === 'true'), false);
export const setMonoAudio = (v) => safe(() => AsyncStorage.setItem('mono_audio', String(v)), null);

// Whether built-in ("premade") presets are shown in the Settings screen's
// own EQ Presets grid. Separate from hiddenPresets (which governs the
// EQModal picker) — this is purely a Settings-screen declutter switch, per
// the actual ask: "show premade presets... in the settings, not just
// enabling them." Flat is never affected by this — it's filtered out of
// the built-in id list wherever this is consumed, same as hiddenPresets.
export const getShowPremadeInSettings = () => safe(() => AsyncStorage.getItem('show_premade_settings').then(v => v !== 'false'), true);
export const setShowPremadeInSettings = (v) => safe(() => AsyncStorage.setItem('show_premade_settings', String(v)), null);
export const getBetweenTrackNorm = () => safe(() => AsyncStorage.getItem('between_track_norm').then(v => v === 'true'), false);
export const setBetweenTrackNorm = (v) => safe(() => AsyncStorage.setItem('between_track_norm', String(v)), null);
export const getSilenceTrim = () => safe(() => AsyncStorage.getItem('silence_trim').then(v => v === 'true'), false);
export const setSilenceTrim = (v) => safe(() => AsyncStorage.setItem('silence_trim', String(v)), null);
export const getAudioRamp = () => safe(() => AsyncStorage.getItem('audio_ramp').then(v => v !== null ? parseFloat(v) : 2), 2);
export const setAudioRamp = (s) => safe(() => AsyncStorage.setItem('audio_ramp', String(s)), null);
export const getRampOnPause = () => safe(() => AsyncStorage.getItem('ramp_on_pause').then(v => v === 'true'), false);
export const setRampOnPause = (v) => safe(() => AsyncStorage.setItem('ramp_on_pause', String(v)), null);
// Real gap found here, same class as playlist_sort_orders above — this is
// user-crafted data (a custom EQ preset someone built and tuned by hand)
// that can't be regenerated automatically like a song's embedded art can,
// so it's exactly the kind of thing that "resets after an update" hurts
// most. Same backup-file fallback as playlist_order/playlist_covers.
export const getCustomPresets = () => safe(async () => {
    const v = await AsyncStorage.getItem('custom_eq_presets');
    if (v) return JSON.parse(v);
    const backup = await readBackup();
    if (backup?.custom_eq_presets?.length) {
        await AsyncStorage.setItem('custom_eq_presets', JSON.stringify(backup.custom_eq_presets));
        return backup.custom_eq_presets;
    }
    return [];
}, []);
export const setCustomPresets = (p) => safe(async () => {
    await AsyncStorage.setItem('custom_eq_presets', JSON.stringify(p));
    await writeBackup({ custom_eq_presets: p });
}, null);
// Pre-amp per EQ. A custom preset carries its own `pre` field; the premade presets cannot, so theirs live here:
// { [builtInPresetId]: dB }. A preset with no value of its own falls back to the old single global pre-amp
// (getPreAmp above), so nothing changes in what you hear until you set one.
export const getBuiltinPreAmps = () => safe(async () => {
    const v = await AsyncStorage.getItem('eq_builtin_preamps');
    return v ? JSON.parse(v) : {};
}, {});
export const setBuiltinPreAmps = (o) => safe(() => AsyncStorage.setItem('eq_builtin_preamps', JSON.stringify(o)), null);
export const getHiddenPresets = () => safe(async () => {
    const v = await AsyncStorage.getItem('hidden_eq_presets');
    if (v) return JSON.parse(v);
    const backup = await readBackup();
    if (backup?.hidden_eq_presets?.length) {
        await AsyncStorage.setItem('hidden_eq_presets', JSON.stringify(backup.hidden_eq_presets));
        return backup.hidden_eq_presets;
    }
    return [];
}, []);
export const setHiddenPresets = (p) => safe(async () => {
    await AsyncStorage.setItem('hidden_eq_presets', JSON.stringify(p));
    await writeBackup({ hidden_eq_presets: p });
}, null);
// The order the user arranged the EQ presets in (list of ids). Presets not in
// it (new ones) go after, in their usual order. See eq.js sortByOrder.
export const getPresetOrder = () => safe(async () => {
    const v = await AsyncStorage.getItem('eq_preset_order');
    if (v) return JSON.parse(v);
    const backup = await readBackup();
    if (backup?.eq_preset_order?.length) {
        await AsyncStorage.setItem('eq_preset_order', JSON.stringify(backup.eq_preset_order));
        return backup.eq_preset_order;
    }
    return [];
}, []);
export const setPresetOrder = (o) => safe(async () => {
    await AsyncStorage.setItem('eq_preset_order', JSON.stringify(o));
    await writeBackup({ eq_preset_order: o });
}, null);
// Per-built-in-preset band overrides — { [builtInPresetId]: bands[] } — so
// editing a built-in preset (e.g. "Bass Boost") overwrites it in place
// instead of spinning off a separate custom preset, while still being
// resettable back to the original BUILT_IN_PRESETS values (see eq.js's
// getPresetById/mergePresetsForDisplay) without deleting the preset itself.
// Same backup fallback as the two presets lists above, same reasoning.
export const getEQOverrides = () => safe(async () => {
    const v = await AsyncStorage.getItem('eq_preset_overrides');
    if (v) return JSON.parse(v);
    const backup = await readBackup();
    if (backup?.eq_preset_overrides && Object.keys(backup.eq_preset_overrides).length) {
        await AsyncStorage.setItem('eq_preset_overrides', JSON.stringify(backup.eq_preset_overrides));
        return backup.eq_preset_overrides;
    }
    return {};
}, {});
export const setEQOverrides = (o) => safe(async () => {
    await AsyncStorage.setItem('eq_preset_overrides', JSON.stringify(o));
    await writeBackup({ eq_preset_overrides: o });
}, null);
// Custom (parametric) EQ: { enabled, bands: [{ f, g, q, t }] x10 }. See customEQ.js. Same backup-file
// fallback as the preset lists above: it is hand-tuned data that cannot be regenerated.
export const getCustomEQ = () => safe(async () => {
    const v = await AsyncStorage.getItem('custom_eq');
    if (v) return sanitizeCustomEQ(JSON.parse(v));
    const backup = await readBackup();
    if (backup?.custom_eq) {
        const c = sanitizeCustomEQ(backup.custom_eq);
        if (c) { await AsyncStorage.setItem('custom_eq', JSON.stringify(c)); return c; }
    }
    return null;
}, null);
// An EQ preset assigned to individual songs: { "doc:Folder/song.mp3": presetId }. Keyed by the stable
// (container independent) path, like playlist covers, so it survives an update or reinstall.
export const getSongEQ = () => safe(async () => {
    const v = await AsyncStorage.getItem('song_eq');
    let m = null;
    if (v) { try { m = JSON.parse(v); } catch { } }
    if (!m) { const b = await readBackup(); if (b?.song_eq && typeof b.song_eq === 'object') m = b.song_eq; }
    const out = {};
    if (m && typeof m === 'object') for (const [k, id] of Object.entries(m)) if (typeof id === 'string' && id.length < 80) out[k] = id;
    return out;
}, {});
export const setSongEQ = (map) => safe(async () => {
    await AsyncStorage.setItem('song_eq', JSON.stringify(map || {}));
    await writeBackup({ song_eq: map || {} });
}, null);
export const clearCustomEQ = () => safe(async () => { await AsyncStorage.removeItem('custom_eq'); }, null);
export const setCustomEQ = (c) => safe(async () => {
    const clean = sanitizeCustomEQ(c);
    if (!clean) return;
    await AsyncStorage.setItem('custom_eq', JSON.stringify(clean));
    await writeBackup({ custom_eq: clean });
}, null);
export const getLastSession = () => safe(() => AsyncStorage.getItem('last_session').then(v => v ? rebaseLastSession(JSON.parse(v), FileSystem.documentDirectory) : null), null);
export const setLastSession = (d) => safe(() => AsyncStorage.setItem('last_session', JSON.stringify(d)), null);

// Best-effort resilience for playlist order/covers looking inconsistent
// across app updates (reinstalls via SideStore/LiveContainer). AsyncStorage's
// underlying store may not survive an IPA reinstall the same way the
// Documents directory does — Documents is where the music library itself
// lives, which does survive — so these two are also mirrored into a small
// JSON file there on every write. If AsyncStorage ever comes back empty for
// one of them but this file has real data, it's restored automatically.
// This is a defensive backstop rather than a confirmed diagnosis of the
// exact cause — worth testing across an actual update to see if it helps.
const BACKUP_PATH = FileSystem.documentDirectory + '.syslate_settings_backup.json';
// Writes are serialized: two settings changed at nearly the same time used to read the same old file and
// each write only its own patch, so one of them silently disappeared from the backup. A failed write must
// not stop the ones queued after it, so the queue always continues.
let backupQueue = Promise.resolve();
const writeBackup = (patch) => {
    backupQueue = backupQueue.then(async () => {
        try {
            let existing = {};
            // If the file exists but cannot be read, do NOT replace it with only this patch: that would silently drop
            // every other setting the backup still holds. Keep the old file (AsyncStorage still has this value) and try
            // again on the next write, so a transient read failure is never a permanent loss of the other keys.
            let hasFile = false;
            try { const info = await FileSystem.getInfoAsync(BACKUP_PATH); hasFile = !!info?.exists; } catch { }
            if (hasFile) {
                let text = null;
                try { text = await FileSystem.readAsStringAsync(BACKUP_PATH); } catch { return; }   // unreadable right now: leave it alone
                try {
                    existing = JSON.parse(text);
                } catch {
                    // The bytes are readable but not valid JSON, so the backup is already unusable. Keep a copy of the bad
                    // file (nothing is thrown away) and start a fresh one, otherwise every later setting would be skipped
                    // forever because this file can never be read.
                    try {
                        await FileSystem.deleteAsync(BACKUP_PATH + '.corrupt', { idempotent: true });
                        await FileSystem.moveAsync({ from: BACKUP_PATH, to: BACKUP_PATH + '.corrupt' });
                    } catch { return; }
                    existing = {};
                }
                if (!existing || typeof existing !== 'object' || Array.isArray(existing)) existing = {};
            }
            await FileSystem.writeAsStringAsync(BACKUP_PATH, JSON.stringify({ ...existing, ...patch }));
        } catch { }
    });
    return backupQueue;
};
const readBackup = async () => {
    // Reads wait for a write in flight, so they never see the file half-written or a value that is about to be replaced.
    try { await backupQueue; } catch { }
    try { return JSON.parse(await FileSystem.readAsStringAsync(BACKUP_PATH)); } catch { return null; }
};

// The Playlists screen layout is kept in the Documents backup file too, like
// the order, covers and sorts, so it also comes back after an update.
export const getPlaylistViewFormat = () => safe(async () => {
    const v = await AsyncStorage.getItem('playlist_view_format');
    if (v) return v;
    const backup = await readBackup();
    if (backup?.playlist_view_format) {
        await AsyncStorage.setItem('playlist_view_format', backup.playlist_view_format);
        return backup.playlist_view_format;
    }
    return 'list';
}, 'list');
export const setPlaylistViewFormat = (f) => safe(async () => {
    await AsyncStorage.setItem('playlist_view_format', f);
    await writeBackup({ playlist_view_format: f });
}, null);

// Playlist covers, playlist order and per-playlist sort were all saved under
// the playlist's full file path. That path contains an app-container ID which
// iOS changes whenever the app is reinstalled or updated (and with sideloading
// it changes often), so after an update every saved cover, order and sort
// was filed under a path that no longer existed. They are now saved relative
// to the Documents folder ("doc:Name/") and turned back into the current full
// path when read. Anything saved the old way is converted on the way in, so
// existing covers, orders and sorts come back as long as the folder is still
// in Documents.
const docDir = () => FileSystem.documentDirectory || '';
// Cover and background pictures are kept OUTSIDE Documents (in Library/Application Support/SySlate/.covers/), so that
// replacing the Documents folder with new music, which is how music is swapped in LiveContainer, does not delete them.
// They are still saved as "doc:.covers/name" so every existing saved path keeps working.
let picturesFallback = false;   // set if the Library folder turns out not to be usable on this install: pictures then stay in Documents
const picturesRoot = () => {
    const d = FileSystem.documentDirectory || '';
    if (picturesFallback) return d;
    return d.endsWith('/Documents/') ? d.slice(0, -'Documents/'.length) + 'Library/Application%20Support/SySlate/' : d;
};
export const coversDir = () => picturesRoot() + '.covers/';
const oldCoversDir = () => (FileSystem.documentDirectory || '') + '.covers/';
export const toStablePath = (p) => {
    if (typeof p !== 'string' || p.startsWith('doc:')) return p;
    if (!p.startsWith('file:') && !p.startsWith('/')) return p;      // not a path (e.g. the All Songs key)
    const ci = p.lastIndexOf('/.covers/');
    if (ci >= 0) return 'doc:.covers/' + p.slice(ci + '/.covers/'.length);   // old Documents location or the new one
    const d = docDir();
    if (d && p.startsWith(d)) return 'doc:' + p.slice(d.length);
    const i = p.lastIndexOf('/Documents/');
    return i >= 0 ? 'doc:' + p.slice(i + '/Documents/'.length) : p;
};
export const fromStablePath = (p) => {
    if (typeof p !== 'string' || !p.startsWith('doc:') || !docDir()) return p;
    if (p.startsWith('doc:.covers/')) return coversDir() + p.slice('doc:.covers/'.length);
    return docDir() + p.slice(4);
};
const stableMap = (map, valuesArePaths) => {
    const out = {};
    for (const [k, v] of Object.entries(map || {})) out[toStablePath(k)] = valuesArePaths ? toStablePath(v) : v;
    return out;
};
const expandMap = (map, valuesArePaths) => {
    const out = {};
    for (const [k, v] of Object.entries(map || {})) out[fromStablePath(k)] = valuesArePaths ? fromStablePath(v) : v;
    return out;
};

// Persisted playlist order — array of playlist paths, most-preferred first
export const getPlaylistOrder = () => safe(async () => {
    let raw = null;
    const v = await AsyncStorage.getItem('playlist_order');
    if (v) raw = JSON.parse(v);
    else {
        const backup = await readBackup();
        if (backup?.playlist_order?.length) {
            raw = backup.playlist_order;
            await AsyncStorage.setItem('playlist_order', JSON.stringify(raw));
        }
    }
    return (raw || []).map(p => fromStablePath(toStablePath(p)));
}, []);
export const setPlaylistOrder = (orderIn) => safe(async () => {
    const order = (orderIn || []).map(toStablePath);
    await AsyncStorage.setItem('playlist_order', JSON.stringify(order));
    await writeBackup({ playlist_order: order });
}, null);

// Custom cover image per playlist, keyed by playlist path -> local image URI
// (both saved relative to Documents, see toStablePath above).
const readCoverMap = async () => {
    const v = await AsyncStorage.getItem('playlist_covers');
    if (v) return stableMap(JSON.parse(v), true);
    const backup = await readBackup();
    if (backup?.playlist_covers && Object.keys(backup.playlist_covers).length) {
        await AsyncStorage.setItem('playlist_covers', JSON.stringify(backup.playlist_covers));
        return stableMap(backup.playlist_covers, true);
    }
    return {};
};
export const getPlaylistCovers = () => safe(async () => { await migratePicturesOutOfDocuments(); return expandMap(await readCoverMap(), true); }, {});
export const setPlaylistCover = async (path, uri) => {
    if (!path) return;   // same guard: no empty-key writes
    const covers = await readCoverMap();
    const key = toStablePath(path);
    const previous = covers[key];
    if (uri) covers[key] = toStablePath(uri); else delete covers[key];
    // A replaced or removed cover picture is deleted from storage so old
    // picks do not pile up (only ever touches files in our own .covers/).
    if (previous && previous !== covers[key]) deleteStoredImage(fromStablePath(previous));
    await safe(() => AsyncStorage.setItem('playlist_covers', JSON.stringify(covers)), null);
    await writeBackup({ playlist_covers: covers });
    return expandMap(covers, true);
};

// Wipes every playlist cover picture and puts the playlists back in
// alphabetical order, and the layout back to the default list. Clears the documentDirectory backup copy too, since
// the getters would otherwise restore both from it.
export const resetPlaylistScreen = async () => {
    try {
        const covers = await getPlaylistCovers();
        for (const uri of new Set(Object.values(covers || {}))) await deleteStoredImage(uri);
    } catch { }
    await safe(() => AsyncStorage.setItem('playlist_covers', '{}'), null);
    await safe(() => AsyncStorage.setItem('playlist_order', '[]'), null);
    await safe(() => AsyncStorage.setItem('playlist_view_format', 'list'), null);
    await writeBackup({ playlist_covers: {}, playlist_order: [], playlist_view_format: 'list' });
};

// One-time (per app launch) shrink of playlist covers picked before covers
// were stored at 600px: those full-size pictures were being decoded again on
// every render of the grid. Returns true when anything changed.
let oldCoversChecked = false;
export const shrinkOldPlaylistCovers = async () => {
    if (oldCoversChecked) return false;
    oldCoversChecked = true;
    let changed = false;
    try {
        const covers = await getPlaylistCovers();
        const uses = {};
        Object.values(covers).forEach(u => { uses[u] = (uses[u] || 0) + 1; });
        for (const [path, uri] of Object.entries(covers)) {
            if (!uri || typeof uri !== 'string' || !uri.includes('/.covers/') || /_s\.jpg$/.test(uri) || uses[uri] > 1) continue;
            const small = uri.replace(/\.[^./]+$/, '') + '_s.jpg';
            try {
                if (await AudioEngine.makeThumbnail(uri, small, 600)) {
                    await setPlaylistCover(path, small); // also deletes the big original
                    changed = true;
                }
            } catch { }
        }
    } catch { }
    return changed;
};

export const getShowPlayCount = () => safe(() => AsyncStorage.getItem('show_play_count').then(v => v !== 'false'), true);
export const setShowPlayCount = (v) => safe(() => AsyncStorage.setItem('show_play_count', String(v)), null);

// Off by default — showing a cover next to every row means extracting art
// for the whole visible list (not just the currently-playing song), which
// is real, noticeable work for a big library. Opt-in rather than surprising
// someone with a slow first load.
export const getShowSongCovers = () => safe(() => AsyncStorage.getItem('show_song_covers').then(v => v !== 'false'), true);
export const setShowSongCovers = (v) => safe(() => AsyncStorage.setItem('show_song_covers', String(v)), null);

// New settings this round: independent show/hide for playlist track counts
// ("25 tracks") and playlist titles on the Playlists grid/list AND the
// playlist-detail header — both default true (matches current always-on
// behavior, so nobody's view changes just from this shipping). Plain
// conditional rendering in the screens themselves (not a fixed-height
// placeholder) is what makes the spacing "adapt smoothly" when hidden —
// nothing to add here for that part.
export const getShowPlaylistTrackCount = () => safe(() => AsyncStorage.getItem('show_playlist_track_count').then(v => v !== 'false'), true);
export const setShowPlaylistTrackCount = (v) => safe(() => AsyncStorage.setItem('show_playlist_track_count', String(v)), null);
export const getShowPlaylistTitles = () => safe(() => AsyncStorage.getItem('show_playlist_titles').then(v => v !== 'false'), true);
export const setShowPlaylistTitles = (v) => safe(() => AsyncStorage.setItem('show_playlist_titles', String(v)), null);

// Unscrollable lyrics: when on, swiping on the lyrics panel closes the
// player (same gesture as swiping anywhere else on it) instead of
// scrolling through the lyrics text. Off by default — matches current
// behavior (lyrics scroll, swipe-to-close doesn't work over them).
export const getLyricsScrollLocked = () => safe(() => AsyncStorage.getItem('lyrics_scroll_locked').then(v => v === 'true'), false);
export const setLyricsScrollLocked = (v) => safe(() => AsyncStorage.setItem('lyrics_scroll_locked', String(v)), null);

// How multiple artists on one track get displayed/reported — separate from
// artistSeparator above, which only controls what counts as a split point
// in the raw tag. This controls the join string used to put them back
// together for display, in-app AND in the metadata sent to
// MPNowPlayingInfoCenter (lock screen / Control Center / Bluetooth/CarPlay
// displays) — see utils/artists.js's formatArtists and AudioEngine.swift's
// updateNowPlayingInfo. 'comma' (", ") matches the current hardcoded
// behavior, so this defaults to it.
export const getArtistDisplayJoin = () => safe(() => AsyncStorage.getItem('artist_display_join').then(v => v ?? 'comma'), 'comma');
export const setArtistDisplayJoin = (v) => safe(() => AsyncStorage.setItem('artist_display_join', v), null);

// Splits a multi-artist tag string on a configurable separator ('none'
// disables splitting entirely — the tag displays and matches as one whole
// string, same as before this feature existed). Defaults to [';'] rather
// than ',' or '&' specifically because those two are common WITHIN a
// single real artist/band name ("Earth, Wind & Fire"), so using either as
// the default would misparse plenty of untagged-for-this libraries right
// out of the box. ';' essentially never appears inside a real artist name,
// so defaulting to it is safe even for a library that was never tagged
// with multiple artists in mind — nothing with no ';' in it is affected.
//
// Now stores a JSON array (multiple separators can be active at once —
// e.g. a library that mixes "A; B" and "C & D" style tags). Still reads a
// plain legacy string fine (anyone who set this before multi-select
// existed) by wrapping it in a single-item array rather than needing a
// one-time migration step.
export const getArtistSeparator = () => safe(() => AsyncStorage.getItem('artist_separator').then(v => {
    if (v == null) return [';'];
    try {
        const parsed = JSON.parse(v);
        return Array.isArray(parsed) ? parsed : [v];
    } catch {
        return [v]; // pre-multi-select legacy value, e.g. plain ";"
    }
}), [';']);
export const setArtistSeparator = (arr) => safe(() => AsyncStorage.setItem('artist_separator', JSON.stringify(arr)), null);

// 'off' — feature entirely disabled, no .lrc lookup ever happens (no wasted
// file I/O for anyone who doesn't want this). 'manual' — lyrics available
// via the toggle button when a song has a matching .lrc file, defaulting to
// the cover each time a new song starts. 'auto' — same, but defaults to
// showing lyrics automatically whenever the new song has them, rather than
// requiring a tap each time.
export const getLyricsMode = () => safe(() => AsyncStorage.getItem('lyrics_mode').then(v => v ?? 'manual'), 'manual');
export const setLyricsMode = (v) => safe(() => AsyncStorage.setItem('lyrics_mode', v), null);
// What the Player opens on for each song: 'cover', 'lyrics' or 'disc'.
// First read upgrades the older Show Lyrics / Auto Disc settings.
export const getAutoShow = () => safe(async () => {
    const v = await AsyncStorage.getItem('auto_show');
    if (v === 'cover' || v === 'lyrics' || v === 'disc') return v;
    const [lm, disc, auto] = await Promise.all([AsyncStorage.getItem('lyrics_mode'), AsyncStorage.getItem('dj_disc'), AsyncStorage.getItem('dj_disc_auto')]);
    const mig = lm === 'auto' ? 'lyrics' : (disc === '1' && auto === '1' ? 'disc' : 'cover');
    await AsyncStorage.setItem('auto_show', mig);
    return mig;
}, 'cover');
export const setAutoShow = (v) => safe(() => AsyncStorage.setItem('auto_show', v), null);
// Player-only auto-rotation. 'auto' turns the Player sideways when the phone
// is held sideways; 'portrait' keeps it upright like every other screen.
export const getPlayerRotation = () => safe(() => AsyncStorage.getItem('player_rotation').then(v => v === 'portrait' ? 'portrait' : v === 'landscape' ? 'landscape' : 'auto'), 'auto');
export const setPlayerRotation = (v) => safe(() => AsyncStorage.setItem('player_rotation', v === 'portrait' ? 'portrait' : v === 'landscape' ? 'landscape' : 'auto'), null);
// Song-list visualizer: 'off', 'cover' (on the song's cover only) or 'pill' (across the whole row).
export const getVizMode = () => safe(async () => {
    const v = await AsyncStorage.getItem('viz_mode');
    return v === 'cover' || v === 'pill' ? v : 'off';
}, 'off');
export const setVizMode = (v) => safe(() => AsyncStorage.setItem('viz_mode', v), null);
export const getPlayerVizCover = () => safe(() => AsyncStorage.getItem('player_viz_cover').then(v => v === 'true'), false);
export const setPlayerVizCover = (v) => safe(() => AsyncStorage.setItem('player_viz_cover', String(v)), null);
// The visualizer behind the Player's controls (from halfway between the cover and the title, down to the bottom).
export const getPlayerVizBehind = () => safe(() => AsyncStorage.getItem('player_viz_behind').then(v => v === 'true'), false);
export const setPlayerVizBehind = (v) => safe(() => AsyncStorage.setItem('player_viz_behind', String(v)), null);
// Disc spinning (idle turning) and disc touch (moving / scratching it with a
// finger) are separate switches. Both default on.
// Old "Disc Spins" switch: read once at launch to migrate a stored Off into
// the RPM row's Off chip. There is no setter any more.
export const getDjDiscSpin = () => safe(() => AsyncStorage.getItem('dj_disc_spin').then(v => v !== 'false'), true);
export const getDjDiscTouch = () => safe(() => AsyncStorage.getItem('dj_disc_touch').then(v => v !== 'false'), true);
export const setDjDiscTouch = (v) => safe(() => AsyncStorage.setItem('dj_disc_touch', String(v)), null);
export const getDjDisc = () => safe(() => AsyncStorage.getItem('dj_disc').then(v => v === '1'), false);
export const setDjDisc = (v) => safe(() => AsyncStorage.setItem('dj_disc', v ? '1' : '0'), null);
export const getDjDiscAuto = () => safe(() => AsyncStorage.getItem('dj_disc_auto').then(v => v === '1'), false);
export const setDjDiscAuto = (v) => safe(() => AsyncStorage.setItem('dj_disc_auto', v ? '1' : '0'), null);
// What a new song opens on in the Player. Three separate switches replace the
// old Show Lyrics (Off / Auto-show / Manual), DJ Disc and Auto Disc settings:
// lyrics and the disc are always one tap away on the button under the cover,
// and these only say which view opens first. Anything saved under the old
// settings is carried over the first time these are read.
export const getAutoShowCover = () => safe(() => AsyncStorage.getItem('auto_show_cover').then(v => v !== 'false'), true);
export const setAutoShowCover = (v) => safe(() => AsyncStorage.setItem('auto_show_cover', String(v)), null);
export const getAutoShowLyrics = () => safe(async () => {
    const v = await AsyncStorage.getItem('auto_show_lyrics');
    if (v !== null) return v === 'true';
    return (await AsyncStorage.getItem('lyrics_mode')) === 'auto';
}, false);
export const setAutoShowLyrics = (v) => safe(() => AsyncStorage.setItem('auto_show_lyrics', String(v)), null);
export const getAutoShowDisc = () => safe(async () => {
    const v = await AsyncStorage.getItem('auto_show_disc');
    if (v !== null) return v === 'true';
    return (await AsyncStorage.getItem('dj_disc')) === '1' && (await AsyncStorage.getItem('dj_disc_auto')) === '1';
}, false);
export const setAutoShowDisc = (v) => safe(() => AsyncStorage.setItem('auto_show_disc', String(v)), null);
// How fast the DJ disc turns: a real record speed ('33' is 33 1/3 rpm).
// '0' is the "Off" chip: no idle turn, but the scratch maths keeps using the
// 33 1/3 reference (100 / 3), so nothing ever divides or multiplies by zero.
export const DISC_RPMS = { '0': 100 / 3, '33': 100 / 3, '45': 45, '78': 78 };
// Vinyl record or CD for the DJ disc.
export const getDjDiscType = () => safe(() => AsyncStorage.getItem('dj_disc_type').then(v => (v === 'cd' ? 'cd' : 'vinyl')), 'vinyl');
export const setDjDiscType = (v) => safe(() => AsyncStorage.setItem('dj_disc_type', v === 'cd' ? 'cd' : 'vinyl'), null);
// Scratch speed assist: with it on, the disc clings to 0.5x, 1x and 2x.
export const getDjDiscAssist = () => safe(() => AsyncStorage.getItem('dj_disc_assist').then(v => v !== 'false'), true);
export const setDjDiscAssist = (v) => safe(() => AsyncStorage.setItem('dj_disc_assist', String(v)), null);
// Which main groups on the Settings screen are hidden (also kept in the
// Documents backup so it survives an update).
export const getHiddenGroups = () => safe(async () => {
    let v = await AsyncStorage.getItem('settings_hidden_groups');
    if (v === null) {
        const backup = await readBackup();
        if (Array.isArray(backup?.settings_hidden_groups)) { v = JSON.stringify(backup.settings_hidden_groups); await AsyncStorage.setItem('settings_hidden_groups', v); }
    }
    const arr = v ? JSON.parse(v) : [];
    return Array.isArray(arr) ? arr.filter(x => typeof x === 'string') : [];
}, []);
export const setHiddenGroups = (arr) => safe(async () => {
    await AsyncStorage.setItem('settings_hidden_groups', JSON.stringify(arr));
    await writeBackup({ settings_hidden_groups: arr });
}, null);
export const getDjDiscRpm = () => safe(() => AsyncStorage.getItem('dj_disc_rpm').then(v => (v && DISC_RPMS[v] ? v : '33')), '33');
export const setDjDiscRpm = (v) => safe(() => AsyncStorage.setItem('dj_disc_rpm', v), null);
// Card-style outline around the Player cover and disc, and around the cover
// on the Playlist screen (same look as the cards on the Playlists screen).
export const getPlayerOutline = () => safe(() => AsyncStorage.getItem('player_outline').then(v => v === 'true'), false);
export const setPlayerOutline = (v) => safe(() => AsyncStorage.setItem('player_outline', String(v)), null);
export const getDetailOutline = () => safe(() => AsyncStorage.getItem('detail_outline').then(v => v === 'true'), false);
export const setDetailOutline = (v) => safe(() => AsyncStorage.setItem('detail_outline', String(v)), null);
// Shadow under the song pills (All Songs, Playlist screen and the queue).
export const getMiniPlayerShadow = () => safe(() => AsyncStorage.getItem('mini_player_shadow').then(v => v !== 'false'), true);
export const setMiniPlayerShadow = (v) => safe(() => AsyncStorage.setItem('mini_player_shadow', String(v)), null);
// Use the song's own volume tag (ReplayGain) for Match Volume when it has one.
export const getUseVolumeTags = () => safe(() => AsyncStorage.getItem('use_volume_tags').then(v => v !== 'false'), true);
export const setUseVolumeTags = (v) => safe(() => AsyncStorage.setItem('use_volume_tags', String(v)), null);
// Simple or Advanced Settings screen.
export const getSettingsMode = () => safe(() => AsyncStorage.getItem('settings_mode').then(v => (v === 'advanced' ? 'advanced' : 'simple')), 'simple');
export const setSettingsMode = (v) => safe(() => AsyncStorage.setItem('settings_mode', v === 'advanced' ? 'advanced' : 'simple'), null);
// One saved "My Look" slot (a snapshot of the shadow/outline/shape settings).
export const getMyLook = () => safe(async () => {
    let v = await AsyncStorage.getItem('my_look');
    if (v === null) { const b = await readBackup(); if (b?.my_look) { v = JSON.stringify(b.my_look); await AsyncStorage.setItem('my_look', v); } }
    return v ? JSON.parse(v) : null;
}, null);
export const setMyLook = (o) => safe(async () => {
    await AsyncStorage.setItem('my_look', JSON.stringify(o));
    await writeBackup({ my_look: o });
}, null);
export const getSongPillShadow = () => safe(() => AsyncStorage.getItem('song_pill_shadow').then(v => v === 'true'), false);
export const setSongPillShadow = (v) => safe(() => AsyncStorage.setItem('song_pill_shadow', String(v)), null);
// Which of the Player's four top-right buttons are shown (all on by default).
// Only affects the Player screen; EQ and Queue stay reachable elsewhere.
// Every button is shown unless turned off, except Picture in Picture, which is off until turned on.
export const getPlayerBtn = (name) => (name === 'pip'
    ? safe(() => AsyncStorage.getItem('player_btn_pip').then(v => v === '1'), false)
    : safe(() => AsyncStorage.getItem(`player_btn_${name}`).then(v => v !== '0'), true));
export const setPlayerBtn = (name, v) => safe(() => AsyncStorage.setItem(`player_btn_${name}`, v ? '1' : '0'), null);
// What the Picture in Picture window shows.
export const PIP_CONTENTS = ['lyrics', 'cover'];
export const getPipContent = () => safe(() => AsyncStorage.getItem('pip_content').then(v => (v === 'cover' || v === 'simple' ? v : 'lyrics')), 'lyrics');
export const setPipContent = (v) => safe(() => AsyncStorage.setItem('pip_content', v === 'cover' || v === 'simple' ? v : 'lyrics'), null);

// Colored top bars on the three main screens (Playlists, All Songs, Settings).
export const getTopBarColor = () => safe(() => AsyncStorage.getItem('top_bar_color').then(v => v !== 'false'), true);
export const setTopBarColor = (v) => safe(() => AsyncStorage.setItem('top_bar_color', String(v)), null);
export const getBottomBarColor = () => safe(() => AsyncStorage.getItem('bottom_bar_color').then(v => v !== 'false'), true);
export const setBottomBarColor = (v) => safe(() => AsyncStorage.setItem('bottom_bar_color', String(v)), null);
// Playlist covers have their own shape and shadow, separate from song covers
// and the Player cover.
export const getPlaylistCoverShape = () => safe(() => AsyncStorage.getItem('playlist_cover_shape').then(v => v || 'rounded'), 'rounded');
export const setPlaylistCoverShape = (v) => safe(() => AsyncStorage.setItem('playlist_cover_shape', v), null);
export const getPlaylistCoverShadow = () => safe(() => AsyncStorage.getItem('playlist_cover_shadow').then(v => v !== 'false'), true);
export const setPlaylistCoverShadow = (v) => safe(() => AsyncStorage.setItem('playlist_cover_shadow', String(v)), null);
// A card behind each playlist (all layouts), and the arrow on the bar layouts.
export const getPlaylistCards = () => safe(() => AsyncStorage.getItem('playlist_cards').then(v => v !== 'false'), true);
export const setPlaylistCards = (v) => safe(() => AsyncStorage.setItem('playlist_cards', String(v)), null);
export const getPlaylistArrow = () => safe(() => AsyncStorage.getItem('playlist_arrow').then(v => v !== 'false'), true);
export const setPlaylistArrow = (v) => safe(() => AsyncStorage.setItem('playlist_arrow', String(v)), null);
// Show or hide individual items on the Playlists, All Songs and Playlist
// screens (stored as ui_<name>, '1' / '0', default on).
export const UI_TOGGLE_NAMES = ['pl_title', 'pl_layout', 'pl_reload', 'as_title', 'as_search', 'as_sort', 'as_eq', 'as_queue', 'pd_back', 'pd_search', 'pd_eq', 'pd_queue', 'pd_cover', 'pd_play', 'pd_shuffle', 'pd_sort', 'pd_hours'];
export const getUiToggle = (name) => safe(() => AsyncStorage.getItem(`ui_${name}`).then(v => v !== '0'), true);
export const setUiToggle = (name, v) => safe(() => AsyncStorage.setItem(`ui_${name}`, v ? '1' : '0'), null);
export const getPlaybackRate = () => safe(() => AsyncStorage.getItem('playback_rate').then(v => { const n = v !== null ? parseFloat(v) : 1; return Number.isFinite(n) ? Math.max(0.25, Math.min(3, n)) : 1; }), 1);
export const setPlaybackRateStored = (v) => safe(() => AsyncStorage.setItem('playback_rate', String(v)), null);

// 'rounded' (squircle, matches the app's existing default everywhere) or
// 'square' (sharp corners) — applies to every cover-art element app-wide
// (see utils/squircle.js).
export const getCoverShape = () => safe(() => AsyncStorage.getItem('cover_shape').then(v => v ?? 'rounded'), 'rounded');
export const setCoverShape = (v) => safe(() => AsyncStorage.setItem('cover_shape', v), null);
// Corner style for the app's controls (song rows/pills, Play/Shuffle, sort
// buttons and chips, search boxes, Settings rows/groups/buttons):
// 'sharp' | 'default' | 'round'. See utils/corners.js — 'default' keeps every
// element at its own pre-existing radius, so this is a no-op until changed.
export const getCorners = () => safe(() => AsyncStorage.getItem('corners').then(v => (v === 'sharp' || v === 'round') ? v : 'default'), 'default');
export const setCorners = (v) => safe(() => AsyncStorage.setItem('corners', (v === 'sharp' || v === 'round') ? v : 'default'), null);
// Renamed + inverted from the old "Hide Player Cover" (hide_player_cover,
// default false meaning shown — a double-negative toggle) to "Show Player
// Cover" (show_player_cover, default true, auto-enabled). Migrates an
// existing hide_player_cover value once rather than silently re-showing the
// cover for anyone who'd already turned it off under the old key.
export const getShowPlayerCover = () => safe(async () => {
    const v = await AsyncStorage.getItem('show_player_cover');
    if (v !== null) return v === 'true';
    const legacyHide = await AsyncStorage.getItem('hide_player_cover');
    if (legacyHide !== null) return legacyHide !== 'true';
    return true;
}, true);
export const setShowPlayerCover = (v) => safe(() => AsyncStorage.setItem('show_player_cover', String(v)), null);
// New setting: a drop shadow around the player cover, off by default.
// Works with either cover_shape (the shadow's own corner radius always
// matches whatever squircle(...) the cover itself is using — see
// PlayerScreen's coverShadowWrap style) and is simply never rendered when
// show_player_cover is off, same as the cover art itself.
export const getCoverShadow = () => safe(() => AsyncStorage.getItem('cover_shadow').then(v => v !== 'false'), true);
export const setCoverShadow = (v) => safe(() => AsyncStorage.setItem('cover_shadow', String(v)), null);

// Whole-app custom background image — off by default, and the URI is only
// meaningful once persisted locally (see persistCoverImage/the same pattern
// used for playlist covers; a raw picker URI lives in a volatile cache dir).
// Same backup-file fallback as above — a custom background image the user
// picked and cropped is exactly as un-regenerable as a custom EQ preset.
// Both the toggle and the URI are backed up together (setBackgroundImageUri
// writes both keys into the SAME backup patch call) so a restore can't land
// in the inconsistent state of "image restored but still switched off".
export const getBackgroundImageEnabled = () => safe(async () => {
    const v = await AsyncStorage.getItem('bg_image_enabled');
    if (v !== null) return v === 'true';
    const backup = await readBackup();
    if (backup && typeof backup.bg_image_enabled === 'boolean') {
        await AsyncStorage.setItem('bg_image_enabled', backup.bg_image_enabled ? 'true' : 'false');
        return backup.bg_image_enabled;
    }
    return false;
}, false);
export const setBackgroundImageEnabled = (v) => safe(async () => {
    await AsyncStorage.setItem('bg_image_enabled', v ? 'true' : 'false');
    await writeBackup({ bg_image_enabled: v });
}, null);
export const getBackgroundImageUri = () => safe(async () => {
    await migratePicturesOutOfDocuments();
    // Saved relative to Documents (like playlist covers) so it still points
    // at the right file after an update changes the app's container path.
    // A value saved the old way (full path) is converted when read.
    let v = await AsyncStorage.getItem('bg_image_uri');
    if (v === null) {
        const backup = await readBackup();
        if (backup?.bg_image_uri) {
            v = backup.bg_image_uri;
            await AsyncStorage.setItem('bg_image_uri', toStablePath(v));
        }
    }
    return v ? fromStablePath(toStablePath(v)) : null;
}, null);
export const setBackgroundImageUri = (v) => safe(async () => {
    const stable = v ? toStablePath(v) : null;
    if (stable) await AsyncStorage.setItem('bg_image_uri', stable); else await AsyncStorage.removeItem('bg_image_uri');
    await writeBackup({ bg_image_uri: stable });
}, null);

// Previous button behavior. 'previous_track' — pressing it always skips to
// the previous track, no matter where you are in the current one.
// 'restart_or_previous' — pressing it restarts the CURRENT track from
// 0:00 instead, UNLESS you're still within the first
// `restart_threshold_sec` seconds of the track, in which case it skips to
// the previous track — this is the conventional behavior most streaming
// apps use (a quick double-tap-ish press near the start goes back, a press
// once you're actually into the song just restarts it).
export const getPrevButtonMode = () => safe(() => AsyncStorage.getItem('prev_button_mode').then(v => v ?? 'previous_track'), 'previous_track');
export const setPrevButtonMode = (v) => safe(() => AsyncStorage.setItem('prev_button_mode', v), null);

// Only read when prev_button_mode is 'restart_or_previous'. Seconds
// (0-12) from the start of a track during which pressing Previous still
// goes to the previous track instead of restarting the current one.
export const getRestartThresholdSec = () => safe(() => AsyncStorage.getItem('restart_threshold_sec').then(v => v !== null ? parseFloat(v) : 3), 3);
export const setRestartThresholdSec = (v) => safe(() => AsyncStorage.setItem('restart_threshold_sec', String(v)), null);
// The Previous-Track Window can be a flat number of seconds ('sec', above) or
// a percentage of the song's length ('pct'), so long songs get a longer window.
export const getRestartThresholdUnit = () => safe(() => AsyncStorage.getItem('restart_threshold_unit').then(v => (v === 'pct' ? 'pct' : 'sec')), 'sec');
export const setRestartThresholdUnit = (v) => safe(() => AsyncStorage.setItem('restart_threshold_unit', v), null);
export const getRestartThresholdPct = () => safe(() => AsyncStorage.getItem('restart_threshold_pct').then(v => v !== null ? parseFloat(v) : 5), 5);
export const setRestartThresholdPct = (v) => safe(() => AsyncStorage.setItem('restart_threshold_pct', String(v)), null);

// How long a manual scroll through the lyrics view sits idle before it
// snaps back to following the song automatically. 0 = never auto-follow
// again until the user re-enables it — wait, 0 actually means "snap back
// immediately", i.e. effectively no manual scrolling sticks at all.
export const getLyricsResyncSec = () => safe(() => AsyncStorage.getItem('lyrics_resync_sec').then(v => v !== null ? parseFloat(v) : 2), 2);
export const setLyricsResyncSec = (v) => safe(() => AsyncStorage.setItem('lyrics_resync_sec', String(v)), null);

// Shifts which line counts as "active" earlier/later relative to the
// song's real position, in seconds — some .lrc files are timed a beat off.
// Positive = lyrics shown earlier (subtracted from playback position before
// matching against the timestamps), negative = later.
// The slider goes to 2 seconds either way; a larger value saved by an earlier version is brought in to that.
export const getLyricsOffsetSec = () => safe(() => AsyncStorage.getItem('lyrics_offset_sec').then(v => v !== null ? Math.max(-2, Math.min(2, parseFloat(v) || 0)) : 0), 0);
export const setLyricsOffsetSec = (v) => safe(() => AsyncStorage.setItem('lyrics_offset_sec', String(v)), null);
// A stretch of this many seconds with no words (a blank lyric line, not necessarily silence) gets its own
// empty line of space. 0 = off.
export const getLyricsGapSec = () => safe(() => AsyncStorage.getItem('lyrics_gap_sec').then(v => v !== null ? parseFloat(v) : 0), 0);
export const setLyricsGapSec = (v) => safe(() => AsyncStorage.setItem('lyrics_gap_sec', String(v)), null);
// Lyric text size in points (the Player), in steps of 4.
export const getLyricsSize = () => safe(() => AsyncStorage.getItem('lyrics_size').then(normalizeLyricSize), DEFAULT_LYRIC_SIZE);
export const setLyricsSize = (v) => safe(() => AsyncStorage.setItem('lyrics_size', String(normalizeLyricSize(v))), null);
// Small arrows at the left and right edge showing which line the lyrics are on.
export const getLyricsArrows = () => safe(() => AsyncStorage.getItem('lyrics_arrows').then(v => v === '1'), false);
export const setLyricsArrows = (v) => safe(() => AsyncStorage.setItem('lyrics_arrows', v ? '1' : '0'), null);
export const getLyricsOverCover = () => safe(() => AsyncStorage.getItem('lyrics_over_cover').then(v => v === '1'), false);
export const setLyricsOverCover = (v) => safe(() => AsyncStorage.setItem('lyrics_over_cover', v ? '1' : '0'), null);
// What happens to the cover while lyrics or the visualizer sit on top of it:
// 'none', 'dim', 'blur' or 'both'. 'auto' was the old default; it (and any
// unrecognised value) now reads and writes as 'dim'.
const COVER_UNDER_EFFECTS = ['none', 'dim', 'blur', 'both'];
export const getCoverUnderEffect = () => safe(async () => {
    const v = await AsyncStorage.getItem('cover_under_effect');
    if (v === 'auto') {
        AsyncStorage.setItem('cover_under_effect', 'dim').catch(() => { });
        return 'dim';
    }
    return COVER_UNDER_EFFECTS.includes(v) ? v : 'dim';
}, 'dim');
export const setCoverUnderEffect = (v) => safe(() => {
    const next = COVER_UNDER_EFFECTS.includes(v) ? v : 'dim';
    return AsyncStorage.setItem('cover_under_effect', next);
}, null);

// Remembers each playlist's chosen sort (A-Z / Z-A / Most Played / etc.)
// separately, persisted across app restarts.
//
// Real gap found here while chasing "playlist/song covers and sort order
// all reset after updating the app (or LiveContainer)": playlist_order and
// playlist_covers already got the documentDirectory backup-file fallback
// above (see BACKUP_PATH's own comment — added specifically because
// AsyncStorage's own persistence isn't holding up across an update/reinstall
// in this environment), but this key never got the same treatment — it was
// still pure AsyncStorage, unprotected, the whole time. If AsyncStorage
// really is what's not surviving here, this specific setting had nothing
// to fall back to while playlist order/covers already did — which fits
// "some of this resets and some doesn't" better than "everything's equally
// broken." Same backup pattern as the other two, applied here too.
const readSortMap = async () => {
    let map = {};
    const backup = await readBackup();
    if (backup?.playlist_sort_orders) map = { ...stableMap(backup.playlist_sort_orders) };
    const all = await AsyncStorage.getItem('playlist_sort_orders');
    if (all) map = { ...map, ...stableMap(JSON.parse(all)) };
    return map;
};
export const getPlaylistSort = (playlistPath) => safe(async () => {
    // Both copies are read and merged (the app's own storage wins), so a
    // sort that only made it into one of them is still found.
    let map = {};
    const backup = await readBackup();
    if (backup?.playlist_sort_orders) map = { ...stableMap(backup.playlist_sort_orders) };
    const all = await AsyncStorage.getItem('playlist_sort_orders');
    if (all) map = { ...map, ...stableMap(JSON.parse(all)) };
    return map[toStablePath(playlistPath)] ?? 'alpha';
}, 'alpha');

export const setPlaylistSort = async (playlistPath, sortId) => {
    if (!playlistPath) return;   // a screen opened without a playlist must not write under an empty key
    try {
        const all = await AsyncStorage.getItem('playlist_sort_orders');
        const backup = await readBackup();
        const map = { ...stableMap(backup?.playlist_sort_orders || {}), ...stableMap(all ? JSON.parse(all) : {}) };
        map[toStablePath(playlistPath)] = sortId;
        await AsyncStorage.setItem('playlist_sort_orders', JSON.stringify(map));
        await writeBackup({ playlist_sort_orders: map });
    } catch { }
};

// expo-image-picker's result URI lives in a CACHE directory, which iOS can
// clear at any time and which was also the likely cause of covers flashing
// on re-render (the cache file wasn't being decoded/served consistently).
// Copying it into Documents gives it a permanent, stable path.
// Deletes a picture we stored under .covers/ (and the small companion copy
// of a background, if any). Anything outside .covers/ is left alone.
// Moves pictures left in Documents/.covers (where older versions kept them) to the new folder. Runs once per launch,
// before the covers are read. If the new folder cannot be made nothing moves and the old location keeps being used.
let picturesMigrated = null;
export const migratePicturesOutOfDocuments = () => {
    if (picturesMigrated) return picturesMigrated;
    picturesMigrated = (async () => {
        try {
            const dest = coversDir();
            if (dest === oldCoversDir()) return;
            await FileSystem.makeDirectoryAsync(dest, { intermediates: true }).catch(() => { });
            const info = await FileSystem.getInfoAsync(dest).catch(() => null);
            // The folder has to exist AND take a file (this differs between LiveContainer, SideStore and other installs).
            // If not, pictures simply stay in Documents as before.
            let usable = !!info?.exists;
            if (usable) {
                try { await FileSystem.writeAsStringAsync(dest + '.probe', '1'); await FileSystem.deleteAsync(dest + '.probe', { idempotent: true }); }
                catch { usable = false; }
            }
            if (!usable) { picturesFallback = true; return; }
            const src = oldCoversDir();
            const srcInfo = await FileSystem.getInfoAsync(src).catch(() => null);
            if (!srcInfo?.exists) return;
            const names = await FileSystem.readDirectoryAsync(src).catch(() => []);
            for (const n of names) {
                const to = dest + encodeURIComponent(n);
                const there = await FileSystem.getInfoAsync(to).catch(() => null);
                if (there?.exists) { await FileSystem.deleteAsync(src + encodeURIComponent(n), { idempotent: true }).catch(() => { }); continue; }
                await FileSystem.moveAsync({ from: src + encodeURIComponent(n), to }).catch(() => { });
            }
        } catch { }
    })();
    return picturesMigrated;
};

export const deleteStoredImage = async (uri) => {
    try {
        if (!uri || typeof uri !== 'string' || !uri.includes('/.covers/')) return;
        // A path like ".covers/../../x" passes the check above but points elsewhere
        // (imported settings can carry any string), so only plain paths under our own folder are deleted.
        let plain = uri;
        try { plain = decodeURIComponent(uri); } catch { return; }
        if (plain.includes('..') || !(uri.startsWith(coversDir()) || uri.startsWith(oldCoversDir()))) return;
        await FileSystem.deleteAsync(uri, { idempotent: true });
        if (/_screen\.jpg$/.test(uri)) {
            await FileSystem.deleteAsync(uri.replace(/_screen\.jpg$/, '_lo.jpg'), { idempotent: true });
        }
    } catch { }
};

// maxPx (optional): also shrinks the stored copy so its decoded size stays
// small. Playlist covers are drawn at ~150pt, so 600px is plenty, and a
// multi-megapixel picker result was being decoded again on every render.
export const persistCoverImage = async (pickerUri, maxPx = 0) => {
    try {
        await migratePicturesOutOfDocuments();
        const dir = coversDir();
        await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => { });
        const ext = pickerUri.split('.').pop().split('?')[0] || 'jpg';
        const stamp = Date.now() + '_' + Math.floor(Math.random() * 10000);
        const dest = dir + 'cover_' + stamp + '.' + ext;
        await FileSystem.copyAsync({ from: pickerUri, to: dest });
        if (maxPx > 0) {
            try {
                const small = dir + 'cover_' + stamp + '_s.jpg';
                if (await AudioEngine.makeThumbnail(dest, small, maxPx)) {
                    await FileSystem.deleteAsync(dest, { idempotent: true });
                    return small;
                }
            } catch { }
        }
        return dest;
    } catch (e) {
        console.error('persistCoverImage:', e);
        return pickerUri; // fall back to the original (volatile) URI rather than losing the pick entirely
    }
};

// Keyed by title + artist + album rather than song.id (a file path): two files of the
// "same song" living in different playlists share one count, whatever their format,
// length, size or file name. The album is the one written in the file's TAGS (never the
// folder name that "Album from folder" shows), so the same title + artist on two albums
// is two songs. A song whose tags are not read yet, or that has no album tag, has no
// album part, which is also the form every older count was filed under.
const albumOf = (song) => (typeof song?.tagAlbum === 'string' ? song.tagAlbum.trim() : '');
export const baseCountKey = (song) => {
    const t = (song?.ourTitle ?? song?.title ?? '').trim().toLowerCase();
    const a = (song?.ourArtist ?? song?.artist ?? '').trim().toLowerCase();
    return `pcn:${t}::${a}`;
};
export const playCountKey = (song) => {
    const alb = albumOf(song).toLowerCase();
    return alb ? `${baseCountKey(song)}::${alb}` : baseCountKey(song);
};

// The same key with the spelling smoothed out: letters and digits only, and the artists
// split on every usual separator (; , & / | + x feat. and) and put in order. A song with
// several artists is spelled differently depending on where it came from (the file name
// says "A, B", the tags are joined with the Multiple Artists separator, the queue may hold
// an older spelling), and its count was filed under whichever spelling was playing. Every
// spelling of one song now reaches the same `pcx:` count.
const alnum = (x) => String(x ?? '').toLowerCase().normalize('NFKC').replace(/[^\p{L}\p{N}]+/gu, '');
const ARTIST_SPLIT = /\s*(?:[;,&/|+\u00d7]|\s(?:x|feat\.?|ft\.?|featuring|and)\s)\s*/i;
const normKey = (title, artist, album) => {
    const t = alnum(title) || String(title ?? '').trim().toLowerCase();
    const a = String(artist ?? '').split(ARTIST_SPLIT).map(alnum).filter(Boolean).sort().join('|');
    const alb = alnum(album);
    return `pcx:${t}::${a}${alb ? '::' + alb : ''}`;
};
export const baseCountKeyN = (song) => normKey(song?.ourTitle ?? song?.title, song?.ourArtist ?? song?.artist, '');
export const playCountKeyN = (song) => normKey(song?.ourTitle ?? song?.title, song?.ourArtist ?? song?.artist, albumOf(song));
const fileNameParts = (song) => {
    const f = song?.filename;
    if (!f) return null;
    const dot = f.lastIndexOf('.');
    const parts = (dot > 0 ? f.slice(0, dot) : f).split(' - ');
    return { t: (parts[0] || '').trim(), a: parts.length >= 2 ? parts.slice(1).join(' - ').trim() : '' };
};
// The keys a count is filed under for this song right now (exact + smoothed spelling).
const primaryKeys = (song) => [...new Set([playCountKey(song), playCountKeyN(song)])];
// Older keys without the album (and the ones from the file-name spelling): only used
// when the song has no count of its own under its album yet, so counts from before the
// album was part of the key are not lost. The first play afterwards moves them over.
const fallbackKeys = (song) => {
    const out = [baseCountKey(song), baseCountKeyN(song)];
    const f = fileNameParts(song);
    if (f) out.push(`pcn:${f.t.toLowerCase()}::${f.a.toLowerCase()}`, normKey(f.t, f.a, ''));
    const prim = new Set(primaryKeys(song));
    return [...new Set(out)].filter(k => !prim.has(k));
};

// Artists of a song as a set of smoothed names (see normKey), and whether two such sets share one.
const artistSet = (a) => new Set(String(a ?? '').split(ARTIST_SPLIT).map(alnum).filter(Boolean));
const artistsOverlap = (x, y) => {
    if (!x.size || !y.size) return true;
    for (const v of x) if (y.has(v)) return true;
    return false;
};

// Counts filed under a file's path ('pci:<id>', and the older 'pc:<id>'). A song's id is its file path, which
// contains the app's own folder, and that folder is different after the app is installed again (a new IPA in
// LiveContainer): every song that only had a count under its old path looked as if it had never been played.
// The paths are matched here by where they are inside Documents (toStablePath), which stays the same.
let idCountIndex = null;
const stableForms = (id) => {
    const a = toStablePath(String(id ?? ''));
    let b = a; try { b = decodeURI(a); } catch { }
    return a === b ? [a] : [a, b];
};
const loadIdCountIndex = async () => {
    if (idCountIndex) return idCountIndex;
    const m = new Map();
    try {
        const keys = (await AsyncStorage.getAllKeys()).filter(k => k.startsWith('pci:') || k.startsWith('pc:'));
        const rows = await AsyncStorage.multiGet(keys);
        for (const [k, v] of rows) {
            const n = parseInt(v); if (!(n > 0)) continue;
            const id = k.startsWith('pci:') ? k.slice(4) : k.slice(3);
            for (const f of stableForms(id)) if ((m.get(f) ?? 0) < n) m.set(f, n);
        }
    } catch { }
    idCountIndex = m;
    return m;
};
const idCountFor = (index, song) => {
    let best = 0;
    for (const f of stableForms(song?.id)) best = Math.max(best, index.get(f) ?? 0);
    return best;
};

// Every count that is stored, grouped by smoothed title, so a song whose count was filed under a slightly
// different artist spelling (tags changed, files replaced) can still find it. Only used for a song that has
// no count under its own keys. Rebuilt after any play is counted.
let looseIndex = null;
const loadLooseIndex = async () => {
    if (looseIndex) return looseIndex;
    const m = new Map();
    try {
        const keys = (await AsyncStorage.getAllKeys()).filter(k => k.startsWith('pcn:') || k.startsWith('pcx:'));
        const rows = await AsyncStorage.multiGet(keys);
        for (const [k, v] of rows) {
            const n = parseInt(v); if (!(n > 0)) continue;
            const [t, a, alb] = k.slice(4).split('::');
            const tn = alnum(t) || String(t ?? '').trim().toLowerCase();
            const artists = k.startsWith('pcx:') ? new Set(String(a ?? '').split('|').filter(Boolean)) : artistSet(a);
            const e = { artists, album: alnum(alb), n };
            const l = m.get(tn); if (l) l.push(e); else m.set(tn, [e]);
        }
    } catch { }
    looseIndex = m;
    return m;
};
const looseCountFor = (index, song) => {
    const l = index.get(alnum(song?.ourTitle ?? song?.title) || String(song?.ourTitle ?? song?.title ?? '').trim().toLowerCase());
    if (!l) return 0;
    const mine = artistSet(song?.ourArtist ?? song?.artist);
    const alb = alnum(albumOf(song));
    let best = 0;
    for (const e of l) {
        if (!artistsOverlap(mine, e.artists)) continue;
        if (alb && e.album && alb !== e.album) continue;
        if (e.n > best) best = e.n;
    }
    return best;
};

// Screens that show play counts listen here, so a count changes on screen the moment
// it is counted. They only change the number shown: the order of a list and any queue
// are left alone (see useLivePlayCounts).
const playCountListeners = new Set();
export const subscribePlayCount = (fn) => { playCountListeners.add(fn); return () => { playCountListeners.delete(fn); }; };

// Reset all play counts and listening time. A copy of everything removed is written to a file first, so the
// reset can be undone from Settings (Restore Play Counts); an exported settings file made earlier also still
// holds the counts and brings them back through Import Settings.
const PLAYCOUNT_UNDO_PATH = FileSystem.documentDirectory + '.syslate_playcounts_undo.json';
const PLAY_COUNT_KEY_RE = /^(pc|pci|pcn|pcx|plis|plisb|phist):/;
// Puts two copies of play data together: `base` is the older one, `add` the newer one (both key -> stored string).
// Counts and listening seconds are ADDED, a day of history is merged song by song, and the "plays before tracking"
// mark (plisb) of the older copy is kept. Used by Restore and by a second Reset, so nothing played since is lost.
const mergeHistDay = (b, a) => {
    let mb = null, ma = null;
    try { mb = JSON.parse(b); } catch { }
    try { ma = JSON.parse(a); } catch { }
    const okb = mb && typeof mb === 'object' && !Array.isArray(mb), oka = ma && typeof ma === 'object' && !Array.isArray(ma);
    if (!okb) return a;
    if (!oka) return b;
    const out = { ...mb };
    for (const [k, e] of Object.entries(ma)) {
        const o = out[k];
        if (!o || typeof o !== 'object') { out[k] = e; continue; }
        out[k] = { ...o, ...e, n: (Number(o.n) || 0) + (Number(e && e.n) || 0), s: Math.round(((Number(o.s) || 0) + (Number(e && e.s) || 0)) * 10) / 10 };
    }
    return JSON.stringify(out);
};
const combinePlayData = (base, add) => {
    const out = {};
    for (const k of new Set([...Object.keys(base), ...Object.keys(add)])) {
        const b = base[k], a = add[k];
        if (b == null) { out[k] = a; continue; }
        if (a == null) { out[k] = b; continue; }
        const type = k.slice(0, k.indexOf(':'));
        if (type === 'plis') out[k] = String(Math.round(((parseFloat(b) || 0) + (parseFloat(a) || 0)) * 10) / 10);
        else if (type === 'plisb') out[k] = b;
        else if (type === 'phist') out[k] = mergeHistDay(b, a);
        else out[k] = String((parseInt(b) || 0) + (parseInt(a) || 0));
    }
    // A song that was first tracked after the reset has a mark of 0 plays, but the plays it had before the reset
    // were never measured: they still have to count as plays x length, so the mark becomes that old count.
    for (const k of Object.keys(add)) {
        if (!k.startsWith('plisb:') || base[k] != null) continue;
        const before = parseInt(base['pcn:' + k.slice(6)]) || 0;
        if (before > 0) out[k] = String(before);
    }
    return out;
};
// PlaybackContext registers these: the reset hook drops listening time and half-way plays still waiting in memory
// (they would be written straight back after the reset), the flusher files what is waiting before Listening Stats reads.
let listenResetHook = null, listenFlusher = null;
export const setListenHooks = (reset, flush) => { listenResetHook = reset; listenFlusher = flush; };
export const resetPlayCounts = () => safe(async () => {
    // The in-memory listening time is dropped, then both queues are drained: a history write still running
    // would land after the keys below are removed and leave part of the day behind.
    try { if (listenResetHook) listenResetHook(); } catch { }
    try { await listenQueue; await histQueue; } catch { }
    const keys = (await AsyncStorage.getAllKeys()).filter(k => PLAY_COUNT_KEY_RE.test(k));
    if (!keys.length) return 0;
    const entries = {};
    (await AsyncStorage.multiGet(keys)).forEach(([k, v]) => { if (v != null) entries[k] = v; });
    // Written BEFORE anything is removed; if the copy cannot be written, nothing is removed.
    // A second reset must not replace the first copy with an almost empty one: the two copies are merged
    // (counts and listening time added, days of history merged) so nothing played in between is lost.
    let merged = entries;
    try {
        const old = JSON.parse(await FileSystem.readAsStringAsync(PLAYCOUNT_UNDO_PATH));
        merged = combinePlayData(old?.entries || {}, entries);
    } catch (e) { /* no earlier copy */ }
    await FileSystem.writeAsStringAsync(PLAYCOUNT_UNDO_PATH, JSON.stringify({ at: Date.now(), entries: merged }));
    await AsyncStorage.multiRemove(keys);
    playCountCache.clear();
    looseIndex = null;
    // The remembered counts under each file path: left alone, a song with no count of its own took the old one
    // back from here (and filed it again) the next time it was shown or played.
    idCountIndex = null;
    // ONE event for everything (thousands of separate ones froze the app for ~20 s: every listener re-rendered per key).
    const counts = {};
    keys.forEach(k => { if (/^(pc|pci|pcn|pcx):/.test(k)) counts[k] = 0; });
    // reset: true tells every screen to zero what it shows, whatever spelling it holds the song under (the counts
    // above only name keys that were filed, and a song can show a count read from an older key).
    playCountListeners.forEach(fn => { try { fn({ key: null, n: 0, counts, reset: true }); } catch { } });
    return keys.length;
}, 0);
export const getPlayCountUndoInfo = () => safe(async () => {
    try {
        const o = JSON.parse(await FileSystem.readAsStringAsync(PLAYCOUNT_UNDO_PATH));
        const n = Object.keys(o?.entries || {}).filter(k => k.startsWith('pcn:')).length;
        return o && o.entries ? { at: o.at || 0, songs: n } : null;
    } catch { return null; }
}, null);
export const restorePlayCounts = () => safe(async () => {
    const o = JSON.parse(await FileSystem.readAsStringAsync(PLAYCOUNT_UNDO_PATH));
    const entries = Object.entries(o?.entries || {}).filter(([k, v]) => PLAY_COUNT_KEY_RE.test(k) && typeof v === 'string');
    if (!entries.length) return 0;
    try { if (listenFlusher) await listenFlusher(); } catch { }
    try { await listenQueue; await histQueue; } catch { }
    // Everything played since the reset is kept and the old numbers are ADDED to it (counts, listening time and
    // each day of history). The copy is deleted afterwards, so restoring twice cannot count anything twice.
    const base = Object.fromEntries(entries);
    const cur = (await AsyncStorage.getAllKeys()).filter(k => k.startsWith('plisb:'));
    const readKeys = [...new Set([...Object.keys(base), ...cur])];
    const have = {};
    (await AsyncStorage.multiGet(readKeys)).forEach(([k, v]) => { if (v != null) have[k] = v; });
    const out = combinePlayData(base, have);
    const toWrite = Object.entries(out).filter(([k, v]) => v != null && v !== have[k]);
    if (toWrite.length) await AsyncStorage.multiSet(toWrite);
    try { await FileSystem.deleteAsync(PLAYCOUNT_UNDO_PATH, { idempotent: true }); } catch { }
    playCountCache.clear();
    looseIndex = null;
    idCountIndex = null;
    const counts = {};
    toWrite.forEach(([k, v]) => { if (/^(pc|pci|pcn|pcx):/.test(k)) counts[k] = parseInt(v) || 0; });
    playCountListeners.forEach(fn => { try { fn({ key: null, n: 0, counts }); } catch { } });
    return toWrite.length;
}, 0);

// A song's count is kept under its title + artist (shared by copies of the same song)
// AND under its own file (`pci:<path>`, never shared). A list reads the larger of the two,
// so a song whose title/artist spelling differs between two lists (one scanned before its
// tags were read, one after) still shows the same number everywhere.
// `libSong` is the library's own copy of the song, when known: its spelling is the one the
// lists use, so the shared count is written under that one.
export const incrementPlayCount = async (song, durationSec, libSong) => {
    if (!song) return;
    try {
        // The library's copy has the best spelling and the album tag; it is the one the
        // count is filed under (one `pcn:` key per song, which Listening Stats adds up).
        const main = libSong || song;
        const idKey = `pci:${song.id}`;
        const mine = primaryKeys(main);
        const others = libSong ? primaryKeys(song) : [];
        const fb = fallbackKeys(main);
        const keys = [...new Set([...mine, ...others, ...fb, ...fallbackKeys(song), idKey, `pc:${song.id}`])];
        const rows = await AsyncStorage.multiGet(keys);
        const val = {};
        rows.forEach(([key, v]) => { val[key] = parseInt(v) || 0; });
        const hasAlbum = !!albumOf(main);
        const ownBase = Math.max(0, ...mine.map(x => val[x] || 0), ...others.map(x => val[x] || 0), val[idKey] || 0);
        // With an album, only its own count is used once it has one; before that the older
        // album-less count (if any) is carried over.
        const migrating = hasAlbum && ownBase === 0;
        const base = migrating ? Math.max(0, ...keys.map(x => val[x] || 0)) : Math.max(ownBase, hasAlbum ? 0 : Math.max(0, ...fb.map(x => val[x] || 0)));
        // A song whose count is only known under another spelling continues from that count
        // (the same lookup the lists use), instead of starting again from 1.
        let looseBase = 0;
        if (base === 0) {
            const lidx = await loadLooseIndex();
            const iidx = await loadIdCountIndex();
            looseBase = Math.max(looseCountFor(lidx, main), libSong ? looseCountFor(lidx, song) : 0, idCountFor(iidx, main), libSong ? idCountFor(iidx, song) : 0);
        }
        const n = Math.max(base, looseBase) + 1;
        const k = playCountKey(main);
        const writes = [[k, String(n)], [playCountKeyN(main), String(n)], [idKey, String(n)]];
        if (libSong && libSong.id !== song.id) writes.push([`pci:${libSong.id}`, String(n)]);
        await AsyncStorage.multiSet(writes);
        // The old album-less count now lives under the album: removed so Listening Stats does
        // not count it twice.
        if (migrating) { const old = fb.filter(x => val[x] > 0 && x !== k); if (old.length) await AsyncStorage.multiRemove(old); }
        // The song's length is only known to the player, never to the library, so it
        // is remembered here for the "hours" figure in Listening Stats.
        if (durationSec > 5 && durationSec < 7200) await AsyncStorage.setItem(`pdur:${k.slice(4)}`, String(Math.round(durationSec)));
        playCountCache.clear();
        looseIndex = null;
        // The screens match on the spelling THEY hold, so tell them under all of them.
        const notify = (key) => playCountListeners.forEach(fn => { try { fn({ key, n }); } catch { } });
        [...new Set([...mine, ...others])].forEach(notify);
        recordHistory(main, 1, 0);
    } catch { }
};

// Additive export used only by the optional Syncing feature. Adds a signed
// delta to a song's play count under the exact same keys incrementPlayCount
// writes, without recording a new local history entry or emitting a local
// play event. Existing callers/functions above are unchanged.
export const applySyncedPlayCountDelta = async (song, delta) => {
    const d = Math.trunc(Number(delta) || 0);
    if (!song || !d) return 0;
    try {
        const main = song;
        const idKey = `pci:${song.id}`;
        const keys = [...new Set([...primaryKeys(main), idKey])];
        const rows = await AsyncStorage.multiGet(keys);
        let cur = 0;
        rows.forEach(([, v]) => { cur = Math.max(cur, parseInt(v) || 0); });
        const n = Math.max(0, cur + d);
        const writes = [[playCountKey(main), String(n)], [playCountKeyN(main), String(n)], [idKey, String(n)]];
        await AsyncStorage.multiSet(writes);
        playCountCache.clear();
        looseIndex = null;
        const notify = (key) => playCountListeners.forEach(fn => { try { fn({ key, n }); } catch { } });
        [...new Set(primaryKeys(main))].forEach(notify);
        return n;
    } catch { return 0; }
};

// Takes full song objects (needs title/artist to compute the shared key),
// not bare ids. Returns counts keyed by song.id for callers, but the VALUE
// is the same for every song sharing a title+artist. The first time a given
// combined key has no count yet, falls back to summing the old per-file
// ('pc:<path>') counts for every song sharing it, so history from before
// this change isn't lost.
// Remembers the last counts read, so a screen can show a count the moment it opens
// instead of waiting for storage (the Player's title used to re-wrap when it arrived).
const playCountCache = new Map();
export const peekPlayCount = (id) => playCountCache.get(id);

export const getPlayCounts = async (songs) => {
    try {
        // Each song's keys are worked out once (they used to be rebuilt several times per song),
        // and the "which songs need the old counts" step uses lookups instead of searching the
        // whole list for every song, which got slow with thousands of songs.
        const keyOf = songs.map(playCountKey);
        const byKey = new Map();
        songs.forEach((s, i) => { const k = keyOf[i]; const l = byKey.get(k); if (l) l.push(i); else byKey.set(k, [i]); });
        const prim = songs.map(primaryKeys);
        const fall = songs.map(fallbackKeys);
        const lookupSet = new Set();
        songs.forEach((sg, i) => { prim[i].forEach(k => lookupSet.add(k)); fall[i].forEach(k => lookupSet.add(k)); lookupSet.add(`pci:${sg.id}`); });
        const got = {};
        (await AsyncStorage.multiGet([...lookupSet])).forEach(([k, v]) => { const n = parseInt(v); if (n > 0) got[k] = n; });
        const ownOf = (s, i) => Math.max(got[`pci:${s.id}`] ?? 0, ...prim[i].map(k => got[k] ?? 0));
        const fallOf = (i) => Math.max(0, ...fall[i].map(k => got[k] ?? 0));
        // A song with an album tag uses its own count; only without one is the album-less
        // (older) count read, so two albums never share a count.
        const base = songs.map((s, i) => { const own = ownOf(s, i); return own > 0 ? own : fallOf(i); });
        // A song with no count under its title + artist: the count it was given under its old file path
        // (see idCountIndex), found again by where the file is inside Documents. It is saved under the
        // title + artist keys right away, so it no longer depends on the path.
        if (base.some(b => !b)) {
            const ids = await loadIdCountIndex();
            const toWrite = [];
            songs.forEach((sg, i) => {
                if (base[i]) return;
                const n = idCountFor(ids, sg);
                if (n > 0) { base[i] = n; toWrite.push([playCountKey(sg), String(n)], [playCountKeyN(sg), String(n)]); }
            });
            if (toWrite.length) { AsyncStorage.multiSet(toWrite).catch(() => { }); }
        }
        // A song nothing is filed for under its own spelling: look for the same title with an artist in
        // common (the artist tag was changed a little, or the file was replaced).
        if (base.some(b => !b)) {
            const idx = await loadLooseIndex();
            songs.forEach((s, i) => { if (!base[i]) base[i] = looseCountFor(idx, s); });
        }
        // Old per-file counts ('pc:<path>') from before counts were shared by title + artist:
        // only looked at for a song nothing else knows, summed over every copy of it.
        const needLegacy = new Set();
        for (const [k, idxs] of byKey) if (idxs.every(i => !base[i])) needLegacy.add(k);
        const legacy = {};
        if (needLegacy.size) {
            const legacyKeys = [];
            for (const k of needLegacy) for (const i of byKey.get(k)) legacyKeys.push(`pc:${songs[i].id}`);
            (await AsyncStorage.multiGet(legacyKeys)).forEach(([k, v]) => { legacy[k] = parseInt(v) || 0; });
        }
        const out = {};
        songs.forEach((s, i) => {
            let n = base[i];
            const k = keyOf[i];
            if (!n && needLegacy.has(k)) n = byKey.get(k).reduce((sum, j) => sum + (legacy[`pc:${songs[j].id}`] || 0), 0);
            out[s.id] = n; playCountCache.set(s.id, n);
        });
        return out;
    } catch { return {}; }
};


// ---- Pictures file: playlist covers + background picture --------------------
// The settings text only carries settings. The actual pictures live in their
// own file (SySlate-Pictures.json) that can be shared/saved and imported on
// another device. Each picture is stored once, as base64, with a list saying
// which playlist (path relative to Documents) uses which picture.
const PICTURE_EXTS = ['jpg', 'jpeg', 'png', 'webp'];
const extOf = (u) => { const e = (String(u).split('.').pop() || 'jpg').toLowerCase().split('?')[0]; return PICTURE_EXTS.includes(e) ? e : 'jpg'; };
const readB64 = (uri) => FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.Base64 });

export const exportPicturesFile = async () => {
    const images = {};          // id -> { ext, data }
    const byUri = {};           // uri -> id
    const addImage = async (uri) => {
        if (!uri) return null;
        if (byUri[uri]) return byUri[uri];
        try {
            const info = await FileSystem.getInfoAsync(uri);
            if (!info.exists) return null;
            const id = 'i' + Object.keys(images).length;
            images[id] = { ext: extOf(uri), data: await readB64(uri) };
            byUri[uri] = id;
            return id;
        } catch { return null; }
    };
    const covers = {};
    const map = await getPlaylistCovers();
    for (const [path, uri] of Object.entries(map)) {
        const id = await addImage(uri);
        if (id) covers[toStablePath(path)] = id;
    }
    const bgUri = await getBackgroundImageUri();
    const bgId = await addImage(bgUri);
    const out = {
        format: 'syslate-pictures', version: 1,
        images, covers,
        background: bgId ? { id: bgId, enabled: await getBackgroundImageEnabled() } : null,
    };
    if (!Object.keys(images).length) throw new Error('No cover or background pictures to export.');
    const dest = FileSystem.cacheDirectory + 'SySlate-Pictures.json';
    await FileSystem.writeAsStringAsync(dest, JSON.stringify(out));
    return { uri: dest, covers: Object.keys(covers).length, background: !!bgId };
};

export const importPicturesFile = async (fileUri) => {
    // A pasted-in or shared file can be any size: refuse huge ones before reading
    // them into memory, and cap how many pictures one file may hold.
    const fileInfo = await FileSystem.getInfoAsync(fileUri).catch(() => null);
    if (fileInfo && fileInfo.size > 300 * 1024 * 1024) throw new Error('That file is too large to be a SySlate pictures file.');
    const parsed = JSON.parse(await FileSystem.readAsStringAsync(fileUri));
    if (!parsed || parsed.format !== 'syslate-pictures' || !parsed.images || typeof parsed.images !== 'object' || Object.keys(parsed.images).length > 5000) throw new Error('Not a SySlate pictures file.');
    await migratePicturesOutOfDocuments();
    const dir = coversDir();
    await FileSystem.makeDirectoryAsync(dir, { intermediates: true }).catch(() => { });
    const stamp = Date.now();
    const written = {};         // id -> new uri
    for (const [id, img] of Object.entries(parsed.images)) {
        // The id ends up in a file name, so anything but plain letters/digits (e.g. "../") is refused.
        if (!/^[A-Za-z0-9_-]{1,40}$/.test(id)) continue;
        if (!img || typeof img.data !== 'string' || !PICTURE_EXTS.includes(img.ext)) continue;
        const isBg = parsed.background?.id === id;
        const dest = dir + 'cover_' + stamp + '_' + id + (isBg ? '_screen.jpg' : '_s.jpg');
        // Background keeps the "_screen.jpg" name the app expects (and gets
        // its tiny "_lo" copy back); covers keep whatever format they were.
        const realDest = isBg ? dest : dir + 'cover_' + stamp + '_' + id + '.' + img.ext;
        await FileSystem.writeAsStringAsync(realDest, img.data, { encoding: FileSystem.EncodingType.Base64 });
        written[id] = realDest;
    }
    let coverCount = 0;
    for (const [path, id] of Object.entries(parsed.covers || {})) {
        if (!written[id] || typeof path !== 'string') continue;
        await setPlaylistCover(fromStablePath(path), written[id]);
        coverCount++;
    }
    let bg = false;
    const b = parsed.background;
    if (b && written[b.id]) {
        const old = await getBackgroundImageUri();
        const uri = written[b.id];
        try { await AudioEngine.makeThumbnail(uri, uri.replace(/_screen\.jpg$/, '_lo.jpg'), 240); } catch { }
        await setBackgroundImageUri(uri);
        await setBackgroundImageEnabled(!!b.enabled);
        if (old && old !== uri) deleteStoredImage(old);
        bg = true;
    }
    return { covers: coverCount, background: bg };
};

// ---- Auto backup: the last 3 copies of all settings, kept in Documents ------
// (covers and the background are not in it, they live in their own files and
// stay in Documents anyway). A copy is made about once a day when the app
// opens, or on demand.
const autoPath = (n) => FileSystem.documentDirectory + `.syslate_autobackup_${n}.json`;
export const autoBackupNow = async () => {
    const text = await exportAllSettings();
    for (const [from, to] of [[2, 3], [1, 2]]) {
        try {
            const info = await FileSystem.getInfoAsync(autoPath(from));
            if (info.exists) { await FileSystem.deleteAsync(autoPath(to), { idempotent: true }); await FileSystem.moveAsync({ from: autoPath(from), to: autoPath(to) }); }
        } catch { }
    }
    await FileSystem.writeAsStringAsync(autoPath(1), text);
    await AsyncStorage.setItem('last_auto_backup', String(Date.now()));
};
export const autoBackupIfDue = () => safe(async () => {
    const last = parseInt(await AsyncStorage.getItem('last_auto_backup')) || 0;
    if (Date.now() - last > 20 * 3600 * 1000) await autoBackupNow();
}, null);
export const listAutoBackups = () => safe(async () => {
    const out = [];
    for (const n of [1, 2, 3]) {
        const info = await FileSystem.getInfoAsync(autoPath(n));
        if (info.exists) out.push({ n, time: (info.modificationTime || 0) * 1000 });
    }
    return out;
}, []);
export const restoreAutoBackup = async (n) => importAllSettings(await FileSystem.readAsStringAsync(autoPath(n)));

// ---- Listening stats ---------------------------------------------------------
// Everything comes from the play counts that are already kept (one per song,
// matched by title + artist). Time is an estimate: plays x song length.
// Total length of a list of songs, in seconds. The library has no song lengths of its
// own: a length is learned the first time a song is counted as played (see
// incrementPlayCount). Songs not heard yet count as the average of the known ones, and
// `estimated` says so, so the total becomes exact once every song has been played.
export const getSongsTotalLength = async (songs) => {
    const list = songs || [];
    if (!list.length) return { seconds: 0, estimated: false };
    const keys = list.map(sg => 'pdur:' + playCountKey(sg).slice(4));
    let seconds, known = 0, knownSec = 0;
    try {
        const rows = await AsyncStorage.multiGet(keys);
        list.forEach((sg, i) => {
            const d = sg.duration > 0 ? sg.duration : parseFloat(rows[i] && rows[i][1]);
            if (d > 0) { knownSec += d; known++; }
        });
    } catch { }
    if (!known) return { seconds: 0, estimated: true, none: true };
    const unknown = list.length - known;
    seconds = knownSec + unknown * (knownSec / known);
    return { seconds, estimated: unknown > 0 };
};

// Real listening time. Hours used to be plays x song length, so a song you skipped at 40 percent added nothing and
// one you heard twice added two full lengths. Now the seconds that were actually played are added up per song
// (`plis:`), in real time (at 2x a minute of song is half a minute). `plisb:` remembers how many plays the song
// already had when tracking began for it; those plays are still valued at plays x length, as before.
let listenQueue = Promise.resolve();
export const addListenedSeconds = (song, libSong, sec) => {
    if (!song || !(sec > 0)) return listenQueue;
    listenQueue = listenQueue.then(async () => {
        try {
            const main = libSong || song;
            const k = playCountKey(main).slice(4);
            const [cur, base, plays] = await Promise.all([AsyncStorage.getItem('plis:' + k), AsyncStorage.getItem('plisb:' + k), AsyncStorage.getItem(playCountKey(main))]);
            const writes = [['plis:' + k, String(Math.round(((parseFloat(cur) || 0) + sec) * 10) / 10)]];
            if (base === null) writes.push(['plisb:' + k, String(parseInt(plays) || 0)]);
            await AsyncStorage.multiSet(writes);
            recordHistory(main, 0, sec);
        } catch { }
    });
    return listenQueue;
};

// ---- Listening history by day (the Listening Stats time frames) ----
// One entry per day, `phist:YYYY-MM-DD` (the device's own date), holding what was played that day per song:
// { "<title::artist::album>": { n: plays, s: seconds listened, t: title, a: artist, id: song id } }.
// Kept for about two years. History only exists from the day this started: "All time" keeps using the totals that
// were already there, the other time frames cover what was filed day by day since.
const HIST_PREFIX = 'phist:';
const HIST_KEEP_DAYS = 800;
let histQueue = Promise.resolve();
let histPruned = false;
const p2d = (n) => String(n).padStart(2, '0');
const histDayKey = (d) => `${d.getFullYear()}-${p2d(d.getMonth() + 1)}-${p2d(d.getDate())}`;
const recordHistory = (main, plays, sec) => {
    if (!main) return histQueue;
    histQueue = histQueue.then(async () => {
        try {
            const dayKey = HIST_PREFIX + histDayKey(new Date());
            const raw = await AsyncStorage.getItem(dayKey);
            let m = {};
            if (raw) { try { m = JSON.parse(raw) || {}; } catch { m = {}; } }
            if (typeof m !== 'object' || Array.isArray(m)) m = {};
            const k = playCountKey(main).slice(4);
            const e = m[k] || { n: 0, s: 0, t: String(main.ourTitle ?? main.title ?? ''), a: String(main.ourArtist ?? main.artist ?? ''), id: main.id ?? null };
            // Number() so a corrupt/imported day can never turn the counters into strings or NaN.
            e.n = (Number(e.n) || 0) + plays;
            e.s = Math.round(((Number(e.s) || 0) + sec) * 10) / 10;
            if (main.id != null) e.id = main.id;
            m[k] = e;
            await AsyncStorage.setItem(dayKey, JSON.stringify(m));
            if (!histPruned) {
                histPruned = true;
                const cutoff = HIST_PREFIX + histDayKey(new Date(Date.now() - HIST_KEEP_DAYS * 86400000));
                const old = (await AsyncStorage.getAllKeys()).filter(x => x.startsWith(HIST_PREFIX) && x < cutoff);
                if (old.length) await AsyncStorage.multiRemove(old);
            }
        } catch { }
    });
    return histQueue;
};

export const STATS_RANGES = [
    { id: 'all', label: 'All time' },
    { id: 'day', label: 'Today' },
    { id: 'week', label: '7 days' },
    { id: 'month', label: '30 days' },
    { id: 'year', label: 'Year' },
];
const STATS_RANGE_DAYS = { day: 1, week: 7, month: 30, year: 365 };
export const getStatsRange = () => safe(async () => {
    const v = await AsyncStorage.getItem('stats_range');
    return STATS_RANGES.some(r => r.id === v) ? v : 'all';
}, 'all');
export const setStatsRange = (v) => safe(() => AsyncStorage.setItem('stats_range', STATS_RANGES.some(r => r.id === v) ? v : 'all'), null);

// Listening Stats for one time frame. 'all' is getListeningStats (everything ever filed); the others read the daily
// history. `since` is the first day that has history (null when none): a time frame that reaches back past it only
// covers that day onward, which the screen says.
export const getListeningStatsRange = async (range, songs, separators, joinId) => {
    if (!range || range === 'all') return { ...(await getListeningStats(songs, separators, joinId)), range: 'all', since: null };
    try { if (listenFlusher) await listenFlusher(); } catch { }
    try { await listenQueue; await histQueue; } catch { }
    const days = STATS_RANGE_DAYS[range] || 1;
    const now = new Date();
    const keys = [];
    for (let i = 0; i < days; i++) keys.push(HIST_PREFIX + histDayKey(new Date(now.getFullYear(), now.getMonth(), now.getDate() - i)));
    const rowsRaw = await AsyncStorage.multiGet(keys);
    const agg = {};
    for (const [, v] of rowsRaw) {
        if (!v) continue;
        let m = null; try { m = JSON.parse(v); } catch { }
        if (!m || typeof m !== 'object' || Array.isArray(m)) continue;
        for (const [k, e] of Object.entries(m)) {
            if (!e || typeof e !== 'object') continue;
            // An imported day file is possible (Settings import), so never trust the numbers or let a
            // non-string title/artist reach formatArtists: skip a corrupt entry instead of breaking the screen.
            const n = Number(e.n), s = Number(e.s);
            if (!Number.isFinite(n) || n < 0 || !Number.isFinite(s) || s < 0) continue;
            const a = agg[k] || (agg[k] = { n: 0, s: 0, t: typeof e.t === 'string' ? e.t : '', a: typeof e.a === 'string' ? e.a : '', id: null });
            a.n += n; a.s += s;
            // Days are read newest first, so the first id seen is the most recent one: an older day's id can be from before the
            // library's ids changed (a rescan, an update) and no longer match any song, which left the song without a cover.
            if (a.id == null && (typeof e.id === 'string' || typeof e.id === 'number')) a.id = e.id;
        }
    }
    const byId = new Map((songs || []).map(x => [x.id, x]));
    // A song that is no longer in the library (removed, or its folder was) keeps its plays in the totals but is not listed.
    const libKeys = new Map();   // history key -> the library song it stands for (also how a song whose id changed is found again)
    for (const x of (songs || [])) for (const k of [playCountKey(x), baseCountKey(x), playCountKeyN(x), baseCountKeyN(x)]) if (!libKeys.has(k)) libKeys.set(k, x);
    let totalPlays = 0, seconds = 0, played = 0;
    const rows = [];
    const artists = {};
    for (const [aggKey, e] of Object.entries(agg)) {
        seconds += e.s;
        if (!(e.n > 0)) continue;
        let song = e.id != null ? byId.get(e.id) : null;
        if (!song) {
            const parts = String(aggKey).split('::');   // history keys are the count key without its "pcn:" start
            song = libKeys.get('pcn:' + aggKey) || libKeys.get('pcn:' + parts[0] + '::' + (parts[1] ?? '')) || libKeys.get(normKey(parts[0], parts[1], parts[2])) || libKeys.get(normKey(parts[0], parts[1], '')) || null;
            if (!song) { totalPlays += e.n; continue; }
        }
        const title = song ? (song.ourTitle ?? song.title) : e.t;
        const artist = song ? (song.ourArtist ?? song.artist) : e.a;
        totalPlays += e.n; played++;
        rows.push({ title, artist: formatArtists(artist, separators, joinId), rawArtist: artist, n: e.n, songId: song ? song.id : null, s: e.s });
        const parts = splitArtists(artist, separators);
        for (const part of (parts.length ? parts : ['Unknown'])) {
            const id = part.toLowerCase();
            if (!artists[id]) artists[id] = { name: part, n: 0 };
            artists[id].n += e.n;
        }
    }
    rows.sort((x, y) => (y.n - x.n) || (y.s - x.s));
    const topArtists = Object.values(artists).sort((x, y) => y.n - x.n).slice(0, 5);
    let since = null;
    try { const all = (await AsyncStorage.getAllKeys()).filter(k => /^phist:\d{4}-\d{2}-\d{2}$/.test(k)).sort(); if (all.length) since = all[0].slice(HIST_PREFIX.length); } catch { }
    return { totalPlays, hours: seconds / 3600, played, librarySize: (songs || []).length, topSongs: rows.slice(0, 10), topArtists, range, since, windowStart: keys[keys.length - 1].slice(HIST_PREFIX.length) };
};

export const getListeningStats = async (songs, separators, joinId) => {
    // What the player is still holding in memory (up to ~10 s of listening) is filed first, so the hours are current.
    try { if (listenFlusher) await listenFlusher(); } catch { }
    try { await listenQueue; } catch { }
    const allKeys = await AsyncStorage.getAllKeys();
    const keys = allKeys.filter(k => k.startsWith('pcn:'));
    const counts = {};
    (await AsyncStorage.multiGet(keys)).forEach(([k, v]) => { const n = parseInt(v); if (n > 0) counts[k] = n; });
    // Song lengths remembered while playing (see incrementPlayCount).
    const durs = {};
    const durKeys = allKeys.filter(k => k.startsWith('pdur:'));
    (await AsyncStorage.multiGet(durKeys)).forEach(([k, v]) => { const d = parseFloat(v); if (d > 0) durs['pcn:' + k.slice(5)] = d; });
    // Listening time actually played (see addListenedSeconds), matched to a song the same smoothed way as counts.
    const lisN = {}, lisbN = {}, lisBaseN = {}, lisbBaseN = {};
    {
        const lk = allKeys.filter(k => k.startsWith('plis:'));
        const lbk = allKeys.filter(k => k.startsWith('plisb:'));
        const lrows = lk.length ? await AsyncStorage.multiGet(lk) : [];
        const lbrows = lbk.length ? await AsyncStorage.multiGet(lbk) : [];
        const nk = (key) => { const [a, b, c] = key.split('::'); return normKey(a, b, c); };
        // Also kept without the album: a count filed before the album was part of the key must still find its listening time.
        const bk2 = (key) => { const [a, b] = key.split('::'); return normKey(a, b, ''); };
        lrows.forEach(([k, v]) => { const x = parseFloat(v); if (x > 0) { const n = nk(k.slice(5)); lisN[n] = (lisN[n] || 0) + x; const b = bk2(k.slice(5)); lisBaseN[b] = (lisBaseN[b] || 0) + x; } });
        lbrows.forEach(([k, v]) => { const x = parseInt(v); const n = nk(k.slice(6)); lisbN[n] = Math.max(lisbN[n] || 0, x || 0); const b = bk2(k.slice(6)); lisbBaseN[b] = Math.max(lisbBaseN[b] || 0, x || 0); });
    }
    let knownSec = 0, knownPlays = 0;
    const byKey = {};
    // Counts filed before the album was part of the key have no album on them: they are matched to a
    // song by title + artist alone, until that song's next play moves them under its album.
    const byBase = {};
    for (const s of songs) { const k = playCountKey(s); if (!byKey[k]) byKey[k] = s; const bk = baseCountKey(s); if (!byBase[bk]) byBase[bk] = s; }
    let totalPlays = 0, seconds = 0, played = 0, unknownPlays = 0;
    const rows = [];
    const artists = {};
    // One song can have its count filed under more than one spelling (and an older copy of the same count
    // can still be around): such keys are one song here, and the largest count is the one used.
    const groups = {};
    for (const [k, n] of Object.entries(counts)) {
        const [gt, ga, galb] = k.slice(4).split('::');
        const gk = normKey(gt, ga, galb);
        if (!groups[gk] || n > groups[gk].n) groups[gk] = { k, n };
    }
    // A count whose spelling no longer matches the song exactly (the artist tag was changed a little, the
    // file was replaced) is still matched to the song it belongs to: the same spelling smoothed out
    // (case, punctuation, artist order), then the same title with an artist in common. This is what
    // gives such a row its cover back, and makes its old and new counts one song instead of two rows.
    const byNorm = {}, byNormBase = {}, byTitle = new Map();
    for (const sg of songs) {
        const nk = playCountKeyN(sg); if (!byNorm[nk]) byNorm[nk] = sg;
        const nb = baseCountKeyN(sg); if (!byNormBase[nb]) byNormBase[nb] = sg;
        const tn = alnum(sg.ourTitle ?? sg.title) || String(sg.ourTitle ?? sg.title ?? '').trim().toLowerCase();
        const l = byTitle.get(tn); if (l) l.push(sg); else byTitle.set(tn, [sg]);
    }
    const looseSong = (t, a, alb) => {
        const cands = byTitle.get(alnum(t) || String(t ?? '').trim().toLowerCase());
        if (!cands) return null;
        const mine = artistSet(a);
        for (const sg of cands) {
            if (!artistsOverlap(mine, artistSet(sg.ourArtist ?? sg.artist))) continue;
            const ga = alnum(albumOf(sg));
            if (alb && ga && alb !== ga) continue;
            return sg;
        }
        return null;
    };
    const merged = {};
    for (const { k, n } of Object.values(groups)) {
        const [mt, ma, malb] = k.slice(4).split('::');
        const song = byKey[k] || byBase[k] || byNorm[normKey(mt, ma, malb)] || byNormBase[normKey(mt, ma, '')] || looseSong(mt, ma, alnum(malb));
        const mk = song ? 's:' + song.id : 'k:' + k;
        if (!merged[mk] || n > merged[mk].n) merged[mk] = { k, n, song };
    }
    for (const { k, n, song } of Object.values(merged)) {
        totalPlays += n;
        const [t, a] = k.slice(4).split('::');
        const title = song ? (song.ourTitle ?? song.title) : t;
        const artist = song ? (song.ourArtist ?? song.artist) : a;
        if (song) played++;
        const dur = (song && song.duration > 0) ? song.duration : durs[k];
        const nkey = normKey(t, a, k.slice(4).split('::')[2]);
        const baseN = normKey(t, a, '');
        const tracked = lisN[nkey] || lisBaseN[baseN];
        if (tracked > 0) {
            // Plays from before tracking began keep the old plays x length value; everything since is real time.
            const before = Math.min(n, lisbN[nkey] ?? lisbBaseN[baseN] ?? 0);
            seconds += tracked;
            if (dur > 0) { seconds += before * dur; knownSec += n * dur; knownPlays += n; }
            else unknownPlays += before;
        } else if (dur > 0) { seconds += n * dur; knownSec += n * dur; knownPlays += n; }
        else unknownPlays += n;
        if (!song) continue;   // removed songs keep their plays in the totals above but are not listed
        rows.push({ title, artist: formatArtists(artist, separators, joinId), rawArtist: artist, n, songId: song.id });
        // A song with several artists counts for each of them.
        const parts = splitArtists(artist, separators);
        for (const part of (parts.length ? parts : ['Unknown'])) {
            const id = part.toLowerCase();
            if (!artists[id]) artists[id] = { name: part, n: 0 };
            artists[id].n += n;
        }
    }
    // Songs whose length has not been seen yet count as an average song (3 min if none is known).
    seconds += unknownPlays * (knownPlays > 0 ? knownSec / knownPlays : 180);
    rows.sort((x, y) => y.n - x.n);
    const topArtists = Object.values(artists).sort((x, y) => y.n - x.n).slice(0, 5);
    return { totalPlays, hours: seconds / 3600, played, librarySize: songs.length, topSongs: rows.slice(0, 10), topArtists };
};

export const exportAllSettings = async () => {
    // crossfade_duration_eot and crossfade_duration_skip (the split-out End
    // of Track / On Skip crossfade durations) were missing from this list —
    // added. base_color_id_pre_light (which dark base to restore when
    // toggling light mode back off) was missing too — added. hide_player_cover
    // intentionally left out — it's a one-time migration source for
    // show_player_cover (see its comment in this file), nothing actively
    // writes it anymore. last_session — confirmed include it — added below.
    // Added this round: preamp_db, show_premade_settings, cover_shadow,
    // eq_preset_overrides — all four are real, currently-used settings
    // (pre-amp added round 39, Show Premade Presets round 40, the other
    // two older) that were never added here, so Export Settings silently
    // dropped them and Import Settings could never restore them.
    // Added this round: show_playlist_track_count, show_playlist_titles,
    // lyrics_scroll_locked, artist_display_join — 4 new settings, same
    // "silently dropped from export/import" risk as the note above if
    // left out.
    // Added this round: bottom_bar_color and bg_image_enabled, both are live
    // settings that were in the validation lists but missing from this list,
    // so Export Settings (and the auto-backup, which is built from this) threw
    // them away, and import could never restore them.
    // Added this round: corners (Sharp/Default/Round) — a live appearance
    // setting, so it has to survive export/import like cover_shape does.
    const keys = ['theme_id', 'base_color_id', 'base_color_id_pre_light', 'shuffle_mode', 'shuffle_on', 'crossfade', 'crossfade_enabled', 'crossfade_duration', 'crossfade_duration_eot', 'crossfade_duration_skip', 'skip_crossfade', 'vol_norm', 'between_track_norm', 'stats_range', 'silence_trim', 'audio_ramp', 'ramp_on_pause', 'custom_eq_presets', 'hidden_eq_presets', 'eq_preset_overrides', 'eq_builtin_preamps', 'eq_preset_order', 'custom_eq', 'song_eq', 'playlist_eq', 'eq_layering', 'preamp_db', 'eq:global', 'spatial_width', 'spatial_balance', 'mono_audio', 'show_premade_settings', 'show_play_count', 'show_song_covers', 'keep_priority_on_switch', 'artist_separator', 'lyrics_mode', 'lyrics_resync_sec', 'lyrics_offset_sec', 'lyrics_gap_sec', 'lyrics_size', 'lyrics_arrows', 'lyrics_over_cover', 'cover_under_effect', 'prev_button_mode', 'restart_threshold_sec', 'album_from_folder', 'keep_screen_awake', 'haptics', 'status_bar', 'cover_shape', 'corners', 'cover_shadow', 'show_player_cover', 'last_session', 'show_playlist_track_count', 'show_playlist_titles', 'lyrics_scroll_locked', 'artist_display_join', 'dj_disc', 'dj_disc_auto', 'playback_rate', 'player_btn_sleep', 'player_btn_speed', 'player_btn_pip', 'pip_content', 'player_btn_eq', 'player_btn_queue', 'player_btn_label', 'player_btn_back', 'top_bar_color', 'bottom_bar_color', 'bg_image_enabled', 'playlist_cover_shape', 'playlist_cover_shadow', 'playlist_cards', 'playlist_arrow', 'dj_disc_rpm', 'dj_disc_type', 'dj_disc_assist', 'dj_disc_touch', 'auto_show', 'viz_mode', 'player_viz_cover', 'player_viz_behind', 'use_volume_tags', 'settings_hidden_groups', 'player_outline', 'detail_outline', 'song_pill_shadow', 'mini_player_shadow', 'restart_threshold_unit', 'restart_threshold_pct', 'settings_mode', 'my_look', ...SIRI_KEYS.map(k => `siri_${k}`), ...UI_TOGGLE_NAMES.map(n => `ui_${n}`)];
    const pairs = await AsyncStorage.multiGet(keys);
    const obj = {};
    pairs.forEach(([k, v]) => { if (v !== null) obj[k] = v; });
    // Layout, playlist order and every sort (each playlist's, and All Songs')
    // are read through their getters, which also look in the Documents backup
    // file, so the export is complete even when the app's own storage lost
    // them. Paths are written relative to Documents, so they match on any
    // device that has the same folders.
    try {
        obj.playlist_view_format = await getPlaylistViewFormat();
        const order = (await getPlaylistOrder()).map(toStablePath);
        if (order.length) obj.playlist_order = JSON.stringify(order);
        const sorts = await readSortMap();
        if (Object.keys(sorts).length) obj.playlist_sort_orders = JSON.stringify(sorts);
    } catch { }
    // Play counts, so "Most Played" sorting means the same thing on the other
    // device. (Covers and the background picture are in the separate
    // pictures file, see exportPicturesFile.)
    try {
        const allKeys = (await AsyncStorage.getAllKeys()).filter(k => k.startsWith('pcn:'));
        if (allKeys.length) {
            const counts = {};
            (await AsyncStorage.multiGet(allKeys)).forEach(([k, v]) => { const n = parseInt(v); if (n > 0) counts[k] = n; });
            if (Object.keys(counts).length) obj.play_counts = JSON.stringify(counts);
        }
    } catch { }
    // Listening history by day (the Listening Stats time frames). Like the play counts above, it is what makes
    // "Today" / "7 days" mean the same thing after a restore. Written as one object so the file stays one entry.
    try {
        // The player keeps the last few seconds in memory; without this the newest part of the day was missing
        // from a backup (and from an export) made right after listening.
        try { if (listenFlusher) await listenFlusher(); } catch { }
        await listenQueue;
        await histQueue;
        const histKeys = (await AsyncStorage.getAllKeys()).filter(k => /^phist:\d{4}-\d{2}-\d{2}$/.test(k));
        if (histKeys.length) {
            const hist = {};
            (await AsyncStorage.multiGet(histKeys)).forEach(([k, v]) => { if (v) hist[k] = v; });
            if (Object.keys(hist).length) obj.listening_history = JSON.stringify(hist);
        }
    } catch { }
    return JSON.stringify(obj, null, 2);
};

export const importAllSettings = async (jsonString) => {
    // Real bug found here (general audit item — "Import Settings accepting
    // out-of-range or wrong-increment numbers, and any other similar
    // input-validation gaps"): this took ANY parsed JSON object and blindly
    // multiSet every key/value into AsyncStorage verbatim — no allowlist
    // (an imported blob could write arbitrary keys, not just the ones
    // exportAllSettings actually produces), no type checking, no range
    // checking. A bad paste — hand-edited, corrupted, or from a future
    // export version with a different shape — could silently plant a
    // crossfade duration of -50 or "banana", EQ bands outside -12..12, or
    // (worst case) a malformed last_session that AsyncStorage happily
    // stores as-is and only blows up later, on the NEXT cold launch, when
    // restoreSession JSON.parses it — i.e. genuinely bricking the app's
    // startup from a settings import days earlier, nowhere near where the
    // actual mistake was made.
    //
    // Each key is now validated against what its own getter/slider in this
    // file and SettingsScreen.js actually expects before being allowed
    // through; anything that fails validation for a given key is just
    // skipped (that one setting silently keeps its current value) rather
    // than either crashing the whole import or writing something that'll
    // crash later. Only keys from the same allowlist exportAllSettings
    // produces are ever considered — nothing else gets written.
    if (typeof jsonString !== 'string' || jsonString.length > 20 * 1024 * 1024) throw new Error('Not a settings file');
    const obj = JSON.parse(jsonString);
    if (!obj || typeof obj !== 'object') throw new Error('Not a settings object');

    const ONE_ZERO_KEYS = new Set(['dj_disc', 'dj_disc_auto', 'lyrics_arrows', 'lyrics_over_cover', 'player_btn_sleep', 'player_btn_speed', 'player_btn_pip', 'player_btn_eq', 'player_btn_queue', 'player_btn_label', 'player_btn_back', ...UI_TOGGLE_NAMES.map(n => `ui_${n}`)]);
    const BOOL_KEYS = new Set([
        'crossfade_enabled', 'vol_norm', 'between_track_norm', 'silence_trim',
        'ramp_on_pause', 'show_play_count', 'show_song_covers',
        'keep_priority_on_switch', 'album_from_folder', 'keep_screen_awake', 'haptics', 'eq_layering',
        'show_player_cover', 'bg_image_enabled', 'player_viz_cover', 'player_viz_behind',
        'show_premade_settings', 'cover_shadow',
        'show_playlist_track_count', 'show_playlist_titles', 'lyrics_scroll_locked',
        'top_bar_color', 'bottom_bar_color', 'playlist_cover_shadow', 'playlist_cards', 'playlist_arrow',
        'player_outline', 'detail_outline', 'song_pill_shadow', 'mini_player_shadow', 'dj_disc_assist', 'dj_disc_touch', 'use_volume_tags', 'mono_audio',
        ...SIRI_KEYS.map(k => `siri_${k}`),
    ]);
    // [min, max] — matches each setting's own slider bounds in
    // SettingsScreen.js (see e.g. the Crossfade Duration / Audio Ramp /
    // Lyrics Resync / Restart Threshold sliders). Sliders step in 0.5s
    // (1s for restart_threshold) but a stored value doesn't strictly need
    // to land exactly on a step — importing 6 vs 6.0 vs 6.00 are all the
    // same real value — so this checks range, not increment, which is
    // what actually matters for anything downstream reading the number.
    const NUMERIC_RANGES = {
        crossfade: [0, 6], crossfade_duration_eot: [0, 6],
        skip_crossfade: [0, 6], crossfade_duration: [0, 6], crossfade_duration_skip: [0, 6],
        audio_ramp: [0, 6],
        lyrics_resync_sec: [0, 6], lyrics_offset_sec: [-3, 3], lyrics_gap_sec: [0, 30],
        lyrics_size: [16, 32],
        restart_threshold_sec: [0, 24],
        restart_threshold_pct: [0, 50],
        preamp_db: [-12, 12],
        spatial_width: [0, 200], spatial_balance: [-100, 100],
        playback_rate: [0.25, 3],
    };
    // Keys whose value is a JSON-encoded array of strings.
    const JSON_ARRAY_KEYS = new Set(['hidden_eq_presets', 'eq_preset_order', 'playlist_order', 'settings_hidden_groups']);
    // (playlist_covers and bg_image_uri are NOT accepted here: a settings file could point them at any
    // file or web address. Pictures only come in through importPicturesFile, which writes its own copies.)
    // The playlist sort ids the two sort menus actually offer (see SORTS in
    // AllSongsScreen.js / PlaylistDetailScreen.js). An imported sort that isn't
    // one of these would just read back as 'alpha' at the other end, so there's
    // nothing to gain by writing it through.
    const SORT_IDS = new Set(['alpha', 'alpha_r', 'plays', 'plays_r', 'track', 'track_r']);
    // Plain string settings (enum-like ids, URIs) — no fixed enum list
    // enforced here (a future app version could legitimately add new
    // theme/cover-shape ids that this exact import code doesn't know about
    // yet), just a sane length cap so a giant garbage string can't get
    // written into, say, a theme id.
    const STRING_KEYS = new Set([
        'theme_id', 'base_color_id', 'base_color_id_pre_light', 'shuffle_mode',
        'playlist_view_format', 'lyrics_mode',
        'prev_button_mode', 'restart_threshold_unit', 'cover_shape', 'corners', 'playlist_cover_shape',
        'artist_display_join', 'dj_disc_rpm', 'dj_disc_type', 'auto_show', 'viz_mode', 'settings_mode', 'eq:global', 'pip_content',
    ]);
    // EQ band range — imported from eq.js (EQ_MIN/EQ_MAX) so this can
    // never drift from what the sliders/native side actually support.
    // Also the actual reason custom_eq_presets needed its own validator
    // instead of the generic "is it an array" check the JSON_ARRAY_KEYS
    // branch does for everything else: a preset with a band value outside
    // that range would get silently clamped somewhere downstream in a way
    // that doesn't necessarily match what the user thought they were
    // importing.
    const isValidEqPresets = (parsed) => Array.isArray(parsed) && parsed.every(p =>
        p && typeof p === 'object' && typeof p.id === 'string' && typeof p.name === 'string' &&
        Array.isArray(p.bands) && p.bands.every(b => typeof b === 'number' && Number.isFinite(b) && b >= EQ_MIN && b <= EQ_MAX)
    );

    const toWrite = [];
    for (const [key, value] of Object.entries(obj)) {
        if (typeof value !== 'string') continue; // AsyncStorage values are always strings; anything else was never legitimately exported
        if (key === 'shuffle_on') {
            if (value === 'true' || value === 'false') toWrite.push([key, value]);
        } else if (BOOL_KEYS.has(key)) {
            if (value === 'true' || value === 'false') toWrite.push([key, value]);
        } else if (ONE_ZERO_KEYS.has(key)) {
            // Saved as 1 / 0 (not true / false). dj_disc and dj_disc_auto were
            // missing here, so restoring a backup silently dropped them.
            if (value === '1' || value === '0') toWrite.push([key, value]);
        } else if (Object.prototype.hasOwnProperty.call(NUMERIC_RANGES, key)) {
            const [min, max] = NUMERIC_RANGES[key];
            const n = parseFloat(value);
            if (Number.isFinite(n) && n >= min && n <= max) toWrite.push([key, String(n)]);
        } else if (key === 'custom_eq_presets') {
            try { if (isValidEqPresets(JSON.parse(value))) toWrite.push([key, value]); } catch { }
        } else if (key === 'song_eq' || key === 'playlist_eq') {
            try {
                const m = JSON.parse(value); const clean = {};
                if (m && typeof m === 'object') for (const [k, id] of Object.entries(m)) if (typeof k === 'string' && typeof id === 'string' && id.length < 80) clean[k] = id;
                toWrite.push([key, JSON.stringify(clean)]);
            } catch { }
        } else if (key === 'custom_eq') {
            try { const c = sanitizeCustomEQ(JSON.parse(value)); if (c) toWrite.push([key, JSON.stringify(c)]); } catch { }
        } else if (key === 'artist_separator') {
            // Now an array (Multiple Artists supports selecting more than
            // one separator at once) — accepts a legacy plain-string value
            // too (anything exported before multi-select existed) by
            // wrapping it, same as getArtistSeparator's own read path does.
            try {
                const parsed = JSON.parse(value);
                const arr = Array.isArray(parsed) ? parsed : [value];
                if (arr.every(sep => typeof sep === 'string' && sep.length <= 20)) toWrite.push([key, JSON.stringify(arr)]);
            } catch {
                if (value.length <= 20) toWrite.push([key, JSON.stringify([value])]);
            }
        } else if (JSON_ARRAY_KEYS.has(key)) {
            // Arrays of plain strings (hidden preset ids, playlist paths,
            // hidden settings groups). Capped in entry count and entry length
            // so a hand-edited file can't write a huge string in as an "id".
            try { const arr = JSON.parse(value); if (Array.isArray(arr) && arr.length <= 5000 && arr.every(x => typeof x === 'string' && x.length <= 500)) toWrite.push([key, value]); } catch { }
        } else if (key === 'eq_preset_overrides') {
            // { [builtInPresetId]: bands[] } — see getPresetById /
            // mergePresetsForDisplay in eq.js. These bands are handed straight
            // to the native EQ unit as "the gains for this preset", so a band
            // that isn't a number or sits outside what the sliders support
            // isn't something to write through and hope for the best — same
            // shape check custom_eq_presets already gets. Out-of-range bands
            // are clamped rather than rejected, which is what every other
            // write path in the app does with a band value too.
            try {
                const parsed = JSON.parse(value);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    const out = {};
                    for (const [id, bands] of Object.entries(parsed)) {
                        if (typeof id !== 'string' || !id || id.length > 100) continue;
                        if (!Array.isArray(bands) || bands.length !== BAND_COUNT || !bands.every(b => typeof b === 'number' && Number.isFinite(b))) continue;
                        out[id] = bands.map(clampEQBand);
                    }
                    // Adds to what is already here (same preset id: the imported one wins).
                    if (Object.keys(out).length) toWrite.push([key, JSON.stringify({ ...(await getEQOverrides()), ...out })]);
                }
            } catch { }
        } else if (key === 'eq_builtin_preamps') {
            // { [builtInPresetId]: preAmpDb } — per-built-in pre-amp overrides.
            // Values are clamped to the same ±6 dB the slider allows; anything
            // non-finite or out of shape is dropped rather than written through.
            try {
                const parsed = JSON.parse(value);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    const out = {};
                    for (const [id, db] of Object.entries(parsed)) {
                        if (typeof id !== 'string' || !id || id.length > 100) continue;
                        if (typeof db !== 'number' || !Number.isFinite(db)) continue;
                        out[id] = clampPre(db);
                    }
                    // Adds to what is already here (same preset id: the imported one wins).
                    if (Object.keys(out).length) toWrite.push([key, JSON.stringify({ ...(await getBuiltinPreAmps()), ...out })]);
                }
            } catch { }
        } else if (key === 'playlist_sort_orders') {
            // { stablePlaylistPath: sortId } — only the ids the sort menus
            // actually offer (see SORT_IDS above); anything else would read
            // back as 'alpha' anyway, so keeping it out is the same outcome
            // without writing a value nothing understands.
            try {
                const parsed = JSON.parse(value);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    const out = {};
                    for (const [p, sort] of Object.entries(parsed)) {
                        if (typeof p === 'string' && p.length <= 500 && SORT_IDS.has(sort)) out[p] = sort;
                    }
                    if (Object.keys(out).length) toWrite.push([key, JSON.stringify(out)]);
                }
            } catch { }
        } else if (key === 'my_look') {
            // A stored look/preset blob, read back as a whole. Only its size is
            // checked (nothing in the app reads it at the moment, so there is
            // no shape worth being strict about — just a ceiling on how big a
            // single imported value is allowed to be).
            try {
                const parsed = JSON.parse(value);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed) && value.length <= 20000) toWrite.push([key, value]);
            } catch { }
        } else if (key === 'play_counts') {
            // Merged with this device's own counts (the higher number wins),
            // never lowering anything.
            try {
                const parsed = JSON.parse(value);
                const entries = Object.entries(parsed || {}).filter(([k, n]) => k.startsWith('pcn:') && Number.isInteger(n) && n > 0 && n < 1e7).slice(0, 20000);
                if (entries.length) {
                    const have = Object.fromEntries(await AsyncStorage.multiGet(entries.map(([k]) => k)));
                    entries.forEach(([k, n]) => { if (n > (parseInt(have[k]) || 0)) toWrite.push([k, String(n)]); });
                }
            } catch { }
        } else if (key === 'listening_history') {
            // { "phist:YYYY-MM-DD": "<day JSON>" } — restored only for days that hold no history here yet, so an
            // import can never double-count a day that this device already played. The day key shape and the size
            // cap keep a hand-edited file from planting arbitrary keys or a huge value.
            try {
                const parsed = JSON.parse(value);
                if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
                    // Each day must be a plain object of entries, not an array or junk that would later be
                    // dropped on the next play. The total cap keeps a hand-made file from writing hundreds of
                    // megabytes into storage at once.
                    const entries = [];
                    let total = 0;
                    for (const [k, v] of Object.entries(parsed)) {
                        if (!/^phist:\d{4}-\d{2}-\d{2}$/.test(k) || typeof v !== 'string' || v.length > 2 * 1024 * 1024) continue;
                        total += v.length;
                        if (total > 64 * 1024 * 1024) break;
                        try { const day = JSON.parse(v); if (day && typeof day === 'object' && !Array.isArray(day)) entries.push([k, v]); } catch { }
                    }
                    if (entries.length) {
                        const have = Object.fromEntries(await AsyncStorage.multiGet(entries.map(([k]) => k)));
                        for (const [k, v] of entries) if (have[k] == null) toWrite.push([k, v]);
                    }
                }
            } catch { }
        } else if (key === 'last_session') {
            // Most safety-critical one to get wrong — restoreSession reads
            // this on every cold launch. Requires the fields it actually
            // dereferences (playlist.path, playlist.queue as an array, index
            // as a number inside that array) to exist and be the right shape
            // before allowing it through at all, and every queue entry to be a
            // real track object with a string id: a queue of nulls or strings
            // would survive the old check and then sit there until the next
            // cold launch, where it would throw inside restoreSession. Anything
            // that fails is dropped rather than risking that.
            try {
                const parsed = JSON.parse(value);
                const queue = parsed?.playlist?.queue;
                if (parsed && parsed.playlist && typeof parsed.playlist.path === 'string' && parsed.playlist.path.length <= 5000
                    && Array.isArray(queue) && queue.length >= 1 && queue.length <= 20000
                    && Number.isInteger(parsed.index) && parsed.index >= 0 && parsed.index < queue.length
                    && queue.every(t => t && typeof t === 'object' && !Array.isArray(t) && typeof t.id === 'string' && t.id.length <= 2000)
                    && (parsed.priorityCount === undefined || (Number.isInteger(parsed.priorityCount) && parsed.priorityCount >= 0 && parsed.priorityCount <= queue.length))
                    && (parsed.position === undefined || (Number.isFinite(parsed.position) && parsed.position >= 0))) {
                    toWrite.push([key, value]);
                }
            } catch { }
        } else if (key === 'stats_range') {
            if (STATS_RANGES.some(r => r.id === value)) toWrite.push([key, value]);
        } else if (key === 'status_bar') {
            if (value === 'show' || value === 'player' || value === 'all') toWrite.push([key, value]);
        } else if (key === 'cover_under_effect') {
            // Stored backups from before the four-option setting used 'auto';
            // that becomes the new default 'dim'. Anything else unrecognised is dropped.
            const v = value === 'auto' ? 'dim' : value;
            if (COVER_UNDER_EFFECTS.includes(v)) toWrite.push([key, v]);
        } else if (STRING_KEYS.has(key)) {
            if (value.length <= 500) toWrite.push([key, value]);
        }
        // Any key not recognized above (not in the allowlist at all, e.g.
        // hide_player_cover or something exportAllSettings never produces)
        // is silently dropped, not written.
    }
    if (toWrite.length) await AsyncStorage.multiSet(toWrite);
    // A count just written must not be shadowed by one cached before the import. The screen asks for a
    // restart to apply everything, but the play counts should already be right if it keeps running.
    playCountCache.clear();
    looseIndex = null;
    idCountIndex = null;

    // A handful of these keys are also mirrored into the small JSON file in
    // Documents (see writeBackup / BACKUP_PATH above) — that file is the
    // fallback their getters use when AsyncStorage comes back empty after an
    // app update, which is the exact situation it exists for. Importing
    // settings wrote straight to AsyncStorage and left that file holding
    // whatever was there before, so the fallback path could later restore the
    // PRE-import values and quietly undo the import. Mirror whatever was
    // actually accepted, in the same shape writeBackup stores.
    const BACKUP_MIRRORED = {
        custom_eq_presets: JSON.parse, hidden_eq_presets: JSON.parse, eq_preset_order: JSON.parse,
        eq_preset_overrides: JSON.parse, custom_eq: JSON.parse, song_eq: JSON.parse, playlist_eq: JSON.parse, playlist_sort_orders: JSON.parse,
        playlist_order: JSON.parse, settings_hidden_groups: JSON.parse,
        my_look: JSON.parse,
        playlist_view_format: (v) => v,
        bg_image_enabled: (v) => v === 'true',
    };
    const patch = {};
    for (const [k, v] of toWrite) {
        const convert = BACKUP_MIRRORED[k];
        if (!convert) continue;
        try { patch[k] = convert(v); } catch { }
    }
    if (Object.keys(patch).length) await writeBackup(patch);
};