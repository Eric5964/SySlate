import AsyncStorage from '@react-native-async-storage/async-storage';
import { getPlayCounts, applySyncedPlayCountDelta } from '../utils/storage';
import { hashSong } from './hash';
import { slog } from './syncLog';
import * as merge from './merge';

// Reads a song's local (already materialized) play count through the app's
// existing play-count keys.
export async function getLocalPlayCount(song) {
    if (!song) return 0;
    try {
        const counts = await getPlayCounts([song]);
        const n = Number(counts?.[song.id] || 0);
        return Number.isFinite(n) && n > 0 ? Math.floor(n) : 0;
    } catch { return 0; }
}

// ---------------------------------------------------------------- safety backup
// One copy of every play count, taken the first time sync is about to change a
// local count. Never overwritten afterwards, never part of reset or export.
export const PLAYCOUNT_BACKUP_KEY = 'sync_playcount_backup_v1';
let backupChecked = false;

function uniqueSongs(hashToSong) {
    const seen = new Set();
    const out = [];
    for (const s of Object.values(hashToSong || {})) {
        if (s && s.id && !seen.has(s.id)) { seen.add(s.id); out.push(s); }
    }
    return out;
}

export async function ensurePlayCountBackup(hashToSong) {
    if (backupChecked) return false;
    try {
        const existing = await AsyncStorage.getItem(PLAYCOUNT_BACKUP_KEY);
        if (existing) { backupChecked = true; return false; }
        const songs = uniqueSongs(hashToSong);
        if (!songs.length) return false; // try again later, once songs are known
        const counts = await getPlayCounts(songs);
        const out = {};
        let n = 0;
        for (const s of songs) {
            const c = Math.floor(Number(counts?.[s.id] || 0));
            if (c > 0) { out[s.id] = c; n++; }
        }
        await AsyncStorage.setItem(PLAYCOUNT_BACKUP_KEY, JSON.stringify({ at: Date.now(), counts: out }));
        backupChecked = true;
        slog(`playcount backup saved songs=${n}`);
        return true;
    } catch { return false; }
}

/**
 * Applies merged totals to local storage by delta.
 * - `lastAppliedTotal[hash]` is the last total written for that track.
 * - When a track has never been materialized on this device, `ensureBaseline`
 *   is called first so pre-existing local plays become this device's baseline
 *   instead of being added on top of remote counts.
 * - Sync only ever RAISES a local count. A merged total that is lower than
 *   what was already applied (for example because this device's own baseline
 *   is missing from the log) is never written; `onNegative` is told instead so
 *   it can repair the baseline.
 * Tracks not present in `hashToSong` are skipped (their totals stay pending).
 */
export async function applyTotalsToLocal({ totals, hashToSong, lastAppliedTotal, ensureBaseline, onNegative }) {
    let applied = 0;
    let pending = 0;
    let skippedNegative = 0;
    for (const hash of Object.keys(totals || {})) {
        const total = totals[hash]?.total || 0;
        const song = hashToSong?.[hash];
        if (!song) { pending++; continue; }
        let prev = lastAppliedTotal[hash];
        if (!Number.isFinite(prev)) {
            let localCount = 0;
            try {
                localCount = (await ensureBaseline(hash, song)) || 0;
            } catch { localCount = 0; }
            prev = Math.max(0, Math.floor(localCount));
            lastAppliedTotal[hash] = prev;
        }
        const delta = total - prev;
        if (delta > 0) {
            const before = await getLocalPlayCount(song);
            const add = merge.localIncrease(total, prev, before);
            if (add > 0) {
                await ensurePlayCountBackup(hashToSong);
                await applySyncedPlayCountDelta(song, add);
                slog(`playcount applied song="${String(song.title || song.id).slice(0, 40)}" local=${before} delta=+${add} total=${total}`);
                applied++;
            }
            lastAppliedTotal[hash] = total;
        } else if (delta < 0) {
            skippedNegative++;
            const local = await getLocalPlayCount(song);
            slog(`playcount NEGATIVE delta skipped song="${String(song.title || song.id).slice(0, 40)}" local=${local} prev=${prev} total=${total}`);
            if (onNegative) { try { await onNegative(hash, song, { prev, total, local }); } catch { } }
            // lastAppliedTotal stays at prev on purpose.
        } else {
            lastAppliedTotal[hash] = total;
        }
    }
    return { applied, pending, skippedNegative };
}

/**
 * Raise-only repair: lifts each local count to the merged total from the sync
 * history and to the one-time backup when either is higher. Never lowers.
 */
export async function repairPlayCounts({ totals, hashToSong }) {
    const songs = uniqueSongs(hashToSong);
    let backup = {};
    try {
        const raw = await AsyncStorage.getItem(PLAYCOUNT_BACKUP_KEY);
        if (raw) backup = JSON.parse(raw)?.counts || {};
    } catch { backup = {}; }
    const want = new Map();
    for (const hash of Object.keys(hashToSong || {})) {
        const song = hashToSong[hash];
        const t = Math.floor(Number(totals?.[hash]?.total || 0));
        if (song && t > (want.get(song.id) || 0)) want.set(song.id, t);
    }
    for (const id of Object.keys(backup)) {
        const c = Math.floor(Number(backup[id] || 0));
        if (c > (want.get(id) || 0)) want.set(id, c);
    }
    let raised = 0;
    for (const song of songs) {
        const target = want.get(song.id) || 0;
        if (!target) continue;
        const have = await getLocalPlayCount(song);
        if (target > have) {
            await applySyncedPlayCountDelta(song, target - have);
            raised++;
            slog(`playcount repaired song="${String(song.title || song.id).slice(0, 40)}" ${have}->${target}`);
        }
    }
    return { raised, checked: songs.length };
}

// Fallback single-song baseline used by the play hook when a play is
// credited before the background library hashing pass reached this song.
export async function captureLocalBaseline(song, cache) {
    const count = await getLocalPlayCount(song);
    const hash = await hashSong(song, cache);
    return { hash, count };
}
