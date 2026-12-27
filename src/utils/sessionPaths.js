// Saved queues hold full file paths, and iOS can move the app's folder on an install or update. These helpers
// file each playlist's saved queue under its place inside Documents, and point saved paths at today's folder.
// No imports: the tests load this file on its own.

const MARK = '/Documents/';

export function rebasePath(path, docDir) {
    if (typeof path !== 'string' || !docDir) return path;
    const isUrl = path.startsWith('file:');
    if (!isUrl && !path.startsWith('/')) return path;
    const i = path.lastIndexOf(MARK);
    if (i < 0) return path;
    const root = isUrl ? docDir : docDir.replace(/^file:\/\//, '');
    return root + path.slice(i + MARK.length);
}

// A moved song also drops its saved cover path, so the cover is looked up again instead of staying blank.
export function rebaseTrack(track, docDir) {
    if (!track || typeof track !== 'object') return track;
    const id = rebasePath(track.id, docDir);
    const url = rebasePath(track.url, docDir);
    if (id === track.id && url === track.url) return track;
    const { artwork, ...rest } = track;
    return { ...rest, id, url };
}

const rebaseList = (list, docDir) => (Array.isArray(list) ? list.map(t => rebaseTrack(t, docDir)) : list);

export function rebaseSession(session, docDir) {
    if (!session || typeof session !== 'object' || !Array.isArray(session.queue)) return session;
    return { ...session, queue: rebaseList(session.queue, docDir) };
}

export function rebaseLastSession(last, docDir) {
    const playlist = last?.playlist;
    if (!playlist || typeof playlist !== 'object') return last;
    const moved = { ...playlist, path: rebasePath(playlist.path, docDir), queue: rebaseList(playlist.queue, docDir) };
    if (Array.isArray(playlist.songs)) moved.songs = rebaseList(playlist.songs, docDir);
    const out = { ...last, playlist: moved };
    if (last.queueSources && typeof last.queueSources === 'object') {
        out.queueSources = {};
        for (const [id, name] of Object.entries(last.queueSources)) out.queueSources[rebasePath(id, docDir)] = name;
    }
    return out;
}

export function sessionKey(path) {
    const p = String(path);
    const i = p.lastIndexOf(MARK);
    return 'session:' + (i >= 0 ? 'doc:' + p.slice(i + MARK.length) : p);
}

// The key an older build used for this playlist (full path), possibly from an earlier install.
export function findOldSessionKey(keys, path) {
    const exact = `session:${path}`;
    if (keys.includes(exact)) return exact;
    const want = sessionKey(path);
    const found = keys.filter(k => k.startsWith('session:') && sessionKey(k.slice('session:'.length)) === want);
    return found.length ? found[found.length - 1] : null;
}
