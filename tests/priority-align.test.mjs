import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/priorityAlign.js', import.meta.url), 'utf8');
const { alignPriority, priorityUsedUp } = await import('data:text/javascript,' + encodeURIComponent(src));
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

test('a forward track change uses up the Priority entries it passed, even with dropped events', () => {
    assert.equal(priorityUsedUp(['a', 'b'], 0, 1, 'a'), 1);
    assert.equal(priorityUsedUp(['a', 'b'], 0, 2, 'b'), 2);   // skipped one event
    assert.equal(priorityUsedUp(['a', 'b'], 0, 3, 'next'), 2); // skipped past the whole block into Up Next
    assert.equal(priorityUsedUp(['a', 'b'], 0, 9, 'far'), 2);
    assert.equal(priorityUsedUp(['a', 'a'], 0, 2, 'a'), 2);   // repeats still count both
});

test('a back change or unknown jump does not use up Priority entries', () => {
    assert.equal(priorityUsedUp(['a', 'b'], 3, 2, 'b'), 0);
    assert.equal(priorityUsedUp(['a', 'b'], 0, 0, 'now'), 0);
    assert.equal(priorityUsedUp(['a', 'b'], 0, 1, 'other'), 0);
    assert.equal(priorityUsedUp(['a', 'b'], 0, 0, 'a'), 1);   // unknown index, next song is the Priority head
    assert.equal(priorityUsedUp([], 0, 5, 'next'), 0);
});
