import * as FileSystem from 'expo-file-system';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { scanLibrary } from './files';

// "Sync Folder": after the chosen folder has been copied in (see AudioEngine.copyPickedFolder with sync mode on), the
// songs that are in the app but NOT in that folder can be removed, so the library matches the folder.
//   - Only songs inside playlist folders are touched; songs lying loose in Documents are left alone.
//   - Play counts, history, covers, order and sort of a removed song or playlist are NOT touched. They are filed by
//     title + artist (songs) and by folder name (playlists), so they come back if the same song or folder comes back.
//   - The song that is playing is never deleted under the listener: its file is kept until playback moves on.
const nfc = (x) => (x && x.normalize) ? x.normalize('NFC') : x;
// Compared without regard to letter case: iOS storage is case-insensitive, so "Rap/Song.flac" and "rap/song.flac" are the same file,
// and a difference in case must never make a song look as if it is missing from the folder.
const cmpKey = (x) => nfc(x).toLowerCase();
const EXTRA_EXT = new Set(['lrc', 'jpg', 'jpeg', 'png', 'webp']);
const extOf = (n) => { const i = (n || '').lastIndexOf('.'); return i >= 0 ? n.slice(i + 1).toLowerCase() : ''; };
const stemOf = (n) => { const i = (n || '').lastIndexOf('.'); return i > 0 ? n.slice(0, i) : n; };
const encodePath = (rel) => rel.split('/').map(encodeURIComponent).join('/');

const dirtyListeners = new Set();
export const subscribeLibraryDirty = (fn) => { dirtyListeners.add(fn); return () => { dirtyListeners.delete(fn); }; };
const emitLibraryDirty = () => { dirtyListeners.forEach(fn => { try { fn(); } catch { } }); };

// What is playing right now (kept up to date by the Playback context).
let playingId = null;
export const setPlayingIdForSync = (id) => { playingId = id ?? null; };

const PENDING_KEY = 'sync_pending_deletes';
let pending = null;   // [{ id, rel }]
const loadPending = async () => {
    if (pending) return pending;
    try { const v = await AsyncStorage.getItem(PENDING_KEY); pending = v ? JSON.parse(v) : []; } catch { pending = []; }
    if (!Array.isArray(pending)) pending = [];
    return pending;
};
const savePending = async () => { try { if (pending?.length) await AsyncStorage.setItem(PENDING_KEY, JSON.stringify(pending)); else await AsyncStorage.removeItem(PENDING_KEY); } catch { } };

const deleteSongFiles = async (rel) => {
    const base = FileSystem.documentDirectory;
    await FileSystem.deleteAsync(base + encodePath(rel), { idempotent: true }).catch(() => { });
    // Its lyrics file and picture go with it.
    const slash = rel.lastIndexOf('/');
    const dir = slash >= 0 ? rel.slice(0, slash + 1) : '';
    const stem = stemOf(slash >= 0 ? rel.slice(slash + 1) : rel);
    for (const e of EXTRA_EXT) await FileSystem.deleteAsync(base + encodePath(dir + stem + '.' + e), { idempotent: true }).catch(() => { });
};

// Songs whose delete had to wait because they were playing: deleted once something else is playing.
let flushTimer = null;
export const processPendingDeletes = async () => {
    const list = await loadPending();
    if (!list.length) return;
    if (flushTimer) return;
    flushTimer = setTimeout(async () => {   // a short wait, so a song that was just faded out is really finished
        flushTimer = null;
        const now = await loadPending();
        const keep = [], gone = [];
        for (const it of now) (it.id === playingId ? keep : gone).push(it);
        if (!gone.length) return;
        for (const it of gone) await deleteSongFiles(it.rel);
        pending = keep;
        await savePending();
        await removeEmptyPlaylists(gone.map(g => g.rel.split('/')[0]));
        emitLibraryDirty();
    }, 12000);
};

