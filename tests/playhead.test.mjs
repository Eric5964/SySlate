import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/playhead.js', import.meta.url), 'utf8');
const { advancePlayhead, playheadPosition, playheadKey, samePlayheadSong, PLAYHEAD_CARRY_MAX_SEC } =
    await import(`data:text/javascript,${encodeURIComponent(src)}`);

const A = { id: 'a', qid: 'qa' };
const B = { id: 'b', qid: 'qb' };
const near = (actual, expected, eps = 0.01) => assert.ok(Math.abs(actual - expected) <= eps, `${actual} != ${expected}`);
const pos = (state, now) => playheadPosition(state, { now });

test('song identity includes the queue slot', () => {
    assert.equal(samePlayheadSong({ id: 'a', qid: 'q1' }, { id: 'a', qid: 'q2' }), false);
    assert.equal(samePlayheadSong({ id: 'a', qid: 'q1' }, { id: 'a' }), true);
    assert.notEqual(playheadKey({ id: 'a', qid: 'q1' }), playheadKey({ id: 'a', qid: 'q2' }));
});

test('natural crossfade starts from the change position, not 0', () => {
    let s = advancePlayhead(null, {
        song: A, now: 1000, playing: true, rate: 1, fallbackDuration: 200,
        change: { ...A, position: 50, duration: 200, at: 1000 },
    });
    near(pos(s, 4000), 53);
    // Crossfade midpoint announces B at 2.5 s in.
    s = advancePlayhead(s, {
        song: B, now: 10000, playing: true, rate: 1, fallbackDuration: 180,
        change: { ...B, position: 2.5, duration: 180, at: 10000 },
    });
    near(pos(s, 10000), 2.5);
    near(pos(s, 12000), 4.5);
    // Fresh sample moves it slightly to the real spot, never back.
    s = advancePlayhead(s, { song: B, now: 11100, playing: true, rate: 1, sample: { ...B, position: 3.1, duration: 180, at: 10500 } });
    near(pos(s, 11100), 3.7);
    // Late reading from the old song is ignored completely.
    const before = pos(s, 11500);
    s = advancePlayhead(s, { song: B, now: 11500, playing: true, rate: 1, sample: { ...A, position: 199, duration: 200, at: 11400 } });
    near(pos(s, 11500), before);
});

test('tapped song with crossfade: tap estimate then midpoint confirmation, no backward step', () => {
    let s = advancePlayhead(null, {
        song: A, now: 0, playing: true, rate: 1,
        change: { ...A, position: 0, duration: 200, at: 0 },
    });
    // Tapped B at 1000: shown at once with a provisional estimate from the display flip.
    s = advancePlayhead(s, {
        song: B, now: 1000, playing: true, rate: 1, fallbackDuration: 180,
        seed: { ...B, position: 0, duration: 180, at: 1000, provisional: true },
    });
    near(pos(s, 2500), 1.5);
    // Native midpoint change says 1.6 s: forward.
    s = advancePlayhead(s, {
        song: B, now: 2600, playing: true, rate: 1,
        change: { ...B, position: 1.6, duration: 180, at: 2600 },
    });
    near(pos(s, 2600), 1.6);
    // A tap estimate that ran ahead is corrected backwards once by the change message.
    let t = advancePlayhead(s, { song: A, now: 4000, playing: true, rate: 1 });
    t = advancePlayhead(t, {
        song: B, now: 5000, playing: true, rate: 1, fallbackDuration: 180,
        seed: { ...B, position: 1.0, duration: 180, at: 5000, provisional: true },
    });
    near(pos(t, 7000), 3.0);
    t = advancePlayhead(t, {
        song: B, now: 7000, playing: true, rate: 1,
        change: { ...B, position: 2.0, duration: 180, at: 7000 },
    });
    near(pos(t, 7000), 2.0);
    t = advancePlayhead(t, { song: B, now: 7500, playing: true, rate: 1, sample: { ...B, position: 2.4, duration: 180, at: 7400 } });
    near(pos(t, 7500), 2.5);
});

