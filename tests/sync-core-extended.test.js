'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('node:crypto');

const { makeEvent, validateEvent, validateEnvelope, canonicalJSON, FORMAT_VERSION, SYNC_EVENT_KINDS: K } = require('../src/sync/model');
const merge = require('../src/sync/merge');
const clock = require('../src/sync/clock');
const framing = require('../src/sync/framing');
const { computeTransportConfig } = require('../src/sync/gate');
const { STORAGE_KEYS, DEFAULTS, RESET_KEYS } = require('../src/sync/keys');
const deltaFormat = require('../src/sync/deltaFormat');

const HASH_A = 'a'.repeat(64);
const HASH_B = 'b'.repeat(64);

function ev(deviceId, seq, kind, payload, at = 1000) {
    return makeEvent(deviceId, seq, kind, payload, at);
}
function play(deviceId, seq, hash = HASH_A) {
    return ev(deviceId, seq, K.TRACK_PLAYED, { trackHash: hash, durationPlayedSec: 60, completedAtUnixMs: 1000 });
}

// ------------------------------------------------------------------ model

test('model: makeEvent derives eventId and validates seq/kind/payload', () => {
    const e = makeEvent('dev-1', 7, K.TRACK_PLAYED, { trackHash: HASH_A }, 1234.9);
    assert.equal(e.eventId, 'dev-1:7');
    assert.equal(e.createdAtUnixMs, 1234);
    assert.equal(validateEvent(e), null);

    assert.match(validateEvent({ ...e, seq: 0 }), /seq/);
    assert.match(validateEvent({ ...e, seq: 1.5 }), /seq/);
    assert.match(validateEvent({ ...e, eventId: 'dev-1:8' }), /eventId/);
    assert.match(validateEvent({ ...e, eventId: '' }), /eventId/);
    assert.match(validateEvent({ ...e, deviceId: '' }), /deviceId/);
    assert.match(validateEvent({ ...e, createdAtUnixMs: NaN }), /createdAtUnixMs/);
    assert.match(validateEvent({ ...e, kind: 'unknown' }), /unknown kind/);
    assert.match(validateEvent({ ...e, payload: [] }), /payload/);
    assert.match(validateEvent({ ...e, payload: null }), /payload/);
    assert.match(validateEvent(null), /object/);
});

test('model: canonicalJSON sorts object keys recursively but keeps array order', () => {
    const a = { z: 1, a: { y: true, b: [3, { d: 4, c: 5 }] } };
    const b = { a: { b: [3, { c: 5, d: 4 }], y: true }, z: 1 };
    assert.equal(canonicalJSON(a), canonicalJSON(b));
    assert.equal(canonicalJSON(a), '{"a":{"b":[3,{"c":5,"d":4}],"y":true},"z":1}');
    assert.equal(canonicalJSON([2, 1]), '[2,1]');
    assert.equal(canonicalJSON(null), 'null');
});

test('model: validateEnvelope accepts optional senderDeviceName/fromBookmarkMap but rejects wrong types', () => {
    const base = {
        formatVersion: FORMAT_VERSION,
        senderDeviceId: 'A',
        generatedAtUnixMs: 123,
        events: [],
    };
    assert.equal(validateEnvelope(base), null);
    assert.match(validateEnvelope({ ...base, senderDeviceId: '' }), /senderDeviceId/);
    assert.match(validateEnvelope({ ...base, generatedAtUnixMs: 'now' }), /generatedAtUnixMs/);
    assert.match(validateEnvelope({ ...base, senderDeviceName: 5 }), /senderDeviceName/);
    assert.match(validateEnvelope({ ...base, fromBookmarkMap: [] }), /fromBookmarkMap/);
    assert.match(validateEnvelope({ ...base, events: {} }), /events/);
    assert.match(validateEnvelope(null), /envelope/);
});

// ------------------------------------------------------------------ merge / events

test('merge: duplicate events inside one batch are applied once', () => {
    const batch = [play('A', 1), play('A', 1), play('B', 1)];
    const res = merge.ingest(merge.emptyState(), batch);
    assert.equal(res.applied.length, 2);
    assert.equal(res.skipped, 1);
    assert.equal(res.state.events.length, 2);
    assert.equal(merge.computePlayTotals(res.state)[HASH_A].total, 2);
});

