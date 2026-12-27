import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/pipData.js', import.meta.url), 'utf8');
const { withGapRows, pipLines, pipWindow } = await import(`data:text/javascript,${encodeURIComponent(src)}`);

const lines = [{ time: 8, text: 'one' }, { time: 12, text: '' }, { time: 30, text: 'two' }];

test('with the gap off the lines are untouched', () => {
    assert.equal(withGapRows(lines, 0), lines);
    assert.equal(withGapRows(null, 5), null);
});

test('a long intro gets a blank row and the end gets one', () => {
    const out = withGapRows(lines, 5);
    assert.equal(out[0].time, -1000);
    assert.deepEqual(out.slice(1, 4), lines);
    assert.equal(out[4].time, 35);
    assert.equal(withGapRows([{ time: 2, text: 'a' }], 5)[0].text, 'a');
});

test('only words and long wordless stretches take a row', () => {
    const rows = pipLines(withGapRows(lines, 5), 5).map(l => l.r);
    assert.deepEqual(rows, [true, true, true, true, true, false]);
    assert.deepEqual(pipLines(lines, 0).map(l => l.r), [true, false, true]);
});

test('the queue window keeps the previous song and two ahead', () => {
    const q = ['a', 'b', 'c', 'd', 'e'].map(id => ({ id }));
    assert.deepEqual(pipWindow(q, 2).map(t => t.id), ['b', 'c', 'd', 'e']);
    assert.deepEqual(pipWindow(q, 0).map(t => t.id), ['a', 'b', 'c']);
    assert.deepEqual(pipWindow(q, null), []);
});