test('repeat one restarts near the end; a plain zero mid-song is held', () => {
    let s = advancePlayhead(null, {
        song: A, now: 0, playing: true, rate: 1,
        change: { ...A, position: 197, duration: 200, at: 0 },
    });
    near(pos(s, 3000), 200);
    s = advancePlayhead(s, { song: A, now: 3500, playing: true, rate: 1, sample: { ...A, position: 0.1, duration: 200, at: 3500 } });
    near(pos(s, 3500), 0.1, 0.001);
    near(pos(s, 4500), 1.1);

    let mid = advancePlayhead(null, {
        song: A, now: 0, playing: true, rate: 1,
        change: { ...A, position: 50, duration: 200, at: 0 },
    });
    const before = pos(mid, 1000);
    mid = advancePlayhead(mid, { song: A, now: 1000, playing: true, rate: 1, sample: { ...A, position: 0, duration: 200, at: 1000 } });
    near(pos(mid, 1000), before);
});

test('seek allows the jump and ignores stale pre-seek readings', () => {
    let s = advancePlayhead(null, {
        song: A, now: 0, playing: true, rate: 1,
        change: { ...A, position: 60, duration: 200, at: 0 },
    });
    s = advancePlayhead(s, { song: A, now: 5000, playing: true, rate: 1, seekTo: 20, seekAt: 5000 });
    near(pos(s, 5000), 20);
    // A reading still naming the old spot right after the seek is ignored.
    s = advancePlayhead(s, { song: A, now: 5100, playing: true, rate: 1, sample: { ...A, position: 59.9, duration: 200, at: 5050 } });
    near(pos(s, 5100), 20.1);
    // The real landing is accepted.
    s = advancePlayhead(s, { song: A, now: 5300, playing: true, rate: 1, sample: { ...A, position: 20.3, duration: 200, at: 5300 } });
    near(pos(s, 5300), 20.3);
    // Forward seek too, then a pre-seek reading sampled before the seekAt is ignored.
    s = advancePlayhead(s, { song: A, now: 6000, playing: true, rate: 1, seekTo: 100, seekAt: 6000 });
    s = advancePlayhead(s, { song: A, now: 6100, playing: true, rate: 1, sample: { ...A, position: 20.4, duration: 200, at: 5900 } });
    near(pos(s, 6100), 100.1);
    // A remote seek we only know the clock of may move backwards once.
    let r = advancePlayhead(null, {
        song: A, now: 0, playing: true, rate: 1,
        change: { ...A, position: 60, duration: 200, at: 0 },
    });
    r = advancePlayhead(r, { song: A, now: 7000, playing: true, rate: 1, seekAt: 7000 });
    r = advancePlayhead(r, { song: A, now: 7200, playing: true, rate: 1, sample: { ...A, position: 10, duration: 200, at: 7200 } });
    near(pos(r, 7200), 10);
});

test('pause and resume do not count paused time', () => {
    let s = advancePlayhead(null, {
        song: A, now: 0, playing: true, rate: 1,
        change: { ...A, position: 10, duration: 100, at: 0 },
    });
    near(pos(s, 2500), 12.5);
    s = advancePlayhead(s, { song: A, now: 2500, playing: false, rate: 1 });
    near(pos(s, 2500), 12.5);
    near(pos(s, 62500), 12.5);
    s = advancePlayhead(s, { song: A, now: 62500, playing: true, rate: 1 });
    near(pos(s, 64500), 14.5);
    // A reading taken while paused arrives after resuming: it only carries from the resume time.
    s = advancePlayhead(s, { song: A, now: 64000, playing: true, rate: 1, sample: { ...A, position: 12.5, duration: 100, at: 62000 } });
    near(pos(s, 64000), 14.0);
});

test('0.5x and 2x playback rate and the carry cap', () => {
    let s = advancePlayhead(null, {
        song: A, now: 0, playing: true, rate: 0.5,
        change: { ...A, position: 10, duration: 100, at: 0 },
    });
    near(pos(s, 2000), 11);
    s = advancePlayhead(s, { song: A, now: 2000, playing: true, rate: 2 });
    near(pos(s, 2000), 11);
    near(pos(s, 2500), 12);
    // Far past the anchor the position is capped, never runs away.
    near(pos(s, 60000), 11 + PLAYHEAD_CARRY_MAX_SEC);
});

