import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/tagKeys.js', import.meta.url), 'utf8');
const { tagKey, rekeyTags } = await import(`data:text/javascript,${encodeURIComponent(src)}`);

test('song info saved by an earlier install is found again after the app folder moves', () => {
    const old = 'file:///var/mobile/Containers/Data/Application/AAAA/Documents/dust/a.flac';
    const now = 'file:///var/mobile/Containers/Data/Application/BBBB/Documents/dust/a.flac';
    const { map, changed } = rekeyTags({ [old]: { tags: 'first' } });
    assert.equal(changed, true);
    assert.deepEqual(map[tagKey(now)], { tags: 'first' });
    assert.equal(rekeyTags(map).changed, false);
});

test('the newest of several old entries for one song is the one kept', () => {
    const { map } = rekeyTags({ 'file:///x/AAAA/Documents/a.flac': 1, 'file:///x/BBBB/Documents/a.flac': 2 });
    assert.deepEqual(map, { 'a.flac': 2 });
});
