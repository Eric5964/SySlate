import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const tagSrc = readFileSync(new URL('../src/utils/tagKeys.js', import.meta.url), 'utf8');
const artSrc = readFileSync(new URL('../src/utils/embeddedArt.js', import.meta.url), 'utf8');
const { rekeyArtMap } = await import(`data:text/javascript,${encodeURIComponent(tagSrc)}`);

const ART = 'file:///var/mobile/Containers/Data/Application/BBBB/Documents/.song-art/';
const songPath = (install, rel) => `file:///var/mobile/Containers/Data/Application/${install}/Documents/${rel}`;

test('a cover cache entry from an earlier install is filed by the song place inside Documents', () => {
    const entry = { uri: ART + 'old_1.jpg', fp: { size: 10, mtime: 20 } };
    const { map, changed, orphanUris } = rekeyArtMap({ [songPath('AAAA', 'Music/a.flac')]: entry });
    assert.equal(changed, true);
    assert.deepEqual(map, { 'Music/a.flac': entry });
    assert.deepEqual(orphanUris, []);
    const again = rekeyArtMap(map);
    assert.equal(again.changed, false);
    assert.deepEqual(again.map, map);
    assert.deepEqual(again.orphanUris, []);
});

test('several installs merge to the newest entry and only art files no survivor uses are reported', () => {
    const shared = ART + 'shared.jpg';
    const yOld = ART + 'y-old.jpg';
    const yNew = ART + 'y-new.jpg';
    const { map, changed, orphanUris } = rekeyArtMap({
        [songPath('AAAA', 'x.flac')]: { uri: shared },
        [songPath('BBBB', 'x.flac')]: { uri: shared },
        [songPath('AAAA', 'y.flac')]: { uri: yOld },
        [songPath('CCCC', 'y.flac')]: { uri: yOld },
        [songPath('BBBB', 'y.flac')]: { uri: yNew },
        [songPath('AAAA', 'z.flac')]: { uri: null },
        [songPath('BBBB', 'z.flac')]: { uri: null },
    });
    assert.equal(changed, true);
    assert.equal(map['x.flac'].uri, shared);
    assert.equal(map['y.flac'].uri, yNew);
    assert.equal(map['z.flac'].uri, null);
    assert.deepEqual(orphanUris, [yOld]);
});

test('embeddedArt keys the cover cache by tagKey and saves the rekeyed map after verifying files', () => {
    assert.doesNotMatch(artSrc, /cache(?:MapSync)?\[song\.id\]/);
    assert.ok(artSrc.includes('hashKey(tagKey(song.id))'));
    const verifiedAt = artSrc.indexOf('const verified = await verifyArtFiles(map)');
    const rekeyedAt = artSrc.indexOf('rekeyArtMap(map)', verifiedAt);
    assert.ok(verifiedAt > 0 && rekeyedAt > verifiedAt);
    assert.ok(artSrc.includes('schedulePersist(() => rekeyed)'));
});

test('every cover cache lookup and write uses the stable key, while bulk output stays keyed by song.id', () => {
    const saveAt = artSrc.indexOf('async function saveCacheEntry');
    const saveBody = artSrc.slice(saveAt, artSrc.indexOf('\n}', saveAt));
    assert.ok(saveBody.includes('map[tagKey(songId)] = value'));

    const peekAt = artSrc.indexOf('export function peekCachedArtBulk');
    const peekBody = artSrc.slice(peekAt, artSrc.indexOf('\n}', peekAt));
    assert.ok(peekBody.includes('cacheMapSync[tagKey(song.id)]'));
    assert.ok(peekBody.includes('out[song.id] ='));

    const cacheReads = artSrc.match(/cache\[tagKey\(song\.id\)\]/g) || [];
    assert.equal(cacheReads.length, 5);

    const dest = '${ART_DIR}${hashKey(tagKey(song.id))}_${hashKey(fpTag)}.${fileExt}';
    assert.equal(artSrc.split(dest).length - 1, 2);
});