test('song change while in the background: pre-leave readings ignored, new song kept parked, wake starts from newest reading', () => {
    let s = advancePlayhead(null, {
        song: A, now: 10000, playing: true, rate: 1, fallbackDuration: 200,
        sample: { ...A, position: 50, duration: 200, at: 10000 },
    });
    near(pos(s, 10000), 50);
    s = advancePlayhead(s, { song: A, now: 10000, playing: true, rate: 1, markBackground: true });
    near(pos(s, 10000), 50);
    near(pos(s, 30000), 50);
    // A sample sampled before leaving is never used.
    s = advancePlayhead(s, { song: A, now: 11000, playing: true, rate: 1, sample: { ...A, position: 40, duration: 200, at: 9000 } });
    near(pos(s, 11000), 50);
    // While away the song changes to B (change event after leaving), then B plays.
    s = advancePlayhead(s, {
        song: B, now: 20000, playing: true, rate: 1, fallbackDuration: 180,
        change: { ...B, position: 1.0, duration: 180, at: 20000 },
    });
    near(pos(s, 20000), 1.0);
    near(pos(s, 25000), 1.0);
    // A pushed reading while away keeps the parked value on B.
    s = advancePlayhead(s, { song: B, now: 26000, playing: true, rate: 1, sample: { ...B, position: 12, duration: 180, at: 26000 } });
    near(pos(s, 27000), 12);
    // Wake carries the newest matching reading forward.
    s = advancePlayhead(s, { song: B, now: 30000, playing: true, rate: 1, wake: true });
    near(pos(s, 30000), 15);
});

test('a new song appearing while away waits for a post-leave reading instead of assuming 0', () => {
    let s = advancePlayhead(null, {
        song: A, now: 0, playing: true, rate: 1,
        change: { ...A, position: 50, duration: 200, at: 0 },
    });
    s = advancePlayhead(s, { song: A, now: 10000, playing: true, rate: 1, markBackground: true });
    s = advancePlayhead(s, {
        song: B, now: 15000, playing: true, rate: 1, fallbackDuration: 180,
        change: { ...B, position: 0, duration: 180, at: 9000 },
    });
    near(pos(s, 15000), 0);
    near(pos(s, 16000), 0);
    s = advancePlayhead(s, { song: B, now: 16500, playing: true, rate: 1, sample: { ...B, position: 3.2, duration: 180, at: 16000 } });
    near(pos(s, 16500), 3.7);
    s = advancePlayhead(s, { song: B, now: 17000, playing: true, rate: 1, wake: true });
    near(pos(s, 17000), 4.2);
});

test('late reading from the old song and stale backward reading never move the display back', () => {
    let s = advancePlayhead(null, {
        song: A, now: 0, playing: true, rate: 1,
        change: { ...A, position: 30, duration: 200, at: 0 },
    });
    near(pos(s, 2000), 32);
    s = advancePlayhead(s, { song: A, now: 2000, playing: true, rate: 1, sample: { ...A, position: 28, duration: 200, at: 2000 } });
    near(pos(s, 2000), 32);
    near(pos(s, 3000), 33);
    // A held anchor keeps moving forward at playback speed after a rejected reading.
    s = advancePlayhead(s, { song: A, now: 3000, playing: true, rate: 1, sample: { ...B, position: 150, duration: 180, at: 3000 } });
    near(pos(s, 3000), 33);
});

test('restored seed can be corrected once by the first real reading', () => {
    let s = advancePlayhead(null, {
        song: A, now: 1000, playing: false, rate: 1, fallbackDuration: 180,
        seed: { ...A, position: 60, duration: 180, at: 1000, provisional: true },
    });
    near(pos(s, 5000), 60);
    s = advancePlayhead(s, { song: A, now: 5000, playing: false, rate: 1, sample: { ...A, position: 58, duration: 180, at: 5000 } });
    near(pos(s, 5000), 58);
});

test('a restored seed wins over an old change and pre-seed samples', () => {
    let s = advancePlayhead(null, {
        song: A, now: 5000, playing: false, rate: 1, fallbackDuration: 180,
        change: { ...A, position: 0, duration: 180, at: 4900 },
        seed: { ...A, position: 60, duration: 180, at: 5000, provisional: true, restored: true },
    });
    near(pos(s, 6000), 60);
    // A sample taken before the seed is ignored even while paused and even with allowBack.
    s = advancePlayhead(s, {
        song: A, now: 5200, playing: false, rate: 1, allowBack: true,
        sample: { ...A, position: 0.2, duration: 180, at: 4800 },
    });
    near(pos(s, 5200), 60);
    // A same-song change naming the old spot does not overwrite a restored seed.
    s = advancePlayhead(s, { song: A, now: 5300, playing: false, rate: 1, change: { ...A, position: 0, duration: 180, at: 5100 } });
    near(pos(s, 5300), 60);
    // The first real post-seed sample corrects it once, backwards.
    s = advancePlayhead(s, { song: A, now: 5500, playing: false, rate: 1, sample: { ...A, position: 58, duration: 180, at: 5500 } });
    near(pos(s, 5500), 58);
    assert.equal(s.source, 'sample');
    assert.equal(s.provisional, false);
});

