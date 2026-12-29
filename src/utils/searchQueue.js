import { splitArtists } from './artists';

// A queue started from a filtered list (search in All Songs or a playlist). Playback keeps the songs in the
// list's current order, but this queue belongs to the search only: it must not replace the playlist's own
// remembered queue under the same path, and it is not restored as that playlist's queue later.
export const searchedPlaylist = (playlist, filtered) => ({ ...playlist, songs: filtered, searchOnly: true });

const norm = (s) => String(s || '').trim().toLowerCase();
const songArtist = (s) => s?.ourArtist ?? s?.artist;

// True when this song is by `artist` (any of its split artist names, case-insensitive).
export function isSongByArtist(song, artist, separators) {
    const want = norm(artist);
    if (!want) return false;
    return splitArtists(songArtist(song), separators).some(a => norm(a) === want);
}

// The artist a search continues with, or null for a title search.
// Rule:
//  1. the typed text equals one artist's name (case-insensitive, split via splitArtists), or
//  2. the text is at least 3 characters and every result shares one artist whose name contains it.
export function matchArtistSearch({ query, results, separators } = {}) {
    const q = norm(query);
    const list = Array.isArray(results) ? results : [];
    if (!q || !list.length) return null;
    const namesBySong = list.map(s => splitArtists(songArtist(s), separators));
    // 1. Exact artist name.
    const exact = new Map();
    for (const names of namesBySong) {
        for (const name of names) {
            const k = norm(name);
            if (k === q && !exact.has(k)) exact.set(k, name);
        }
    }
    if (exact.size) return exact.values().next().value;
    // 2. >=3 chars and one artist shared by every result, whose name contains the query.
    if (q.length < 3) return null;
    const shared = new Map();
    for (const name of namesBySong[0]) {
        const k = norm(name);
        if (k && !shared.has(k)) shared.set(k, name);
    }
    for (let i = 1; i < namesBySong.length && shared.size; i++) {
        const have = new Set(namesBySong[i].map(norm));
        for (const k of [...shared.keys()]) if (!have.has(k)) shared.delete(k);
    }
    for (const [k, name] of shared) {
        if (k.includes(q)) return name;
    }
    return null;
}

// All of one artist's songs in this list, features included, in list order.
export function artistSongsIn(listSongs, artist, separators) {
    const want = norm(artist);
    if (!want) return [];
    return (Array.isArray(listSongs) ? listSongs : []).filter(s => isSongByArtist(s, want, separators));
}

// Resolves an active search into an artist queue, or null when it is a title search
// (which behaves as if there were no search). `playlist` keeps its identity but a
// returned queue is search-only and holds the artist's songs from `listSongs`
// (default: playlist.songs) in the list's current order.
export function resolveSearchQueue({ playlist, listSongs, query, results, separators } = {}) {
    const artist = matchArtistSearch({ query, results, separators });
    if (!artist) return null;
    const songs = artistSongsIn(listSongs ?? playlist?.songs, artist, separators);
    if (!songs.length) return null;
    return { artist, songs, playlist: searchedPlaylist(playlist, songs) };
}
