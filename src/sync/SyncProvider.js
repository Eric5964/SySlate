import React, { createContext, useContext, useEffect, useRef, useState, useCallback, useMemo } from 'react';
import { AppState } from 'react-native';
import * as FileSystem from 'expo-file-system';

import model from './model';
import merge from './merge';
import clock from './clock';
import { STORAGE_KEYS, DEFAULTS } from './keys';
import { computeTransportConfig } from './gate';
import {
    loadPrefs, setPref, ensureDeviceId, defaultDeviceName, loadPersisted,
    saveMeta, saveEvents, saveNextSeq, savePairings, savePeerBookmarks, saveLastSync,
    clearSyncState, SYNC_PEER_SECRET_PREFIX,
} from './store';
import { SyncNative, isAvailable, subscribe, EVENTS } from './native';
import { hashSong, hashLibrary } from './hash';
import { getLocalPlayCount, applyTotalsToLocal, repairPlayCounts } from './playcounts';
import { slog, serr } from './syncLog';
import { setSyncPlaybackHooks } from './playbackHook';
import { buildDeltaFileText, writeDeltaFile, parseDeltaFileText, pickDeltaFile, shareDeltaFile, summarizeApplied } from './deltaFile';
import { scanLibrary } from '../utils/files';
import { getLyrics } from '../utils/lyrics';
import { getPlayCounts, toStablePath } from '../utils/storage';
import AudioEngine, { Event as AudioEvent, State as PlaybackStateEnum } from '../native/AudioEngine';
import { usePlayback } from '../context/PlaybackContext';

const SyncContext = createContext(null);
export const useSync = () => useContext(SyncContext) || null;

const SERVICE_TYPE = '_syslatesync._tcp';
const ENABLED_WHEN = (p) => computeTransportConfig(p).enabled;
const delay = (ms) => new Promise((r) => setTimeout(r, ms));
const nowMs = () => Date.now();

// Active uptime base: monotonic host-independent local clock used for
// ping/pong offsets and snapshot interpolation. Only initialised when a live
// session (or a snapshot request) actually runs.
let uptimeBase = null;
async function initUptime() {
    if (!isAvailable) return false;
    if (uptimeBase) return true;
    try {
        const ms = Number(await SyncNative.uptimeMs());
        if (!Number.isFinite(ms)) return false;
        uptimeBase = { uptimeSec: ms / 1000, perfMs: performance.now() };
        return true;
    } catch { return false; }
}
function localUptimeSec() {
    if (!uptimeBase) return 0;
    return uptimeBase.uptimeSec + (performance.now() - uptimeBase.perfMs) / 1000;
}

