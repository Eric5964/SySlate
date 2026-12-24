'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');

const { makeEvent, validateEnvelope, FORMAT_VERSION, SYNC_EVENT_KINDS: K } = require('../src/sync/model');
const merge = require('../src/sync/merge');
const clock = require('../src/sync/clock');
const framing = require('../src/sync/framing');
const { computeTransportConfig } = require('../src/sync/gate');
const { STORAGE_KEYS, DEFAULTS, RESET_KEYS } = require('../src/sync/keys');

const HASH_X = 'a'.repeat(64);

function play(deviceId, seq, at = Date.now()) {
    return makeEvent(deviceId, seq, K.TRACK_PLAYED, {
        trackHash: HASH_X,
        durationPlayedSec: 120,
        completedAtUnixMs: at,
    }, at);
}

function baselineSnapshot(deviceId, seq, counts, at = Date.now()) {
    return makeEvent(deviceId, seq, K.BASELINE_SNAPSHOT, { counts, capturedAtUnixMs: at }, at);
}

test('concurrent offline playcounts: 4 on A + 3 on B -> 7 total on both', () => {
    let state = merge.emptyState();
    const a = [1, 2, 3, 4].map((i) => play('A', i));
    const b = [1, 2, 3].map((i) => play('B', i));
    // Each device applies the other's events; both start from their own local log.
    let onA = merge.ingest(merge.ingest(state, a).state, b).state;
    let onB = merge.ingest(merge.ingest(state, b).state, a).state;
    assert.equal(merge.computePlayTotals(onA)[HASH_X].total, 7);
    assert.equal(merge.computePlayTotals(onB)[HASH_X].total, 7);
});

test('baseline is max-per-device, not additive (cloned libraries do not double old plays)', () => {
    let state = merge.emptyState();
    // Both phones were restored from the same backup that had 10 plays.
    const a = [baselineSnapshot('A', 1, { [HASH_X]: 10 }), ...[1, 2, 3, 4].map((i) => play('A', i + 1))];
    const b = [baselineSnapshot('B', 1, { [HASH_X]: 10 }), ...[1, 2, 3].map((i) => play('B', i + 1))];
    state = merge.ingest(merge.ingest(state, a).state, b).state;
    const t = merge.computePlayTotals(state)[HASH_X];
    assert.equal(t.baseline, 10);
    assert.equal(t.plays, 7);
    assert.equal(t.total, 17);
});

test('idempotency: applying the same batch twice does not double-count', () => {
    let state = merge.emptyState();
    const batch = [play('A', 1), play('A', 2), play('B', 1)];
    const first = merge.ingest(state, batch);
    const second = merge.ingest(first.state, batch);
    assert.equal(first.applied.length, 3);
    assert.equal(second.applied.length, 0);
    assert.equal(second.skipped, 3);
    assert.equal(merge.computePlayTotals(second.state)[HASH_X].total, 3);
});

test('clock skew resistance: B clock one year behind still merges every play', () => {
    const year = 365 * 24 * 60 * 60 * 1000;
    const now = Date.UTC(2026, 11, 18);
    const a = [1, 2, 3, 4].map((i) => play('A', i, now));
    const b = [1, 2, 3].map((i) => play('B', i, now - year));
    // Deliver B before A (out of wall-clock order) and shuffled.
    const state = merge.ingest(merge.ingest(merge.emptyState(), [b[2], b[0], b[1]]).state, [a[3], a[0], a[2], a[1]]).state;
    assert.equal(merge.computePlayTotals(state)[HASH_X].total, 7);
    assert.equal(state.lastSeenSeq.A, 4);
    assert.equal(state.lastSeenSeq.B, 3);
});

test('lastSeenSeq advances only over a contiguous run', () => {
    let state = merge.ingest(merge.emptyState(), [play('A', 1), play('A', 3)]).state;
    assert.equal(state.lastSeenSeq.A, 1);
    state = merge.ingest(state, [play('A', 2)]).state;
    assert.equal(state.lastSeenSeq.A, 3);
});

test('eventsForPeer sends only events the peer has not seen', () => {
    const state = merge.ingest(merge.emptyState(), [play('A', 1), play('A', 2), play('B', 1)]).state;
    const missing = merge.eventsForPeer(state, { A: 1, B: 0 });
    assert.deepEqual(missing.map((e) => e.eventId), ['A:2', 'B:1']);
});

