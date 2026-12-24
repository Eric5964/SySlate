// The last scanned library, saved so the next launch can show it at once while the real scan runs behind it.
// The scan always has the final word: this file is only ever a head start.
import * as FileSystem from 'expo-file-system';

const VERSION = 1;
const file = () => `${FileSystem.documentDirectory}.library-cache.json`;   // dot file: the scan skips it
const bare = (dir) => String(dir || '').replace(/^file:\/\//, '');

export const serializeLibrary = (lib) => JSON.stringify({
    playlists: lib.playlists, allSongs: lib.allSongs, scanPath: lib.scanPath, covers: lib.covers,
});

export async function loadLibraryCache() {
    try {
        const info = await FileSystem.getInfoAsync(file());
        if (!info.exists) return null;
        const text = await FileSystem.readAsStringAsync(file());
        const cut = text.indexOf('\n');
        const head = JSON.parse(text.slice(0, cut));
        if (head.v !== VERSION) return null;
        let body = text.slice(cut + 1);
        // iOS moves the app's folder on an update or reinstall, so saved paths are pointed at where it is now.
        const from = bare(head.docDir);
        const to = bare(FileSystem.documentDirectory);
        if (from && to && from !== to) body = body.split(from).join(to);
        const data = JSON.parse(body);
        if (!Array.isArray(data.playlists) || !Array.isArray(data.allSongs) || !data.allSongs.length) return null;
        return { ...data, covers: data.covers || {}, scanError: null };
    } catch (e) {
        console.log('[BOOT] library cache not used: ' + (e?.message ?? e));
        return null;
    }
}

export async function saveLibraryCache(body) {
    try {
        await FileSystem.writeAsStringAsync(file(), JSON.stringify({ v: VERSION, docDir: FileSystem.documentDirectory }) + '\n' + body);
    } catch (e) { console.log('[BOOT] library cache not saved: ' + (e?.message ?? e)); }
}