test('merge: invalid events are counted and do not block valid ones', () => {
    const bad = { eventId: 'A:1', deviceId: 'A', seq: 1, kind: 'nope', payload: {} };
    const res = merge.ingest(merge.emptyState(), [bad, play('A', 2), play('B', 1)]);
    assert.equal(res.invalid, 1);
    assert.equal(res.applied.length, 2);
    // A:1 was invalid, so A's contiguous bookmark stays at 0; B:1 advances B.
    assert.equal(res.state.lastSeenSeq.A, 0);
    assert.equal(res.state.lastSeenSeq.B, 1);
    assert.equal(merge.computePlayTotals(res.state)[HASH_A].total, 2);
});

test('merge: lastSeenSeq starts only from 1 when sequence 1 is absent', () => {
    const res = merge.ingest(merge.emptyState(), [play('A', 2), play('A', 3)]);
    assert.equal(res.state.lastSeenSeq.A, 0);
});

test('merge: cloneState isolates events and baseline maps', () => {
    const s1 = merge.ingest(merge.emptyState(), [
        ev('A', 1, K.BASELINE, { trackHash: HASH_A, count: 4 }),
        play('A', 2),
    ]).state;
    const s2 = merge.cloneState(s1);
    s2.events.push(play('A', 3));
    s2.baselines.A[HASH_A] = 99;
    s2.lastSeenSeq.A = 77;
    assert.equal(s1.events.length, 2);
    assert.equal(s1.baselines.A[HASH_A], 4);
    assert.equal(s1.lastSeenSeq.A, 2);
});

test('merge: baseline uses max across devices and across later snapshots', () => {
    let state = merge.ingest(merge.emptyState(), [
        ev('A', 1, K.BASELINE_SNAPSHOT, { counts: { [HASH_A]: 5, [HASH_B]: 2 }, capturedAtUnixMs: 1 }),
        ev('B', 1, K.BASELINE_SNAPSHOT, { counts: { [HASH_A]: 8 }, capturedAtUnixMs: 1 }),
        ev('A', 2, K.BASELINE, { trackHash: HASH_A, count: 3 }),
        play('A', 3, HASH_A),
        play('B', 2, HASH_A),
        play('A', 3, HASH_A), // duplicate eventId
    ]).state;
    const totals = merge.computePlayTotals(state);
    assert.equal(totals[HASH_A].baseline, 8);
    assert.equal(totals[HASH_A].plays, 2);
    assert.equal(totals[HASH_A].total, 10);
    assert.equal(totals[HASH_B].total, 2);

    state = merge.ingest(state, [ev('B', 3, K.BASELINE_SNAPSHOT, { counts: { [HASH_A]: 20 }, capturedAtUnixMs: 2 })]).state;
    assert.equal(merge.computePlayTotals(state)[HASH_A].baseline, 20);
    assert.equal(merge.computePlayTotals(state)[HASH_A].plays, 2);
    assert.equal(merge.computePlayTotals(state)[HASH_A].total, 22);
});

test('merge: baselineSnapshot with zero/invalid counts adds nothing', () => {
    const state = merge.ingest(merge.emptyState(), [
        ev('A', 1, K.BASELINE_SNAPSHOT, { counts: { [HASH_A]: 0, [HASH_B]: -4 }, capturedAtUnixMs: 1 }),
        ev('A', 2, K.BASELINE, { trackHash: HASH_A, count: 0 }),
    ]).state;
    assert.deepEqual(merge.computePlayTotals(state), {});
});

test('merge: nextLocalSeq returns one past the highest local sequence', () => {
    assert.equal(merge.nextLocalSeq(merge.emptyState(), 'A'), 1);
    const state = merge.ingest(merge.emptyState(), [play('A', 1), play('A', 4), play('B', 9)]).state;
    assert.equal(merge.nextLocalSeq(state, 'A'), 5);
    assert.equal(merge.nextLocalSeq(state, 'B'), 10);
    assert.equal(merge.nextLocalSeq(state, 'C'), 1);
});

