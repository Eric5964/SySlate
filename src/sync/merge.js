'use strict';
// Pure, deterministic merge engine.
// Nothing in here reads wall-clock time for ordering or aggregation:
// ordering is (deviceId, seq) and play totals are unique event counts plus
// per-device max baselines. Wall-clock timestamps are metadata only.

const { SYNC_EVENT_KINDS: K, validateEvent } = require('./model');

function emptyState() {
    return {
        events: [],
        lastSeenSeq: {},
        baselines: {}, // deviceId -> { trackHash -> max baseline count }
    };
}

function cloneBaselines(src) {
    const out = {};
    for (const dev of Object.keys(src || {})) out[dev] = { ...src[dev] };
    return out;
}

function cloneState(state) {
    return {
        events: Array.isArray(state?.events) ? state.events.slice() : [],
        lastSeenSeq: { ...(state?.lastSeenSeq || {}) },
        baselines: cloneBaselines(state?.baselines || {}),
    };
}

function addBaseline(baselines, deviceId, trackHash, count) {
    if (typeof trackHash !== 'string' || !trackHash) return;
    const n = Number(count);
    if (!Number.isFinite(n) || n <= 0) return;
    const dev = baselines[deviceId] || (baselines[deviceId] = {});
    dev[trackHash] = Math.max(dev[trackHash] || 0, Math.floor(n));
}

function bumpBaselinesFromEvent(baselines, e) {
    if (e.kind === K.BASELINE) {
        addBaseline(baselines, e.deviceId, e.payload.trackHash, e.payload.count);
    } else if (e.kind === K.BASELINE_SNAPSHOT) {
        const counts = e.payload.counts;
        if (counts && typeof counts === 'object' && !Array.isArray(counts)) {
            for (const hash of Object.keys(counts)) addBaseline(baselines, e.deviceId, hash, counts[hash]);
        }
    }
}

function recomputeLastSeen(events, previous) {
    const byDevice = new Map();
    for (const e of events) {
        let set = byDevice.get(e.deviceId);
        if (!set) byDevice.set(e.deviceId, (set = new Set()));
        set.add(e.seq);
    }
    const next = {};
    for (const dev of new Set([...Object.keys(previous || {}), ...byDevice.keys()])) {
        let cur = Number.isInteger(previous?.[dev]) && previous[dev] > 0 ? previous[dev] : 0;
        const set = byDevice.get(dev);
        if (set) {
            while (set.has(cur + 1)) cur++;
        }
        next[dev] = cur;
    }
    return next;
}

/**
 * Applies events idempotently.
 * - duplicate eventIds are skipped
 * - lastSeenSeq advances only past a contiguous run of sequences
 * - baselines use max-per-device semantics
 * The caller persists the returned state only after the whole batch succeeds.
 */
function ingest(state, incoming) {
    const next = cloneState(state);
    const seen = new Set(next.events.map((e) => e.eventId));
    const applied = [];
    const affectedHashes = new Set();
    const byKind = {};
    let skipped = 0;
    let invalid = 0;

    for (const e of Array.isArray(incoming) ? incoming : []) {
        const err = validateEvent(e);
        if (err) {
            invalid++;
            continue;
        }
        if (seen.has(e.eventId)) {
            skipped++;
            continue;
        }
        seen.add(e.eventId);
        next.events.push(e);
        applied.push(e);
        byKind[e.kind] = (byKind[e.kind] || 0) + 1;
        bumpBaselinesFromEvent(next.baselines, e);
        const h = e.payload && e.payload.trackHash;
        if (typeof h === 'string' && h) affectedHashes.add(h);
        if (e.kind === K.BASELINE_SNAPSHOT && e.payload.counts && typeof e.payload.counts === 'object') {
            for (const k of Object.keys(e.payload.counts)) affectedHashes.add(k);
        }
    }

    next.lastSeenSeq = recomputeLastSeen(next.events, next.lastSeenSeq);

    return {
        state: next,
        applied,
        skipped,
        invalid,
        byKind,
        affectedHashes: [...affectedHashes],
    };
}

/** Total play count per trackHash = max device baseline + unique trackPlayed events. */
function computePlayTotals(state) {
    const baseline = {};
    for (const dev of Object.keys(state.baselines || {})) {
        const map = state.baselines[dev] || {};
        for (const hash of Object.keys(map)) {
            baseline[hash] = Math.max(baseline[hash] || 0, map[hash] || 0);
        }
    }
    const plays = {};
    for (const e of state.events || []) {
        if (e.kind !== K.TRACK_PLAYED) continue;
        const hash = e.payload && e.payload.trackHash;
        if (typeof hash !== 'string' || !hash) continue;
        plays[hash] = (plays[hash] || 0) + 1;
    }
    const totals = {};
    for (const hash of new Set([...Object.keys(baseline), ...Object.keys(plays)])) {
        const b = baseline[hash] || 0;
        const p = plays[hash] || 0;
        totals[hash] = { baseline: b, plays: p, total: b + p };
    }
    return totals;
}

