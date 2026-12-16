import * as FileSystem from 'expo-file-system';
import { AppState } from 'react-native';
import { createBoundedCache } from './boundedCache';

// Standard LRC timestamp tag: [mm:ss.xx] or [mm:ss:xx], fraction 1-3
// digits (spaces inside the brackets and 3-digit minutes are tolerated). A single
// line can carry more than one timestamp (repeated chorus lines commonly do) —
// each becomes its own entry pointing at the same text.
const TIME_TAG = /\[\s*(\d{1,3}):(\d{1,2})(?:[.:,](\d{1,3}))?\s*\]/g;
// Per-word times of "enhanced" LRC, e.g. <00:12.34>: not shown, only removed.
const WORD_TAG = /<\d{1,3}:\d{1,2}(?:[.:,]\d{1,3})?>/g;
// [offset:+250] shifts every line by that many milliseconds (positive = sooner).
const OFFSET_TAG = /^\s*\[\s*offset\s*:\s*([+-]?\d+)\s*\]/i;

function parseLRC(text) {
    const lines = text.split(/\r\n|\r|\n/);
    const entries = [];
    let offsetSec = 0;
    for (const line of lines) {
        const om = line.replace(/^\uFEFF/, '').match(OFFSET_TAG);
        if (om) { offsetSec = parseInt(om[1], 10) / 1000; continue; }
        const matches = [...line.matchAll(TIME_TAG)];
        if (!matches.length) continue; // metadata tag ([ar:...], [ti:...]) or blank — skip
        const content = line.replace(TIME_TAG, '').replace(WORD_TAG, '').trim();
        for (const m of matches) {
            const min = parseInt(m[1], 10);
            const sec = parseInt(m[2], 10);
            // Fraction can be 1-3 digits (.3, .34, .345) — pad to
            // milliseconds so e.g. ".3" means 300ms, not 3ms.
            const frac = parseInt((m[3] || '0').padEnd(3, '0'), 10) / 1000;
            entries.push({ time: min * 60 + sec + frac, text: content });
            // (offset applied below once the whole file has been read)
        }
    }
    if (offsetSec) for (const e of entries) e.time = Math.max(0, e.time - offsetSec);
    entries.sort((a, b) => a.time - b.time);
    return entries;
}

// In-memory only, not persisted — .lrc files are tiny text, re-parsing one
// is cheap. This just avoids re-reading the same file repeatedly while
// flipping between a few songs in one session. Keyed by song.id. Capped so a
// long session spent playing through a big library doesn't hold every
// synced-lyrics array (some can be a few hundred timed lines) in memory for
// the rest of the app's life — 40 is generous for "the songs you've had
// open recently."
const memCache = createBoundedCache(40);

// Songs whose lookup came back "no lyrics" while the app was not in the foreground (screen off, locked, app switching).
// The files can be unreadable or busy then, so that answer is not trusted: it is remembered as a miss for now and
// looked up again when the app wakes (see forgetBackgroundMisses).
const backgroundMisses = new Set();
// Called when the app comes back to the foreground. Drops the "no lyrics" answers that were given in the background
// and returns the ids, so the caller can look the current song up again.
export function forgetBackgroundMisses() {
    const ids = new Set(backgroundMisses);
    for (const id of ids) { if (memCache.get(id) === null) memCache.delete(id); }
    backgroundMisses.clear();
    return ids;
}

// Forget what was found so far (an import can add or replace .lrc files; "no lyrics" and old
// lyrics would otherwise stay cached until the app is restarted).
export function clearLyricsCache() { memCache.clear(); backgroundMisses.clear(); }

// Synchronous cache check, no file I/O — lets a caller (PlayerScreen, on
// mount/track-change) know the answer immediately if this song's lyrics
// were already resolved earlier this session, instead of always waiting a
// tick on getLyrics()'s promise even for a pure cache hit. Returns
// undefined if unknown (never checked, or evicted), so the caller can tell
// "no lyrics" (null) apart from "haven't looked yet".
export function peekLyrics(songId) {
    if (!songId || !memCache.has(songId)) return undefined;
    return memCache.get(songId);
}