test('concurrent lyric edit on A + playcount on B preserves both', () => {
    const lyric = makeEvent('A', 1, K.LYRICS_UPDATED, {
        trackHash: HASH_X,
        lrc: '[00:01.00]hello',
        version: { counter: 5, deviceId: 'A' },
    });
    const olderLyric = makeEvent('A', 2, K.LYRICS_UPDATED, {
        trackHash: HASH_X,
        lrc: '[00:01.00]stale',
        version: { counter: 4, deviceId: 'A' },
    });
    const playB = play('B', 1);
    const state = merge.ingest(merge.ingest(merge.emptyState(), [playB, olderLyric]).state, [lyric]).state;
    const totals = merge.computePlayTotals(state);
    const lyrics = merge.computeLyrics(state);
    assert.equal(totals[HASH_X].total, 1);
    assert.equal(lyrics[HASH_X].lrc, '[00:01.00]hello');
    assert.equal(lyrics[HASH_X].version.counter, 5);
});

test('metadata Lamport merge is per-field and deterministic on tie', () => {
    const a = makeEvent('A', 1, K.METADATA_UPDATED, {
        trackHash: HASH_X, field: 'rating', value: 5,
        version: { counter: 2, deviceId: 'A' },
    });
    const b = makeEvent('B', 1, K.METADATA_UPDATED, {
        trackHash: HASH_X, field: 'rating', value: 3,
        version: { counter: 2, deviceId: 'B' },
    });
    const title = makeEvent('A', 2, K.METADATA_UPDATED, {
        trackHash: HASH_X, field: 'title', value: 'New',
        version: { counter: 1, deviceId: 'A' },
    });
    const state = merge.ingest(merge.emptyState(), [a, b, title]).state;
    const meta = merge.computeMetadata(state)[HASH_X];
    assert.equal(meta.rating.value, 3); // B wins tie deterministically
    assert.equal(meta.title.value, 'New');
    // Same result regardless of arrival order.
    const reversed = merge.ingest(merge.emptyState(), [title, b, a]).state;
    assert.equal(merge.computeMetadata(reversed)[HASH_X].rating.value, 3);
});

test('playlists: add/move/remove, tombstones, concurrent additions', () => {
    const ev = (dev, seq, kind, payload) => makeEvent(dev, seq, kind, payload);
    const events = [
        ev('A', 1, K.PLAYLIST_CREATED, { playlistId: 'p1', name: 'Mix' }),
        ev('A', 2, K.PLAYLIST_ITEM_ADDED, { playlistId: 'p1', itemId: 'i1', trackHash: 'h1' }),
        ev('B', 1, K.PLAYLIST_ITEM_ADDED, { playlistId: 'p1', itemId: 'i2', trackHash: 'h2' }),
        ev('A', 3, K.PLAYLIST_ITEM_MOVED, { playlistId: 'p1', itemId: 'i1', toIndex: 1 }),
        ev('B', 2, K.PLAYLIST_ITEM_REMOVED, { playlistId: 'p1', itemId: 'i1' }),
    ];
    let state = merge.ingest(merge.emptyState(), events).state;
    let pls = merge.computePlaylists(state);
    assert.deepEqual(pls.p1.items.map((i) => i.itemId), ['i2']);
    assert.equal(pls.p1.deleted, false);

    // Delete tombstone: a concurrent late item add must not resurrect the playlist.
    const del = ev('A', 4, K.PLAYLIST_DELETED, { playlistId: 'p1' });
    const lateAdd = ev('B', 3, K.PLAYLIST_ITEM_ADDED, { playlistId: 'p1', itemId: 'i3', trackHash: 'h3' });
    state = merge.ingest(merge.ingest(state, [del]).state, [lateAdd]).state;
    pls = merge.computePlaylists(state);
    assert.equal(pls.p1.deleted, true);
    // The concurrent addition is still present in the projection; the
    // tombstoned playlist is not resurrected.
    assert.deepEqual(pls.p1.items.map((i) => i.itemId), ['i2', 'i3']);

    // Removed item id cannot be re-added later (tombstone by itemId).
    const reAdd = ev('B', 4, K.PLAYLIST_ITEM_ADDED, { playlistId: 'p1', itemId: 'i1', trackHash: 'h1' });
    state = merge.ingest(state, [reAdd]).state;
    assert.ok(!merge.computePlaylists(state).p1.items.some((i) => i.itemId === 'i1'));
});

