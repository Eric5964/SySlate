import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const artistsSrc = readFileSync(new URL('../src/utils/artists.js', import.meta.url), 'utf8');
const queueSrc = readFileSync(new URL('../src/utils/searchQueue.js', import.meta.url), 'utf8');
const ctxSrc = readFileSync(new URL('../src/context/PlaybackContext.js', import.meta.url), 'utf8');
const allSrc = readFileSync(new URL('../src/screens/AllSongsScreen.js', import.meta.url), 'utf8');
const plSrc = readFileSync(new URL('../src/screens/PlaylistDetailScreen.js', import.meta.url), 'utf8');
const queueBody = queueSrc.replace(/^import\s+\{\s*splitArtists\s*\}\s+from\s+'\.\/artists';\s*$/m, '');
const {
    searchedPlaylist, matchArtistSearch, resolveSearchQueue, artistSongsIn, isSongByArtist,
} = await import(`data:text/javascript,${encodeURIComponent(artistsSrc + '\n' + queueBody)}`);

const SEP = ';';
const song = (id, title, artist) => ({ id, title, artist });

test('a search queue keeps the playlist identity but holds only the matches', () => {
    const original = {
        name: 'Road Trip', path: 'file:///Music/Road Trip', songs: [{ id: 'a' }, { id: 'b' }],
        cover: 'data:image/jpeg;base64,abc', custom: { anything: true },
    };
    const matches = [original.songs[1]];
    const out = searchedPlaylist(original, matches);
    assert.notEqual(out, original);
    assert.equal(out.searchOnly, true);
    assert.equal(out.name, original.name);
    assert.equal(out.path, original.path);
    assert.equal(out.cover, original.cover);
    assert.deepEqual(out.custom, original.custom);
    assert.equal(out.songs, matches);
    assert.deepEqual(original.songs.map(s => s.id), ['a', 'b']);
    assert.equal(original.searchOnly, undefined);
});

test('an exact artist name is an artist search, even under 3 characters', () => {
    const results = [
        song('1', 'All the Small Things', 'blink-182'),
        song('2', 'Feeling This', 'blink-182; Guest'),
        song('3', 'I Miss You', 'blink-182'),
    ];
    assert.equal(matchArtistSearch({ query: 'blink-182', results, separators: SEP }), 'blink-182');
    assert.equal(matchArtistSearch({ query: 'Blink-182', results, separators: SEP }), 'blink-182');
    const u2 = [song('4', 'One', 'U2'), song('5', 'Vertigo', 'U2')];
    assert.equal(matchArtistSearch({ query: 'u2', results: u2, separators: SEP }), 'U2');
});

test('examples: blink-182 continues blink-182, the does not, a title does not, blink only when every result shares it', () => {
    const blink = [
        song('1', 'All the Small Things', 'blink-182'),
        song('2', 'Feeling This', 'blink-182; Guest'),
        song('3', 'I Miss You', 'blink-182'),
    ];
    assert.equal(matchArtistSearch({ query: 'blink-182', results: blink, separators: SEP }), 'blink-182');
    // "blink" is 5 chars and every result shares blink-182, whose name contains it.
    assert.equal(matchArtistSearch({ query: 'blink', results: blink, separators: SEP }), 'blink-182');
    // Same query, but one result is not by blink-182: no single shared artist.
    const mixed = [...blink, song('4', 'Blink of an Eye', 'Other Artist')];
    assert.equal(matchArtistSearch({ query: 'blink', results: mixed, separators: SEP }), null);
    // "the": results share no single artist.
    const the = [
        song('5', 'Yesterday', 'The Beatles'),
        song('6', 'Blinding Lights', 'The Weeknd'),
        song('7', 'The Less I Know the Better', 'Tame Impala'),
    ];
    assert.equal(matchArtistSearch({ query: 'the', results: the, separators: SEP }), null);
    // A song title does not continue as an artist search.
    assert.equal(matchArtistSearch({ query: 'Feeling This', results: [blink[1]], separators: SEP }), null);
    // Under 3 characters only an exact artist name counts.
    assert.equal(matchArtistSearch({ query: 'bl', results: blink, separators: SEP }), null);
});

test('artist songs are queued in list order, features included, in a search-only queue', () => {
    const listSongs = [
        song('1', 'Zed Song', 'blink-182'),
        song('2', 'Other', 'Someone Else'),
        song('3', 'Feature', 'Guest; blink-182'),
        song('4', 'Alpha Song', 'blink-182'),
        song('5', 'Not Blink', 'blink-182 Tribute Band'),
    ];
    const playlist = { name: 'Mix', path: 'file:///Mix', songs: [listSongs[4], listSongs[1], listSongs[0]] };
    const results = [listSongs[0], listSongs[2], listSongs[3]];
    const out = resolveSearchQueue({ playlist, listSongs, query: 'blink-182', results, separators: SEP });
    assert.equal(out.artist, 'blink-182');
    assert.deepEqual(out.songs.map(s => s.id), ['1', '3', '4']);
    assert.equal(out.playlist.searchOnly, true);
    assert.equal(out.playlist.path, playlist.path);
    assert.deepEqual(out.playlist.songs.map(s => s.id), ['1', '3', '4']);
    assert.deepEqual(playlist.songs.map(s => s.id), ['5', '2', '1']);
    assert.deepEqual(artistSongsIn(listSongs, 'blink-182', SEP).map(s => s.id), ['1', '3', '4']);
    assert.equal(isSongByArtist(listSongs[2], 'blink-182', SEP), true);
    assert.equal(isSongByArtist(listSongs[1], 'blink-182', SEP), false);
    // A title search returns null and behaves as no search.
    assert.equal(resolveSearchQueue({
        playlist, listSongs, query: 'Alpha', results: [listSongs[3]], separators: SEP,
    }), null);
});

