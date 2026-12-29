import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/shuffle.js', import.meta.url), 'utf8');
const {
    buildQueue, shuffleRoundLength, reassessEvery, reassessPlan, reassessQueue, MODE_PARTS,
} = await import(`data:text/javascript,${encodeURIComponent(src)}`);

const song = (id, artist = 'Artist') => ({ id, title: id, artist });
const songs = (n) => Array.from({ length: n }, (_, i) => song('s' + i));

test('shuffle round length and reassess interval', () => {
    assert.equal(shuffleRoundLength(1), 1);
    assert.equal(shuffleRoundLength(2), 2);
    assert.equal(shuffleRoundLength(3), 3);
    assert.equal(shuffleRoundLength(4), 3);
    assert.equal(shuffleRoundLength(12), 9);
    assert.equal(shuffleRoundLength(100), 75);
    assert.equal(reassessEvery(0), 1);
    assert.equal(reassessEvery(2), 1);
    assert.equal(reassessEvery(10), 3);   // round(2.5) = 3
    assert.equal(reassessEvery(100), 25);
});

test('only the weighted Smart/Dumb modes reassess; Normal does nothing', () => {
    for (const mode of ['off', 'full_cycle', 'true_random']) {
        const p = reassessPlan({
            mode, queueLength: 100, loadedThrough: 75, playlistLength: 100,
            randomBase: 0, rounds: [{ start: 75, end: 100, songs: [] }], lookahead: 4,
        });
        assert.equal(p.kind, null);
    }
    assert.equal(MODE_PARTS.smart.weight, 'smart');
    assert.equal(MODE_PARTS.dumb_cycle.order, 'cycle');
});

test('random order reassess is measured by loadedThrough growth, so back and forth does not trigger', () => {
    const base = { mode: 'smart', queueLength: 200, playlistLength: 100 };
    let p = reassessPlan({ ...base, loadedThrough: 24, randomBase: 0 });
    assert.equal(p.kind, null);             // 24 < 25
    p = reassessPlan({ ...base, loadedThrough: 25, randomBase: 0 });
    assert.equal(p.kind, 'random');
    assert.deepEqual(p.targets, [{ unseenStart: 25, unseenEnd: 200, round: null }]);
    assert.equal(p.randomBase, 25);
    p = reassessPlan({ ...base, loadedThrough: 25, randomBase: p.randomBase });
    assert.equal(p.kind, null);
    p = reassessPlan({ ...base, loadedThrough: 24, randomBase: 25 });
    assert.equal(p.kind, null);
    assert.equal(p.randomBase, 25);
});

test('Dumb random reassess uses the same growth rule', () => {
    const base = { mode: 'dumb', queueLength: 100, playlistLength: 40, randomBase: 0 };
    assert.equal(reassessPlan({ ...base, loadedThrough: 9 }).kind, null);   // 9 < round(10)
    assert.equal(reassessPlan({ ...base, loadedThrough: 10 }).kind, 'random');
});

test('Shuffle order rebuilds a whole round just before its first song loads', () => {
    const rounds = [
        { start: 0, end: 75, songs: [] },
        { start: 75, end: 150, songs: [] },
    ];
    const base = { mode: 'smart_cycle', queueLength: 150, playlistLength: 100, rounds, lookahead: 4 };
    assert.equal(reassessPlan({ ...base, loadedThrough: 60 }).kind, null);
    const p = reassessPlan({ ...base, loadedThrough: 72 });
    assert.equal(p.kind, 'cycle');
    assert.deepEqual(p.targets, [{ unseenStart: 75, unseenEnd: 150, round: rounds[1] }]);
    // Once any of the round is loaded it is left alone.
    assert.equal(reassessPlan({ ...base, loadedThrough: 76 }).kind, null);
});

test('a tiny playlist reassesses every round too', () => {
    const rounds = [0, 1, 2, 3].map(i => ({ start: i * 3, end: i * 3 + 3, songs: [] }));
    const p = reassessPlan({
        mode: 'dumb_cycle', queueLength: 12, loadedThrough: 3, playlistLength: 4, rounds, lookahead: 4,
    });
    assert.deepEqual(p.targets.map(t => t.unseenStart), [3, 6]);
});

