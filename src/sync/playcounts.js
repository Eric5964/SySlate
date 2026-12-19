import { getPlayCounts, applySyncedPlayCountDelta } from '../utils/storage';
import { hashSong } from './hash';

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

/**
 * Applies merged totals to local storage by delta.
 * - `lastAppliedTotal[hash]` is the last total written for that track.
 * - When a track has never been materialized on this device, `ensureBaseline`
 *   is called first so pre-existing local plays become this device's baseline
 *   instead of being added on top of remote counts.
 * Tracks not present in `hashToSong` are skipped (their totals stay pending).
 */
export async function applyTotalsToLocal({ totals, hashToSong, lastAppliedTotal, ensureBaseline }) {
    let applied = 0;
    let pending = 0;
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
        if (delta !== 0) {
            await applySyncedPlayCountDelta(song, delta);
            applied++;
        }
        lastAppliedTotal[hash] = total;
    }
    return { applied, pending };
}

// Fallback single-song baseline used by the play hook when a play is
// credited before the background library hashing pass reached this song.
export async function captureLocalBaseline(song, cache) {
    const count = await getLocalPlayCount(song);
    const hash = await hashSong(song, cache);
    return { hash, count };
}