test('merge: bookmarkMap returns a copy and eventsForPeer filters per device', () => {
    const state = merge.ingest(merge.emptyState(), [play('A', 1), play('A', 2), play('A', 3), play('B', 1), play('B', 2)]).state;
    const marks = { A: 2, B: 0 };
    assert.deepEqual(merge.eventsForPeer(state, marks).map((e) => e.eventId), ['A:3', 'B:1', 'B:2']);
    assert.deepEqual(merge.eventsForPeer(state, { A: 3, B: 2 }), []);
    const bm = merge.bookmarkMap(state);
    bm.A = 0;
    assert.equal(state.lastSeenSeq.A, 3);
});

test('merge: metadata/tag merge is per field and ignores stale/out-of-order events', () => {
    const state = merge.ingest(merge.emptyState(), [
        ev('A', 1, K.METADATA_UPDATED, { trackHash: HASH_A, field: 'artist', value: 'A', version: { counter: 2, deviceId: 'A' } }),
        ev('B', 1, K.METADATA_UPDATED, { trackHash: HASH_A, field: 'artist', value: 'B', version: { counter: 2, deviceId: 'B' } }),
        ev('A', 2, K.METADATA_UPDATED, { trackHash: HASH_A, field: 'artist', value: 'stale', version: { counter: 1, deviceId: 'A' } }),
        ev('A', 3, K.METADATA_UPDATED, { trackHash: HASH_A, field: 'year', value: 2020, version: { counter: 1, deviceId: 'A' } }),
    ]).state;
    const meta = merge.computeMetadata(state)[HASH_A];
    assert.equal(meta.artist.value, 'B');
    assert.equal(meta.year.value, 2020);
});

test('merge: lyrics fallback version uses seq/deviceId when version omitted', () => {
    const state = merge.ingest(merge.emptyState(), [
        ev('A', 1, K.LYRICS_UPDATED, { trackHash: HASH_A, lrc: 'one' }),
        ev('A', 2, K.LYRICS_UPDATED, { trackHash: HASH_A, lrc: 'two' }),
    ]).state;
    assert.equal(merge.computeLyrics(state)[HASH_A].lrc, 'two');
    assert.deepEqual(merge.computeLyrics(state)[HASH_A].version, { counter: 2, deviceId: 'A' });
});

test('merge: playlist rename respects versions and delete tombstone blocks later rename/create', () => {
    const events = [
        ev('A', 1, K.PLAYLIST_CREATED, { playlistId: 'p1', name: 'One', version: { counter: 1, deviceId: 'A' } }),
        ev('B', 1, K.PLAYLIST_RENAMED, { playlistId: 'p1', name: 'Two', version: { counter: 2, deviceId: 'B' } }),
        ev('A', 2, K.PLAYLIST_RENAMED, { playlistId: 'p1', name: 'Old', version: { counter: 1, deviceId: 'A' } }),
    ];
    const state = merge.ingest(merge.emptyState(), events).state;
    assert.equal(merge.computePlaylists(state).p1.name, 'Two');

    const deleted = merge.ingest(merge.emptyState(), [
        ev('A', 1, K.PLAYLIST_CREATED, { playlistId: 'p1', name: 'One' }),
        ev('B', 1, K.PLAYLIST_DELETED, { playlistId: 'p1' }),
        ev('C', 1, K.PLAYLIST_RENAMED, { playlistId: 'p1', name: 'Revived' }),
        ev('C', 2, K.PLAYLIST_CREATED, { playlistId: 'p1', name: 'Revived2' }),
    ]).state;
    const pl = merge.computePlaylists(deleted).p1;
    assert.equal(pl.deleted, true);
    assert.notEqual(pl.name, 'Revived2');
});

