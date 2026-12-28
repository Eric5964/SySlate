// A queue started from a filtered list (search in All Songs or a playlist). Playback keeps the songs in the
// list's current order, but this queue belongs to the search only: it must not replace the playlist's own
// remembered queue under the same path, and it is not restored as that playlist's queue later.
export const searchedPlaylist = (playlist, filtered) => ({ ...playlist, songs: filtered, searchOnly: true });
