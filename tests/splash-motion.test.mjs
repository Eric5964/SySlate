import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/splashMotion.js', import.meta.url), 'utf8');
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
