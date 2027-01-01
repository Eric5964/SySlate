import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/priorityAlign.js', import.meta.url), 'utf8');
const { alignPriority } = await import('data:text/javascript,' + encodeURIComponent(src));
const q = (...ids) => ids.map(id => ({ id }));

test('a leftover entry for the current song is dropped, so a new add lands at the end of Priority', () => {
    const queue = q('now', 'a', 'b', 'next');
    const kept = alignPriority(['now', 'a', 'b'], queue, 0);
    assert.deepEqual(kept, ['a', 'b']);
    assert.equal(1 + kept.length, 3);
});

test('a leftover in the middle or at the end is dropped too', () => {
    assert.deepEqual(alignPriority(['a', 'gone', 'b'], q('now', 'a', 'b', 'x'), 0), ['a', 'b']);
    assert.deepEqual(alignPriority(['a', 'gone'], q('now', 'a', 'x'), 0), ['a']);
});

test('a correct list is unchanged, repeats included', () => {
    assert.deepEqual(alignPriority(['a', 'a', 'b'], q('now', 'a', 'a', 'b', 'a'), 0), ['a', 'a', 'b']);
});