/** TRACK_PLAYED events logged by one device, by trackHash. */
function ownPlayCounts(state, deviceId) {
    const out = {};
    if (!deviceId) return out;
    for (const e of state?.events || []) {
        if (e.kind !== K.TRACK_PLAYED || e.deviceId !== deviceId) continue;
        const hash = e.payload && e.payload.trackHash;
        if (typeof hash === 'string' && hash) out[hash] = (out[hash] || 0) + 1;
    }
    return out;
}

/**
 * What this device's baseline for a track has to be so the merged total can
 * never come out lower than the local count. Local count = baseline + every
 * logged play (own and remote). Returns 0 when nothing needs recording.
 */
function neededOwnBaseline(localCount, playsLogged, ownBaseline) {
    const need = Math.max(0, Math.floor(Number(localCount) || 0) - Math.floor(Number(playsLogged) || 0));
    return need > (Number(ownBaseline) || 0) ? need : 0;
}

/**
 * How much to ADD to this phone's count after a merge. Only the part of the
 * total that is new since the last apply, and never past the total itself: a
 * phone that already shows the total (or more) gets nothing. Without the second
 * limit, plays that were counted here but never logged were added again on
 * every launch.
 */
function localIncrease(total, lastApplied, localCount) {
    const t = Math.floor(Number(total) || 0);
    return Math.max(0, Math.min(t - Math.floor(Number(lastApplied) || 0), t - Math.floor(Number(localCount) || 0)));
}

function compareVersion(a, b) {
    const ac = Number.isFinite(a?.counter) ? a.counter : 0;
    const bc = Number.isFinite(b?.counter) ? b.counter : 0;
    if (ac !== bc) return ac - bc;
    const ad = String(a?.deviceId || '');
    const bd = String(b?.deviceId || '');
    if (ad === bd) return 0;
    return ad < bd ? -1 : 1;
}

/** Per-track logical-version merge for lyrics. Highest (counter, deviceId) wins. */
function computeLyrics(state) {
    const out = {};
    for (const e of state.events || []) {
        if (e.kind !== K.LYRICS_UPDATED) continue;
        const { trackHash, lrc, version } = e.payload || {};
        if (typeof trackHash !== 'string' || !trackHash) continue;
        const v = version || { counter: e.seq, deviceId: e.deviceId };
        const cur = out[trackHash];
        if (!cur || compareVersion(v, cur.version) > 0) {
            out[trackHash] = { lrc: typeof lrc === 'string' ? lrc : '', version: v };
        }
    }
    return out;
}

/** Per-(trackHash, field) logical-version merge for tags/metadata. */
function computeMetadata(state) {
    const out = {};
    for (const e of state.events || []) {
        if (e.kind !== K.METADATA_UPDATED) continue;
        const { trackHash, field, value, version } = e.payload || {};
        if (typeof trackHash !== 'string' || !trackHash || typeof field !== 'string' || !field) continue;
        const v = version || { counter: e.seq, deviceId: e.deviceId };
        const row = out[trackHash] || (out[trackHash] = {});
        if (!row[field] || compareVersion(v, row[field].version) > 0) {
            row[field] = { value, version: v };
        }
    }
    return out;
}

function eventOrder(a, b) {
    if (a.deviceId !== b.deviceId) return a.deviceId < b.deviceId ? -1 : 1;
    return a.seq - b.seq;
}

/**
 * Deterministic playlist projection. No device emits these yet (the app's
 * playlists are plain folders with no edit API), but the merge rules are
 * implemented and tested so future emitters stay compatible.
 * - keyed by immutable playlistId / itemId
 * - delete is a tombstone that survives later/out-of-order events
 * - duplicate adds are idempotent by itemId
 */
