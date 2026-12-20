import AsyncStorage from '@react-native-async-storage/async-storage';
import { STORAGE_KEYS, DEFAULTS, RESET_KEYS } from './keys';
import merge from './merge';
import { SyncNative, isAvailable } from './native';

const parseJSON = (raw, fallback) => {
    if (raw == null) return fallback;
    try {
        const v = JSON.parse(raw);
        return v == null ? fallback : v;
    } catch { return fallback; }
};

function fallbackUUID() {
    // Only used if the native bridge cannot provide one (should not happen).
    let out = '';
    for (let i = 0; i < 32; i++) out += Math.floor(Math.random() * 16).toString(16);
    return `${out.slice(0, 8)}-${out.slice(8, 12)}-4${out.slice(13, 16)}-a${out.slice(17, 20)}-${out.slice(20, 32)}`;
}

export const SYNC_PEER_SECRET_PREFIX = 'sync_peer_secret_';

export async function loadPrefs() {
    const pairs = await AsyncStorage.multiGet([
        STORAGE_KEYS.enabled,
        STORAGE_KEYS.deviceName,
        STORAGE_KEYS.deviceId,
        STORAGE_KEYS.autoSync,
        STORAGE_KEYS.liveControl,
        STORAGE_KEYS.p2pWifi,
    ]).catch(() => []);
    const map = {};
    for (const [k, v] of pairs) map[k] = v;
    return {
        enabled: map[STORAGE_KEYS.enabled] === 'true',
        deviceName: map[STORAGE_KEYS.deviceName] || '',
        deviceId: map[STORAGE_KEYS.deviceId] || '',
        autoSync: map[STORAGE_KEYS.autoSync] !== 'false',
        liveControl: map[STORAGE_KEYS.liveControl] !== 'false',
        p2pWifi: map[STORAGE_KEYS.p2pWifi] === 'true',
    };
}

export async function setPref(keyName, value) {
    const key = STORAGE_KEYS[keyName];
    if (!key) throw new Error(`Unknown sync pref ${keyName}`);
    await AsyncStorage.setItem(key, typeof value === 'boolean' ? String(value) : String(value ?? ''));
}

export async function ensureDeviceId(existing) {
    if (existing) return existing;
    let id = '';
    try {
        if (isAvailable) id = String(await SyncNative.randomUUID() || '');
    } catch { }
    if (!id) id = fallbackUUID();
    // New installs get a short 8-character id. An id that already exists is never rewritten (it is the pairing identity).
    let short = String(id).replace(/[^0-9a-fA-F]/g, '').slice(0, 8).toLowerCase();
    if (short.length < 8) short = fallbackUUID().replace(/[^0-9a-fA-F]/g, '').slice(0, 8).toLowerCase();
    await AsyncStorage.setItem(STORAGE_KEYS.deviceId, short);
    return short;
}

export async function defaultDeviceName() {
    try {
        if (isAvailable) {
            const info = await SyncNative.getDeviceInfo();
            if (info?.name) return String(info.name);
            if (info?.model) return String(info.model);
        }
    } catch { }
    return 'iPhone';
}

export async function loadPersisted() {
    const keys = [
        STORAGE_KEYS.state,
        STORAGE_KEYS.log,
        STORAGE_KEYS.pairings,
        STORAGE_KEYS.peerBookmarks,
        STORAGE_KEYS.lastSync,
        STORAGE_KEYS.nextSeq,
    ];
    const pairs = await AsyncStorage.multiGet(keys).catch(() => []);
    const map = {};
    for (const [k, v] of pairs) map[k] = v;

    const eventsRaw = parseJSON(map[STORAGE_KEYS.log], []);
    const events = Array.isArray(eventsRaw) ? eventsRaw : [];
    const saved = parseJSON(map[STORAGE_KEYS.state], {});
    const meta = {
        lastAppliedTotal: saved?.lastAppliedTotal && typeof saved.lastAppliedTotal === 'object' ? saved.lastAppliedTotal : {},
        hashes: saved?.hashes && typeof saved.hashes === 'object' ? saved.hashes : {},
        baselineDone: saved?.baselineDone === true,
    };
    const pairingsRaw = parseJSON(map[STORAGE_KEYS.pairings], []);
    const pairings = Array.isArray(pairingsRaw) ? pairingsRaw.filter((p) => p && typeof p.deviceId === 'string') : [];
    const bookingsRaw = parseJSON(map[STORAGE_KEYS.peerBookmarks], {});
    const peerBookmarks = bookingsRaw && typeof bookingsRaw === 'object' ? bookingsRaw : {};
    const lastSyncRaw = parseJSON(map[STORAGE_KEYS.lastSync], {});
    const lastSync = lastSyncRaw && typeof lastSyncRaw === 'object' ? lastSyncRaw : {};
    const storedNext = Number(map[STORAGE_KEYS.nextSeq]);
    let maxLocalSeq = 0;
    for (const e of events) {
        if (Number.isInteger(e?.seq) && e.seq > maxLocalSeq) maxLocalSeq = e.seq;
    }
    const nextSeq = Math.max(Number.isFinite(storedNext) ? Math.floor(storedNext) : 1, maxLocalSeq + 1, 1);

    // Rebuild derived state (bookmarks/baselines) from the immutable log.
    const ingested = merge.ingest(merge.emptyState(), events);
    return {
        meta,
        events,
        pairings,
        peerBookmarks,
        lastSync,
        nextSeq,
        mergeState: ingested.state,
    };
}

export const saveMeta = (meta) => AsyncStorage.setItem(STORAGE_KEYS.state, JSON.stringify(meta));
export const saveEvents = (events) => AsyncStorage.setItem(STORAGE_KEYS.log, JSON.stringify(events));
export const saveNextSeq = (n) => AsyncStorage.setItem(STORAGE_KEYS.nextSeq, String(n));
export const savePairings = (pairings) => AsyncStorage.setItem(STORAGE_KEYS.pairings, JSON.stringify(pairings || []));
export const savePeerBookmarks = (obj) => AsyncStorage.setItem(STORAGE_KEYS.peerBookmarks, JSON.stringify(obj || {}));
export const saveLastSync = (obj) => AsyncStorage.setItem(STORAGE_KEYS.lastSync, JSON.stringify(obj || {}));

// Clears ONLY this feature's bookmarks / event log / baselines / pairings.
// Toggles, device identity, nextSeq, local audio files, playlists, play
// counts and every non-sync setting are untouched.
export async function clearSyncState() {
    await AsyncStorage.multiRemove(RESET_KEYS);
    try {
        if (isAvailable) await SyncNative.keychainDeleteAll(SYNC_PEER_SECRET_PREFIX);
    } catch { }
}

export { STORAGE_KEYS, DEFAULTS, RESET_KEYS };