test('envelope validation rejects bad versions and malformed events', () => {
    const ok = {
        formatVersion: FORMAT_VERSION,
        senderDeviceId: 'A',
        senderDeviceName: 'Phone',
        generatedAtUnixMs: Date.now(),
        fromBookmarkMap: {},
        events: [play('A', 1)],
    };
    assert.equal(validateEnvelope(ok), null);
    assert.match(validateEnvelope({ ...ok, formatVersion: 2 }), /formatVersion/);
    assert.match(validateEnvelope({ ...ok, events: [{ ...play('A', 1), eventId: 'A:99' }] }), /eventId/);
    assert.match(validateEnvelope({ ...ok, events: [{ ...play('A', 1), kind: 'nope' }] }), /kind/);
});

test('framer: fragmented chunks and back-to-back messages round-trip', () => {
    const m1 = { t: 'hello', deviceId: 'A', n: 1 };
    const m2 = { t: 'events', events: [1, 2, 3], text: 'héllo ✓' };
    const wire = new Uint8Array(framing.encodeFrame(m1).length + framing.encodeFrame(m2).length);
    wire.set(framing.encodeFrame(m1), 0);
    wire.set(framing.encodeFrame(m2), framing.encodeFrame(m1).length);

    const dec = new framing.FrameDecoder();
    const out = [];
    // 1-byte chunks, worst-case TCP fragmentation.
    for (let i = 0; i < wire.length; i++) out.push(...dec.push(wire.subarray(i, i + 1)));
    assert.deepEqual(out, [m1, m2]);
    assert.equal(dec.bufferedBytes, 0);

    // Back-to-back in a single chunk.
    const dec2 = new framing.FrameDecoder();
    assert.deepEqual(dec2.push(wire), [m1, m2]);
});

test('framer: oversized frame is rejected before allocation', () => {
    const tooBig = new Uint8Array(4 + 100);
    const len = framing.MAX_FRAME_BYTES + 1;
    tooBig[0] = (len >>> 24) & 0xff;
    tooBig[1] = (len >>> 16) & 0xff;
    tooBig[2] = (len >>> 8) & 0xff;
    tooBig[3] = len & 0xff;
    const dec = new framing.FrameDecoder();
    assert.throws(() => dec.push(tooBig), (e) => e instanceof framing.FrameError && e.code === 'FRAME_TOO_LARGE');
    assert.throws(() => framing.encodeFrame('x'.repeat(framing.MAX_FRAME_BYTES + 1)), (e) => e.code === 'FRAME_TOO_LARGE');
});

test('clock offset estimate and playback snapshot interpolation', () => {
    // Host uptime is 100s ahead of client uptime; 10ms symmetric RTT.
    const samples = [
        { t0: 1000.000, t1: 1100.005, t2: 1100.005, t3: 1000.010 },
        { t0: 1000.010, t1: 1100.015, t2: 1100.015, t3: 1000.020 },
        { t0: 1000.020, t1: 1100.025, t2: 1100.025, t3: 1000.030 },
        { t0: 1000.030, t1: 1100.035, t2: 1100.035, t3: 1000.040 },
    ];
    const est = clock.estimateClockOffset(samples);
    assert.ok(Math.abs(est.offsetSec - 100) < 1e-6);
    assert.equal(est.samples, 4);

    const snap = { isPlaying: true, positionSeconds: 10, anchorHostUptimeSec: 500, playbackRate: 1 };
    assert.equal(clock.interpolatePosition(snap, 505, 200), 15);
    // paused stays anchored
    assert.equal(clock.interpolatePosition({ ...snap, isPlaying: false }, 505, 200), 10);
    // rate != 1
    assert.ok(Math.abs(clock.interpolatePosition({ ...snap, playbackRate: 1.5 }, 504, 200) - 16) < 1e-9);
    // clamp to duration and 0
    assert.equal(clock.interpolatePosition(snap, 1000, 20), 20);
    assert.equal(clock.interpolatePosition({ ...snap, positionSeconds: -5, isPlaying: false }, 500, 20), 0);
});