test('the list screens only queue an artist search when the rule matches', () => {
    assert.ok(allSrc.includes('const searching = !!search.trim()'));
    assert.ok(allSrc.includes('resolveSearchQueue({ playlist: all, listSongs: sorted, query: search, results: filtered, separators: artistSeparator })'));
    assert.ok(allSrc.includes('const useArtistQueue = artistSearch && isSongByArtist(song, artistSearch.artist, artistSeparator)'));
    assert.ok(allSrc.includes('playSongFromPlaylist(useArtistQueue ? artistSearch.playlist : all, song.id)'));
    assert.ok(plSrc.includes('resolveSearchQueue({ playlist, listSongs: sorted, query: search, results: filtered, separators: artistSeparator })'));
    assert.ok(plSrc.includes('const useArtistQueue = artistSearch && isSongByArtist(song, artistSearch.artist, artistSeparator)'));
    assert.ok(plSrc.includes('playSongFromPlaylist(useArtistQueue ? artistSearch.playlist : playlist, song.id)'));
    // Artist search Play/Shuffle loop the artist's songs; title search uses the full list.
    assert.ok(plSrc.includes('if (artistSearch) await playPlaylistOrdered(artistSearch.playlist, artistSearch.songs);'));
    assert.ok(plSrc.includes('else await playPlaylistOrdered(playlist, sorted);'));
    assert.ok(plSrc.includes('playPlaylistShuffled(artistSearch ? artistSearch.playlist : playlist)'));
    assert.ok(plSrc.includes('queuePlaylistNext(target, shuffled, shuffled ? undefined : ordered)'));
    // No matches still does nothing for Play and Shuffle.
    assert.ok(plSrc.includes('if (nothingFound) return;'));
    // Add to queue is unchanged: it still adds the tapped song only.
    assert.ok(allSrc.includes('const stableAddToQueue = useCallback((song) => addToQueueRef.current(song, \'All Songs\'), []);'));
    assert.ok(plSrc.includes('const stableAddToQueue = useCallback((song) => addToQueueRef.current(song, playlist?.name), [playlist?.name]);'));
});

test('a search-only queue never overwrites or reads the playlist session, and uses the filtered order', () => {
    // Remembered queue is skipped in both directions.
    assert.ok(ctxSrc.includes('const session = searchOnly ? null : await getSession(playlist.path);'));
    assert.ok(ctxSrc.includes('if (!searchOnly) await setSession(playlist.path, { queue, index: startIndex'));
    assert.ok(ctxSrc.includes('if (!playlist.searchOnly) await setSession(playlist.path, { queue, index: 0, shuffleOn: true'));
    assert.ok(ctxSrc.includes('if (!playlist.searchOnly) await setSession(playlist.path, { queue, index: 0, shuffleOn: isOn'));
    assert.ok(ctxSrc.includes('if (!sameSong && !pl.searchOnly)'));
    assert.ok(ctxSrc.includes('playlistRef.current?.path && !playlistRef.current.searchOnly'));
    assert.ok(ctxSrc.includes('if (pl.path && !pl.searchOnly)'));
    // Filtered order wins over the path's full sorted list in every rebuild.
    assert.ok(ctxSrc.includes('const ordered = searchOnly ? playlist.songs : await getSortedOrder(playlist.path, playlist.songs);'));
    assert.ok(ctxSrc.includes('? (pl.searchOnly ? pl.songs : await getSortedOrder(pl.path, pl.songs))'));
    assert.ok(ctxSrc.includes('const ordered = pl.searchOnly ? pl.songs : await getSortedOrder(pl.path, pl.songs);'));
    assert.ok(ctxSrc.includes('orderedOff = playlist.searchOnly ? playlist.songs : await getSortedOrder(playlist.path, playlist.songs);'));
    // Every getSortedOrder in the context sits behind a searchOnly branch.
    const lines = ctxSrc.split('\n');
    let calls = 0;
    lines.forEach((line, i) => {
        if (!line.includes('getSortedOrder(') || line.trim().startsWith('//')) return;
        calls++;
        const near = lines.slice(Math.max(0, i - 2), i + 1).join(' ');
        assert.ok(near.includes('searchOnly'), `unguarded getSortedOrder: ${line.trim()}`);
    });
    assert.equal(calls, 6);
});