test('merge: playlist projection is deterministic regardless of ingestion order', () => {
    const events = [
        ev('A', 1, K.PLAYLIST_CREATED, { playlistId: 'p1', name: 'Mix' }),
        ev('A', 2, K.PLAYLIST_ITEM_ADDED, { playlistId: 'p1', itemId: 'i1', trackHash: HASH_A }),
        ev('A', 3, K.PLAYLIST_ITEM_ADDED, { playlistId: 'p1', itemId: 'i2', trackHash: HASH_B }),
        ev('B', 1, K.PLAYLIST_ITEM_ADDED, { playlistId: 'p1', itemId: 'i3', trackHash: HASH_A, afterItemId: 'i1' }),
        ev('B', 2, K.PLAYLIST_ITEM_MOVED, { playlistId: 'p1', itemId: 'i2', afterItemId: 'i1', version: { counter: 4, deviceId: 'B' } }),
    ];
    const forward = merge.computePlaylists(merge.ingest(merge.emptyState(), events).state);
    const reverse = merge.computePlaylists(merge.ingest(merge.emptyState(), events.slice().reverse()).state);
    // Sort by (deviceId, seq): A does items i1,i2 then B adds i3 after i1 and moves i2 after i1.
    const ids = reverse.p1.items.map((i) => i.itemId);
    assert.deepEqual(reverse.p1.items, forward.p1.items);
    assert.deepEqual(ids.slice().sort(), ['i1', 'i2', 'i3']);
    // Stale move version cannot override a newer move.
    const stale = ev('C', 1, K.PLAYLIST_ITEM_MOVED, { playlistId: 'p1', itemId: 'i2', toIndex: 0, version: { counter: 1, deviceId: 'C' } });
    const after = merge.computePlaylists(merge.ingest(merge.ingest(merge.emptyState(), events).state, [stale]).state);
    assert.deepEqual(after.p1.items, forward.p1.items);
});

// ------------------------------------------------------------------ clock

test('clock: invalid samples are ignored and empty input returns neutral offset', () => {
    const empty = clock.estimateClockOffset([]);
    assert.deepEqual(empty, { offsetSec: 0, rttSec: Infinity, samples: 0 });
    const res = clock.estimateClockOffset([
        null,
        { t0: 1, t1: 2, t2: 3 }, // missing t3
        { t0: 10, t1: 5, t2: 4, t3: 9 }, // t3 < t0 invalid
        { t0: 100, t1: 102, t2: 102, t3: 104 },
    ]);
    assert.equal(res.samples, 1);
    assert.equal(res.rttSec, 4);
    assert.equal(res.offsetSec, 0);
    assert.equal(clock.hostUptimeFromLocal(50, 2), 52);
    assert.equal(clock.hostUptimeFromLocal(50, NaN), 50);
});

test('clock: even sample median and interpolation edge cases', () => {
    assert.equal(clock.median([4, 1, 3, 2]), 2.5);
    assert.equal(clock.median([5]), 5);
    assert.equal(clock.interpolatePosition(null, 10, 100), 0);
    // elapsed negative (snapshot anchor in the future) does not move backwards
    assert.equal(clock.interpolatePosition({ isPlaying: true, positionSeconds: 20, anchorHostUptimeSec: 100, playbackRate: 1 }, 90, 60), 20);
    // snapshot.durationSec is used when caller duration is missing
    assert.equal(clock.interpolatePosition({ isPlaying: true, positionSeconds: 50, anchorHostUptimeSec: 0, playbackRate: 1, durationSec: 52 }, 10, 0), 52);
    // playbackRate 0 falls back to 1
    assert.equal(clock.interpolatePosition({ isPlaying: true, positionSeconds: 0, anchorHostUptimeSec: 0, playbackRate: 0 }, 5, 100), 5);
});

// ------------------------------------------------------------------ framing

test('framing: rejects empty, zero-length and malformed frames', () => {
    assert.throws(() => framing.encodeFrame(''), (e) => e.code === 'EMPTY_FRAME');
    const zero = new Uint8Array([0, 0, 0, 0]);
    const dec = new framing.FrameDecoder();
    assert.throws(() => dec.push(zero), (e) => e.code === 'EMPTY_FRAME');
    assert.equal(dec.bufferedBytes, 0);

    const badUtf8 = new Uint8Array([0, 0, 0, 2, 0xff, 0xfe]);
    assert.throws(() => new framing.FrameDecoder().push(badUtf8), (e) => e.code === 'BAD_JSON');
    const badJson = framing.encodeFrame('{oops');
    assert.throws(() => new framing.FrameDecoder().push(badJson), (e) => e.code === 'BAD_JSON');
});