export function SyncProvider({ children }) {
    const playback = usePlayback();
    const playbackRef = useRef(playback);
    playbackRef.current = playback;

    const [ready, setReady] = useState(false);
    const [prefs, setPrefsState] = useState({
        enabled: DEFAULTS.enabled,
        deviceName: '',
        deviceId: '',
        autoSync: DEFAULTS.autoSync,
        liveControl: DEFAULTS.liveControl,
        p2pWifi: DEFAULTS.p2pWifi,
    });
    const prefsRef = useRef(prefs);
    prefsRef.current = prefs;

    const [nativeAvailable] = useState(isAvailable);
    const [pairings, setPairingsState] = useState([]);
    const pairingsRef = useRef([]);
    const setPairingsBoth = (next) => { pairingsRef.current = next; setPairingsState(next); };

    const [peers, setPeers] = useState({});
    const [hashing, setHashing] = useState({ running: false, done: 0, total: 0 });
    const [localNetworkDenied, setLocalNetworkDenied] = useState(false);
    const [errorBanner, setErrorBanner] = useState('');
    const [pairingModal, setPairingModalState] = useState(null);
    const pairingModalRef = useRef(null);
    const setPairingModal = (m) => { pairingModalRef.current = m; setPairingModalState(m); };

    const [session, setSessionState] = useState({ active: false, role: null, peerId: null, peerDeviceId: null, peerName: '', snapshot: null, offsetSec: 0 });
    const sessionRef = useRef(session);
    const setSession = (s) => { sessionRef.current = s; setSessionState(s); };
    const [takeover, setTakeover] = useState(null);
    const [lyricsByHash, setLyricsByHash] = useState({});
    const lyricsByHashRef = useRef({});

    // Mutable engine state (single source of truth for async handlers).
    const ourDeviceIdRef = useRef('');
    const mergeStateRef = useRef(merge.emptyState());
    const metaRef = useRef({ lastAppliedTotal: {}, hashes: {}, baselineDone: false });
    const nextSeqRef = useRef(1);
    const peerBookingsRef = useRef({});
    const lastSyncRef = useRef({});
    const hashToSongRef = useRef({});
    const songToHashRef = useRef({});
    const connectionsRef = useRef(new Map()); // peerId -> {peerId, deviceId, name, state, mode}
    const discoveredRef = useRef(new Map()); // peerId -> {peerId, deviceId, name, paired}
    const pairPendingRef = useRef(new Map()); // peerId -> pending pairing
    const pendingSessionRef = useRef(null);
    const pendingTakeOverRef = useRef(null);
    const hostSubsRef = useRef([]);
    const hostTimersRef = useRef([]);
    const pingTimersRef = useRef([]);
    const pingSamplesRef = useRef([]);
    const snapshotDebounceRef = useRef(null);
    const snapshotRevRef = useRef(0);
    const lastHostSnapshotRef = useRef(null);
    const queueRef = useRef(Promise.resolve());
    // One fingerprint pass at a time. Cancelling bumps the run id; a pass that sees a different id stops.
    const baselineRunIdRef = useRef(0);
    const baselineActiveRef = useRef(0);
    const startedRef = useRef(false);
    const listenersRef = useRef([]);
    const appStateSubRef = useRef(null);
    const expiryTimerRef = useRef(null);
    const apiRef = useRef({});

    const enqueue = useCallback((fn) => {
        const p = queueRef.current.then(fn, fn);
        queueRef.current = p.catch((e) => serr('enqueue', e));
        return p;
    }, []);

    // ------------------------------------------------------------------ UI helpers
    const refreshPeers = useCallback(() => {
        const out = {};
        const conns = [...connectionsRef.current.values()];
        const sess = sessionRef.current;
        for (const p of pairingsRef.current) {
            const c = conns.find((c) => c.deviceId === p.deviceId && c.state === 'connected');
            let status = 'Offline';
            if (sess.active && sess.peerDeviceId === p.deviceId) status = sess.role === 'host' ? 'Host' : 'Remote';
            else if (c) status = 'Connected';
            const book = peerBookingsRef.current[p.deviceId] || {};
            const seen = Number(book.seenLocalSeq) || 0;
            let unsynced = 0;
            for (const e of mergeStateRef.current.events) {
                if (e.deviceId === ourDeviceIdRef.current && e.seq > seen) unsynced++;
            }
            out[p.deviceId] = {
                deviceId: p.deviceId,
                name: p.name || 'Device',
                peerId: c ? c.peerId : null,
                connected: !!c,
                status,
                lastSynced: Number(lastSyncRef.current[p.deviceId] || p.lastSyncedAtUnixMs || 0),
                unsynced,
            };
        }
        setPeers(out);
    }, []);

    // ------------------------------------------------------------------ event log + merge
    const appendLocalEventLocked = useCallback(async (kind, payload) => {
        const deviceId = ourDeviceIdRef.current;
        if (!deviceId) throw new Error('device id missing');
        const seq = nextSeqRef.current;
        nextSeqRef.current = seq + 1;
        const ev = model.makeEvent(deviceId, seq, kind, payload, nowMs());
        const res = merge.ingest(mergeStateRef.current, [ev]);
        mergeStateRef.current = res.state;
        await saveNextSeq(nextSeqRef.current);
        await saveEvents(mergeStateRef.current.events);
        return ev;
    }, []);

    // A merged total must never come out lower than what is already on this phone. When it would,
    // this device's own baseline for the track is missing or too low: record it (never lowers anything).
    const raiseOwnBaselineLocked = useCallback(async (hash, song, info) => {
        const ownId = ourDeviceIdRef.current;
        if (!ownId || !hash || !song) return;
        const local = Number.isFinite(info?.local) ? info.local : await getLocalPlayCount(song);
        const totals = merge.computePlayTotals(mergeStateRef.current);
        const own = mergeStateRef.current.baselines?.[ownId]?.[hash];
        const need = merge.neededOwnBaseline(local, totals[hash]?.plays || 0, own);
        if (need > 0) {
            await appendLocalEventLocked('baseline', { trackHash: hash, count: need });
            slog(`baseline raised song="${String(song.title || song.id).slice(0, 40)}" own=${own === undefined ? 'none' : own} -> ${need} (local=${local})`);
        }
    }, [appendLocalEventLocked]);

    const syncWithPeers = useCallback(() => {
        const marks = merge.bookmarkMap(mergeStateRef.current);
        for (const c of connectionsRef.current.values()) {
            if (c.state === 'connected' && c.mode !== 'pair') {
                apiRef.current.send(c.peerId, { t: 'syncRequest', lastSeen: marks });
            }
        }
    }, []);

    const ingestIncomingLocked = useCallback(async (events, fromPeerId) => {
        if (!Array.isArray(events) || !events.length) {
            return { applied: 0, skipped: 0, invalid: 0, byKind: {}, localApplied: 0 };
        }
        // Make sure this device has a baseline for every affected track that
        // exists locally, BEFORE applying remote totals. Otherwise a remote
        // baseline could be added on top of pre-existing local plays.
        const affected = new Set();
        for (const e of events) {
            const h = e?.payload?.trackHash;
            if (typeof h === 'string' && h) affected.add(h);
            if (e?.kind === model.SYNC_EVENT_KINDS.BASELINE_SNAPSHOT && e.payload?.counts && typeof e.payload.counts === 'object') {
                for (const k of Object.keys(e.payload.counts)) affected.add(k);
            }
        }
        const ownId = ourDeviceIdRef.current;
        const preTotals = merge.computePlayTotals(mergeStateRef.current);
        // Every affected track, not only new ones: plays counted here but never
        // logged must be in our baseline before the other phone's are added.
        const known = [...affected].filter((h) => hashToSongRef.current[h]);
        const localCounts = await getPlayCounts(known.map((h) => hashToSongRef.current[h])).catch(() => null);
        if (localCounts) {
            const cover = {};
            const ownPlays = merge.ownPlayCounts(mergeStateRef.current, ownId);
            for (const hash of known) {
                const localCount = Math.max(0, Math.floor(Number(localCounts[hashToSongRef.current[hash].id] || 0)));
                const first = metaRef.current.lastAppliedTotal[hash] === undefined;
                // Before anything has been applied for a track, the local count holds only
                // this device's own plays: remote plays already in the log are still pending
                // and must not be subtracted from our baseline.
                const logged = first ? (ownPlays[hash] || 0) : (preTotals[hash]?.plays || 0);
                const need = merge.neededOwnBaseline(localCount, logged, mergeStateRef.current.baselines?.[ownId]?.[hash]);
                if (need > 0) cover[hash] = need;
                if (first) metaRef.current.lastAppliedTotal[hash] = localCount;
            }
            if (Object.keys(cover).length) {
                try {
                    await appendLocalEventLocked('baselineSnapshot', { counts: cover, capturedAtUnixMs: nowMs() });
                    slog(`baseline snapshot before merge songs=${Object.keys(cover).length}`);
                } catch (e) { serr('ingest.baseline', e); }
            }
        }

        const res = merge.ingest(mergeStateRef.current, events);
        // Commit the event log first (idempotency source of truth), then
        // advance in-memory bookmarks/projection only after that write lands.
        if (res.applied.length) await saveEvents(res.state.events);
        mergeStateRef.current = res.state;

        const totals = merge.computePlayTotals(mergeStateRef.current);
        const changed = {};
        for (const hash of res.affectedHashes) if (totals[hash]) changed[hash] = totals[hash];
        const projected = await applyTotalsToLocal({
            totals: changed,
            hashToSong: hashToSongRef.current,
            lastAppliedTotal: metaRef.current.lastAppliedTotal,
            ensureBaseline: async (hash, song) => {
                const c = await getLocalPlayCount(song);
                metaRef.current.lastAppliedTotal[hash] = c;
                return c;
            },
            onNegative: raiseOwnBaselineLocked,
        });
        await saveMeta(metaRef.current);

        refreshPeers();
        return {
            applied: res.applied.length,
            skipped: res.skipped,
            invalid: res.invalid,
            byKind: res.byKind,
            localApplied: projected.applied,
            affectedHashes: res.affectedHashes,
            events: res.applied,
        };
    }, [appendLocalEventLocked, raiseOwnBaselineLocked, refreshPeers]);

    const applyIncomingEvents = useCallback((events) => enqueue(() => ingestIncomingLocked(events)), [enqueue, ingestIncomingLocked]);

    const beforeLocalPlay = useCallback(async (song, libSong) => {
        if (!ENABLED_WHEN(prefsRef.current) || !ourDeviceIdRef.current) return null;
        return enqueue(async () => {
            if (!ENABLED_WHEN(prefsRef.current)) return null;
            const main = libSong || song;
            if (!main?.id) return null;
            let hash = songToHashRef.current[main.id];
            if (!hash) {
                try {
                    hash = await hashSong(main, metaRef.current.hashes);
                    songToHashRef.current[main.id] = hash;
                    hashToSongRef.current[hash] = main;
                } catch { return null; }
            }
            if (metaRef.current.lastAppliedTotal[hash] === undefined) {
                const count = await getLocalPlayCount(main);
                const existing = mergeStateRef.current.baselines?.[ourDeviceIdRef.current]?.[hash];
                const ownPlays = merge.ownPlayCounts(mergeStateRef.current, ourDeviceIdRef.current);
                const need = merge.neededOwnBaseline(count, ownPlays[hash] || 0, existing);
                if (need > 0) {
                    try { await appendLocalEventLocked('baseline', { trackHash: hash, count: need }); } catch (e) { serr('beforeLocalPlay.baseline', e); }
                }
                metaRef.current.lastAppliedTotal[hash] = count;
                await saveMeta(metaRef.current);
            }
            const totals = merge.computePlayTotals(mergeStateRef.current);
            if (totals[hash]) {
                await applyTotalsToLocal({
                    totals: { [hash]: totals[hash] },
                    hashToSong: hashToSongRef.current,
                    lastAppliedTotal: metaRef.current.lastAppliedTotal,
                    ensureBaseline: async () => getLocalPlayCount(main),
                    onNegative: raiseOwnBaselineLocked,
                });
                await saveMeta(metaRef.current);
            }
            return hash;
        });
    }, [enqueue, appendLocalEventLocked, raiseOwnBaselineLocked]);

    const afterLocalPlay = useCallback(async (song, libSong, durationSec) => {
        if (!ENABLED_WHEN(prefsRef.current) || !ourDeviceIdRef.current) return;
        return enqueue(async () => {
            if (!ENABLED_WHEN(prefsRef.current)) return;
            const main = libSong || song;
            const hash = songToHashRef.current[main?.id];
            if (!hash) return;
            await appendLocalEventLocked('trackPlayed', {
                trackHash: hash,
                durationPlayedSec: Math.max(0, Number(durationSec) || 0),
                completedAtUnixMs: nowMs(),
            });
            const totals = merge.computePlayTotals(mergeStateRef.current);
            if (totals[hash]) metaRef.current.lastAppliedTotal[hash] = totals[hash].total;
            await saveMeta(metaRef.current);
            refreshPeers();
        });
    }, [enqueue, appendLocalEventLocked, refreshPeers]);

    // ------------------------------------------------------------------ hashing / baseline pass
    const runBaselinePass = useCallback(async () => {
        if (!ENABLED_WHEN(prefsRef.current) || !isAvailable) return;
        if (baselineActiveRef.current && baselineActiveRef.current === baselineRunIdRef.current) {
            slog(`fingerprint pass already running run=${baselineActiveRef.current}, not starting another`);
            return;
        }
        const myRun = ++baselineRunIdRef.current;
        baselineActiveRef.current = myRun;
        const stale = () => myRun !== baselineRunIdRef.current || !ENABLED_WHEN(prefsRef.current);
        slog(`fingerprint pass start run=${myRun}`);
        setHashing({ running: true, done: 0, total: 0 });
        let outcome = 'stopped';
        try {
            const lib = await scanLibrary();
            if (stale()) { outcome = 'cancelled before hashing'; return; }
            const songs = lib?.allSongs || [];
            const cache = metaRef.current.hashes;
            const total = songs.length;
            const hashedThisPass = new Set();
            setHashing({ running: true, done: 0, total });
            for (let i = 0; i < total; i++) {
                if (stale()) { outcome = `cancelled at ${i}/${total}`; break; }
                const song = songs[i];
                let hash = null;
                try { hash = await hashSong(song, cache); } catch (e) { serr('hashSong', e); hash = null; }
                if (hash) {
                    hashToSongRef.current[hash] = song;
                    songToHashRef.current[song.id] = hash;
                    hashedThisPass.add(hash);
                }
                if (i % 10 === 9 || i === total - 1) {
                    if (stale()) { outcome = `cancelled at ${i + 1}/${total}`; break; }
                    setHashing({ running: true, done: i + 1, total });
                    await enqueue(() => saveMeta(metaRef.current));
                    await delay(0);
                }
            }
            if (!stale() && outcome === 'stopped') {
                await enqueue(async () => {
                    if (stale()) return;
                    const ownId = ourDeviceIdRef.current;
                    // Counts are read NOW, not at the start of the pass: plays and remote changes may have
                    // happened during the minutes of hashing.
                    const hashedSongs = [...hashedThisPass].map((h) => hashToSongRef.current[h]).filter(Boolean);
                    const fresh = await getPlayCounts(hashedSongs).catch(() => ({}));
                    const before = merge.computePlayTotals(mergeStateRef.current);
                    const ownPlays = merge.ownPlayCounts(mergeStateRef.current, ownId);
                    const snapshotCounts = {};
                    for (const hash of hashedThisPass) {
                        const song = hashToSongRef.current[hash];
                        if (!song) continue;
                        const local = Math.max(0, Math.floor(Number(fresh?.[song.id] || 0)));
                        const first = metaRef.current.lastAppliedTotal[hash] === undefined;
                        // First contact: pending remote plays are not part of the local count yet.
                        const logged = first ? (ownPlays[hash] || 0) : (before[hash]?.plays || 0);
                        const need = merge.neededOwnBaseline(local, logged, mergeStateRef.current.baselines?.[ownId]?.[hash]);
                        if (need > 0) snapshotCounts[hash] = need;
                        if (first) metaRef.current.lastAppliedTotal[hash] = local;
                    }
                    const n = Object.keys(snapshotCounts).length;
                    if (n) {
                        try {
                            await appendLocalEventLocked('baselineSnapshot', { counts: snapshotCounts, capturedAtUnixMs: nowMs() });
                            slog(`baseline snapshot recorded songs=${n} run=${myRun}`);
                        } catch (e) { serr('baselineSnapshot', e); }
                    }
                    metaRef.current.baselineDone = true;
                    await saveMeta(metaRef.current);
                    const totals = merge.computePlayTotals(mergeStateRef.current);
                    await applyTotalsToLocal({
                        totals,
                        hashToSong: hashToSongRef.current,
                        lastAppliedTotal: metaRef.current.lastAppliedTotal,
                        ensureBaseline: async (hash, song) => getLocalPlayCount(song),
                        onNegative: raiseOwnBaselineLocked,
                    });
                    await saveMeta(metaRef.current);
                });
                outcome = 'done';
            }
        } catch (e) { serr('baselinePass', e); /* hashing is best-effort; sync still works for played tracks */ }
        finally {
            if (baselineActiveRef.current === myRun) baselineActiveRef.current = 0;
            slog(`fingerprint pass ${outcome} run=${myRun}`);
            if (myRun === baselineRunIdRef.current) setHashing((h) => ({ ...h, running: false }));
            refreshPeers();
        }
    }, [appendLocalEventLocked, enqueue, raiseOwnBaselineLocked, refreshPeers]);

    // ------------------------------------------------------------------ sending / protocol
    const send = useCallback((peerId, obj) => {
        if (!peerId || !ENABLED_WHEN(prefsRef.current) || !isAvailable) return Promise.resolve();
        try {
            return SyncNative.sendToPeer(peerId, JSON.stringify(obj)).catch((e) => { serr('send', e); });
        } catch (e) { serr('send.sync', e); return Promise.resolve(); }
    }, []);

    const peerIdForDevice = useCallback((deviceId) => {
        for (const c of connectionsRef.current.values()) {
            if (c.deviceId === deviceId && c.state === 'connected') return c.peerId;
        }
        return null;
    }, []);

    const pairingFor = useCallback((deviceId) => pairingsRef.current.find((p) => p.deviceId === deviceId) || null, []);

    // Commits a pairing only once BOTH screens have explicitly confirmed.
    // Each side stores the same fresh 256-bit secret in the Keychain under
    // the peer's deviceId, upgrades the live connection to a paired one, and
    // kicks off hello + first sync exchange.
    const finalizePairing = useCallback(async (peerId) => {
        const peer = pairPendingRef.current.get(peerId);
        if (!peer || peer.committed) return false;
        if (!(peer.localConfirmed && peer.peerConfirmed)) return false;
        const deviceId = peer.deviceId;
        if (!deviceId || !peer.secret) return false;
        peer.committed = true;
        const name = peer.name || 'Device';
        try { await SyncNative.keychainSet(SYNC_PEER_SECRET_PREFIX + deviceId, peer.secret); } catch (e) { serr('finalizePairing', e); }
        const record = { deviceId, name, pairedAtUnixMs: nowMs() };
        const next = [...pairingsRef.current.filter((p) => p.deviceId !== deviceId), record];
        setPairingsBoth(next);
        await savePairings(next);
        try { await SyncNative.confirmPairing(peerId); } catch (e) { serr('finalizePairing', e); }
        const c = connectionsRef.current.get(peerId);
        if (c) {
            c.mode = 'paired';
            c.pairingCandidate = false;
        }
        peerBookingsRef.current[deviceId] = peerBookingsRef.current[deviceId] || {
            lastSeen: {}, seenLocalSeq: 0, updatedAtUnixMs: nowMs(),
        };
        await savePeerBookmarks(peerBookingsRef.current);
        pairPendingRef.current.delete(peerId);
        await send(peerId, { t: 'pairDone' });
        if (pairingModalRef.current?.peerId === peerId) setPairingModal(null);
        refreshPeers();
        await send(peerId, { t: 'hello', protocol: 1, deviceId: ourDeviceIdRef.current, deviceName: prefsRef.current.deviceName || '' });
        if (prefsRef.current.autoSync) {
            await send(peerId, { t: 'syncRequest', lastSeen: merge.bookmarkMap(mergeStateRef.current) });
        }
        return true;
    }, [refreshPeers, send]);

    const handleSyncRequest = useCallback(async (peerId, c, msg) => {
        const marks = msg.lastSeen && typeof msg.lastSeen === 'object' ? msg.lastSeen : {};
        // Peer's bookmark map tells us what it has seen from us AND from every
        // other device, so keep it for delta-file export and unsynced counts.
        peerBookingsRef.current[c.deviceId] = {
            ...(peerBookingsRef.current[c.deviceId] || {}),
            lastSeen: marks,
            seenLocalSeq: Number(marks[ourDeviceIdRef.current]) || 0,
            updatedAtUnixMs: nowMs(),
        };
        await savePeerBookmarks(peerBookingsRef.current);
        const missing = merge.eventsForPeer(mergeStateRef.current, marks);
        // Frames are limited to 4 MB and one lyrics event can be large, so batches are cut by size (and 200 events).
        const MAX_BATCH_BYTES = 512 * 1024;
        let batch = [];
        let batchBytes = 0;
        let sentBatches = 0;
        const flush = async (more) => {
            if (!batch.length) return;
            await send(peerId, { t: 'syncEvents', events: batch, more });
            sentBatches++;
            batch = [];
            batchBytes = 0;
        };
        for (let i = 0; i < missing.length; i++) {
            const size = JSON.stringify(missing[i]).length;
            if (batch.length && (batchBytes + size > MAX_BATCH_BYTES || batch.length >= 200)) await flush(true);
            batch.push(missing[i]);
            batchBytes += size;
        }
        await flush(false);
        slog(`sent events to peer=${String(peerId).slice(0, 8)} events=${missing.length} batches=${sentBatches}`);
        await send(peerId, { t: 'syncDone', lastSeen: merge.bookmarkMap(mergeStateRef.current) });
        refreshPeers();
    }, [refreshPeers, send]);

    // ------------------------------------------------------------------ live session helpers
    const buildSnapshot = useCallback(async () => {
        const pb = playbackRef.current;
        const track = pb?.currentTrack || null;
        const hash = track ? (songToHashRef.current[track.id] || null) : null;
        let progress = { position: 0, duration: 0 };
        try { progress = await AudioEngine.getProgress(); } catch (e) { serr('buildSnapshot', e); }
        let queue = [];
        try { queue = await AudioEngine.getQueue(); } catch (e) { serr('buildSnapshot', e); }
        let st = null;
        try { st = await AudioEngine.getState(); } catch (e) { serr('buildSnapshot', e); }
        const isPlaying = st === PlaybackStateEnum.Playing || st === PlaybackStateEnum.Buffering;
        let rate = 1;
        try { rate = Number(AudioEngine.getLastPlaybackRate?.() ?? 1) || 1; } catch (e) { serr('buildSnapshot', e); }
        await initUptime();
        const anchor = localUptimeSec();
        const activeQueue = (queue || []).slice(0, 200).map((t, i) => ({
            queueItemId: t._qid || `${t.id}#${i}`,
            trackHash: songToHashRef.current[t.id] || null,
            title: t.title || '',
            artist: t.artist || '',
            duration: Number(t.duration) || 0,
        }));
        return {
            hostDeviceId: ourDeviceIdRef.current,
            hostName: prefsRef.current.deviceName || '',
            trackHash: hash,
            isPlaying,
            positionSeconds: Number(progress?.position) || 0,
            anchorHostUptimeSec: anchor,
            playbackRate: rate,
            durationSec: Number(progress?.duration) || Number(track?.duration) || 0,
            activeQueue,
            queueRevision: snapshotRevRef.current,
            currentTrackTitle: track?.title || '',
            currentTrackArtist: track?.artist || '',
        };
    }, []);

    const sendSnapshot = useCallback(async (peerId) => {
        if (!peerId || !ENABLED_WHEN(prefsRef.current)) return;
        snapshotRevRef.current += 1;
        const snap = await buildSnapshot();
        lastHostSnapshotRef.current = snap;
        await send(peerId, { t: 'snapshot', snapshot: snap });
    }, [buildSnapshot, send]);

    const scheduleSnapshot = useCallback((peerId) => {
        if (!peerId) return;
        if (snapshotDebounceRef.current) clearTimeout(snapshotDebounceRef.current);
        snapshotDebounceRef.current = setTimeout(() => {
            snapshotDebounceRef.current = null;
            sendSnapshot(peerId).catch((e) => serr('scheduleSnapshot', e));
        }, 120);
    }, [sendSnapshot]);

    const stopHostWatchers = useCallback(() => {
        for (const un of hostSubsRef.current) { try { un(); } catch { } }
        hostSubsRef.current = [];
        for (const t of hostTimersRef.current) { try { clearTimeout(t); clearInterval(t); } catch { } }
        hostTimersRef.current = [];
        if (snapshotDebounceRef.current) { try { clearTimeout(snapshotDebounceRef.current); } catch { } snapshotDebounceRef.current = null; }
    }, []);

    const stopRemoteTimers = useCallback(() => {
        for (const t of pingTimersRef.current) { try { clearTimeout(t); clearInterval(t); } catch { } }
        pingTimersRef.current = [];
    }, []);

    const startHostWatchers = useCallback((peerId) => {
        stopHostWatchers();
        const onChange = () => scheduleSnapshot(peerId);
        try {
            hostSubsRef.current.push(AudioEngine.addEventListener(AudioEvent.PlaybackState, onChange));
            hostSubsRef.current.push(AudioEngine.addEventListener(AudioEvent.PlaybackTrackChanged, onChange));
            hostSubsRef.current.push(AudioEngine.addEventListener(AudioEvent.RemoteSeek, onChange));
            // Detect a scrub that bypassed the JS seek helper by comparing the
            // reported position with what the last snapshot predicted; only
            // send when it actually diverged (no per-progress streaming).
            hostSubsRef.current.push(AudioEngine.addEventListener(AudioEvent.PlaybackProgressUpdated, (p) => {
                const last = lastHostSnapshotRef.current;
                if (!last || !last.isPlaying) return;
                const expected = clock.interpolatePosition(
                    { isPlaying: true, positionSeconds: last.positionSeconds, anchorHostUptimeSec: last.anchorHostUptimeSec, playbackRate: last.playbackRate },
                    localUptimeSec(), 0);
                if (Math.abs((Number(p?.position) || 0) - expected) > 1.5) scheduleSnapshot(peerId);
            }));
        } catch (e) { serr('onChange', e); }
    }, [scheduleSnapshot, stopHostWatchers]);

    const endSessionLocal = useCallback((notifyPeer) => {
        const sess = sessionRef.current;
        if (notifyPeer && sess.peerId) send(sess.peerId, { t: 'sessionEnd' });
        stopHostWatchers();
        stopRemoteTimers();
        lastHostSnapshotRef.current = null;
        setSession({ active: false, role: null, peerId: null, peerDeviceId: null, peerName: '', snapshot: null, offsetSec: 0 });
        refreshPeers();
    }, [refreshPeers, send, stopHostWatchers, stopRemoteTimers]);

    const pingTimersRefForSession = pingTimersRef;

    const startRemotePings = useCallback((peerId) => {
        stopRemoteTimers();
        const samples = [];
        const doRound = async () => {
            if (!sessionRef.current.active || sessionRef.current.role !== 'remote') return;
            await initUptime();
            for (let i = 0; i < 4; i++) {
                if (!sessionRef.current.active || sessionRef.current.role !== 'remote') return;
                send(peerId, { t: 'ping', t0: localUptimeSec() });
                await delay(180);
            }
        };
        doRound();
        pingTimersRefForSession.current.push(setInterval(doRound, 30000));
        pingSamplesRef.current = samples;
    }, [send, stopRemoteTimers]);

    // ------------------------------------------------------------------ remote control (Host side)
    const findSongByHash = useCallback((hash) => hashToSongRef.current[hash] || null, []);

    const hostControlError = useCallback((peerId, code, extra) => {
        send(peerId, { t: 'controlError', code, ...(extra || {}) });
    }, [send]);

    const applyRemoteControl = useCallback(async (peerId, msg) => {
        const pb = playbackRef.current;
        try {
            switch (msg.action) {
                case 'play':
                case 'resume':
                    await AudioEngine.play();
                    break;
                case 'pause':
                    await AudioEngine.pause();
                    break;
                case 'seek': {
                    const pos = Number(msg.positionSeconds);
                    if (Number.isFinite(pos) && pos >= 0) await AudioEngine.seekTo(pos);
                    break;
                }
                case 'skipNext':
                    await AudioEngine.skipToNext();
                    break;
                case 'skipPrevious':
                    await AudioEngine.skipToPrevious();
                    break;
                case 'playTrack': {
                    const song = findSongByHash(msg.trackHash);
                    if (!song) { hostControlError(peerId, 'trackMissingLocally', { trackHash: msg.trackHash }); break; }
                    const ctxHashes = Array.isArray(msg.queueContext)
                        ? [...new Set(msg.queueContext.filter((h) => typeof h === 'string' && h))]
                        : [];
                    if (ctxHashes.length) {
                        const songs = [];
                        const seen = new Set();
                        for (const h of ctxHashes) {
                            const s = findSongByHash(h);
                            if (s && !seen.has(s.id)) { songs.push(s); seen.add(s.id); }
                        }
                        const at = songs.findIndex((s) => s.id === song.id);
                        const ordered = at > 0 ? [...songs.slice(at), ...songs.slice(0, at)] : songs;
                        if (ordered.length) {
                            await pb.playPlaylistOrdered({
                                path: `remote:${peerId}:${Date.now()}`,
                                name: 'Remote Queue',
                                songs: ordered,
                            }, ordered);
                            break;
                        }
                    }
                    let queue = [];
                    try { queue = await AudioEngine.getQueue(); } catch (e) { serr('applyRemoteControl', e); }
                    let idx = (queue || []).findIndex((t) => t.id === song.id);
                    if (idx < 0) {
                        await pb.addToQueue(song, 'Remote');
                        await delay(250);
                        queue = await AudioEngine.getQueue();
                        idx = (queue || []).findIndex((t) => t.id === song.id);
                    }
                    if (idx >= 0) await pb.jumpToQueueIndex(idx);
                    else hostControlError(peerId, 'couldNotQueue', { trackHash: msg.trackHash });
                    break;
                }
                case 'enqueue': {
                    const song = findSongByHash(msg.trackHash);
                    if (!song) { hostControlError(peerId, 'trackMissingLocally', { trackHash: msg.trackHash }); break; }
                    if (msg.mode === 'append') await pb.appendToQueue(song, 'Remote');
                    else await pb.addToQueue(song, 'Remote');
                    break;
                }
                case 'removeQueueItem': {
                    const queue = await AudioEngine.getQueue();
                    const qid = msg.queueItemId;
                    let idx = (queue || []).findIndex((t) => t._qid && t._qid === qid);
                    if (idx < 0) idx = (queue || []).findIndex((t, i) => `${t.id}#${i}` === qid);
                    if (idx >= 0) {
                        const realQid = queue[idx]?._qid || null;
                        await pb.removeFromQueue(idx, realQid);
                    }
                    break;
                }
                case 'moveQueueItem': {
                    const from = Number(msg.fromIndex);
                    const to = Number(msg.toIndex);
                    if (Number.isInteger(from) && Number.isInteger(to)) await pb.moveInQueue(from, to);
                    break;
                }
                case 'requestSnapshot':
                    break;
                default:
                    break;
            }
        } catch (e) {
            hostControlError(peerId, 'commandFailed', { action: msg.action, message: String(e?.message || e) });
        }
        scheduleSnapshot(peerId);
    }, [findSongByHash, hostControlError, scheduleSnapshot]);

    // ------------------------------------------------------------------ peer messages
    const handlePairMessage = useCallback(async (peerId, msg, ident) => {
        const pending = pairPendingRef.current;
        const secretLooksValid = (s) => typeof s === 'string' && s.length >= 40 && s.length <= 64 && /^[A-Za-z0-9+/=]+$/.test(s);

        if (msg.t === 'pairHello') {
            // Host side: remote sent its identity + freshly generated long-term secret.
            const deviceId = String(msg.deviceId || '');
            const secret = String(msg.secret || '');
            if (!deviceId || !secretLooksValid(secret)) return;
            const existing = pending.get(peerId) || { peerId, role: 'host' };
            const peer = {
                ...existing,
                deviceId,
                name: String(msg.deviceName || ident?.name || 'Device'),
                secret,
                localConfirmed: !!existing.localConfirmed,
                peerConfirmed: false,
                committed: false,
            };
            pending.set(peerId, peer);
            send(peerId, { t: 'pairWait', deviceId: ourDeviceIdRef.current, deviceName: prefsRef.current.deviceName || '' });
            setPairingModal({
                kind: 'pair-confirm', peerId, deviceId: peer.deviceId, name: peer.name, role: 'host',
                localConfirmed: !!peer.localConfirmed,
            });
            return;
        }
        if (msg.t === 'pairWait') {
            const peer = [...pending.values()].find((p) => p.peerId === peerId);
            if (peer) {
                peer.name = String(msg.deviceName || peer.name || 'Device');
                peer.deviceId = peer.deviceId || String(msg.deviceId || '');
            }
            return;
        }
        if (msg.t === 'pairConfirm') {
            const peer = pending.get(peerId);
            if (!peer) return;
            peer.peerConfirmed = true;
            await finalizePairing(peerId);
            return;
        }
        if (msg.t === 'pairDone') {
            const peer = pending.get(peerId);
            if (peer) {
                peer.peerConfirmed = true;
                await finalizePairing(peerId);
            }
            return;
        }
    }, [finalizePairing, send]);

    const handleSessionMessage = useCallback(async (peerId, c, msg) => {
        const peerDeviceId = c.deviceId || msg.peerDeviceId;
        switch (msg.t) {
            case 'sessionRequest': {
                if (!prefsRef.current.liveControl) { send(peerId, { t: 'sessionDenied', reason: 'disabled' }); return; }
                const cur = sessionRef.current;
                if (cur.active && cur.peerId && cur.peerId !== peerId) {
                    send(peerId, { t: 'sessionDenied', reason: 'busy' });
                    return;
                }
                stopHostWatchers();
                stopRemoteTimers();
                await initUptime();
                setSession({ active: true, role: 'host', peerId, peerDeviceId, peerName: c.name || 'Device', snapshot: null, offsetSec: 0 });
                send(peerId, { t: 'sessionAccept', hostDeviceId: ourDeviceIdRef.current, hostName: prefsRef.current.deviceName || '' });
                startHostWatchers(peerId);
                scheduleSnapshot(peerId);
                refreshPeers();
                return;
            }
            case 'sessionAccept': {
                const sess = sessionRef.current;
                if (sess.active && sess.role === 'remote' && sess.peerId === peerId) return;
                await initUptime();
                setSession({
                    active: true, role: 'remote', peerId, peerDeviceId,
                    peerName: String(msg.hostName || c.name || 'Host'),
                    snapshot: null, offsetSec: 0,
                });
                startRemotePings(peerId);
                send(peerId, { t: 'control', action: 'requestSnapshot' });
                refreshPeers();
                return;
            }
            case 'sessionDenied':
                pendingSessionRef.current = null;
                setErrorBanner(msg.reason === 'busy'
                    ? 'The other device is already controlling or being controlled by another device.'
                    : 'The other device declined live control.');
                return;
            case 'sessionEnd': {
                stopHostWatchers();
                stopRemoteTimers();
                if (sessionRef.current.peerId === peerId) {
                    setSession({ active: false, role: null, peerId: null, peerDeviceId: null, peerName: '', snapshot: null, offsetSec: 0 });
                }
                refreshPeers();
                return;
            }
            case 'ping': {
                const t1 = localUptimeSec();
                send(peerId, { t: 'pong', t0: Number(msg.t0) || 0, t1, t2: localUptimeSec() });
                return;
            }
            case 'pong': {
                const t3 = localUptimeSec();
                const sample = { t0: Number(msg.t0), t1: Number(msg.t1), t2: Number(msg.t2), t3 };
                const arr = pingSamplesRef.current;
                arr.push(sample);
                if (arr.length > 12) arr.splice(0, arr.length - 12);
                // Estimate from the most recent 4-sample round.
                const est = clock.estimateClockOffset(arr.slice(-4));
                if (sessionRef.current.active && sessionRef.current.role === 'remote') {
                    setSession({ ...sessionRef.current, offsetSec: est.offsetSec });
                }
                return;
            }
            case 'snapshot': {
                const snap = msg.snapshot;
                if (!snap) return;
                if (pendingTakeOverRef.current) {
                    const pending = pendingTakeOverRef.current;
                    pendingTakeOverRef.current = null;
                    const rawQueue = Array.isArray(snap.activeQueue) ? snap.activeQueue : [];
                    const missing = [];
                    const found = new Map();
                    for (const qi of rawQueue) {
                        if (!qi.trackHash) { missing.push({ trackHash: null, title: qi.title || 'Unknown', artist: qi.artist || '' }); continue; }
                        const song = hashToSongRef.current[qi.trackHash];
                        if (song) {
                            if (!found.has(qi.trackHash)) found.set(qi.trackHash, song);
                        } else {
                            missing.push({ trackHash: qi.trackHash, title: qi.title || '', artist: qi.artist || '' });
                        }
                    }
                    const startRaw = snap.trackHash ? rawQueue.findIndex((qi) => qi.trackHash === snap.trackHash) : -1;
                    const rotatedQueue = startRaw > 0 ? [...rawQueue.slice(startRaw), ...rawQueue.slice(0, startRaw)] : rawQueue;
                    const songs = [];
                    const seenIds = new Set();
                    for (const qi of rotatedQueue) {
                        const song = qi.trackHash ? found.get(qi.trackHash) : null;
                        if (song && !seenIds.has(song.id)) { songs.push(song); seenIds.add(song.id); }
                    }
                    setTakeover({
                        peerName: pending.peerName || c.name || 'Host',
                        missing,
                        played: songs.length,
                        at: nowMs(),
                    });
                    if (songs.length) {
                        try {
                            const synthetic = {
                                path: `remote:${peerDeviceId || peerId}:${nowMs()}`,
                                name: `From ${pending.peerName || c.name || 'Host'}`,
                                songs,
                            };
                            await playbackRef.current.playPlaylistOrdered(synthetic, songs);
                            const targetPos = Math.max(0, Number(snap.positionSeconds) || 0);
                            const shouldPlay = !!snap.isPlaying;
                            (async () => {
                                // Wait for the native track to actually load before seeking.
                                const deadline = Date.now() + 4000;
                                while (Date.now() < deadline) {
                                    const p = await AudioEngine.getProgress().catch(() => null);
                                    if (p && Number(p.duration) > 0) break;
                                    await delay(100);
                                }
                                try { await AudioEngine.seekTo(targetPos); } catch (e) { serr('handleSessionMessage', e); }
                                if (!shouldPlay) { try { await AudioEngine.pause(); } catch (e) { serr('handleSessionMessage', e); } }
                            })().catch((e) => serr('handleSessionMessage', e));
                        } catch (e) { serr('handleSessionMessage', e); }
                    }
                    return;
                }
                if (!sessionRef.current.active || sessionRef.current.role !== 'remote' || sessionRef.current.peerId !== peerId) return;
                const nextSess = { ...sessionRef.current, snapshot: snap, peerName: String(snap.hostName || sessionRef.current.peerName || 'Host') };
                setSession(nextSess);
                if (snap.trackHash) apiRef.current.ensureRemoteLyrics(snap.trackHash);
                return;
            }
            case 'control':
                await applyRemoteControl(peerId, msg);
                return;
            case 'controlError': {
                if (msg.code === 'trackMissingLocally') {
                    setErrorBanner('That song is not stored on the other device.');
                } else {
                    setErrorBanner(msg.message || 'The other device could not run that command.');
                }
                return;
            }
            case 'lyricsRequest': {
                const hash = String(msg.trackHash || '');
                const song = findSongByHash(hash);
                if (!song) {
                    send(peerId, { t: 'lyricsResponse', trackHash: hash, entries: null, error: 'trackMissingLocally' });
                    return;
                }
                let entries = null;
                try { entries = await getLyrics(song); } catch { entries = null; }
                send(peerId, { t: 'lyricsResponse', trackHash: hash, entries: entries || null });
                return;
            }
            case 'lyricsResponse': {
                const hash = String(msg.trackHash || '');
                if (!hash) return;
                const next = { ...lyricsByHashRef.current, [hash]: { entries: Array.isArray(msg.entries) ? msg.entries : null, source: 'host' } };
                lyricsByHashRef.current = next;
                setLyricsByHash(next);
                return;
            }
            case 'takeOverRequest': {
                const snap = await buildSnapshot();
                send(peerId, { t: 'snapshot', snapshot: snap });
                return;
            }
            default:
                return;
        }
    }, [applyRemoteControl, buildSnapshot, findSongByHash, refreshPeers, scheduleSnapshot, send, startHostWatchers, startRemotePings, stopHostWatchers, stopRemoteTimers]);

    const handleProtocolMessage = useCallback(async (peerId, msg) => {
        const c = connectionsRef.current.get(peerId) || { peerId, deviceId: '', name: '' };
        if (msg.t === 'pairHello' || msg.t === 'pairWait' || msg.t === 'pairConfirm' || msg.t === 'pairDone') {
            // Pairing messages belong only to a pairing session/local pairing
            // candidate connection; never let an already-paired connection
            // re-open pairing by sending these.
            const pairingConn = c.mode === 'pair' || c.pairingCandidate === true || pairPendingRef.current.has(peerId);
            if (!pairingConn) return;
            await handlePairMessage(peerId, msg, c);
            return;
        }
        if (msg.t === 'hello') {
            const claimed = String(msg.deviceId || '');
            if (c.deviceId && claimed && c.deviceId !== claimed) return;
            const deviceId = c.deviceId || claimed;
            if (!deviceId) return;
            if (!c.deviceId || c.mode === 'pair' || c.pairingCandidate === true) c.deviceId = deviceId;
            c.name = String(msg.deviceName || c.name || 'Device');
            connectionsRef.current.set(peerId, c);
            // Trust follows the stored pairing record, not the native mode bit.
            if (!pairingFor(deviceId)) return;
            refreshPeers();
            if (prefsRef.current.autoSync) {
                send(peerId, { t: 'syncRequest', lastSeen: merge.bookmarkMap(mergeStateRef.current) });
            }
            return;
        }
        // Sync messages are only accepted from paired devices.
        const paired = !!(c.deviceId && pairingFor(c.deviceId));
        if (!paired) return;
        switch (msg.t) {
            case 'syncRequest':
                await handleSyncRequest(peerId, c, msg);
                return;
            case 'syncEvents': {
                await applyIncomingEvents(msg.events || []);
                // Tell the sender which of its events we have now committed so
                // its "unsynced changes" count and next delta are accurate.
                await send(peerId, { t: 'syncAck', lastSeen: merge.bookmarkMap(mergeStateRef.current) });
                return;
            }
            case 'syncDone':
            case 'syncAck': {
                const marks = msg.lastSeen && typeof msg.lastSeen === 'object' ? msg.lastSeen : {};
                const dev = c.deviceId;
                peerBookingsRef.current[dev] = {
                    ...(peerBookingsRef.current[dev] || {}),
                    lastSeen: marks,
                    seenLocalSeq: Number(marks[ourDeviceIdRef.current]) || 0,
                    updatedAtUnixMs: nowMs(),
                };
                lastSyncRef.current[dev] = nowMs();
                await Promise.all([
                    savePeerBookmarks(peerBookingsRef.current),
                    saveLastSync(lastSyncRef.current),
                ]);
                refreshPeers();
                return;
            }
            case 'sessionRequest':
            case 'sessionAccept':
            case 'sessionDenied':
            case 'sessionEnd':
            case 'ping':
            case 'pong':
            case 'snapshot':
            case 'control':
            case 'controlError':
            case 'lyricsRequest':
            case 'lyricsResponse':
            case 'takeOverRequest':
                await handleSessionMessage(peerId, c, msg);
                return;
            default:
                return;
        }
    }, [applyIncomingEvents, handlePairMessage, handleSessionMessage, handleSyncRequest, pairingFor, refreshPeers, send]);

    // ------------------------------------------------------------------ native event wiring
    const handleNativeEvent = useCallback(async (event, data) => {
        if (!ENABLED_WHEN(prefsRef.current)) return;
        switch (event) {
            case EVENTS.PEER_FOUND: {
                const peerId = data?.peerId;
                if (!peerId) return;
                discoveredRef.current.set(peerId, data);
                // Only auto-connect to devices we already have a long-term
                // secret for (paired). Pairing connections are user-driven.
                const known = data?.paired || (data?.deviceId && pairingFor(data.deviceId));
                if (known) {
                    try { await SyncNative.connectPeer(peerId); } catch (e) { serr('handleNativeEvent', e); }
                }
                return;
            }
            case EVENTS.PEER_LOST: {
                const peerId = data?.peerId;
                if (peerId) discoveredRef.current.delete(peerId);
                return;
            }
            case EVENTS.CONNECTION_STATE: {
                const peerId = data?.peerId;
                if (!peerId) return;
                const state = data?.state;
                if (state === 'connected') {
                    const mode = data?.mode === 'paired' ? 'paired' : 'pair';
                    const pairingCandidate = data?.pairingCandidate === true;
                    const c = {
                        peerId,
                        deviceId: data?.deviceId || '',
                        name: data?.deviceName || 'Device',
                        state: 'connected',
                        mode,
                        pairingCandidate,
                    };
                    connectionsRef.current.set(peerId, c);
                    if (mode === 'pair') {
                        // Only the initiating (remote) side generates the fresh
                        // secret and sends pairHello. The host waits for it.
                        if (data?.initiated === true) {
                            try {
                                const secret = await SyncNative.randomBytesBase64(32);
                                const peer = {
                                    peerId, deviceId: c.deviceId || '', name: c.name,
                                    secret, localConfirmed: false, peerConfirmed: false, committed: false, role: 'remote',
                                };
                                pairPendingRef.current.set(peerId, peer);
                                await send(peerId, {
                                    t: 'pairHello',
                                    deviceId: ourDeviceIdRef.current,
                                    deviceName: prefsRef.current.deviceName || '',
                                    secret,
                                });
                                setPairingModal({
                                    kind: 'pair-confirm', peerId,
                                    deviceId: c.deviceId || '', name: c.name, role: 'remote',
                                    localConfirmed: false,
                                });
                            } catch (e) { serr('handleNativeEvent', e); }
                        }
                    } else if (!pairingCandidate) {
                        send(peerId, {
                            t: 'hello', protocol: 1,
                            deviceId: ourDeviceIdRef.current,
                            deviceName: prefsRef.current.deviceName || '',
                        });
                    }
                    refreshPeers();
                } else if (state === 'disconnected' || state === 'failed') {
                    connectionsRef.current.delete(peerId);
                    pairPendingRef.current.delete(peerId);
                    const sess = sessionRef.current;
                    if (sess.active && sess.peerId === peerId) endSessionLocal(false);
                    refreshPeers();
                }
                return;
            }
            case EVENTS.MESSAGE: {
                const peerId = data?.peerId;
                if (!peerId) return;
                const ident = connectionsRef.current.get(peerId);
                if (ident) {
                    // Identity may only be learned while unknown or during a
                    // pairing session; an established paired connection must not
                    // be re-labelled by later frames.
                    const mayLearn = !ident.deviceId || ident.mode === 'pair' || ident.pairingCandidate === true;
                    if (mayLearn && data.deviceId) ident.deviceId = data.deviceId;
                    if ((!ident.name || ident.name === 'Device' || ident.mode === 'pair' || ident.pairingCandidate === true) && data.deviceName) {
                        ident.name = data.deviceName;
                    }
                }
                let msg = null;
                try {
                    msg = typeof data.json === 'string' ? JSON.parse(data.json) : data.json;
                } catch { return; }
                if (msg && typeof msg.t === 'string') await handleProtocolMessage(peerId, msg);
                return;
            }
            case EVENTS.LOCAL_NETWORK_DENIED:
                setLocalNetworkDenied(true);
                return;
            case EVENTS.ERROR:
                setErrorBanner(String(data?.message || data?.code || 'Sync error'));
                return;
            case EVENTS.PATH_CHANGED:
                if (prefsRef.current.autoSync) syncWithPeers();
                return;
            default:
                return;
        }
    }, [endSessionLocal, handleProtocolMessage, pairingFor, refreshPeers, send, syncWithPeers]);

    const dispatchNativeEvent = useCallback((event, data) => {
        try {
            const short = (v) => String(v || '').slice(0, 8);
            if (event === EVENTS.MESSAGE) {
                const raw = data?.data ?? data?.message ?? data?.payload;
                slog(`msg in peer=${short(data?.peerId)} bytes=${typeof raw === 'string' ? raw.length : '?'}`);
            } else if (event === EVENTS.CONNECTION_STATE) {
                slog(`connection peer=${short(data?.peerId)} state=${data?.state} mode=${data?.mode || '-'} initiated=${data?.initiated === true} error=${data?.error || data?.code || '-'}`);
            } else if (event === EVENTS.PEER_FOUND || event === EVENTS.PEER_LOST) {
                slog(`${event} peer=${short(data?.peerId)} paired=${data?.paired === true}`);
            } else {
                slog(`native ${event} code=${data?.code || '-'} msg=${String(data?.message || data?.reason || '').slice(0, 120)}`);
            }
        } catch (e) { serr('short', e); }
        handleNativeEvent(event, data).catch((e) => serr(`native.${event}`, e));
    }, [handleNativeEvent]);

    const attachNativeListeners = useCallback(() => {
        const subs = [];
        const add = (evt, key) => subs.push(subscribe(evt, (payload) => dispatchNativeEvent(key, payload)));
        add(EVENTS.PEER_FOUND, EVENTS.PEER_FOUND);
        add(EVENTS.PEER_LOST, EVENTS.PEER_LOST);
        add(EVENTS.CONNECTION_STATE, EVENTS.CONNECTION_STATE);
        add(EVENTS.MESSAGE, EVENTS.MESSAGE);
        add(EVENTS.LOCAL_NETWORK_DENIED, EVENTS.LOCAL_NETWORK_DENIED);
        add(EVENTS.ERROR, EVENTS.ERROR);
        add(EVENTS.PATH_CHANGED, EVENTS.PATH_CHANGED);
        listenersRef.current = subs;
    }, [dispatchNativeEvent]);

    const detachNativeListeners = useCallback(() => {
        for (const un of listenersRef.current) { try { un(); } catch { } }
        listenersRef.current = [];
        if (appStateSubRef.current) { try { appStateSubRef.current.remove(); } catch { } appStateSubRef.current = null; }
    }, []);

    // ------------------------------------------------------------------ start / stop (strict gate)
    const stopEverything = useCallback(async () => {
        baselineRunIdRef.current += 1; // any running fingerprint pass sees a new id and stops
        detachNativeListeners();
        stopHostWatchers();
        stopRemoteTimers();
        if (expiryTimerRef.current) { try { clearTimeout(expiryTimerRef.current); } catch { } expiryTimerRef.current = null; }
        if (startedRef.current) {
            startedRef.current = false;
            try { if (isAvailable) await SyncNative.stopTransport(); } catch (e) { serr('stopEverything', e); }
        }
        connectionsRef.current.clear();
        discoveredRef.current.clear();
        pairPendingRef.current.clear();
        setPairingModal(null);
        lastHostSnapshotRef.current = null;
        uptimeBase = null;
        setSession({ active: false, role: null, peerId: null, peerDeviceId: null, peerName: '', snapshot: null, offsetSec: 0 });
        setHashing({ running: false, done: 0, total: 0 });
        setSyncPlaybackHooks(null);
        refreshPeers();
    }, [detachNativeListeners, refreshPeers, stopHostWatchers, stopRemoteTimers]);

    const startEverything = useCallback(async () => {
        if (!ENABLED_WHEN(prefsRef.current)) return;
        if (!isAvailable) {
            setErrorBanner('Sync networking is not available in this build.');
            return;
        }
        attachNativeListeners();
        appStateSubRef.current = AppState.addEventListener('change', (next) => {
            if (!ENABLED_WHEN(prefsRef.current)) return;
            if (next === 'active') {
                try { SyncNative.refreshDiscovery(); } catch (e) { serr('startEverything', e); }
                if (prefsRef.current.autoSync) syncWithPeers();
            }
        });
        try {
            await SyncNative.startTransport({
                deviceId: ourDeviceIdRef.current,
                deviceName: prefsRef.current.deviceName || 'iPhone',
                p2p: prefsRef.current.p2pWifi === true,
                serviceType: SERVICE_TYPE,
            });
            // The toggle may have been switched off while startTransport was
            // still running. Never leave hooks/transport active in that case.
            if (!ENABLED_WHEN(prefsRef.current)) {
                try { await SyncNative.stopTransport(); } catch (e) { serr('startEverything', e); }
                return;
            }
            startedRef.current = true;
            setLocalNetworkDenied(false);
        } catch (e) {
            setErrorBanner(String(e?.message || e));
        }
        setSyncPlaybackHooks({
            active: true,
            before: beforeLocalPlay,
            after: afterLocalPlay,
        });
        refreshPeers();
        runBaselinePass();
    }, [afterLocalPlay, attachNativeListeners, beforeLocalPlay, refreshPeers, runBaselinePass, syncWithPeers]);

    useEffect(() => {
        let cancelled = false;
        (async () => {
            const p = await loadPrefs();
            const deviceId = await ensureDeviceId(p.deviceId);
            let deviceName = p.deviceName;
            if (!deviceName) {
                deviceName = await defaultDeviceName();
                try { await setPref('deviceName', deviceName); } catch (e) { serr('startEverything', e); }
            }
            const persisted = await loadPersisted();
            if (cancelled) return;
            ourDeviceIdRef.current = deviceId;
            mergeStateRef.current = persisted.mergeState;
            metaRef.current = persisted.meta;
            nextSeqRef.current = persisted.nextSeq;
            pairingsRef.current = persisted.pairings;
            peerBookingsRef.current = persisted.peerBookmarks;
            lastSyncRef.current = persisted.lastSync;
            // Rebuild hash->song and song->hash from library (hash-cache hits
            // are cheap; the background pass will fill misses when enabled).
            try {
                const lib = await scanLibrary();
                const songs = lib?.allSongs || [];
                for (const song of songs) {
                    const key = toStablePath(song.id);
                    const hit = metaRef.current.hashes?.[key];
                    if (hit?.hash) {
                        songToHashRef.current[song.id] = hit.hash;
                        if (!hashToSongRef.current[hit.hash]) hashToSongRef.current[hit.hash] = song;
                    }
                }
            } catch (e) { serr('startEverything', e); }
            if (cancelled) return;
            const nextPrefs = { ...p, deviceId, deviceName };
            prefsRef.current = nextPrefs;
            setPrefsState(nextPrefs);
            setPairingsState(persisted.pairings);
            setReady(true);
        })();
        return () => { cancelled = true; };
    }, []);

    // Master gate effect: only runs when ready. OFF ensures no native calls.
    useEffect(() => {
        if (!ready) return undefined;
        if (!prefs.enabled) {
            stopEverything();
            return undefined;
        }
        startEverything();
        return () => { stopEverything(); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [ready, prefs.enabled, prefs.p2pWifi, prefs.deviceName]);

    // Auto-sync toggle only affects whether we send syncRequest; live control
    // toggle is consulted at session-request time. No transport restart needed.
    useEffect(() => {
        if (!ready || !prefs.enabled) return;
        if (prefs.autoSync) syncWithPeers();
    }, [ready, prefs.enabled, prefs.autoSync, syncWithPeers]);

    // Host snapshot refresh when the local player state/queue changes.
    useEffect(() => {
        const sess = sessionRef.current;
        if (!sess.active || sess.role !== 'host' || !sess.peerId) return;
        scheduleSnapshot(sess.peerId);
    }, [playback.currentTrack?.id, playback.queueEpoch, playback.playbackRate, scheduleSnapshot]);

    // ------------------------------------------------------------------ public actions
    const setEnabled = useCallback(async (v) => {
        const next = { ...prefsRef.current, enabled: !!v };
        prefsRef.current = next;
        setPrefsState(next);
        await setPref('enabled', !!v);
    }, []);

    const setAutoSync = useCallback(async (v) => {
        const next = { ...prefsRef.current, autoSync: !!v };
        prefsRef.current = next;
        setPrefsState(next);
        await setPref('autoSync', !!v);
    }, []);

    const setLiveControl = useCallback(async (v) => {
        const next = { ...prefsRef.current, liveControl: !!v };
        prefsRef.current = next;
        setPrefsState(next);
        await setPref('liveControl', !!v);
    }, []);

    const setP2pWifi = useCallback(async (v) => {
        const next = { ...prefsRef.current, p2pWifi: !!v };
        prefsRef.current = next;
        setPrefsState(next);
        await setPref('p2pWifi', !!v);
    }, []);

    const setDeviceName = useCallback(async (name) => {
        const clean = String(name || '').slice(0, 60);
        const next = { ...prefsRef.current, deviceName: clean };
        prefsRef.current = next;
        setPrefsState(next);
        await setPref('deviceName', clean);
    }, []);

    const showPairingCode = useCallback(async () => {
        if (!ENABLED_WHEN(prefsRef.current) || !isAvailable) return;
        try {
            const r = await SyncNative.beginPairing(ourDeviceIdRef.current, prefsRef.current.deviceName || 'iPhone');
            const qrPayload = JSON.stringify({
                serviceName: r.serviceName, hostDeviceId: ourDeviceIdRef.current, nonce: r.nonce,
            });
            let qrUri = null;
            try {
                const dir = FileSystem.cacheDirectory || FileSystem.documentDirectory;
                qrUri = await SyncNative.makeQRCode(qrPayload, `${dir}sync-pair-${Date.now()}.png`);
            } catch (e) { serr('showPairingCode', e); }
            setPairingModal({
                kind: 'host-code',
                code: String(r.code),
                nonce: String(r.nonce),
                serviceName: String(r.serviceName),
                expiresAtMs: Number(r.expiresAtMs) || (nowMs() + 120000),
                qrUri,
                qrPayload,
            });
            if (expiryTimerRef.current) clearTimeout(expiryTimerRef.current);
            expiryTimerRef.current = setTimeout(() => {
                if (pairingModalRef.current?.kind === 'host-code') {
                    try { SyncNative.cancelPairing(''); } catch (e) { serr('showPairingCode', e); }
                    setPairingModal(null);
                }
            }, 120000);
        } catch (e) {
            setErrorBanner(String(e?.message || e));
        }
    }, []);

    const openEnterPairingCode = useCallback(() => {
        if (!ENABLED_WHEN(prefsRef.current) || !isAvailable) return;
        setPairingModal({ kind: 'remote-code', code: '', serviceName: '', hostDeviceId: '', nonce: '' });
    }, []);

    const updatePairingModal = useCallback((patch) => {
        if (!pairingModalRef.current) return;
        setPairingModal({ ...pairingModalRef.current, ...patch });
    }, []);

    const scanPairingQR = useCallback(async () => {
        try {
            const text = await SyncNative.scanQRCode();
            if (!text) return null;
            const parsed = JSON.parse(text);
            if (!parsed?.serviceName || !parsed?.hostDeviceId) return null;
            if (pairingModalRef.current?.kind === 'remote-code') {
                updatePairingModal({
                    serviceName: String(parsed.serviceName),
                    hostDeviceId: String(parsed.hostDeviceId),
                    nonce: String(parsed.nonce || ''),
                });
            }
            return parsed;
        } catch { return null; }
    }, [updatePairingModal]);

    const submitPairingCode = useCallback(async (code, meta) => {
        if (!ENABLED_WHEN(prefsRef.current) || !isAvailable) return false;
        const normalized = String(code || '').replace(/\D/g, '').slice(0, 6);
        if (normalized.length !== 6) {
            setErrorBanner('Enter the 6-digit pairing code.');
            return false;
        }
        const m = meta || pairingModalRef.current || {};
        try {
            await SyncNative.pairWithCode({
                serviceName: m.serviceName || '',
                hostDeviceId: m.hostDeviceId || '',
                nonce: m.nonce || '',
                code: normalized,
                deviceId: ourDeviceIdRef.current,
                deviceName: prefsRef.current.deviceName || 'iPhone',
            });
            // A fast connection may already have advanced us to the
            // confirmation screen; only show the waiting state if not.
            if (pairingModalRef.current?.kind === 'remote-code') {
                setPairingModal({ kind: 'remote-waiting', code: normalized });
            }
            return true;
        } catch (e) {
            setErrorBanner(String(e?.message || e));
            return false;
        }
    }, []);

    const confirmPairing = useCallback(async () => {
        const modal = pairingModalRef.current;
        if (!modal || modal.kind !== 'pair-confirm') return;
        const peer = pairPendingRef.current.get(modal.peerId);
        if (!peer || peer.localConfirmed) return;
        peer.localConfirmed = true;
        setPairingModal({ ...modal, localConfirmed: true });
        await send(modal.peerId, { t: 'pairConfirm' });
        await finalizePairing(modal.peerId);
    }, [finalizePairing, send]);

    const cancelPairing = useCallback(async () => {
        const modal = pairingModalRef.current;
        if (expiryTimerRef.current) { try { clearTimeout(expiryTimerRef.current); } catch { } expiryTimerRef.current = null; }
        const peerId = modal?.peerId || '';
        if (peerId) pairPendingRef.current.delete(peerId);
        try { await SyncNative.cancelPairing(peerId); } catch (e) { serr('cancelPairing', e); }
        setPairingModal(null);
    }, []);

    const unpair = useCallback(async (deviceId) => {
        const peerId = peerIdForDevice(deviceId);
        const next = pairingsRef.current.filter((p) => p.deviceId !== deviceId);
        setPairingsBoth(next);
        await savePairings(next);
        try { await SyncNative.keychainDelete(SYNC_PEER_SECRET_PREFIX + deviceId); } catch (e) { serr('unpair', e); }
        try { await SyncNative.unpairPeer(peerId || '', deviceId); } catch (e) { serr('unpair', e); }
        if (peerId) connectionsRef.current.delete(peerId);
        delete peerBookingsRef.current[deviceId];
        delete lastSyncRef.current[deviceId];
        await savePeerBookmarks(peerBookingsRef.current);
        await saveLastSync(lastSyncRef.current);
        if (sessionRef.current.peerDeviceId === deviceId) endSessionLocal(true);
        refreshPeers();
    }, [endSessionLocal, peerIdForDevice, refreshPeers]);

    const syncNow = useCallback(() => {
        if (!ENABLED_WHEN(prefsRef.current)) return;
        syncWithPeers();
    }, [syncWithPeers]);

    const exportDelta = useCallback(async (peerDeviceId) => {
        if (!ENABLED_WHEN(prefsRef.current) || !isAvailable) return null;
        const marks = peerDeviceId ? (peerBookingsRef.current[peerDeviceId]?.lastSeen || { [ourDeviceIdRef.current]: Number(peerBookingsRef.current[peerDeviceId]?.seenLocalSeq) || 0 }) : {};
        const events = merge.eventsForPeer(mergeStateRef.current, marks);
        let hmacKeyBase64 = null;
        if (peerDeviceId && pairingFor(peerDeviceId)) {
            try { hmacKeyBase64 = await SyncNative.keychainGet(SYNC_PEER_SECRET_PREFIX + peerDeviceId); } catch (e) { serr('exportDelta', e); }
        }
        const text = await buildDeltaFileText({
            events,
            senderDeviceId: ourDeviceIdRef.current,
            senderDeviceName: prefsRef.current.deviceName || '',
            fromBookmarkMap: merge.bookmarkMap(mergeStateRef.current),
            hmacKeyBase64,
        });
        const uri = await writeDeltaFile(text, `syslate-${prefsRef.current.deviceName || 'device'}`);
        await shareDeltaFile(uri);
        return uri;
    }, [pairingFor]);

    const importDelta = useCallback(async () => {
        if (!ENABLED_WHEN(prefsRef.current) || !isAvailable) return null;
        const text = await pickDeltaFile();
        if (!text) return null;
        const { envelope, verified } = await parseDeltaFileText(text, async (senderDeviceId) => {
            if (!pairingFor(senderDeviceId)) return null;
            try { return await SyncNative.keychainGet(SYNC_PEER_SECRET_PREFIX + senderDeviceId); } catch { return null; }
        });
        const result = await applyIncomingEvents(envelope.events);
        return {
            ...result,
            verified,
            summary: summarizeApplied(result),
            eventCount: envelope.events.length,
            senderDeviceId: envelope.senderDeviceId,
        };
    }, [applyIncomingEvents, pairingFor]);

    const repairCounts = useCallback(() => enqueue(async () => {
        const totals = merge.computePlayTotals(mergeStateRef.current);
        const res = await repairPlayCounts({ totals, hashToSong: hashToSongRef.current });
        slog(`playcount repair done raised=${res.raised} checked=${res.checked}`);
        return res;
    }), [enqueue]);

    const resetSyncState = useCallback(async () => {
        await stopEverything();
        await clearSyncState();
        mergeStateRef.current = merge.emptyState();
        metaRef.current = { lastAppliedTotal: {}, hashes: {}, baselineDone: false };
        // Keep nextSeqRef monotonic so reset events never collide with old ids
        // that peers may still remember.
        setPairingsBoth([]);
        peerBookingsRef.current = {};
        lastSyncRef.current = {};
        connectionsRef.current.clear();
        pendingTakeOverRef.current = null;
        pendingSessionRef.current = null;
        pingSamplesRef.current = [];
        snapshotRevRef.current = 0;
        setTakeover(null);
        lyricsByHashRef.current = {};
        setLyricsByHash({});
        setErrorBanner('');
        setLocalNetworkDenied(false);
        refreshPeers();
        if (ENABLED_WHEN(prefsRef.current)) {
            setTimeout(() => { if (ENABLED_WHEN(prefsRef.current)) startEverything(); }, 50);
        }
    }, [refreshPeers, startEverything, stopEverything]);

    // ------------------------------------------------------------------ session actions
    const requestRemoteControl = useCallback(async (deviceId) => {
        if (!ENABLED_WHEN(prefsRef.current) || !prefsRef.current.liveControl) return;
        const peerId = peerIdForDevice(deviceId);
        if (!peerId) { setErrorBanner('That device is not connected.'); return; }
        pendingSessionRef.current = { peerId, deviceId };
        await send(peerId, { t: 'sessionRequest', role: 'remote' });
    }, [peerIdForDevice, send]);

    const keepSeparate = useCallback((deviceId) => {
        // No session, no messages: silent sync continues.
        if (sessionRef.current.active && sessionRef.current.peerDeviceId === deviceId) endSessionLocal(true);
    }, [endSessionLocal]);

    const endSession = useCallback(() => {
        endSessionLocal(true);
    }, [endSessionLocal]);

    const sendRemoteControl = useCallback((action, args) => {
        const sess = sessionRef.current;
        if (!sess.active || sess.role !== 'remote' || !sess.peerId) return;
        send(sess.peerId, { t: 'control', action, ...(args || {}) });
    }, [send]);

    const requestTakeOver = useCallback(async (deviceId, name) => {
        if (!ENABLED_WHEN(prefsRef.current)) return;
        const peerId = peerIdForDevice(deviceId);
        if (!peerId) { setErrorBanner('That device is not connected.'); return; }
        pendingTakeOverRef.current = { peerId, peerDeviceId: deviceId, peerName: name };
        await send(peerId, { t: 'takeOverRequest' });
    }, [peerIdForDevice, send]);

    const localLyricsRequest = useCallback(async (hash) => {
        if (!hash) return;
        if (lyricsByHashRef.current[hash]) return;
        const song = hashToSongRef.current[hash];
        if (song) {
            let entries = null;
            try { entries = await getLyrics(song); } catch { entries = null; }
            if (entries && entries.length) {
                const next = { ...lyricsByHashRef.current, [hash]: { entries, source: 'local' } };
                lyricsByHashRef.current = next;
                setLyricsByHash(next);
                return;
            }
        }
        const sess = sessionRef.current;
        if (sess.active && sess.peerId) send(sess.peerId, { t: 'lyricsRequest', trackHash: hash });
    }, [send]);

    // Session entry point used by the session bar.
    const openRemoteLyrics = useCallback((hash) => apiRef.current.ensureRemoteLyrics(hash), []);

    apiRef.current = {
        send,
        ensureRemoteLyrics: localLyricsRequest,
        syncNow,
        openRemoteLyrics,
    };

    // ------------------------------------------------------------------ context value
    const value = useMemo(() => ({
        ready,
        nativeAvailable,
        enabled: prefs.enabled,
        deviceName: prefs.deviceName,
        deviceId: prefs.deviceId,
        deviceIdShort: prefs.deviceId ? String(prefs.deviceId).slice(0, 8) : '',
        autoSync: prefs.autoSync,
        liveControl: prefs.liveControl,
        p2pWifi: prefs.p2pWifi,
        pairings,
        peers,
        hashing,
        localNetworkDenied,
        errorBanner,
        pairingModal,
        session,
        takeover,
        lyricsByHash,
        // actions
        setEnabled,
        setAutoSync,
        setLiveControl,
        setP2pWifi,
        setDeviceName,
        showPairingCode,
        openEnterPairingCode,
        updatePairingModal,
        scanPairingQR,
        submitPairingCode,
        confirmPairing,
        cancelPairing,
        dismissError: () => setErrorBanner(''),
        openAppSettings: () => { try { SyncNative.openAppSettings(); } catch (e) { serr('openRemoteLyrics', e); } },
        unpair,
        syncNow,
        exportDelta,
        importDelta,
        resetSyncState,
        repairCounts,
        requestRemoteControl,
        keepSeparate,
        endSession,
        sendRemoteControl,
        requestTakeOver,
        clearTakeover: () => setTakeover(null),
        openRemoteLyrics,
        hashToSong: (hash) => hashToSongRef.current[hash] || null,
        localUptimeSec,
        interpolate: (snapshot, offsetSec, dur) => clock.interpolatePosition(
            snapshot,
            localUptimeSec() + (Number(offsetSec) || 0),
            dur
        ),
    }), [
        ready, nativeAvailable, prefs, pairings, peers, hashing, localNetworkDenied, errorBanner,
        pairingModal, session, takeover, lyricsByHash,
        setEnabled, setAutoSync, setLiveControl, setP2pWifi, setDeviceName,
        showPairingCode, openEnterPairingCode, updatePairingModal, scanPairingQR, submitPairingCode,
        confirmPairing, cancelPairing, unpair, syncNow, exportDelta, importDelta, resetSyncState, repairCounts,
        requestRemoteControl, keepSeparate, endSession, sendRemoteControl, requestTakeOver,
        openRemoteLyrics,
    ]);

    return <SyncContext.Provider value={value}>{children}</SyncContext.Provider>;
}