// Returns a sorted array of { time (seconds), text } entries, or null if
// there's no matching .lrc file (or it has no parseable timed lines), or undefined if reading
// the file failed (worth trying again).
// Looks for a sibling file with the same name, .lrc extension, next to the
// audio file — song.url already has whatever URI-encoding the audio file
// itself needed (see files.js's encodeFileUrl), so deriving from it rather
// than song.id keeps that encoding intact instead of needing to redo it.
export async function getLyrics(song) {
    if (!song?.id || !song?.url) return null;
    if (memCache.has(song.id)) return memCache.get(song.id);
    const startedInBackground = AppState.currentState !== 'active';
    // A "not there" answer is only believed when the app was in the foreground for the whole lookup.
    //  - asked and answered in the foreground: cached as usual.
    //  - answered while the app is away: cached for now, remembered as a miss, and looked up again on waking.
    //  - asked while away but answered after waking (the wake step already ran): not believed and not cached; the caller
    //    gets undefined and asks again, in the foreground.
    const finishMiss = () => {
        const nowActive = AppState.currentState === 'active';
        if (startedInBackground && nowActive) return undefined;
        memCache.set(song.id, null);
        if (startedInBackground || !nowActive) backgroundMisses.add(song.id);
        return null;
    };
    try {
        const lrcUrl = song.url.replace(/\.[a-zA-Z0-9]+$/, '.lrc');
        // Read the file straight away: for a song that has lyrics (the case that matters while a song is changing) that is one
        // trip over the bridge instead of two (a check that it exists, then the read). Only when that read fails is the
        // file checked for being there at all.
        let text = null;
        try { text = await FileSystem.readAsStringAsync(lrcUrl, { encoding: FileSystem.EncodingType.UTF8 }); } catch { text = null; }
        if (text === null) {
            let info = await FileSystem.getInfoAsync(lrcUrl);
            // Just after the app opens the files can still be busy with the library scan or cover work, and a lookup
            // that comes back "not there" at that moment was remembered as "no lyrics" for the rest of the session.
            // A negative answer is checked once more a moment later before it is believed.
            if (!info.exists) {
                await new Promise(r => setTimeout(r, 700));
                info = await FileSystem.getInfoAsync(lrcUrl);
            }
            if (!info.exists) {
                return finishMiss();
            }
            text = await FileSystem.readAsStringAsync(lrcUrl, { encoding: FileSystem.EncodingType.UTF8 });
        }
        const entries = parseLRC(text);
        const result = entries.length ? entries : null;
        if (result) { memCache.set(song.id, result); backgroundMisses.delete(song.id); }
        else return finishMiss();
        return result;
    } catch {
        // A read that failed is not "this song has no lyrics". Caching null
        // here made a transient error (or opening the song before its .lrc
        // had finished appearing) permanent for the rest of the session, so
        // the same file was never looked at again. Only the confirmed-absent
        // path above caches null.
        // Returns undefined (not null) so a caller can tell "the read failed, try again" from
        // "this song has no lyrics".
        if (startedInBackground || AppState.currentState !== 'active') backgroundMisses.add(song.id);
        return undefined;
    }
}

// Index of the current line for a given playback position — the last
// entry whose timestamp has passed, or -1 before the first timed line.
// Entries are already sorted, and LRC files are small (tens to a couple
// hundred lines), so a plain scan is plenty fast — no need for a binary
// search here.
export function activeLyricIndex(entries, positionSec) {
    if (!entries?.length) return -1;
    let idx = -1;
    for (let i = 0; i < entries.length; i++) {
        if (entries[i].time <= positionSec) idx = i;
        else break;
    }
    return idx;
}

// Lyrics of songs that are no longer in the library are dropped from the memory cache (everything else stays, so a song
// that is still there never has to be read again).
export function pruneLyricsCache(validIds) {
    for (const id of memCache.keys()) if (!validIds.has(id)) memCache.delete(id);
}
