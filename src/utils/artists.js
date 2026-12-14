// Splits a single artist tag string into individual artists using the
// user's configured separator(s) (see getArtistSeparator/setArtistSeparator
// in storage.js). `separators` is an array of separator strings — a song
// can legitimately use more than one at once (e.g. a library tagged with
// both "A; B" and "C & D" style credits). A falsy/empty array, or one
// containing only 'none', means "don't split" — returns the whole string
// as a single-item array, matching pre-feature behavior exactly for anyone
// who hasn't touched the setting or whose library doesn't use multi-artist
// tags at all. Also accepts a bare string for backward compatibility with
// values saved before multi-select existed.
export function splitArtists(artistStr, separators) {
    // Older builds capped the list at two names and appended " ..." before the
    // string ever reached the screen, and that capped text was saved in queue
    // sessions and native metadata. Trim that marker so a restored session does
    // not keep showing an ellipsis the current width does not need.
    const s = String(artistStr || '').replace(/\s+\.\.\.$/, '');
    // The backslash option was saved as two backslashes (a typing slip in the settings list); real tags use one.
    const seps = (typeof separators === 'string' ? [separators] : (separators || [])).filter(sep => sep && sep !== 'none').map(sep => sep === '\\\\' ? '\\' : sep);
    if (!s || seps.length === 0) return s ? [s] : [];
    // Escape each separator for use inside a regex, then split on any of
    // them at once — so "A; B / C" with both ';' and '/' configured splits
    // into three artists in one pass, not just whichever separator happens
    // to run first.
    const pattern = new RegExp(seps.map(sep => sep.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('|'));
    return s.split(pattern).map(a => a.trim()).filter(Boolean);
}

// The join string used to re-display split artists — a separate setting
// (artistDisplayJoin/getArtistDisplayJoin in storage.js) from the splitting
// separators above. 'comma' matches the original, always-on hardcoded
// behavior, so it's both the default and the fallback for anything
// unrecognized.
const JOIN_STRINGS = { comma: ', ', ampersand: ' & ', slash: ' / ' };
export function joinArtists(parts, joinId) {
    return parts.join(JOIN_STRINGS[joinId] ?? JOIN_STRINGS.comma);
}

// Re-joins with a consistent separator for display, regardless of what the
// raw tag's actual separator character was — this also means a song
// tagged with, say, "Artist A;Artist B" (no space after the semicolon)
// and one tagged "Artist A; Artist B" (with a space) display identically,
// instead of one looking inconsistent next to the other. joinId is
// optional and defaults to 'comma' (the original hardcoded ", ") so every
// existing call site that doesn't pass one keeps behaving exactly as
// before.
// Returns the whole list by default. Each artist line is one line, so a long credit list can only ever be cut off by the
// OS, usually halfway through a name. Callers that show a list where that would happen (the lock screen, Control Center,
// the car display) pass ARTIST_DISPLAY_MAX and get whole names plus " ..." instead. The screens pass no max: ArtistText
// cuts the full list to the width it has.
export const ARTIST_DISPLAY_MAX = 2;
export function formatArtists(artistStr, separators, joinId, max = 0) {
    const parts = splitArtists(artistStr, separators);
    if (!parts.length) return artistStr || '';
    if (max > 0 && parts.length > max) return joinArtists(parts.slice(0, max), joinId) + ' ...';
    return joinArtists(parts, joinId);
}

// True if `query` matches the whole artist string OR any individual
// artist within it — used by search so "Artist B" finds a song tagged
// "Artist A; Artist B" even though it's not a leading substring of the
// raw combined string.
export function artistMatches(artistStr, separators, query) {
    const q = query.toLowerCase();
    if ((artistStr || '').toLowerCase().includes(q)) return true;
    return splitArtists(artistStr, separators).some(a => a.toLowerCase().includes(q));
}

// Given the first line the OS laid the full artist list out on (the list did not fit on one line), returns the
// whole names that fit followed by " ...". Names are never cut in half; at least one name is always kept.
export function fitArtists(parts, joinId, firstLine) {
    const line = String(firstLine || '').trimEnd();
    let k = 0;
    for (let i = 1; i <= parts.length; i++) {
        if (line.startsWith(joinArtists(parts.slice(0, i), joinId))) k = i; else break;
    }
    if (k >= parts.length) k = parts.length - 1;
    while (k > 1 && (joinArtists(parts.slice(0, k), joinId) + ' ...').length > line.length) k--;
    k = Math.max(1, k);
    return joinArtists(parts.slice(0, k), joinId) + ' ...';
}