test('framing: partial headers stay buffered and custom limits are enforced', () => {
    const wire = framing.encodeFrame({ x: 1 });
    const dec = new framing.FrameDecoder();
    assert.deepEqual(dec.push(wire.subarray(0, 3)), []);
    assert.equal(dec.bufferedBytes, 3);
    assert.deepEqual(dec.push(wire.subarray(3)), [{ x: 1 }]);
    assert.equal(dec.bufferedBytes, 0);

    const small = new framing.FrameDecoder(8);
    const frame = framing.encodeFrame({ ok: 123 }); // 10 bytes payload
    assert.throws(() => small.push(frame), (e) => e.code === 'FRAME_TOO_LARGE');

    // leftover bytes cleared by reset
    dec.push(wire.subarray(0, 2));
    dec.reset();
    assert.equal(dec.bufferedBytes, 0);
    assert.deepEqual(dec.push(wire), [{ x: 1 }]);
});

// ------------------------------------------------------------------ gate / keys

test('gate: only literal enabled true turns anything on', () => {
    for (const bad of [null, undefined, {}, { enabled: 'true' }, { enabled: 1 }, { enabled: false, autoSync: true, liveControl: true, p2pWifi: true }]) {
        const cfg = computeTransportConfig(bad);
        assert.equal(cfg.enabled, false);
        assert.equal(cfg.discovery, false);
        assert.equal(cfg.autoSync, false);
        assert.equal(cfg.liveControl, false);
        assert.equal(cfg.p2p, false);
        assert.equal(cfg.allowEvents, false);
        assert.equal(cfg.allowNetworking, false);
    }
    const cfg = computeTransportConfig({ enabled: true });
    assert.equal(cfg.autoSync, true);
    assert.equal(cfg.liveControl, true);
    assert.equal(cfg.p2p, false);
    assert.equal(cfg.discovery, true);
    assert.equal(cfg.allowEvents, true);
});

test('keys: exact storage names, frozen tables and scoped reset set', () => {
    assert.equal(STORAGE_KEYS.enabled, 'sync_enabled');
    assert.equal(STORAGE_KEYS.deviceName, 'sync_device_name');
    assert.equal(STORAGE_KEYS.deviceId, 'sync_device_id');
    assert.equal(STORAGE_KEYS.autoSync, 'sync_auto_sync');
    assert.equal(STORAGE_KEYS.liveControl, 'sync_live_control');
    assert.equal(STORAGE_KEYS.p2pWifi, 'sync_p2p_wifi');
    assert.ok(Object.isFrozen(DEFAULTS));
    assert.ok(Object.isFrozen(STORAGE_KEYS));
    assert.ok(Object.isFrozen(RESET_KEYS));
    assert.deepEqual([...RESET_KEYS].sort(), [
        'sync_last_sync_v1', 'sync_log_v1', 'sync_pairings_v1', 'sync_peer_bookmarks_v1', 'sync_state_v1',
    ]);
    assert.ok(!RESET_KEYS.includes('sync_device_id'));
    assert.ok(!RESET_KEYS.includes('sync_enabled'));
    assert.ok(!RESET_KEYS.includes('sync_device_name'));
    assert.ok(!RESET_KEYS.includes('sync_auto_sync'));
    assert.ok(!RESET_KEYS.includes('sync_live_control'));
    assert.ok(!RESET_KEYS.includes('sync_p2p_wifi'));
    assert.ok(!RESET_KEYS.includes('sync_next_seq_v1'));
    assert.ok(!RESET_KEYS.includes('sync_pending_deletes'));
});

// ------------------------------------------------------------------ .musicsync format

test('delta format: outer wrapper round-trip and validation errors', () => {
    const payload = 'QUJD';
    const text = deltaFormat.buildOuterText(payload);
    const outer = deltaFormat.parseOuterText(text);
    assert.equal(outer.magic, deltaFormat.MAGIC);
    assert.equal(outer.formatVersion, FORMAT_VERSION);
    assert.equal(outer.compression, 'lzfse');
    assert.equal(outer.payload, payload);

    const expectCode = (fn, code) => assert.throws(fn, (e) => e instanceof deltaFormat.DeltaFileError && e.code === code);
    expectCode(() => deltaFormat.parseOuterText(''), 'EMPTY');
    expectCode(() => deltaFormat.parseOuterText('not json'), 'BAD_JSON');
    expectCode(() => deltaFormat.parseOuterText(JSON.stringify({ ...outer, magic: 'OTHER' })), 'BAD_MAGIC');
    expectCode(() => deltaFormat.parseOuterText(JSON.stringify({ ...outer, formatVersion: 2 })), 'BAD_VERSION');
    expectCode(() => deltaFormat.parseOuterText(JSON.stringify({ ...outer, compression: 'gzip' })), 'BAD_COMPRESSION');
    expectCode(() => deltaFormat.parseOuterText(JSON.stringify({ ...outer, payload: 7 })), 'BAD_PAYLOAD');
    expectCode(() => deltaFormat.parseOuterText(JSON.stringify({ ...outer, payload: null })), 'BAD_PAYLOAD');
});

