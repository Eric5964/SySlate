import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/lyricSize.js', import.meta.url), 'utf8');
const { lyricMetrics, normalizeLyricSize, LYRIC_SIZES } = await import(`data:text/javascript,${encodeURIComponent(src)}`);

test('the default size keeps the old geometry at every Text Size setting', () => {
    for (const scale of [0.5, 0.85, 1, 1.12, 1.235, 1.3, 2]) {
        const k = Math.min(1.3, Math.max(0.85, scale));
        const m = lyricMetrics(24, scale);
        assert.equal(m.fs, Math.round(24 * k * 10) / 10);
        assert.equal(m.lh, Math.round(34 * k));
        assert.equal(m.half, m.lh / 2);
        assert.equal(m.margin, 7);
        assert.equal(m.halfRow, (m.lh + 14) / 2);
        assert.equal(m.arrowFs, Math.round(29 * k));
        assert.equal(m.arrowLh, Math.round(43 * k));
    }
});

test('sizes go in 4 pt steps and bad values fall back to 24', () => {
    assert.deepEqual(LYRIC_SIZES, [16, 20, 24, 28, 32]);
    assert.equal(normalizeLyricSize('28'), 28);
    assert.equal(normalizeLyricSize(17), 16);
    assert.equal(normalizeLyricSize(99), 32);
    for (const bad of [null, undefined, '', 'x', -4]) assert.equal(normalizeLyricSize(bad), 24);
});