test('gate: Enable Syncing false wires every capability off', () => {
    const off = computeTransportConfig({ enabled: false, autoSync: true, liveControl: true, p2pWifi: true });
    assert.deepEqual(off, {
        enabled: false, discovery: false, autoSync: false, liveControl: false,
        p2p: false, allowEvents: false, allowNetworking: false,
    });
    const on = computeTransportConfig({ enabled: true, autoSync: false, liveControl: true, p2pWifi: true });
    assert.equal(on.discovery, true);
    assert.equal(on.autoSync, false);
    assert.equal(on.liveControl, true);
    assert.equal(on.p2p, true);
});

test('keys/defaults: namespaced sync_* only, master toggle defaults false, reset is scoped', () => {
    assert.equal(DEFAULTS.enabled, false);
    assert.equal(DEFAULTS.autoSync, true);
    assert.equal(DEFAULTS.liveControl, true);
    assert.equal(DEFAULTS.p2pWifi, false);
    for (const key of Object.values(STORAGE_KEYS)) assert.ok(key.startsWith('sync_'), key);
    // The pre-existing mirrorSync key is never part of our reset list.
    assert.ok(!RESET_KEYS.includes('sync_pending_deletes'));
    for (const k of RESET_KEYS) assert.ok(Object.values(STORAGE_KEYS).includes(k));
    // Toggles and identity survive Reset Sync State.
    assert.ok(!RESET_KEYS.includes(STORAGE_KEYS.enabled));
    assert.ok(!RESET_KEYS.includes(STORAGE_KEYS.deviceId));
});


test('neededOwnBaseline: local count that the merged total would undercut gets a baseline, never lowers', () => {
    // local 50, 2 plays logged, no own baseline -> baseline 48 so total = 50
    assert.equal(merge.neededOwnBaseline(50, 2, undefined), 48);
    // own baseline already high enough -> nothing to record
    assert.equal(merge.neededOwnBaseline(50, 2, 48), 0);
    assert.equal(merge.neededOwnBaseline(50, 2, 60), 0);
    // more logged plays than local count -> nothing to record
    assert.equal(merge.neededOwnBaseline(3, 5, undefined), 0);
    assert.equal(merge.neededOwnBaseline(0, 0, undefined), 0);
});

test('totals can undercut a local count when an own baseline is missing, and neededOwnBaseline closes the gap', () => {
    let state = merge.emptyState();
    // Device B baseline 5 for the track; device A has no baseline recorded but local count 50.
    state = merge.ingest(state, [makeEvent('B', 1, K.BASELINE, { trackHash: HASH_X, count: 5 }, 1)]).state;
    let totals = merge.computePlayTotals(state);
    assert.equal(totals[HASH_X].total, 5);          // would lower A from 50 to 5 without protection
    const need = merge.neededOwnBaseline(50, totals[HASH_X].plays, undefined);
    assert.equal(need, 50);
    state = merge.ingest(state, [makeEvent('A', 1, K.BASELINE, { trackHash: HASH_X, count: need }, 2)]).state;
    totals = merge.computePlayTotals(state);
    assert.equal(totals[HASH_X].total, 50);         // merged total now matches local
});

test('play counts: a phone already at the total gets nothing added', () => {
    const { localIncrease } = require('../src/sync/merge');
    assert.equal(localIncrease(6, 4, 6), 0);    // the runaway case from the debug log
    assert.equal(localIncrease(8, 6, 8), 0);
    assert.equal(localIncrease(7, 6, 6), 1);    // one real play from the other phone
    assert.equal(localIncrease(9, 4, 7), 2);    // never past the total
    assert.equal(localIncrease(5, 6, 5), 0);    // never lowers
});

test('play counts: pending remote plays do not reduce the first own baseline', () => {
    let state = merge.emptyState();
    // A has 2 logged plays, B has 2 plays that arrived while the track was still unhashed here.
    state = merge.ingest(state, [play('A', 1), play('A', 2), play('B', 1), play('B', 2)]).state;
    const own = merge.ownPlayCounts(state, 'A');
    assert.deepEqual(own, { [HASH_X]: 2 });
    // Local count 6 = 4 old local plays + A's 2 logged plays. Baseline 4 + all 4 logged = 8.
    const need = merge.neededOwnBaseline(6, own[HASH_X], undefined);
    assert.equal(need, 4);
    state = merge.ingest(state, [makeEvent('A', 3, K.BASELINE, { trackHash: HASH_X, count: need }, 3)]).state;
    const totals = merge.computePlayTotals(state);
    assert.equal(totals[HASH_X].total, 8);
});

