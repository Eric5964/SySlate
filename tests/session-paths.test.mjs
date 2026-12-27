import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';

const src = readFileSync(new URL('../src/utils/sessionPaths.js', import.meta.url), 'utf8');
const { rebasePath, rebaseSession, rebaseLastSession, sessionKey, findOldSessionKey } =
    await import(`data:text/javascript,${encodeURIComponent(src)}`);

const OLD = 'file:///var/mobile/Containers/Data/Application/AAAA/Documents/';
const NEW = 'file:///var/mobile/Containers/Data/Application/BBBB/Documents/';
const track = (root) => ({ id: root + 'mix/a b.m4a', url: root + 'mix/a%20b.m4a', artwork: root + '.song-art/x.jpg', _qid: 'q1' });

test('saved paths are moved to the current app folder, encoded or not', () => {
    assert.equal(rebasePath(OLD + 'mix/a b.m4a', NEW), NEW + 'mix/a b.m4a');
    assert.equal(rebasePath(OLD + 'mix/a%20b.m4a', NEW), NEW + 'mix/a%20b.m4a');
    assert.equal(rebasePath(OLD.slice('file://'.length) + 'mix', NEW), NEW.slice('file://'.length) + 'mix');
    assert.equal(rebasePath('__all__', NEW), '__all__');
});

test('a moved queue keeps its order and slot ids and drops old cover paths', () => {
    const out = rebaseSession({ queue: [track(OLD)], index: 0 }, NEW);
    assert.equal(out.queue[0].id, NEW + 'mix/a b.m4a');
    assert.equal(out.queue[0]._qid, 'q1');
    assert.equal(out.queue[0].artwork, undefined);
    assert.equal(out.index, 0);
});

test('a queue from the current folder is left exactly as saved', () => {
    const t = track(NEW);
    assert.equal(rebaseSession({ queue: [t] }, NEW).queue[0], t);
});

test('the last session moves its playlist, queue and queue sources', () => {
    const out = rebaseLastSession({ index: 0, playlist: { path: OLD + 'mix', queue: [track(OLD)] }, queueSources: { [track(OLD).id]: 'Calm' } }, NEW);
    assert.equal(out.playlist.path, NEW + 'mix');
    assert.equal(out.queueSources[NEW + 'mix/a b.m4a'], 'Calm');
});

test('a queue saved by an earlier build or install is still found', () => {
    assert.equal(sessionKey(OLD + 'mix'), sessionKey(NEW + 'mix'));
    assert.equal(findOldSessionKey([`session:${OLD}mix`, `session:${OLD}other`], NEW + 'mix'), `session:${OLD}mix`);
    assert.equal(findOldSessionKey([`session:${OLD}mix`, `session:${NEW}mix`], NEW + 'mix'), `session:${NEW}mix`);
    assert.equal(findOldSessionKey([`session:${OLD}other`], NEW + 'mix'), null);
});