// A playlist folder that has no song left (only lyrics files / pictures, or nothing) is removed.
const onlyExtrasLeft = async (uri) => {
    const names = await FileSystem.readDirectoryAsync(uri).catch(() => null);
    if (!names) return false;
    for (const n of names) {
        const child = uri + (uri.endsWith('/') ? '' : '/') + encodeURIComponent(n);
        const info = await FileSystem.getInfoAsync(child).catch(() => null);
        if (!info) return false;
        if (info.isDirectory) { if (!(await onlyExtrasLeft(child))) return false; }
        else if (!EXTRA_EXT.has(extOf(n))) return false;
    }
    return true;
};
const removeEmptyPlaylists = async (names) => {
    const base = FileSystem.documentDirectory;
    for (const name of new Set(names)) {
        if (!name) continue;
        const dir = base + encodeURIComponent(name) + '/';
        if (await onlyExtrasLeft(dir)) await FileSystem.deleteAsync(dir, { idempotent: true }).catch(() => { });
    }
};

// What would be removed if the library were made to match the folder that was just copied.
// kept: the list the native copy returned (paths under Documents of everything in the chosen folder).
export async function planMirror(kept) {
    const base = FileSystem.documentDirectory;
    const keptSet = new Set((kept || []).map(cmpKey));
    const keptPlaylists = new Set((kept || []).map(k => cmpKey(k).split('/')[0]));
    const lib = await scanLibrary();
    const songs = lib?.allSongs || [];
    const toRemove = [];   // { id, rel, title }
    const perPlaylist = {};
    const groupNames = {};   // lowercased first segment -> its real spelling, for the confirmation message
    let inPlaylists = 0;
    for (const sg of songs) {
        const rel = (typeof sg.id === 'string' && sg.id.startsWith(base)) ? sg.id.slice(base.length) : null;
        if (!rel || !rel.includes('/')) continue;     // a song lying loose in Documents is never touched
        inPlaylists++;
        const key = cmpKey(rel);
        const group = key.split('/')[0];
        if (!(group in groupNames)) groupNames[group] = rel.split('/')[0];
        perPlaylist[group] = (perPlaylist[group] || 0) + 1;
        if (!keptSet.has(key)) toRemove.push({ id: sg.id, rel, title: sg.ourTitle || sg.title || rel.split('/').pop() });
    }
    const removedPerPlaylist = {};
    for (const t of toRemove) { const g = cmpKey(t.rel).split('/')[0]; removedPerPlaylist[g] = (removedPerPlaylist[g] || 0) + 1; }
    const playlistsRemoved = Object.keys(removedPerPlaylist).filter(g => removedPerPlaylist[g] === perPlaylist[g] && !keptPlaylists.has(g));
    // Names and a few titles for the confirmation, so a wrong folder (or a
    // source folder that only half copied) is visible before anything is
    // removed, not only after.
    const playlistsRemovedNames = playlistsRemoved.map(g => groupNames[g] || g);
    const sampleRemoved = toRemove.slice(0, 4).map(t => t.title).filter(Boolean);
    return { toRemove, playlistsRemoved, playlistsRemovedNames, playlistsTrimmed: Object.keys(removedPerPlaylist).length - playlistsRemoved.length, librarySongs: inPlaylists, sampleRemoved };
}

// Removes the planned songs. hooks.dropFromPlayback(ids) takes them out of the play queue and returns the id of the song
// that is playing right now if it is one of them (that one is only deleted later). Resolves { removed, waiting }.
export async function applyMirror(plan, hooks) {
    const ids = plan.toRemove.map(t => t.id);
    let playing = null;
    try { playing = (await hooks?.dropFromPlayback?.(ids)) || null; } catch { }
    const list = await loadPending();
    let removed = 0, waiting = 0;
    for (const t of plan.toRemove) {
        if (t.id === playing || t.id === playingId) {
            if (!list.some(x => x.id === t.id)) list.push({ id: t.id, rel: t.rel });
            waiting++;
            continue;
        }
        await deleteSongFiles(t.rel);
        removed++;
    }
    pending = list;
    await savePending();
    await removeEmptyPlaylists(plan.toRemove.map(t => nfc(t.rel).split('/')[0]));
    emitLibraryDirty();
    return { removed, waiting };
}
