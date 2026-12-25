// The saved song info is filed under each song's place inside Documents, not its full path: iOS moves the app's folder
// on every install or update, and full paths made every song look new, so all of them were read again.

export function tagKey(songId) {
    const id = String(songId || '');
    const i = id.lastIndexOf('/Documents/');
    return i >= 0 ? id.slice(i + '/Documents/'.length) : id;
}

// A saved map with full-path keys, filed the new way. Where several installs each left an entry for one song, the
// newest (last written) wins. `changed` says whether anything was renamed, so the caller knows to save it.
export function rekeyTags(map) {
    const out = {};
    let changed = false;
    for (const id of Object.keys(map || {})) {
        const key = tagKey(id);
        if (key !== id) changed = true;
        out[key] = map[id];
    }
    return { map: out, changed };
}

// The cover cache is filed the same way, and each entry names the art file it uses. Several installs can leave
// an old full-path entry and a newer one for one song; the newest wins as above. Art files that only merged-away
// entries pointed at are reported (once each, and not if a surviving entry still points at that same file) so
// the caller can delete them and their small copies.
export function rekeyArtMap(map) {
    const out = {};
    const lost = [];
    let changed = false;
    for (const id of Object.keys(map || {})) {
        const entry = map[id];
        const key = tagKey(id);
        if (key !== id) changed = true;
        if (Object.prototype.hasOwnProperty.call(out, key)) {
            const prev = out[key];
            if (prev && typeof prev.uri === 'string') lost.push(prev.uri);
        }
        out[key] = entry;
    }
    const used = new Set();
    for (const key of Object.keys(out)) {
        const uri = out[key]?.uri;
        if (typeof uri === 'string') used.add(uri);
    }
    const orphanUris = [];
    for (const uri of lost) {
        if (!used.has(uri) && !orphanUris.includes(uri)) orphanUris.push(uri);
    }
    return { map: out, changed, orphanUris };
}