test('a song somebody added keeps its slot through a reassess', () => {
    const list = songs(8);
    const added = { ...song('from-remote'), _appended: true };
    const queue = [song('playing'), list[0], list[1], added, list[2]];
    for (const kind of ['random', 'cycle']) {
        const result = reassessQueue({
            kind, queue, unseenStart: 1, unseenEnd: queue.length,
            round: { start: 1, end: queue.length, songs: list },
            songs: list, mode: kind === 'random' ? 'smart' : 'smart_cycle', counts: {},
        });
        assert.equal(result.length, queue.length);
        assert.equal(result[0], queue[0]);
        assert.equal(result[3], added);
        assert.equal(result.filter(t => t === added).length, 1);
    }
});

test('reassessQueue leaves the loaded part and appended suffix untouched (random order)', () => {
    const list = songs(8);
    const loaded = [song('loaded1'), song('loaded2')];
    const oldTail = list.slice(0, 6);
    const extra = song('appended-later');
    const queue = [...loaded, ...oldTail, extra];
    const result = reassessQueue({
        kind: 'random', queue, unseenStart: 2, unseenEnd: 8,
        songs: list, mode: 'smart', counts: { s0: 5, s1: 4 },
        keyOf: (t) => t.id,
    });
    assert.equal(result.length, queue.length);
    assert.equal(result[0], loaded[0]);
    assert.equal(result[1], loaded[1]);
    assert.equal(result[8], extra);          // appendToQueue suffix kept at the end
    for (let i = 2; i < 8; i++) {
        assert.ok(list.includes(result[i]));
    }
    for (let i = 1; i < result.length; i++) {
        assert.notEqual(result[i].id, result[i - 1].id);
    }
});

test('Shuffle round reassess keeps the loaded part and has no duplicate song inside the round', () => {
    const list = songs(12);
    const roundLen = shuffleRoundLength(list.length);   // 9
    const first = buildQueue(list, 'dumb_cycle', {}, { keyOf: (t) => t.id });
    assert.equal(first.length, roundLen);
    const round = { start: 1, end: 1 + roundLen, songs: list };
    // 1 tapped song before the round, then 3 songs of the round already loaded,
    // then the rest of the round unseen, then an appended song after it.
    const loadedInRound = first.slice(0, 3);
    const unseenInRound = first.slice(3);
    const appended = song('appended');
    const queue = [song('tapped'), ...first, appended];
    const unseenStart = 1 + 3;
    const unseenEnd = 1 + roundLen;
    const freshCounts = Object.fromEntries(list.map((t, i) => [t.id, i]));
    const result = reassessQueue({
        kind: 'cycle', queue, unseenStart, unseenEnd, round,
        songs: list, mode: 'dumb_cycle', counts: freshCounts,
        keyOf: (t) => t.id, idOf: (t) => t.id,
    });
    assert.equal(result.length, queue.length);
    // Everything before unseenStart is the exact same object, in the same order.
    for (let i = 0; i < unseenStart; i++) assert.equal(result[i], queue[i]);
    assert.deepEqual(result.slice(1, 4).map(t => t.id), loadedInRound.map(t => t.id));
    // Appended suffix after the round is untouched.
    assert.equal(result[result.length - 1], appended);
    // No song from the loaded part may appear again, and no duplicates inside the round.
    const roundIds = result.slice(1, 1 + roundLen).map(t => t.id);
    assert.equal(roundIds.length, roundLen);
    assert.equal(new Set(roundIds).size, roundLen);
    assert.ok(roundIds.every(id => list.some(s => s.id === id)));
    // All loaded-in-round songs are still present at the front of the round.
    for (const s of loadedInRound) assert.ok(roundIds.includes(s.id));
});

test('a full Shuffle round reassess keeps every position outside the round unchanged', () => {
    const list = songs(8);
    const round = { start: 2, end: 2 + 6, songs: list };
    const queue = [song('p0'), song('p1'), ...list.slice(0, 6), song('after')];
    const result = reassessQueue({
        kind: 'cycle', queue, unseenStart: 5, unseenEnd: 8, round,
        songs: list, mode: 'smart_cycle', counts: {},
        keyOf: (t) => t.id, idOf: (t) => t.id,
    });
    assert.equal(result.length, queue.length);
    assert.equal(result[0], queue[0]);
    assert.equal(result[1], queue[1]);
    assert.equal(result[8], queue[8]);
    const roundIds = result.slice(2, 8).map(t => t.id);
    assert.equal(new Set(roundIds).size, roundIds.length);
});
