import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const queueSrc = readFileSync(new URL('../src/utils/searchQueue.js', import.meta.url), 'utf8');
const ctxSrc = readFileSync(new URL('../src/context/PlaybackContext.js', import.meta.url), 'utf8');
const allSrc = readFileSync(new URL('../src/screens/AllSongsScreen.js', import.meta.url), 'utf8');
const plSrc = readFileSync(new URL('../src/screens/PlaylistDetailScreen.js', import.meta.url), 'utf8');
const { searchedPlaylist } = await import(`data:text/javascript,${encodeURIComponent(queueSrc)}`);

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

test('the list screens only mark the playlist as search-only while a search is active', () => {
    assert.ok(allSrc.includes('const searching = !!search.trim()'));
    assert.ok(allSrc.includes('searching ? searchedPlaylist(all, filtered) : all'));
    assert.ok(plSrc.includes('searching ? searchedPlaylist(playlist, filtered) : playlist'));
    assert.ok(plSrc.includes('playPlaylistOrdered(playingPlaylist, filtered)'));
    assert.ok(plSrc.includes('playPlaylistShuffled(playingPlaylist)'));
    assert.ok(plSrc.includes('queuePlaylistNext(playingPlaylist, shuffled'));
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
