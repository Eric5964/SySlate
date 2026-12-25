import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

// The app's source files are ES modules in a package without "type": "module", so the file is loaded as a data URL.
const src = readFileSync(new URL('../src/utils/playheadRules.js', import.meta.url), 'utf8');
const { steadyPosition, isStillStarting, shouldHoldBarStart, lyricsStartAtTop, scrollEnd } = await import(`data:text/javascript,${encodeURIComponent(src)}`);

test('lyrics ignore a small step back, follow a seek, another song and a big step', () => {
    let h = steadyPosition(null, 'a', 86.2, 0);
    h = steadyPosition(h, 'a', 84.8, 0);
    assert.equal(h.pos, 86.2);
    h = steadyPosition(h, 'a', 86.5, 0);
    assert.equal(h.pos, 86.5);
    assert.equal(steadyPosition(h, 'a', 85.5, 123).pos, 85.5);
    assert.equal(steadyPosition(h, 'b', 85.5, 0).pos, 85.5);
    assert.equal(steadyPosition(h, 'a', 20, 0).pos, 20);
});

test('a song that has not made a sound yet holds the bar', () => {
    assert.equal(isStillStarting(null, 's', 0, 1000), true);
    assert.equal(isStillStarting({ key: 's', pos: 0, at: 1000 }, 's', 0, 1500), true);
    assert.equal(isStillStarting({ key: 's', pos: 0, at: 1000 }, 's', 0.4, 1500), false);
    assert.equal(isStillStarting({ key: 's', pos: 40, at: 1000 }, 's', 40, 1500), false);
});

test('the bar holds for repeat one and stalled starts, but keeps a seeded run that is moving', () => {
    const hold = (o) => shouldHoldBarStart({
        stillStarting: true, trackKey: 's', wasPlaying: true, duration: 200, positionSec: 0,
        run: { trackKey: 's', from: 0 }, ...o,
    });
    assert.equal(hold({ stillStarting: false }), false);
    assert.equal(hold({ run: null }), true);
    assert.equal(hold({ wasPlaying: false }), true);
    assert.equal(hold({ run: { trackKey: 'old', from: 0.5 } }), true);
    assert.equal(hold({ positionSec: 0 }), true);                                         // repeat one reset
    assert.equal(hold({ positionSec: 0.41, run: { trackKey: 's', from: 0.002 } }), true); // stalled just after the seed
    assert.equal(hold({ positionSec: 2.5, run: { trackKey: 's', from: 0.01 } }), false);  // crossfade seed already moving
});

test('the queue stops counting at the real end of the list', () => {
    assert.equal(scrollEnd(2000, 500, 300), 1500);
    assert.equal(scrollEnd(2000, 0, 300), 1700);
    assert.equal(scrollEnd(200, 500, 300), 0);
});

test('a new song\'s lyrics start at the top in the intro, not when the position is unknown or further in', () => {
    assert.equal(lyricsStartAtTop(180, -1), true);
    assert.equal(lyricsStartAtTop(180, 1), true);
    assert.equal(lyricsStartAtTop(180, 2), false);
    assert.equal(lyricsStartAtTop(0, -1), false);
});

test('a redraw with the same reading leaves a running bar alone', () => {
    const run = { trackKey: 's', from: 0.004 };
    const base = { stillStarting: true, run, trackKey: 's', wasPlaying: true, positionSec: 0.5, duration: 200 };
    assert.equal(shouldHoldBarStart({ ...base, freshReading: false }), false);
    assert.equal(shouldHoldBarStart({ ...base, freshReading: false, run: null }), true);
});