test('restored seed plus a newer sample: seed anchors, post-seed sample corrects once', () => {
    let s = advancePlayhead(null, {
        song: A, now: 6000, playing: false, rate: 1, fallbackDuration: 180,
        seed: { ...A, position: 60, duration: 180, at: 5000, provisional: true, restored: true, source: 'seed' },
        sample: { ...A, position: 58, duration: 180, at: 6000 },
    });
    near(pos(s, 6000), 58);
    assert.equal(s.source, 'sample');
    assert.equal(s.provisional, false);

    // A pre-seed sample passed in the same call is rejected: the seed stays.
    let t = advancePlayhead(null, {
        song: A, now: 6000, playing: false, rate: 1, fallbackDuration: 180,
        seed: { ...A, position: 60, duration: 180, at: 5000, provisional: true, restored: true, source: 'seed' },
        sample: { ...A, position: 1, duration: 180, at: 4500 },
    });
    near(pos(t, 6000), 60);
    assert.equal(t.provisional, true);
    assert.equal(t.source, 'seed');

    // A wake reading taken before the seed does not replace it either.
    t = advancePlayhead(t, { song: A, now: 6500, playing: false, rate: 1, wake: true, wakeSample: { ...A, position: 2, duration: 180, at: 4500 } });
    near(pos(t, 6500), 60);
});

test('a new song with only a duration waits at 0 instead of running', () => {
    const s = advancePlayhead(null, { song: A, now: 0, playing: true, rate: 1, fallbackDuration: 180 });
    near(pos(s, 10000), 0);
    const s2 = advancePlayhead(s, { song: A, now: 10000, playing: true, rate: 1, sample: { ...A, position: 4, duration: 180, at: 10000 } });
    near(pos(s2, 10000), 4);
    near(pos(s2, 12000), 6);
});

test('a late reading from the old spot after a backward seek is ignored', () => {
    const song = { id: 'a', qid: '1' };
    const at = (position, t) => ({ id: 'a', qid: '1', position, duration: 200, at: t });
    let s = advancePlayhead(null, { song, now: 1000, playing: true, sample: at(100, 1000) });
    s = advancePlayhead(s, { song, now: 2000, playing: true, seekTo: 30, seekAt: 2000 });
    s = advancePlayhead(s, { song, now: 2010, playing: true, seekAt: 2005 });
    s = advancePlayhead(s, { song, now: 2030, playing: true, sample: at(101, 2020) });
    assert.ok(Math.abs(playheadPosition(s, { now: 2030 }) - 30) < 0.1);
});

test('a backward jump made outside JS is followed after two agreeing readings', () => {
    const song = { id: 'a', qid: '1' };
    const at = (position, t) => ({ id: 'a', qid: '1', position, duration: 200, at: t });
    let s = advancePlayhead(null, { song, now: 1000, playing: true, sample: at(100, 1000) });
    s = advancePlayhead(s, { song, now: 1500, playing: true, sample: at(20, 1500) });
    assert.ok(playheadPosition(s, { now: 1500 }) > 99);          // one reading alone does not move it back
    s = advancePlayhead(s, { song, now: 1750, playing: true, sample: at(20.25, 1750) });
    assert.ok(Math.abs(playheadPosition(s, { now: 1750 }) - 20.25) < 0.1);
});

test('a single old reading does not pull the playhead back', () => {
    const song = { id: 'a', qid: '1' };
    const at = (position, t) => ({ id: 'a', qid: '1', position, duration: 200, at: t });
    let s = advancePlayhead(null, { song, now: 1000, playing: true, sample: at(100, 1000) });
    s = advancePlayhead(s, { song, now: 1500, playing: true, sample: at(20, 1500) });
    s = advancePlayhead(s, { song, now: 1750, playing: true, sample: at(100.75, 1750) });
    s = advancePlayhead(s, { song, now: 2000, playing: true, sample: at(20, 2000) });
    assert.ok(playheadPosition(s, { now: 2000 }) > 100);
});
