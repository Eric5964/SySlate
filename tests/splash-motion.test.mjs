import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/splashMotion.js', import.meta.url), 'utf8');
const starsSrc = readFileSync(new URL('../src/utils/starsImage.js', import.meta.url), 'utf8');
const { easeTurn } = await import(`data:text/javascript,${encodeURIComponent(src)}`);

test('each turn of the splash stars is whole, never goes back, and is slowest at the icon position', () => {
    assert.ok(Math.abs(easeTurn(0)) < 1e-12);
    assert.ok(Math.abs(easeTurn(1) - 1) < 1e-12);
    const speed = (t) => (easeTurn(t + 1e-4) - easeTurn(t - 1e-4)) / 2e-4;
    for (let t = 0.01; t < 1; t += 0.01) assert.ok(speed(t) > 0);
    assert.ok(speed(0.001) < 0.2 && speed(0.999) < 0.2);
    assert.ok(speed(0.5) > 1.8);
    assert.ok(Math.abs(speed(0.001) - speed(0.999)) < 1e-3);   // no jump from one turn to the next
});

test('the stars orbit rigidly around the icon circle and finish a turn in bounded time', async () => {
    const motion = await import(`data:text/javascript,${encodeURIComponent(src)}`);
    const { ORBIT, TURN_MS, FADE_OUT_MS, fadeDelayMs } = motion;
    const { default: STARS } = await import(`data:text/javascript,${encodeURIComponent(starsSrc)}`);
    assert.equal(motion.ringPose, undefined);
    assert.equal(motion.RING_DEGREES, undefined);
    const expectedAngles = [-94.0, -63.5, -25.7, 30.9];
    STARS.forEach((star, i) => {
        const x = star.cx - ORBIT.x;
        const y = star.cy - ORBIT.y;
        assert.ok(Math.abs(Math.hypot(x, y) - ORBIT.radius) < 0.5);
        const deg = (Math.atan2(y, x) * 180) / Math.PI;
        assert.ok(Math.abs(deg - expectedAngles[i]) < 0.1);
    });
    // Spacing is the icon's own; turning the group never changes it.
    const gap = (a, b) => Math.hypot(a.cx - b.cx, a.cy - b.cy);
    const before = gap(STARS[0], STARS[3]);
    const rad = (-37 * Math.PI) / 180;
    const turned = STARS.map(s => {
        const x = s.cx - ORBIT.x, y = s.cy - ORBIT.y;
        return { cx: ORBIT.x + x * Math.cos(rad) - y * Math.sin(rad), cy: ORBIT.y + x * Math.sin(rad) + y * Math.cos(rad) };
    });
    assert.ok(Math.abs(gap(turned[0], turned[3]) - before) < 1e-9);
    assert.equal(TURN_MS, 1200);
    assert.equal(FADE_OUT_MS, 220);
    for (let elapsed = 0; elapsed <= 3600; elapsed += 37) {
        const delay = fadeDelayMs(elapsed);
        assert.ok(delay >= 0 && delay < TURN_MS);
        const end = elapsed + delay + FADE_OUT_MS;
        assert.ok(end > elapsed);
        assert.ok(Math.abs(end - Math.round(end / TURN_MS) * TURN_MS) < 1e-9);
        assert.ok(end - elapsed <= 2 * TURN_MS);
    }
    assert.equal(fadeDelayMs(0), TURN_MS - FADE_OUT_MS);
    assert.equal(fadeDelayMs(TURN_MS - FADE_OUT_MS), 0);
    assert.equal(fadeDelayMs(TURN_MS - 10), TURN_MS + 10 - FADE_OUT_MS);
});