test('delta format: envelope schema validation and error codes', () => {
    const envelope = {
        formatVersion: FORMAT_VERSION,
        senderDeviceId: 'A',
        senderDeviceName: 'Phone',
        generatedAtUnixMs: 42,
        fromBookmarkMap: {},
        events: [play('A', 1)],
    };
    const parsed = deltaFormat.parseEnvelopeText(JSON.stringify(envelope));
    assert.equal(parsed.senderDeviceId, 'A');
    const expectCode = (fn, code) => assert.throws(fn, (e) => e instanceof deltaFormat.DeltaFileError && e.code === code);
    expectCode(() => deltaFormat.parseEnvelopeText('{bad'), 'BAD_JSON');
    expectCode(() => deltaFormat.parseEnvelopeText(JSON.stringify({ ...envelope, formatVersion: 99 })), 'BAD_ENVELOPE');
    expectCode(() => deltaFormat.parseEnvelopeText(JSON.stringify({ ...envelope, events: [{ ...play('A', 1), eventId: 'A:9' }] })), 'BAD_ENVELOPE');
    expectCode(() => deltaFormat.parseEnvelopeText(null), 'TOO_LARGE');
});

test('delta format: HMAC canonicalization ignores hmac field and key order', () => {
    const envelope = {
        formatVersion: FORMAT_VERSION,
        senderDeviceId: 'A',
        senderDeviceName: 'Phone',
        generatedAtUnixMs: 42,
        fromBookmarkMap: { A: 1, B: 2 },
        events: [play('A', 1)],
        hmac: 'ignored',
    };
    const reordered = {
        events: envelope.events,
        fromBookmarkMap: { B: 2, A: 1 },
        generatedAtUnixMs: 42,
        senderDeviceName: 'Phone',
        senderDeviceId: 'A',
        formatVersion: FORMAT_VERSION,
    };
    const input = deltaFormat.canonicalHmacInput(envelope);
    assert.equal(input, deltaFormat.canonicalHmacInput(reordered));
    assert.ok(!input.includes('"hmac"'));

    // Mirrors deltaFile.js verification: hex/base64 digest over canonical input.
    const key = Buffer.alloc(32, 7);
    const keyB64 = key.toString('base64');
    const tag = crypto.createHmac('sha256', Buffer.from(keyB64, 'base64')).update(input, 'utf8').digest('base64');
    const tampered = deltaFormat.canonicalHmacInput({ ...envelope, generatedAtUnixMs: 43 });
    const badTag = crypto.createHmac('sha256', Buffer.from(keyB64, 'base64')).update(tampered, 'utf8').digest('base64');
    assert.notEqual(tag, badTag);
    assert.equal(tag.length, 44);
});

test('delta format: summarizeApplied reports counts and pluralization', () => {
    assert.equal(
        deltaFormat.summarizeApplied({ byKind: { trackPlayed: 1, lyricsUpdated: 2, playlistItemAdded: 1 }, skipped: 1 }),
        'Applied 1 new play, 2 lyric updates, 1 playlist change; skipped 1 duplicate.'
    );
    assert.equal(
        deltaFormat.summarizeApplied({ byKind: { trackPlayed: 3 }, skipped: 0 }),
        'Applied 3 new plays, 0 lyric updates, 0 playlist changes; skipped 0 duplicates.'
    );
    assert.equal(
        deltaFormat.summarizeApplied({}),
        'Applied 0 new plays, 0 lyric updates, 0 playlist changes; skipped 0 duplicates.'
    );
});
