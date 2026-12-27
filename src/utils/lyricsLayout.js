// Cached lyric row measurements, keyed by the lyrics array identity, the blank
// line gap setting and the box geometry (cover size + horizontal padding).
// Reopening the Player on a song already measured can then mount the list at
// the exact offset of the current line on the very first frame.
const baseIds = new WeakMap();
let nextBaseId = 1;
const layouts = new Map();
const MAX_LAYOUTS = 32;

export function lyricsLayoutKey(base, gapSec, cover, padH, size = 24) {
    if (!base) return null;
    let id = baseIds.get(base);
    if (!id) { id = nextBaseId++; baseIds.set(base, id); }
    return `${id}|${gapSec}|${cover}|${padH}|${size}`;
}

export function getCachedLyricsLayout(key, count) {
    if (!key) return null;
    const entry = layouts.get(key);
    return entry && entry.count === count ? entry : null;
}

export function ensureLyricsLayout(key, count) {
    if (!key) return null;
    let entry = layouts.get(key);
    if (!entry || entry.count !== count) {
        entry = { count, ys: new Array(count), hs: new Array(count) };
        layouts.set(key, entry);
        if (layouts.size > MAX_LAYOUTS) {
            const first = layouts.keys().next().value;
            if (first !== undefined) layouts.delete(first);
        }
    }
    return entry;
}

export function saveLyricsRowLayout(key, count, i, y, h) {
    if (!key || !(count > 0) || i < 0 || i >= count) return;
    const entry = ensureLyricsLayout(key, count);
    if (!entry) return;
    entry.ys[i] = y;
    entry.hs[i] = h;
}

// Where the list must be scrolled to put the active line in the middle of the
// box. Mirrors the placement branches in PlayerScreen's lyrics effect; returns
// null when the needed row has not been measured yet.
export function lyricsRowTarget({ data, ys, hs, activeLine, rawActiveLine, cover, lh, half, margin = 0 }) {
    if (!data || !data.length || !ys) return null;
    if (activeLine === -3) {
        let prev = rawActiveLine - 1;
        while (prev >= 0 && !data[prev]?.text) prev--;
        let next = rawActiveLine + 1;
        while (next < data.length && !data[next]?.text) next++;
        const hasPrev = prev >= 0;
        const hasNext = next < data.length;
        const yPrev = hasPrev ? ys[prev] : undefined;
        const yNext = hasNext ? ys[next] : undefined;
        if ((hasPrev && yPrev === undefined) || (hasNext && yNext === undefined)) return null;
        let target;
        if (hasPrev && hasNext) target = (yPrev + (hs?.[prev] ?? lh) + yNext) / 2;
        else if (hasPrev) target = yPrev + half;
        else if (hasNext) target = yNext + half;
        else return null;
        return Math.max(0, target - cover * 0.5);
    }
    if (activeLine < 0) {
        const firstIdx = Math.max(0, data.findIndex(l => l.text));
        const firstY = ys[firstIdx];
        if (firstY === undefined) return null;
        // The list has half a row of extra top padding so the first line waits half a row
        // below the lit spot; before the first line the target stays at that pre-roll.
        return Math.max(0, firstY + half - cover * 0.5 - (half + margin));
    }
    const y = ys[activeLine];
    if (y === undefined) return null;
    return Math.max(0, y + half - cover * 0.5);
}