function computePlaylists(state) {
    const events = (state.events || []).filter((e) => String(e.kind).startsWith('playlist')).slice().sort(eventOrder);
    const playlists = {};
    const tombstonedItems = new Set();
    const ensure = (id, name, version) => {
        if (!playlists[id]) {
            playlists[id] = {
                id,
                name: typeof name === 'string' ? name : id,
                deleted: false,
                version: version || { counter: 0, deviceId: '' },
                items: [],
                itemVersions: {},
            };
        }
        return playlists[id];
    };
    const versionOf = (e) => {
        const v = e.payload && e.payload.version;
        if (v && Number.isFinite(v.counter)) return { counter: v.counter, deviceId: String(v.deviceId || e.deviceId) };
        return { counter: e.seq, deviceId: e.deviceId };
    };

    for (const e of events) {
        const p = e.payload || {};
        const playlistId = p.playlistId;
        if (typeof playlistId !== 'string' || !playlistId) continue;
        const v = versionOf(e);

        if (e.kind === K.PLAYLIST_DELETED) {
            const pl = ensure(playlistId, p.name, v);
            pl.deleted = true;
            if (compareVersion(v, pl.version) >= 0) pl.version = v;
            continue;
        }
        if (e.kind === K.PLAYLIST_CREATED) {
            const pl = ensure(playlistId, p.name, v);
            if (!pl.deleted && compareVersion(v, pl.version) >= 0) {
                if (typeof p.name === 'string') pl.name = p.name;
                pl.version = v;
            }
            continue;
        }
        if (e.kind === K.PLAYLIST_RENAMED) {
            const pl = ensure(playlistId, p.name, v);
            if (!pl.deleted && typeof p.name === 'string' && compareVersion(v, pl.version) >= 0) {
                pl.name = p.name;
                pl.version = v;
            }
            continue;
        }
        if (e.kind === K.PLAYLIST_ITEM_ADDED) {
            const pl = ensure(playlistId, p.name, v);
            const itemId = typeof p.itemId === 'string' && p.itemId ? p.itemId : e.eventId;
            // Additions from another device that happened during a delete are
            // still recorded in the tombstoned playlist (so nothing is dropped
            // from the event projection); the playlist itself stays deleted.
            if (pl.items.some((it) => it.itemId === itemId) || tombstonedItems.has(itemId)) continue;
            const item = {
                itemId,
                trackHash: typeof p.trackHash === 'string' ? p.trackHash : '',
                version: v,
            };
            let idx = pl.items.length;
            if (typeof p.afterItemId === 'string' && p.afterItemId) {
                const at = pl.items.findIndex((it) => it.itemId === p.afterItemId);
                if (at >= 0) idx = at + 1;
            }
            pl.items.splice(idx, 0, item);
            pl.itemVersions[itemId] = v;
            continue;
        }
        if (e.kind === K.PLAYLIST_ITEM_REMOVED) {
            const pl = ensure(playlistId, p.name, v);
            const itemId = typeof p.itemId === 'string' && p.itemId ? p.itemId : '';
            if (!itemId) continue;
            tombstonedItems.add(itemId);
            pl.items = pl.items.filter((it) => it.itemId !== itemId);
            continue;
        }
        if (e.kind === K.PLAYLIST_ITEM_MOVED) {
            const pl = ensure(playlistId, p.name, v);
            const itemId = typeof p.itemId === 'string' ? p.itemId : '';
            const from = pl.items.findIndex((it) => it.itemId === itemId);
            if (from < 0) continue;
            const curV = pl.itemVersions[itemId];
            if (curV && compareVersion(v, curV) <= 0) continue;
            const [item] = pl.items.splice(from, 1);
            let to = Number.isInteger(p.toIndex) ? p.toIndex : pl.items.length;
            if (typeof p.afterItemId === 'string' && p.afterItemId) {
                const at = pl.items.findIndex((it) => it.itemId === p.afterItemId);
                to = at >= 0 ? at + 1 : pl.items.length;
            }
            to = Math.max(0, Math.min(pl.items.length, to));
            pl.items.splice(to, 0, item);
            pl.itemVersions[itemId] = v;
            continue;
        }
    }

    const out = {};
    for (const id of Object.keys(playlists)) {
        const pl = playlists[id];
        out[id] = {
            id: pl.id,
            name: pl.name,
            deleted: pl.deleted,
            version: pl.version,
            items: pl.items.map((it) => ({ itemId: it.itemId, trackHash: it.trackHash })),
        };
    }
    return out;
}

/** Events the peer has not seen yet, based on its bookmark map. */
function eventsForPeer(state, peerBookmarkMap) {
    const marks = peerBookmarkMap || {};
    return (state.events || []).filter((e) => e.seq > (Number(marks[e.deviceId]) || 0));
}

function bookmarkMap(state) {
    return { ...(state.lastSeenSeq || {}) };
}

function nextLocalSeq(state, deviceId) {
    let max = 0;
    for (const e of state.events || []) if (e.deviceId === deviceId && e.seq > max) max = e.seq;
    return max + 1;
}

module.exports = {
    emptyState,
    cloneState,
    ingest,
    computePlayTotals,
    ownPlayCounts,
    computeLyrics,
    computeMetadata,
    computePlaylists,
    eventsForPeer,
    bookmarkMap,
    nextLocalSeq,
    compareVersion,
    localIncrease,
    neededOwnBaseline,
};
