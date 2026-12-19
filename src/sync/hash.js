import * as FileSystem from 'expo-file-system';
import { toStablePath } from '../utils/storage';
import { SyncNative, isAvailable } from './native';

const HEX64 = /^[0-9a-f]{64}$/;

function syncKeyFor(song) {
    try { return toStablePath(song.id); } catch { return song.id; }
}

// Hash one song, cached by stable relative path + size + mtime so a file is
// only hashed once (on first sync enable) and re-hashed if it changes.
export async function hashSong(song, cache) {
    if (!song || !song.id || !song.url) throw new Error('Song has no file URL');
    if (!isAvailable) throw new Error('Sync native bridge is not available in this build');
    const key = syncKeyFor(song);
    let size = 0;
    let mtime = 0;
    try {
        const info = await FileSystem.getInfoAsync(song.url, { size: true });
        if (info?.exists) {
            size = Number(info.size) || 0;
            mtime = Math.round(Number(info.modificationTime) || 0);
        }
    } catch { /* hashing still succeeds; cache simply never hits */ }
    const hit = cache ? cache[key] : null;
    if (hit && hit.size === size && hit.mtime === mtime && HEX64.test(hit.hash || '')) return hit.hash;
    const hash = String(await SyncNative.hashFile(song.url)).toLowerCase();
    if (!HEX64.test(hash)) throw new Error('Native hashing returned an invalid digest');
    if (cache) cache[key] = { size, mtime, hash };
    return hash;
}

// Hashes songs one at a time (native streaming SHA-256 keeps memory flat even
// for large lossless files). `shouldStop` lets SyncProvider abort when the
// master toggle is switched off.
export async function hashLibrary(songs, cache, { onProgress, shouldStop } = {}) {
    const hashById = {};
    const total = Array.isArray(songs) ? songs.length : 0;
    let done = 0;
    for (const song of songs || []) {
        if (shouldStop && shouldStop()) break;
        try {
            hashById[song.id] = await hashSong(song, cache);
        } catch {
            hashById[song.id] = null;
        }
        done++;
        if (onProgress) { try { onProgress(done, total); } catch { } }
    }
    return { hashById, done, total };
}
