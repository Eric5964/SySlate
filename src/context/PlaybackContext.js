import { setPlayingIdForSync, processPendingDeletes } from '../utils/mirrorSync';
import { isSyncPlaybackHooksActive, syncBeforeLocalPlay, syncAfterLocalPlay } from '../sync/playbackHook';
import * as FileSystem from 'expo-file-system';
import React, { createContext, useContext, useState, useCallback, useRef, useEffect, useMemo } from 'react';
import { AppState, Image } from 'react-native';
import AudioEngine, { Event, State, RepeatMode, noteDisplayFlipNow } from '../native/AudioEngine';
import { getPresetById, clampEQBand, BUILT_IN_PRESETS } from '../utils/eq';
import { getCustomPresets, getEQOverrides, getPreAmp, getBuiltinPreAmps, getSongEQ, setSongEQ, toStablePath, addListenedSeconds, getEQLayering, subscribeEQLayering, getPlaylistEQ, setPlaylistEQ } from '../utils/storage';
import { rebasePath } from '../utils/sessionPaths';
import { toNativeArrays, presetParamBands, clampPre } from '../utils/customEQ';
import { buildQueue, modeNeedsCounts, reassessPlan, reassessQueue } from '../utils/shuffle';
import { formatArtists, ARTIST_DISPLAY_MAX } from '../utils/artists';
import { getSortedOrder } from '../utils/sortedOrder';
import { usePreferences } from './PreferencesContext';
import { useLibrary } from './LibraryContext';
import { getPlayCounts, playCountKeyN, baseCountKeyN, setListenHooks } from '../utils/storage';
import { setBackWrapHandler, playWithRamp, pauseWithRamp, setPlayBlocked, isTransitionLocked, forceReleaseFade, preClaimFadeForFreshStart, fadeOutCurrentIfPlaying, queueAction, preemptForNewAction, waitForPreempt, setActionEpoch, getPreemptEpoch, isActionPreempted, releaseFadeById, restoreAfterPreemptIfSilenced } from '../services/PlaybackService';

// Thrown inside a Play/Shuffle/tap action that a newer one has replaced. Not an error.
const ACTION_SUPERSEDED = { superseded: true };
import { emitSkipPress } from '../utils/transportRamp';
import { withTimeout } from '../utils/withTimeout';
import {
    getShuffleMode, setShuffleMode, getShuffleOn as getShuffleOnStorage, setShuffleOn as setShuffleOnStorage,
    getEQPreset, setEQPreset,
    getSession, setSession, getLastSession, setLastSession, incrementPlayCount,
    getAudioRamp, getKeepPriorityOnPlaylistSwitch, getSkipRamp,
    getCrossfadeEnabled, getCrossfadeDurationSkip, getPlaybackRate, setPlaybackRateStored,
} from '../utils/storage';
import { extractEmbeddedArt, getCachedArt, getCachedArtFast, listArtUri, playerArtUri, subscribeArtUpdates } from '../utils/embeddedArt';
import { prefetchCover } from '../utils/coverPrefetch';
import { getLyrics } from '../utils/lyrics';
import { getProgressSeed, setProgressSeed } from '../utils/progressSeed';
import { setVizPending, clearVizPending } from '../utils/vizPending';
import { logWake } from '../utils/wakeWindow';
import { alignPriority, priorityUsedUp } from '../utils/priorityAlign';

const Ctx = createContext(null);

// Update-27 B7: duration trail. tag = the song's stored/library duration on the native queue copy passed with the
// event, engine = the length just measured from the file, matcher = the duration JS's progress matcher currently
// holds for the song (queue slot after any measured overwrite).
const fmtDur = (v) => (Number.isFinite(Number(v)) ? Number(v).toFixed(2) : '?');
const logDur = (stage, track, tag, engine, matcher) => {
    const title = track?.ourTitle ?? track?.title ?? track?.id ?? '?';
    const tagN = Number(tag) || 0;
    const engN = Number(engine) || 0;
    const mat = Number(matcher) || 0;
    console.log(`[DUR] ${stage} song=${title} tag=${fmtDur(tagN)} engine=${fmtDur(engN)} matcher=${fmtDur(mat)}`);
    if (tagN > 0 && engN > 0 && Math.abs(tagN - engN) > 2) {
        console.log(`[DUR] mismatch ${Math.abs(tagN - engN).toFixed(2)}s ${stage} song=${title} tag=${fmtDur(tagN)} engine=${fmtDur(engN)} matcher=${fmtDur(mat)}`);
    }
};

// Smart shuffle needs each song's play count to weight the order, and that
// lives in async storage, so every queue build goes through this.
//
// `prevTrack` is the song that plays right before this list starts (the last song of the
// round before, or the song playing now). Whatever the mode, the list is arranged so the same
// song (same title + artist, also across two files) never plays twice in a row.
const buildQueueAsync = async (tracks, mode, prevTrack) => {
    const opts = { keyOf: playCountKeyN, prevKey: prevTrack ? playCountKeyN(prevTrack) : undefined };
    if (modeNeedsCounts(mode)) {
        const counts = await getPlayCounts(tracks).catch(() => ({}));
        return buildQueue(tracks, mode, counts, opts);
    }
    return buildQueue(tracks, mode, {}, opts);
};

// The upcoming list is always filled up to the loaded window (25 songs). A shuffled round only keeps 75% of a
// playlist, so a small playlist can end up under that: another pass is built and appended until it is long enough.
// `songs` is the playlist the passes are drawn from; `mode` the order they are built in.
const UPCOMING_BUFFER = 25;
const padToBuffer = async (list, songs, mode, minLen = UPCOMING_BUFFER) => {
    let out = list;
    for (let guard = 0; out.length < minLen && songs?.length && guard < 6; guard++) {
        const more = await buildQueueAsync(songs, mode, out[out.length - 1]);
        if (!more.length) break;
        out = [...out, ...more];
    }
    return out;
};
// Same padding, also returning the logical round intervals (for Smart/Dumb
// reassessment). Each pass starts at its first index and remembers the song
// list it was drawn from.
const buildPaddedQueue = async (songs, mode, prevTrack, minLen = UPCOMING_BUFFER) => {
    const first = await buildQueueAsync(songs, mode, prevTrack);
    const rounds = first.length ? [{ start: 0, end: first.length, songs }] : [];
    let out = first;
    for (let guard = 0; out.length < minLen && songs?.length && guard < 6; guard++) {
        const more = await buildQueueAsync(songs, mode, out[out.length - 1]);
        if (!more.length) break;
        rounds.push({ start: out.length, end: out.length + more.length, songs });
        out = [...out, ...more];
    }
    return { list: out, rounds };
};
const shiftRounds = (rounds, offset) => rounds.map(r => ({ ...r, start: r.start + offset, end: r.end + offset }));


const setQueueLoop = async () => {
    // Used to require() react-native-track-player for the constant. That package was removed in 108, so the
    // require failed silently and the queue never looped (and the single-song loop button did nothing).
    try { await AudioEngine.setRepeatMode(RepeatMode.Queue); } catch { }
};

// Every track that ever gets added to the native queue gets a unique _qid
// stamped on at the moment it's added — not derived from song id or queue
// position, so it can never collide with (or be reassigned by) another
// track, including a genuine second copy of the same song sitting
// elsewhere in the queue. The queue view uses this as its row key instead
// of computing one from position/occurrence, which is what let promoting or
// removing one copy of a duplicated song visually affect a DIFFERENT copy —
// occurrence numbers shift when a duplicate gets added or removed earlier
// in the queue; this never does, because it isn't derived from anything
// that changes.
let qidCounter = 0;
// The counter starts over at 0 on every launch, while songs restored from the
// last session keep the ids they were given back then. A new song could
// therefore be handed an id a restored song already had, and the two rows
// acted as one (deleting one removed both). A per-launch prefix keeps them apart.
const QID_PREFIX = Date.now().toString(36);
const newQid = () => `q${QID_PREFIX}_${++qidCounter}`;
// A song added to the queue keeps its own id, so a shuffle change can tell that copy from the same song
// elsewhere in the queue (the native queue drops the `_appended` mark but keeps `_qid`).
const stampQid = (track) => ({ ...track, _qid: (track._appended && track._qid) || newQid() });
// Exported so SettingsScreen can re-apply immediately after editing whatever
// preset is currently active, instead of the change only taking effect the
// next time a preset gets selected.
// The preset that is assigned to the song that is playing, or else to the playlist it plays from (only
// while "EQ per playlist and song" is on, see eqOverride in the provider). It wins over whatever preset a
// caller asks for, so every place that re-applies the EQ (playlist start, editing a preset) honours it.
let eqOverrideId = null;
export async function applyEQPreset(id) {
    try {
        const [custom, overrides, builtinPre, legacyPre] = await Promise.all([getCustomPresets(), getEQOverrides(), getBuiltinPreAmps(), getPreAmp()]);
        // An assigned EQ wins, unless the preset it points to was deleted: then the current EQ plays instead of Flat.
        const exists = (x) => !!x && (BUILT_IN_PRESETS.some(p => p.id === x) || custom.some(p => p.id === x));
        if (exists(eqOverrideId)) id = eqOverrideId;
        const preset = getPresetById(id, custom, overrides);
        // Each EQ has its own pre-amp: a custom preset's own `pre`, a premade preset's entry, else the old global value.
        const mine = custom.find(p => p.id === preset.id);
        const preDb = clampPre(Number.isFinite(Number(mine?.pre)) ? mine.pre : (Number.isFinite(Number(builtinPre?.[preset.id])) ? builtinPre[preset.id] : legacyPre));
        // A saved parametric preset (own frequency / gain / Q per band) goes through the parametric path.
        const param = presetParamBands(preset);
        if (param) {
            const n = toNativeArrays({ bands: param });
            await AudioEngine.setEQParametricWithPreAmp(n.freqs, n.gains, n.bws, n.types, preDb);   // bands + pre-amp in one step
            return;
        }
        // Clamped here — the one place EVERY band value actually reaches
        // the native EQ unit, regardless of where it came from (a built-in,
        // a custom preset, an override) — so a value saved back when the
        // range was ±12 can't hand the native side something outside what
        // it's now meant to support.
        await AudioEngine.setEQBandsWithPreAmp(preset.bands.map(clampEQBand), preDb);
    } catch { }
}
const stampQids = (tracks) => tracks.map(stampQid);

// 0 = no crossfade running, 1 = first half, 2 = second half. A failed or missing native call counts as "none running", so a
// tap or a queue pick is never dropped just because the phase could not be read (it used to throw out of the tap's run()).
const crossfadePhase = async () => {
    try { return (await AudioEngine.getCrossfadePhase()) || 0; } catch { return 0; }
};

export function PlaybackProvider({ children, engineReady = true, onRestored, onRestoreStart }) {
    const onRestoredRef = useRef(onRestored);
    onRestoredRef.current = onRestored;
    const [currentPlaylist, setCurrentPlaylist] = useState(null);
    // Goes up each time a different queue is started (a playlist or song is played). Lists
    // that show play counts re-sort only then, never while a song just keeps playing.
    const [queueEpoch, setQueueEpoch] = useState(0);
    // Which playlist a manually queued song came from (song id -> name),
    // and the one that applies to the song playing right now. The Player's
    // top label shows this instead of a generic "Now Playing" once a queued
    // song starts.
    // The library's own copy of every song, by id. Play counts are filed under the spelling
    // the library lists use, so a queue entry with an older spelling still lands on the
    // same count the lists show.
    const { allSongs: libraryAllSongs } = useLibrary();
    const librarySongsRef = useRef(new Map());
    const librarySongsByKeyRef = useRef(new Map());
    useEffect(() => {
        const m = new Map();
        const byKey = new Map();
        for (const sg of (libraryAllSongs || [])) {
            if (!sg?.id) continue;
            m.set(sg.id, sg);
            // The first copy with an album tag wins, so a song's count is filed under one key.
            const k = baseCountKeyN(sg);
            const cur = byKey.get(k);
            if (!cur || (!cur.tagAlbum && sg.tagAlbum)) byKey.set(k, sg);
        }
        librarySongsRef.current = m;
        librarySongsByKeyRef.current = byKey;
    }, [libraryAllSongs]);
    // The library's copy of a queue entry: by id, or else the same title + artist. A song can sit in the queue twice
    // as two different objects (one with the album tag, one without, or with another file path); both are the
    // same song and must be counted, and shown, as one.
    const libraryFor = useCallback((track) => (track ? (librarySongsRef.current.get(track.id) || librarySongsByKeyRef.current.get(baseCountKeyN(track)) || null) : null), []);
    const queueSourceRef = useRef({});
    const [queueSource, setQueueSource] = useState(null); // { id, name }
    // Playback speed (pitch is kept). Saved, so it survives relaunches and
    // new playlists.
    const [playbackRate, setPlaybackRateState] = useState(1);
    const userSetRateRef = useRef(false);
    const setPlaybackRate = useCallback((r) => {
        const v = Math.max(0.25, Math.min(3, r));
        userSetRateRef.current = true;
        setPlaybackRateState(v);
        setPlaybackRateStored(v);
        AudioEngine.setPlaybackRate(v).catch(() => { });
    }, []);
    useEffect(() => {
        (async () => {
            const v = await getPlaybackRate();
            // If he already changed it before the saved value came back, keep his change.
            if (userSetRateRef.current || Math.abs(v - 1) < 0.001) return;
            setPlaybackRateState(v);
            AudioEngine.setPlaybackRate(v).catch(() => { });
        })();
    }, []);
    // Bumped by a session restore so the cover lookup below runs again even
    // though the restored song's id is the one already showing.
    const [artNonce, setArtNonce] = useState(0);
    const [currentTrack, setCurrentTrack] = useState(null);
    const currentTrackLiveRef = useRef(null);
    currentTrackLiveRef.current = currentTrack;
    const [shuffleOn, setShuffleOn] = useState(false);
    const [shuffleMode, setShuffleModeState] = useState('full_cycle');
    // The regular EQ (the one that is saved as "current"). A song's or playlist's own EQ can win over it (see eqOverrideId).
    const [eqBaseId, setEqPresetId] = useState('flat');
    const eqPresetId = eqBaseId;
    // "EQ per playlist and song" (Settings, off by default). Off: eqPresetId (the current EQ) plays everywhere.
    // On: a preset assigned to the playing song wins, then one assigned to the playlist, then the current EQ.
    const [eqLayer, setEqLayer] = useState(false);
    useEffect(() => { getEQLayering().then(setEqLayer); return subscribeEQLayering(setEqLayer); }, []);
    // EQ presets assigned to single songs (stable path -> preset id) and to whole playlists (same kind of key).
    const [songEQMap, setSongEQMap] = useState({});
    const [playlistEQMap, setPlaylistEQMap] = useState({});
    useEffect(() => { getSongEQ().then(setSongEQMap); getPlaylistEQ().then(setPlaylistEQMap); }, []);
    const assignSongEQ = useCallback(async (songs, presetId) => {
        const next = { ...songEQMap };
        for (const sg of songs || []) {
            const k = toStablePath(sg?.id);
            if (!k) continue;
            if (presetId) next[k] = presetId; else delete next[k];
        }
        setSongEQMap(next);
        await setSongEQ(next);
    }, [songEQMap]);
    const assignPlaylistEQ = useCallback(async (path, presetId) => {
        const k = toStablePath(path);
        if (!k) return;
        const next = { ...playlistEQMap };
        if (presetId) next[k] = presetId; else delete next[k];
        setPlaylistEQMap(next);
        await setPlaylistEQ(next);
    }, [playlistEQMap]);

    // Lyrics were only ever fetched lazily by PlayerScreen itself, on
    // mount/track-change — meaning the very first time any given song's
    // lyrics were needed, there was nothing in cache yet and a real
    // fetch had to happen after first paint no matter what, showing the
    // cover for however long that took ("flash the cover first," still
    // reproducible for any song that hadn't already been looked up this
    // session). PlayerScreen's own cache-first logic already handles a
    // WARM cache correctly; this is what warms it. Firing this here,
    // centrally, means the cache is very likely already warm by the time
    // a track actually becomes current in normal use (skip, auto-advance,
    // Player already open) — leaving only the literal first song of a
    // cold app launch as a residual, genuinely-unavoidable case.
    useEffect(() => {
        if (!currentTrack?.id) return;
        getLyrics(currentTrack).catch(() => {});
    }, [currentTrack?.id]);
    const [singleLoop, setSingleLoop] = useState(false);
    const [priorityQueue, setPriorityQueue] = useState([]); // array of song ids, in insertion order

    const playlistRef = useRef(null);
    useEffect(() => { playlistRef.current = currentPlaylist; }, [currentPlaylist]);
    // Works for every way a queued song can start (playing through, jumping
    // to it, skipping): when the current song is one that was queued from
    // somewhere and is NOT part of the loaded playlist, the label is the
    // place it was queued from. Songs that belong to the loaded playlist
    // just show that playlist's own name.
    useEffect(() => {
        const id = currentTrack?.id;
        if (!id) { setQueueSource(null); return; }
        const src = queueSourceRef.current[id];
        const pl = playlistRef.current;
        const inLoaded = !!pl?.songs?.some(x => x.id === id);
        // Keep the previous object when the values are the same: a fresh
        // { id, name } on every run changed the context value (and re-rendered
        // every usePlayback consumer) even though nothing had actually changed.
        setQueueSource(prev => {
            const next = src && !inLoaded ? { id, name: src } : null;
            if (prev === next) return prev;
            if (!prev || !next) return next;
            return prev.id === next.id && prev.name === next.name ? prev : next;
        });
    }, [currentTrack?.id, currentPlaylist]);
    // Mirrors shuffleOn/shuffleMode for topUpQueueIfNeeded — that function
    // gets called from callbacks frozen with an empty dependency array
    // (e.g. jumpToQueueIndex), so reading the state values directly there
    // would close over whatever they were on the FIRST render forever, not
    // whatever the user's actually got set now. Refs sidestep that the same
    // way playlistRef already does above.
    const shuffleOnRef = useRef(false);
    useEffect(() => { shuffleOnRef.current = shuffleOn; }, [shuffleOn]);
    const shuffleModeRef = useRef('full_cycle');
    useEffect(() => { shuffleModeRef.current = shuffleMode; }, [shuffleMode]);
    const priorityRef = useRef([]);
    useEffect(() => { priorityRef.current = priorityQueue; }, [priorityQueue]);
    // A playlist queued to take over after the current song (swipe right on a
    // playlist's Play / Shuffle button): { playlist, queue, shuffled, mode,
    // qids }. The upcoming queue is already replaced by its songs; the
    // "current playlist" itself (title, shuffle state, saved session) switches
    // when the first of its songs starts. See queuePlaylistNext.
    const pendingNextPlaylistRef = useRef(null);

    const currentTrackRef = useRef(null);
    useEffect(() => { currentTrackRef.current = currentTrack; }, [currentTrack]);
    // Sync Folder: a song that was playing when it was removed is deleted once playback has moved on.
    useEffect(() => { setPlayingIdForSync(currentTrack?.id ?? null); processPendingDeletes(); }, [currentTrack?.id]);

    // Warm covers for the next couple of songs whenever the current one
    // changes, whether or not the current song itself needed art. The
    // extraction effect below only prefetched when the CURRENT track was
    // missing art, so a run of songs that already had covers never warmed
    // what came next, and the next uncached song then sat coverless for
    // several seconds after it started.
    useEffect(() => {
        if (!currentTrack?.id) return;
        let cancelled = false;
        const timer = setTimeout(async () => {
            try {
                const queue = await AudioEngine.getQueue();
                const idx = queue.findIndex(t => t._qid != null ? t._qid === currentTrack._qid : t.id === currentTrack.id);
                if (idx === -1) return;
                for (const t of queue.slice(idx + 1, idx + 3)) {
                    if (cancelled) return;
                    const known = await getCachedArtFast(t).catch(() => undefined);
                    let uri = known;
                    if (known === undefined) {
                        uri = await extractEmbeddedArt(t).catch(() => null);
                        await new Promise(r => setTimeout(r, 200));
                    }
                    if (cancelled) return;
                    // prefetchCover dedupes URIs the other prefetch effect (and
                    // StableArt) are already warming, and logs failures only.
                    // Warm both the Player-size copy and the list-size copy so
                    // the mini player's unified song-change fade (item 8) has
                    // the next cover ready when the track changes.
                    if (uri) {
                        prefetchCover(playerArtUri(uri));
                        const listUri = listArtUri(uri);
                        if (listUri) prefetchCover(listUri);
                    }
                }
            } catch { }
        }, 3000);
        return () => { cancelled = true; clearTimeout(timer); };
    }, [currentTrack?.id]);

    // Warm the decoded Player-size covers for the current song and the next
    // two, so a skip (including one while paused, after the app sat in the
    // background and iOS dropped its decoded images) has the next cover ready
    // instead of showing a black frame while it decodes. Runs at once, again
    // shortly after (the native queue can still be catching up with a song
    // that was just tapped), and again whenever the app comes back.
    useEffect(() => {
        if (!currentTrack?.id) return;
        let cancelled = false;
        const prefetch = async (uri) => {
            if (!uri || cancelled) return;
            const target = playerArtUri(uri);
            if (target) {
                // Deduped by prefetchCover, which also logs failures only.
                await prefetchCover(target);
            }
            if (cancelled) return;
            const listTarget = listArtUri(uri);
            if (listTarget && listTarget !== target) await prefetchCover(listTarget);
        };
        const run = async () => {
            const uris = [];
            if (currentTrack.artwork) uris.push(currentTrack.artwork);
            else {
                const known = await getCachedArtFast(currentTrack).catch(() => undefined);
                if (!cancelled && known) uris.push(known);
            }
            try {
                let queue = await AudioEngine.getQueue();
                let idx = currentTrack._qid != null ? queue.findIndex(t => t._qid === currentTrack._qid) : -1;
                if (idx === -1) idx = queue.findIndex(t => t.id === currentTrack.id);
                // The native queue can still be catching up right after a tap:
                // fall back to the order the app itself built.
                if (idx === -1 && Array.isArray(playlistRef.current?.queue)) {
                    queue = playlistRef.current.queue;
                    idx = queue.findIndex(t => t.id === currentTrack.id);
                }
                if (idx !== -1) {
                    for (const t of queue.slice(idx + 1, idx + 3)) {
                        if (cancelled) return;
                        let uri = t.artwork;
                        if (!uri) uri = await getCachedArtFast(t).catch(() => undefined);
                        if (!cancelled && uri) uris.push(uri);
                    }
                }
            } catch { }
            for (const uri of uris) {
                if (cancelled) return;
                await prefetch(uri);
            }
        };
        const timers = [0, 700, 1800, 4000].map(ms => setTimeout(run, ms));
        // A quick app switch with the same song changes nothing: the covers are
        // still decoded and already warmed, so this used to re-prefetch (and
        // re-log) them for no reason. Only re-warm after a long time away, when
        // iOS has had a chance to drop the decoded images.
        let lastActiveAt = Date.now();
        const sub = AppState.addEventListener('change', (st) => {
            if (st !== 'active') return;
            const wakeStartedAt = Date.now();
            const now = Date.now();
            if (now - lastActiveAt < 120000) { logWake('cover prefetch wake skipped', wakeStartedAt); return; }
            lastActiveAt = now;
            Promise.resolve(run()).then(() => logWake('cover prefetch wake', wakeStartedAt));
        });
        return () => { cancelled = true; timers.forEach(clearTimeout); sub.remove(); };
    }, [currentTrack?.id, currentTrack?._qid, currentTrack?.artwork]);

    // Tells the native side (lock screen, Control Center, car display) about
    // the current song's cover whenever it is known. The extraction effect
    // below only did this when IT had just found the art, so when the cover
    // was already attached (from the cache, in the same update as the song
    // change) nothing ever told the native side, and the cover never showed
    // outside the app. Deduped so it only fires once per song and cover.
    // The artist goes out the same way, already formatted with the user's
    // separator and join settings, so the lock screen, Control Center and
    // car display match the in-app text instead of showing the raw tag.
    const { artistSeparator: prefArtistSep, artistDisplayJoin: prefArtistJoin } = usePreferences();
    const pushedArtRef = useRef('');
    useEffect(() => {
        if (!currentTrack?.id) return;
        const art = currentTrack.artwork || null;
        const shownArtist = formatArtists(currentTrack.ourArtist ?? currentTrack.artist ?? '', prefArtistSep, prefArtistJoin, ARTIST_DISPLAY_MAX);
        const key = `${currentTrack._qid ?? currentTrack.id}|${art}|${shownArtist}`;
        if (pushedArtRef.current === key) return;
        let cancelled = false;
        // When a song is started from a list, JS marks it as current BEFORE
        // the native queue has been filled, so the first lookup can find
        // nothing. That used to be treated as done and never retried, which
        // is why the lock screen never got the cover or the formatted
        // artist. Now it keeps trying for a few seconds and only counts as
        // pushed once native actually accepted it.
        (async () => {
            const delays = [0, 250, 700, 1500, 3000, 5000];
            for (const wait of delays) {
                if (wait) await new Promise(r => setTimeout(r, wait));
                if (cancelled) return;
                try {
                    const queue = await AudioEngine.getQueue();
                    let idx = currentTrack._qid != null ? queue.findIndex(t => t._qid === currentTrack._qid) : -1;
                    if (idx === -1) idx = queue.findIndex(t => t.id === currentTrack.id);
                    if (idx === -1) continue;
                    const meta = { artist: shownArtist, id: currentTrack.id, _qid: currentTrack._qid != null ? String(currentTrack._qid) : undefined };
                    if (art) meta.artwork = art;
                    await AudioEngine.updateMetadataForTrack(idx, meta);
                    // Also hand the next few songs their formatted artist
                    // now, so when a crossfade or skip makes one of them
                    // current the lock screen already has the right text
                    // instead of flashing the raw tag until JS catches up.
                    for (let k = idx + 1; k < Math.min(queue.length, idx + 4); k++) {
                        const nt = queue[k];
                        const fa = formatArtists(nt?.artist ?? '', prefArtistSep, prefArtistJoin, ARTIST_DISPLAY_MAX);
                        if (fa && fa !== nt.artist) {
                            await AudioEngine.updateMetadataForTrack(k, { artist: fa, id: nt.id, _qid: nt._qid != null ? String(nt._qid) : undefined }).catch(() => { });
                        }
                    }
                    if (!cancelled) pushedArtRef.current = key;
                    return;
                } catch { }
            }
        })();
        return () => { cancelled = true; };
    }, [currentTrack?.id, currentTrack?._qid, currentTrack?.artwork, currentTrack?.artist, prefArtistSep, prefArtistJoin]);

    // Extracts embedded FLAC/ALAC cover art for whatever's currently playing
    // and merges it into currentTrack once ready. Centralized here (rather
    // than duplicated at each of the several places that call
    // setCurrentTrack) so every screen reading currentTrack.artwork picks it
    // up automatically. Non-blocking — playback already started by the time
    // this resolves, this only fills in art a moment later if found.
    useEffect(() => {
        if (!currentTrack?.id || currentTrack.artwork) return;
        let cancelled = false;
        let timer = null;

        const pushMetadataAndPrefetch = async (uri) => {
            try {
                const queue = await AudioEngine.getQueue();
                // Match by queue-slot id when there is one, so a duplicate of
                // the same song (or a queue that just shifted) cannot receive
                // another slot's cover.
                const idx = queue.findIndex(t => (currentTrack._qid != null ? t._qid === currentTrack._qid : t.id === currentTrack.id));
                if (idx !== -1) await AudioEngine.updateMetadataForTrack(idx, { artwork: uri, id: currentTrack.id, _qid: currentTrack._qid != null ? String(currentTrack._qid) : undefined });
                // Warm the cache for what's coming up next. Sequential with a
                // small stagger (not fired concurrently) — this used to be a
                // fire-and-forget loop that kicked off both reads at once,
                // which meant every track change could briefly hold 2-3 full
                // multi-MB file reads + base64 decodes in memory at the same
                // time (this track's own extraction, plus both upcoming
                // ones). Deduped against other callers via extractEmbeddedArt's
                // in-flight map, but that only helps when the SAME song is
                // requested twice — it doesn't help two DIFFERENT upcoming
                // songs racing each other, which is what this fixes.
                const upcoming = queue.slice(idx + 1, idx + 3);
                for (const t of upcoming) {
                    if (cancelled) return;
                    await extractEmbeddedArt(t).catch(() => { });
                    await new Promise(r => setTimeout(r, 200));
                }
            } catch { }
        };

        const applyArt = (uri) => {
            if (cancelled || !uri) return;
            // Same reasoning as PlaylistDetailScreen's cover fix: warm RN's
            // image cache before handing the Player screen (and anywhere
            // else reading currentTrack.artwork) a URI it hasn't decoded
            // yet — that gap was the "background image... flashes with a
            // placeholder" moment landing right as a song's art resolves,
            // on top of the same flash already fixed for playlist covers.
            Image.prefetch(uri).catch(() => { }).finally(() => {
                if (cancelled) return;
                setCurrentTrack(prev => (prev?.id === currentTrack.id ? { ...prev, artwork: uri } : prev));
            });
            pushMetadataAndPrefetch(uri);
        };

        getCachedArt(currentTrack).then(cached => {
            if (cancelled) return;
            if (cached !== undefined) {
                // Already known (found or confirmed not found) — no reason
                // to wait, there's no heavy work happening here.
                if (cached) applyArt(cached);
                return;
            }
            // Genuinely new song — delay past the ramp's typical window
            // (default 3s) before doing the real extraction, since that
            // read + decode is heavy enough to have stalled the ramp's
            // timing-sensitive fade steps (measured via an actual waveform).
            //
            // Real bug found here ("song loaded on start has no cover,
            // but it does after closing and reopening the app"): that
            // 4s delay applied even to the track a cold launch just
            // RESTORED paused — nothing is ramping there, so there's
            // nothing to protect, but the cover sat missing for the
            // delay (and until the effect's next chance if the user
            // hit play meanwhile). Only wait when audio is actually
            // playing; otherwise extract right away.
            AudioEngine.getState().catch(() => null).then((st) => {
                if (cancelled) return;
                const delayMs = st === State.Playing ? 2500 : 0;
                timer = setTimeout(() => {
                    if (cancelled) return;
                    extractEmbeddedArt(currentTrack).then(applyArt);
                }, delayMs);
            });
        });

        return () => { cancelled = true; if (timer) clearTimeout(timer); };
    }, [currentTrack?.id, artNonce]);

    // A large cover found at the end of library loading (see extractLargeEmbeddedArt): if it belongs to
    // the song that is playing, the Player, mini player, disc and lock screen get it now instead of at
    // the next song change.
    useEffect(() => subscribeArtUpdates(async (id, _listUri, fullUri) => {
        const cur = currentTrackLiveRef.current;
        if (!cur || cur.id !== id || !fullUri || cur.artwork === fullUri) return;
        console.log('[ART] late cover for the playing song: ' + id);
        try { await Image.prefetch(fullUri); } catch { }
        if (currentTrackLiveRef.current?.id !== id) return;
        setCurrentTrack(prev => (prev?.id === id ? { ...prev, artwork: fullUri } : prev));
        try {
            const queue = await AudioEngine.getQueue();
            const c = currentTrackLiveRef.current;
            const idx = queue.findIndex(t => (c?._qid != null ? t._qid === c._qid : t.id === id));
            if (idx !== -1) await AudioEngine.updateMetadataForTrack(idx, { artwork: fullUri, id, _qid: c?._qid != null ? String(c._qid) : undefined });
        } catch { }
    }), []);

    // A play is counted once half of the song has actually been PLAYED. Not "the position passed 50%":
    // jumping to 60% with the bar played nothing. What is added up is the stretch of the song that went
    // by between two progress readings, so it does not matter how the song moved on:
    //  - speed: at 2x or 0.5x a second of song is a second of song, so half the song is half the song;
    //  - the disc: its scratching moves the position forwards (and back) through the same readings;
    //    going forward counts as played, going back does not, holding it still adds nothing;
    //  - seeking and skipping around: a forward jump bigger than playing (or the disc at its fastest) could
    //    have covered since the last reading is a jump, not listening, and adds nothing.
    // Pausing adds nothing (no readings come), and playing the song again from the start after it was
    // counted (or looping it) starts a new round that needs its own half.
    const playCreditedRef = useRef({ trackId: null, credited: false, listened: 0, lastPos: null, lastAt: 0 });
    const listenPendRef = useRef({ track: null, sec: 0 });
    const flushListened = () => {
        const lp = listenPendRef.current;
        let p;
        if (lp.track && lp.sec > 0.05) p = addListenedSeconds(lp.track, libraryFor(lp.track), lp.sec);
        lp.sec = 0;
        return p;
    };
    useEffect(() => {
        const sub = AppState.addEventListener('change', (st) => { if (st !== 'active') flushListened(); });
        // Paused or stopped: filed right away, so a force-quit while paused loses nothing.
        const sub2 = AudioEngine.addEventListener(Event.PlaybackState, ({ state }) => { if (state !== State.Playing) flushListened(); });
        // Listening Stats files what is waiting before it reads; a play-count reset drops it (and the half-way
        // progress of the song now playing) so none of it is written back after the reset.
        setListenHooks(
            () => {
                listenPendRef.current = { track: null, sec: 0 };
                const pc = playCreditedRef.current;
                pc.credited = false; pc.listened = 0;
            },
            () => flushListened(),
        );
        return () => { sub.remove(); sub2.remove(); setListenHooks(null, null); };
    }, []);
    const playbackRateRef = useRef(1);
    useEffect(() => { playbackRateRef.current = playbackRate; }, [playbackRate]);

    // A progress reading names the song native is really rendering. If it keeps naming a different song than the one
    // on screen AND native's own current slot agrees, the TrackChanged event was missed (a song ended while the app
    // was suspended, a remote skip while backgrounded, an event dropped during a crossfade). Follow native then: the
    // alternative is a Player showing the old title with a progress bar that ignores every reading as "stale" — the
    // bar sits at 0:00 until the 6.5 s stale window expires. `readingId` is optional (AppState wake has no reading).
    const aheadReadingRef = useRef({ id: '', since: 0 });
    const followNative = useCallback(async (readingId = null) => {
        const cur = currentTrackRef.current;
        if (readingId && (!cur?.id || readingId === cur.id)) { aheadReadingRef.current = { id: '', since: 0 }; return; }
        // During a fade the displayed song is deliberately ahead of the audio; do not follow the outgoing song back.
        if (isTransitionLocked()) return;
        const now = Date.now();
        let ahead = aheadReadingRef.current;
        if (readingId && (ahead.id !== readingId || now - ahead.since > 2000)) {
            ahead = aheadReadingRef.current = { id: readingId, since: now };
        }
        if (readingId && now - ahead.since < 700) return;   // one late reading is not enough; let it persist
        try {
            // Never while native is in the first half of a crossfade: index, display and readings legitimately disagree.
            if (readingId && await AudioEngine.getCrossfadeFirstHalf().catch(() => false)) return;
            const idx = await AudioEngine.getCurrentTrack();
            if (idx === null || idx === undefined) return;
            const t = await AudioEngine.getTrack(idx);
            if (!t) return;
            // In the first half of a crossfade native's index is already the INCOMING song while readings still
            // describe the OUTGOING one. Index and reading must agree before we treat the app as out of date.
            if (readingId && t.id !== readingId) return;
            if (aheadReadingRef.current.id && readingId && aheadReadingRef.current.id !== readingId) return;
            const sameSlot = t._qid != null && cur?._qid != null ? t._qid === cur._qid : t.id === cur?.id;
            if (sameSlot) return;
            setCurrentTrack(prev => (prev && prev.id === t.id && prev._qid === t._qid ? prev : t));
            aheadReadingRef.current = { id: '', since: 0 };
        } catch { }
    }, []);

    useEffect(() => {
        const sub = AudioEngine.addEventListener(Event.PlaybackProgressUpdated, ({ position, duration, id }) => {
            const track = currentTrackRef.current;
            if (id && track?.id && id !== track.id) followNative(id);
            if (!track?.id || !duration) return;
            // A reading that describes another song (e.g. the outgoing one right after a
            // skip, or during a crossfade) must not be credited to the current song.
            if (id && id !== track.id) return;
            const now = Date.now();
            let pc = playCreditedRef.current;
            if (pc.trackId !== track.id) {
                pc = playCreditedRef.current = { trackId: track.id, credited: false, listened: 0, lastPos: position, lastAt: now };
            }
            // The song came round again (looped, or restarted from the start): a new round.
            if (position < 3 && pc.lastPos != null && (pc.credited || pc.lastPos > duration - 4)) {
                pc.credited = false;
                pc.listened = 0;
            }
            // Listening time: the song seconds that really went by, in real time, filed per song every ~15 s and when
            // the song changes (the Listening Stats hours use this instead of plays x length).
            const lp = listenPendRef.current;
            if (lp.track && lp.track.id !== track.id) { flushListened(); }
            lp.track = track;
            if (pc.lastPos != null) {
                const d = position - pc.lastPos;
                const rate = Math.max(0.25, playbackRateRef.current || 1);
                const gapSec = Math.min(120, Math.max(0, (now - pc.lastAt) / 1000));
                // The most song that can go by per second: the playing speed, or the disc's top speed (3x).
                const fastest = Math.max(rate, 3);
                const allowed = fastest * 1.3 * gapSec + 0.4;
                if (d > 0 && d <= allowed) pc.listened += d;
                // Listening TIME is stricter: only stretches that were played at the normal speed. A seek, a scratch
                // of the disc or any jump between two readings is not listening, and the time is never more than
                // the real time that went by (a long gap, e.g. the screen off, is allowed up to 15 minutes).
                const realGap = Math.min(900, Math.max(0, (now - pc.lastAt) / 1000));
                const seeked = (AudioEngine.getLastSeekAt ? AudioEngine.getLastSeekAt() : 0) >= pc.lastAt - 50;
                if (!seeked && d > 0 && d <= rate * realGap * 1.5 + 0.5) lp.sec += Math.min(d / rate, realGap);
                if (lp.sec >= 10) flushListened();
            }
            pc.lastPos = position;
            pc.lastAt = now;
            if (!pc.credited && pc.listened >= duration * 0.5) {
                pc.credited = true;
                if (isSyncPlaybackHooksActive()) {
                    // Optional Syncing layer: capture baseline / apply pending
                    // totals before the local increment, then append the
                    // trackPlayed event. When the feature is OFF this branch
                    // is never taken and the original call runs unchanged.
                    const libSong = libraryFor(track);
                    syncBeforeLocalPlay(track, libSong)
                        .then(() => incrementPlayCount(track, duration, libSong))
                        .then(() => syncAfterLocalPlay(track, libSong, duration))
                        .catch(() => { });
                } else {
                    incrementPlayCount(track, duration, libraryFor(track));
                }
            }
        });
        return () => sub.remove();
    }, [followNative]);

    useEffect(() => {
        (async () => {
            const [mode, on] = await Promise.all([getShuffleMode(), getShuffleOnStorage()]);
            setShuffleModeState(mode);
            setShuffleOn(on);
        })();
    }, []);

    const saveSessionRef = useRef(() => {});

    // Sleep timer — pauses playback (via the same smooth pauseWithRamp used
    // elsewhere) either after a set duration or once the current track ends.
    // sleepTimerEndAt is a real epoch timestamp (not "minutes remaining")
    // so the UI can compute a live countdown itself without this context
    // needing to tick every second.
    const [sleepTimerEndAt, setSleepTimerEndAt] = useState(null);
    const [sleepAtTrackEnd, setSleepAtTrackEnd] = useState(false);
    // The engine does the stopping; this only takes the "on" mark off once it has.
    useEffect(() => {
        const sub = AudioEngine.addEventListener(Event.SleepAtEndFired, () => setSleepAtTrackEnd(false));
        return () => sub.remove();
    }, []);
    const sleepTimerTimeoutRef = useRef(null);

    const cancelSleepTimer = useCallback(() => {
        clearTimeout(sleepTimerTimeoutRef.current);
        sleepTimerTimeoutRef.current = null;
        AudioEngine.setStopAtTrackEnd(false);
        setSleepTimerEndAt(null);
        setSleepAtTrackEnd(false);
    }, []);

    const setSleepTimer = useCallback((minutes) => {
        clearTimeout(sleepTimerTimeoutRef.current);
        AudioEngine.setStopAtTrackEnd(false);
        setSleepAtTrackEnd(false);
        const endAt = Date.now() + minutes * 60000;
        setSleepTimerEndAt(endAt);
        sleepTimerTimeoutRef.current = setTimeout(() => {
            pauseWithRamp();
            setSleepTimerEndAt(null);
        }, minutes * 60000);
    }, []);

    const setSleepTimerAtTrackEnd = useCallback(() => {
        clearTimeout(sleepTimerTimeoutRef.current);
        sleepTimerTimeoutRef.current = null;
        AudioEngine.setStopAtTrackEnd(true);
        setSleepTimerEndAt(null);
        setSleepAtTrackEnd(true);
    }, []);

    useEffect(() => () => clearTimeout(sleepTimerTimeoutRef.current), []);


    // Track-change events resolve asynchronously (getTrack is a bridge
    // round trip), so two events close together (crossfade halfway + end,
    // or a skip during one) could finish out of order and leave the OLDER
    // track as "current" with its cover. Each event takes a ticket; only
    // the newest one is allowed to apply.
    const trackChangeSeqRef = useRef(0);
    const lastIndexRef = useRef(null);   // native queue index of the song before the current one (see the back-move below)
    // The slot id (_qid) that the first song of the newest queue build got. A tap / Play / Shuffle sets the shown song
    // right away, before native announces it; handing it the same slot id means the later announcement is recognised as
    // the same song and does not count as a second song change (the Player's progress bar restarted on it).
    const primedQidRef = useRef(null);
    const primedTrack = (t) => {
        if (t?.id) noteDisplayFlipNow(t.id);   // shown now, at the start of any crossfade: the bar's estimate counts from here
        return t && primedQidRef.current ? { ...t, _qid: primedQidRef.current } : t;
    };
    // Slot ids (_qid) of songs that were played FROM Priority. A back skip over them puts them back into Priority.
    const playedPriQidsRef = useRef(new Set());
    // Set by jumpToQueueIndex when it has ALREADY removed the skipped-over Priority entries itself ({ idx, t }). The change
    // listener must then not remove them a second time: with several copies of the same song in Priority (same id) it did,
    // so tapping the top of three identical Priority rows dropped two entries and pushed the last copy into Up Next.
    const jumpHandledRef = useRef(null);
    // Timestamp (ms) while an Up Next jump has reordered the native queue but the shown song has not switched yet. The Queue
    // sheet reads the native queue, so it must not rebuild during this window (Priority vanished for the whole crossfade).
    const queueFrozenRef = useRef(0);
    useEffect(() => {
        const sub = AudioEngine.addEventListener(Event.PlaybackTrackChanged, async (ev) => {
            const { nextTrack } = ev || {};
            const seq = ++trackChangeSeqRef.current;
            if (nextTrack === null || nextTrack === undefined) return;
            setPlayBlocked(false);   // a song was loaded: Play works again after a replaced song
            try {
                let track = await AudioEngine.getTrack(nextTrack);
                if (!track) {
                    await new Promise(r => setTimeout(r, 80));
                    track = await AudioEngine.getTrack(nextTrack);
                }
                if (!track) return;
                if (ev?.durDone) logDur('crossfade done', track, ev.tagDur, ev.engineDur, track.duration);
                else if (ev?.duration > 0) logDur('track change', track, ev.tagDur, ev.duration, track.duration);
                if (seq !== trackChangeSeqRef.current) return; // a newer change already took over
                // Attach an already-known cover in the SAME update that
                // switches the track, so the new song never renders once
                // with no/old art and then again with the right one.
                // The saved cover for THIS song always wins over whatever cover
                // the native queue entry carries: a cover push that landed on
                // the wrong queue slot (the queue shifted while it was in
                // flight) used to hand the next song the wrong picture, and
                // since it "had" art the resolver never corrected it.
                {
                    const cachedUri = await getCachedArtFast(track).catch(() => undefined);
                    if (seq !== trackChangeSeqRef.current) return;
                    if (cachedUri && cachedUri !== track.artwork) track = { ...track, artwork: cachedUri };
                }
                // Was comparing by song `id` alone — with priority-queuing
                // now confirmed to genuinely duplicate a song (same id,
                // different queue slot — see addToQueue/promoteToQueue),
                // transitioning from one occurrence of a song to ANOTHER
                // occurrence of the exact same song matched this guard and
                // silently skipped the update, which read as "doesn't
                // switch the song" for that specific case. `_qid` (stamped
                // per-slot on every native add) tells two genuine
                // occurrences of the same song apart; only falls back to
                // `id` for tracks that predate _qid tagging.
                const sameSlot = track._qid != null
                    ? track._qid === currentTrackRef.current?._qid
                    : track.id === currentTrackRef.current?.id;
                if (sameSlot) {
                    // Same track re-fired — a fresh object here would wipe out artwork that already resolved. The index
                    // bookkeeping still has to follow, or the next change compares against an older index.
                    try { const ci = await AudioEngine.getCurrentTrack(); if (seq === trackChangeSeqRef.current) lastIndexRef.current = ci; } catch { }
                    return;
                }
                queueFrozenRef.current = 0;
                setCurrentTrack(track);
                // A fresh start (tap / Play / Shuffle) that crossfaded: its playlist name switches together with the song.
                { const pend = pendingShowRef.current; if (pend && track._qid && track._qid === pend.qid) { pendingShowRef.current = null; if (pend.pl) { playlistRef.current = pend.pl; setCurrentPlaylist(pend.pl); } clearVizPending(); } }
                // The first song of a queued playlist just started: that
                // playlist is now the current one.
                {
                    const pend = pendingNextPlaylistRef.current;
                    if (pend && track._qid && pend.qids.has(track._qid)) finalizeNextPlaylist();
                }
                // Priority items are always inserted at the tail of the
                // contiguous priority block (currentIndex+1+length), so the
                // tracked array's order matches the priority zone's actual
                // queue order — the item becoming current should always be
                // priorityRef.current[0]. Checking that specific slot and
                // dropping just it (instead of filtering every entry whose id
                // matches) is what actually handles the same song being
                // promoted to priority more than once — a filter would have
                // dropped ALL of its tracked copies the moment just one of
                // them started playing, losing track of the other(s) even
                // though they're still genuinely queued.
                // Index bookkeeping for going BACK: the Priority zone is "the slots right after the current one", so
                // a back skip (or a tap on an earlier song) left it covering the songs just gone back to, and the real
                // Priority songs fell into Up Next. When the index went down, the Priority block is moved back up to
                // sit right after the new current song, and a back move never counts as playing a Priority song.
                let wentBack = false;
                let curIdx = null;
                let prevIdx = null;
                try {
                    curIdx = await AudioEngine.getCurrentTrack();
                    // Check staleness before touching the shared bookkeeping: an older change that resolved AFTER a newer one
                    // would otherwise write its old index into lastIndexRef, and the next event's back-detection (and the
                    // Priority count below) would reason from the wrong origin.
                    if (seq !== trackChangeSeqRef.current) return;
                    prevIdx = lastIndexRef.current;
                    lastIndexRef.current = curIdx;
                    if (prevIdx != null && curIdx != null && curIdx < prevIdx && (priorityRef.current.length > 0 || playedPriQidsRef.current.size > 0)) {
                        wentBack = true;
                        const delta = prevIdx - curIdx;
                        serialQueue(async () => {
                            try {
                                const pri = priorityRef.current;
                                const q = await AudioEngine.getQueue();
                                const now = await AudioEngine.getCurrentTrack();
                                if (now !== curIdx) return;
                                // the Priority block must really be where the old current song left it
                                for (let i = 0; i < pri.length; i++) {
                                    if (q[curIdx + 1 + delta + i]?.id !== pri[i]) return;
                                }
                                // The songs just gone back over (the old current one included). The ones that were played from
                                // Priority become Priority again, in the order they were played, ahead of the Priority songs that
                                // were still waiting. Everything else gone back over stays in Up Next, after them.
                                const passed = q.slice(curIdx + 1, prevIdx + 1);
                                const block = q.slice(prevIdx + 1, prevIdx + 1 + pri.length);
                                const played = playedPriQidsRef.current;
                                const back = passed.filter(t => t && t._qid && played.has(t._qid));
                                const rest = passed.filter(t => !(t && t._qid && played.has(t._qid)));
                                if (!back.length && !pri.length) return;
                                const region = q.slice(curIdx + 1, prevIdx + 1 + pri.length);
                                const wanted = [...back, ...block, ...rest];
                                const same = wanted.length === region.length && wanted.every((t, i) => t === region[i] || (t._qid && t._qid === region[i]._qid));
                                if (!same) {
                                    for (let i = region.length - 1; i >= 0; i--) await AudioEngine.remove(curIdx + 1 + i);
                                    await AudioEngine.add(wanted, curIdx + 1);
                                }
                                for (const t of back) played.delete(t._qid);
                                const nextPri = [...back.map(t => t.id), ...pri];
                                priorityRef.current = nextPri;
                                setPriorityQueue(nextPri);
                                saveSessionRef.current?.();   // the saved session reads the Priority block as "the songs right after the current one"
                            } catch (e) { console.error('priority back-move:', e); }
                        });
                    }
                } catch { }
                // How many Priority songs this change used up: normally one. When several songs were skipped through quickly,
                // the events in between can be dropped (a newer change took over), and only the index tells how far it went.
                let usedUp = 0;
                const jh = jumpHandledRef.current;
                const jumpHandled = !!jh && jh.idx === curIdx && Date.now() - jh.t < 8000;
                if (jumpHandled) {
                    jumpHandledRef.current = null;
                    if (jh.skipped > 0) {
                        const nextPri = priorityRef.current.slice(jh.skipped);
                        priorityRef.current = nextPri;
                        setPriorityQueue(nextPri);
                    }
                }
                if (!wentBack && !jumpHandled) {
                    usedUp = priorityUsedUp(priorityRef.current, prevIdx, curIdx, track.id);
                }
                if (usedUp > 0) {
                    // Remember which slots were played from Priority (see the back-move above). The current song now; the ones
                    // skipped through (dropped events) are read from the queue without holding anything up.
                    if (track._qid) playedPriQidsRef.current.add(track._qid);
                    if (usedUp > 1 && prevIdx != null && curIdx != null) {
                        const from = prevIdx + 1, to = curIdx;
                        AudioEngine.getQueue().then(qq => { for (let j = from; j < to; j++) if (qq[j]?._qid) playedPriQidsRef.current.add(qq[j]._qid); }).catch(() => { });
                    }
                    const next = priorityRef.current.slice(usedUp);
                    priorityRef.current = next;
                    setPriorityQueue(next);
                    // Real bug found here: currentPlaylist never got
                    // touched by this whole listener — reasonable for a
                    // normal natural-advance (topUpQueueIfNeeded only ever
                    // pulls from the actual loaded playlist, so those
                    // tracks genuinely belong to it), but a manually
                    // queued song (addToQueue/promoteToQueue, from
                    // anywhere — a different playlist, All Songs, a
                    // search) can easily NOT be a member of whatever
                    // playlist you'd last loaded. Once that queued song
                    // becomes current, the player's top-bar breadcrumb
                    // kept showing that old, unrelated playlist name —
                    // "playing from complete" for a song complete doesn't
                    // even contain — since nothing ever cleared it. Only
                    // clearing when the incoming track genuinely isn't in
                    // the loaded playlist's own song list, so this never
                    // fires for the common case (queuing a song that
                    // happens to already be in the current playlist).
                    // Update 94: this used to clear currentPlaylist when a
                    // queued song from elsewhere came up. That is what made
                    // the Player title fall back to "Now Playing" AND what
                    // stopped the session from saving (saveSession quits when
                    // there is no playlist), so after one such song the app
                    // kept re-opening on an older spot. The playlist now stays
                    // loaded; the title decides what to show (see PlayerScreen
                    // and the queueSource effect above).
                }
                // Session save now lives HERE (always active) instead of in a
                // listener inside PlayerScreen — that one only ran while the
                // full player happened to be mounted, so most listening (via
                // the mini player) never updated the saved session at all,
                // which is why closing the app resumed a stale song/queue.
                saveSessionRef.current?.();
                topUpQueueIfNeeded();
            } catch { }
        });
        return () => sub.remove();
    }, []);

    // Insert a song right after the current track, after any songs already
    // priority-queued. If this exact song already exists later in the queue,
    // that occurrence is removed first so "play next" doesn't create a
    // duplicate entry. Returns the updated priority list so callers (like
    // QueueModal) can refresh immediately without racing this state update.
    //
    // Chained through addQueueLockRef so overlapping calls (swiping several
    // songs onto the queue in quick succession) can't race each other —
    // each add previously read currentIndex/priority and issued its native
    // AudioEngine.add() independently, so a fast second swipe could read the
    // queue before the first swipe's add had landed and compute the same
    // insert position, effectively stepping on it. Chaining forces each add
    // to fully complete (including writing back to priorityRef) before the
    // next one starts reading.
    const addQueueLockRef = useRef(Promise.resolve());
    // Runs a queue change after every earlier one has finished. Add, promote, remove and
    // move all read the priority list and then write it back; two of them overlapping
    // (e.g. a swipe-to-remove during an add) used to work from a stale count and put
    // songs in the wrong slot.
    const serialQueue = (fn) => {
        const next = addQueueLockRef.current.then(fn, fn);
        addQueueLockRef.current = next;
        return next;
    };
    // A leftover entry in the Priority list made it count one more song than was there, and new songs then landed in
    // Up Next. The list is checked against the real queue before its length is used (not while a rebuild is running).
    const syncPriority = async (currentIndex) => {
        if (!priorityRef.current.length || queueRebuildRef.current) return;
        const queue = await AudioEngine.getQueue();
        const kept = alignPriority(priorityRef.current, queue, currentIndex);
        if (kept.length === priorityRef.current.length) return;
        console.log(`[QUEUE] dropped ${priorityRef.current.length - kept.length} leftover Priority entries`);
        priorityRef.current = kept;
        setPriorityQueue(kept);
    };
    const addToQueue = useCallback((song, sourceName) => {
        if (sourceName && song?.id) queueSourceRef.current[song.id] = sourceName;
        const run = async () => {
            try {
                const currentIndex = await AudioEngine.getCurrentTrack();
                if (currentIndex === null || currentIndex === undefined) return priorityRef.current;
                // Reverted the round-17 dedupe: explicit direction from
                // testing was to keep the original occurrence in Up Next —
                // "add to Priority" means play a copy sooner, not move the
                // song. The actual bug behind "showed several times" wasn't
                // this at all — it was SwipeableRow firing onSwipeRight
                // more than once for a single physical swipe (RNGH can
                // report the ACTIVE state twice when this pan competes with
                // an enclosing FlatList's scroll recognizer, which a queue
                // list always is) — fixed there with a per-gesture latch
                // instead.
                await syncPriority(currentIndex);
                let priority = priorityRef.current;
                const insertAt = currentIndex + 1 + priority.length;
                await AudioEngine.add(stampQid(song), insertAt);
                priority = [...priority, song.id];
                priorityRef.current = priority;
                setPriorityQueue(priority);
                return priority;
            } catch (e) { console.error('addToQueue:', e); return priorityRef.current; }
        };
        const next = addQueueLockRef.current.then(run, run);
        addQueueLockRef.current = next;
        return next;
    }, []);

    // Additive helper for optional remote control: appends to the logical
    // queue end (loaded by the normal top-up/loop path) without disturbing
    // the priority zone. Existing queue functions above are unchanged.
    const appendToQueue = useCallback((song, sourceName) => {
        if (!song?.id) return Promise.resolve(priorityRef.current);
        if (sourceName) queueSourceRef.current[song.id] = sourceName;
        const run = async () => {
            try {
                const currentIndex = await AudioEngine.getCurrentTrack();
                if (currentIndex === null || currentIndex === undefined) return priorityRef.current;
                // Marked so a reassess or a shuffle change never replaces it.
                const added = { ...song, _appended: true, _qid: newQid() };
                logicalQueueRef.current = [...logicalQueueRef.current, added];
                const pl = playlistRef.current;
                if (pl) {
                    const nextPl = {
                        ...pl,
                        queue: [...(Array.isArray(pl.queue) ? pl.queue : []), added],
                    };
                    playlistRef.current = nextPl;
                    setCurrentPlaylist(nextPl);
                    if (pl.path && !pl.searchOnly) {
                        try {
                            const existing = await getSession(pl.path);
                            await setSession(pl.path, { ...existing, queue: nextPl.queue });
                        } catch { }
                    }
                }
                setQueueEpoch(e => e + 1);
                await topUpQueueIfNeeded();
                return priorityRef.current;
            } catch (e) {
                console.error('appendToQueue:', e);
                return priorityRef.current;
            }
        };
        const next = addQueueLockRef.current.then(run, run);
        addQueueLockRef.current = next;
        return next;
    }, []);

    // Promote an existing up-next song to the priority section (swipe-right
    // on a non-priority row inside the queue view). Returns the updated
    // priority list for the same reason as addToQueue above — the caller
    // was showing the promoted song still under "Up Next" because it was
    // reading the pre-update priority list before this component's state
    // had actually re-rendered.
    //
    // Takes realIndex (the exact queue slot), not songId — it used to take
    // songId and resolve it with queue.findIndex(t => t.id === songId),
    // which always resolves to the FIRST matching slot. That's wrong the
    // moment a song appears more than once in the queue, which includes the
    // currently-playing song appearing again later as a genuine upcoming
    // repeat: findIndex matched the currently-playing slot itself (the
    // first occurrence), tripped the idx <= currentIndex guard, and silently
    // did nothing — while the swipe's own success animation played anyway,
    // and the very next refresh (reading a fresh, correct currentIndex)
    // stopped showing that row under "Up Next" at all, since it never
    // belonged there in the first place. Looked exactly like "the song got
    // removed instead of added." Taking realIndex directly removes the
    // ambiguity entirely — there's no lookup to get wrong.
    const promoteToQueue = useCallback((realIndex, qid) => serialQueue(async () => {
        try {
            const currentIndex = await AudioEngine.getCurrentTrack();
            if (currentIndex === null || currentIndex === undefined) return { priority: priorityRef.current, insertedAt: null };
            if (realIndex === null || realIndex === undefined || realIndex <= currentIndex) return { priority: priorityRef.current, insertedAt: null };
            // Real bug found via screen recording: this had no check for
            // realIndex already sitting inside the priority zone itself.
            // QueueModal's swipe-right ("+Next") affordance was wired
            // identically for Priority rows and Up Next rows, so swiping an
            // already-priority row called this anyway — and since the logic
            // above only ever knows how to ADD another copy (see the
            // comment below on why that's correct for genuine Up Next ->
            // Priority promotion), it inserted a second, genuinely
            // redundant copy of a song that was already in Priority. Both
            // then existed as separate queue slots, and removing one but
            // not the other read as "deleting one song deleted two" once a
            // subsequent removal changed the priority-zone boundary out
            // from under the surviving copy. Promoting something already in
            // Priority isn't a meaningful action, so this now no-ops
            // instead of duplicating.
            await syncPriority(currentIndex);
            const priorityEnd = currentIndex + 1 + priorityRef.current.length;
            if (realIndex < priorityEnd) return { priority: priorityRef.current, insertedAt: null };
            const queue = await AudioEngine.getQueue();
            // The row may have moved since it was swiped: find it again by its slot id.
            if (qid && queue[realIndex]?._qid !== qid) realIndex = queue.findIndex(t => t._qid === qid);
            const track = realIndex >= 0 ? queue[realIndex] : null;
            if (!track || realIndex < currentIndex + 1 + priorityRef.current.length) return { priority: priorityRef.current, insertedAt: null };
            const insertAt = currentIndex + 1 + priorityRef.current.length;
            await AudioEngine.add(stampQid(track), insertAt);
            const next = [...priorityRef.current, track.id];
            priorityRef.current = next;
            setPriorityQueue(next);
            // Reverted the round-17 dedupe here too — explicit direction
            // was to keep the original occurrence in Up Next (promoting
            // plays a copy sooner, doesn't move the song). See addToQueue's
            // matching comment above for what the real "showed several
            // times" bug actually was.
            return { priority: next, insertedAt: insertAt };
        } catch (e) { console.error('promoteToQueue:', e); return { priority: priorityRef.current, insertedAt: null }; }
    }), []);

    const removeFromQueue = useCallback((realIndex, qid) => serialQueue(async () => {
        try {
            const currentIndex = await AudioEngine.getCurrentTrack();
            if (currentIndex === null || currentIndex === undefined) return priorityRef.current;
            // The removal runs a moment after the swipe (after its animation): the queue may
            // have moved on, so find the row again by its slot id instead of trusting the old
            // number. Gone already, or now playing / played: nothing to remove.
            if (qid) {
                const q = await AudioEngine.getQueue();
                if (q[realIndex]?._qid !== qid) realIndex = q.findIndex(t => t._qid === qid);
            }
            if (realIndex === null || realIndex === undefined || realIndex <= currentIndex) return priorityRef.current;
            await AudioEngine.remove(realIndex);
            await syncPriority(currentIndex);
            const priorityCount = priorityRef.current.length;
            const priorityEnd = currentIndex + 1 + priorityCount;
            let next = priorityRef.current;
            if (realIndex < priorityEnd) {
                // Removed slot was within the priority window — drop the
                // exact tracked entry at that position, not just whichever
                // happens to be last. The priority array is laid out in the
                // same order as the priority zone itself (index 0 =
                // currentIndex+1, index 1 = currentIndex+2, ...), so a
                // slot's offset within that zone is also its index in the
                // tracked array. Always dropping the last entry was wrong
                // the moment there was more than one priority item and you
                // removed anything other than the last of them — it kept
                // the removed song's id tracked and untracked a completely
                // different, still-queued song instead. That's very likely
                // what was behind priority items getting miscounted as
                // "Up Next" after enough removals — the tracked array's
                // LENGTH stayed numerically right (so the boundary math
                // mostly still worked), but its CONTENTS silently drifted
                // from what was actually in the priority zone.
                const priorityIdx = realIndex - (currentIndex + 1);
                next = [...next.slice(0, priorityIdx), ...next.slice(priorityIdx + 1)];
            }
            priorityRef.current = next;
            setPriorityQueue(next);
            // Removing a song shrinks the loaded window the same way a song
            // finishing does — top up here too instead of only checking on
            // natural track advance, so removing several in a row can't
            // drain the window down without anything topping it back up
            // until the next real track change happens to come along.
            topUpQueueIfNeeded();
            return next;
        } catch (e) { console.error('removeFromQueue:', e); return priorityRef.current; }
    }), []);

    // Moves one upcoming song to a new slot (drag to reorder in the Queue).
    // `toReal` is the slot it should end up in. Which zone (Priority or Up
    // Next) it lands in follows from where it is dropped: inside the
    // priority rows it becomes priority, after them it becomes Up Next.
    const moveInQueue = useCallback((fromReal, toReal, endOfPriority = false, topOfUpNext = false) => serialQueue(async () => {
        try {
            const currentIndex = await AudioEngine.getCurrentTrack();
            if (currentIndex === null || currentIndex === undefined) return priorityRef.current;
            if ((fromReal === toReal && !endOfPriority && !topOfUpNext) || fromReal <= currentIndex || toReal <= currentIndex) return priorityRef.current;
            const queue = await AudioEngine.getQueue();
            const track = queue[fromReal];
            if (!track) return priorityRef.current;
            await syncPriority(currentIndex);
            const pc = priorityRef.current.length;
            const pStart = currentIndex + 1;
            const wasPriority = fromReal < pStart + pc;
            const pcWithout = wasPriority ? pc - 1 : pc;
            const ins = toReal - pStart;   // its place among the upcoming songs without itself
            // endOfPriority: a song from Up Next dropped below the last Priority row (the slot is the same
            // as the top of Up Next, so the list alone cannot tell the two apart).
            // topOfUpNext: a Priority song dropped at the top of Up Next leaves Priority (without it, a song from
            // Priority dropped on that same slot always stayed last in Priority, so nothing could be moved there).
            const becomesPriority = ins < pcWithout || (ins === pcWithout && (wasPriority ? !topOfUpNext : endOfPriority));
            const pcNew = pcWithout + (becomesPriority ? 1 : 0);
            await AudioEngine.remove(fromReal);
            await AudioEngine.add(track, toReal);
            const after = await AudioEngine.getQueue();
            const next = after.slice(pStart, pStart + pcNew).map(t => t.id);
            priorityRef.current = next;
            setPriorityQueue(next);
            return next;
        } catch (e) { console.error('moveInQueue:', e); return priorityRef.current; }
    }), []);

    const jumpToQueueIndex = useCallback((realIndex) => {
        // Real gap found here: tapping a song while something else was
        // already mid-transition (most commonly: the current track fading
        // toward its own natural end) just silently did nothing — return
        // with no follow-up. Every other entry point in this file that
        // hits this same lock (playWithRamp, for one) queues itself to run
        // right after the in-flight transition finishes instead of
        // dropping the request. This did neither, which reads as an
        // unresponsive tap right when the user reaches for a different
        // song near the end of the current one — matching "account for a
        // user clicking into the end of a song where it's supposed to be
        // ramping already." Now consistent with the rest of this file.
        setPlayBlocked(false);   // choosing a song lifts the block after a replaced song
        if (isTransitionLocked()) { queueAction(() => jumpToQueueIndex(realIndex)); return; }
        // (The DJ disc is dimmed further down, once any crossfade this pick waits for is over: dimming it at the tap
        // held it dim for the whole wait, and for good-looking nothing if a newer pick replaced this one.)
        // Same lock as add/promote/remove/move (see serialQueue's own
        // comment): this reads the native queue, then the priority zone, then
        // issues several remove/add/skip calls, and a swipe that landed in one
        // of those gaps computed its own insert/removal positions from a stale
        // priorityRef and native index. Exactly the class of bug the other four
        // were already protected from.
        const myJump = ++queueJumpTokenRef.current;
        return serialQueue(async () => {
            try {
                // A song picked in the queue while a crossfade is running waits for it to finish, then plays. Only the newest
                // pick is kept: an older one gives up the moment a newer one arrives.
                let phase = await crossfadePhase();
                for (let i = 0; i < 200 && phase !== 0; i++) {
                    await new Promise(r => setTimeout(r, 100));
                    if (queueJumpTokenRef.current !== myJump) return;
                    phase = await crossfadePhase();
                }
                if (queueJumpTokenRef.current !== myJump) return;
                emitSkipPress();   // the DJ disc dims now, right before the song changes
                const currentIndex = await AudioEngine.getCurrentTrack();
                if (currentIndex === null || currentIndex === undefined) return;
                // `<=` and not `===`: the queue sheet builds its rows from the
                // queue as it was when the sheet last refreshed, so a song change
                // between the render and the tap can deliver an index that is now
                // BEHIND the current one. That used to fall into the priority
                // branch with a negative slice count (silently dropping most of
                // the priority list) and skip backwards to an already-played
                // track. Same guard the other queue actions use.
                if (realIndex == null || realIndex <= currentIndex) return;
                const priorityCount = priorityRef.current.length;
                const priorityStart = currentIndex + 1;
                const priorityEnd = priorityStart + priorityCount;

                // Real bug found here: tapping a song in the queue ALWAYS went
                // through fadeOutCurrentIfPlaying (a plain JS ramp) followed by
                // a fresh ramp-in — even with Crossfade on and something
                // already playing, this was never actually a crossfade, just a
                // fade-out-then-fade-in with a gap between them. Native's
                // skip(index) now crossfades itself when appropriate (see its
                // comment) by reusing the same startCrossfade() the natural
                // next-track transition uses — so when that applies, skip the
                // JS-side fade-out and the playWithRamp wrapper entirely and
                // hand off straight to native, which owns the whole transition
                // (both the outgoing fade and the incoming one) on its own.
                const wasPlaying = (await AudioEngine.getState()) === State.Playing;
                const crossfadeReady = wasPlaying
                    && (await getCrossfadeEnabled())
                    && (await getCrossfadeDurationSkip()) > 0.05;

                if (realIndex < priorityEnd) {
                    // Jumping to a row inside the priority zone itself (tapping
                    // the 2nd+ priority song in the Queue sheet, not just the
                    // first). The priority entries at priorityStart..realIndex
                    // (everything from the front of the priority list up to and
                    // including the one being jumped to) are about to end up
                    // BEHIND the new current index once this skip lands — they
                    // were "skipped past," not played, but either way they're no
                    // longer upcoming. Left untouched, priorityRef kept them
                    // forever, which threw off priorityCount (and therefore
                    // priorityEnd) for every add/promote/remove/jump after this.
                    // Trim them here; the ones still genuinely ahead
                    // (realIndex+1..priorityEnd-1) are untouched and stay
                    // priority, same as a normal "Up Next" jump leaves the rest
                    // of the queue untouched.
                    const skippedCount = realIndex - priorityStart + 1;
                    // The trim itself is done by the change listener at the moment the SHOWN song changes (not here): trimming
                    // now showed the skipped slots as Up Next rows for the whole crossfade before the song switched.
                    jumpHandledRef.current = { idx: realIndex, t: Date.now(), skipped: skippedCount };
                    try {
                        // These were Priority songs that are now behind the current one: a back skip puts them back into Priority.
                        const qq = await AudioEngine.getQueue();
                        for (let j = priorityStart; j <= realIndex; j++) if (qq[j]?._qid) playedPriQidsRef.current.add(qq[j]._qid);
                    } catch { }
                    if (crossfadeReady) {
                        await AudioEngine.skip(realIndex);
                    } else {
                        await fadeOutCurrentIfPlaying(await getAudioRamp());
                        forceReleaseFade();
                        const preClaimedId = preClaimFadeForFreshStart();
                        // Real bug found here: skip() has its OWN independent
                        // native crossfade decision (see its Swift comment) —
                        // this branch already decided NOT to crossfade
                        // (crossfadeReady false) and is about to run its own
                        // JS ramp-in via playWithRamp, but calling skip() as
                        // the startAction let native re-decide for itself and
                        // sometimes take its own crossfade branch anyway,
                        // silently replacing the JS ramp-in with native's
                        // internal crossfade volume curve — audible as "ramps
                        // out of the previous song, but never ramps into the
                        // new one" (the JS ramp-out above still ran normally;
                        // native's own crossfade just took over from there
                        // instead of the JS ramp-in that was supposed to
                        // follow it). load() is the purpose-built alternative
                        // that always does a plain track switch with no
                        // crossfade decision of its own — exactly what a
                        // JS-owned ramp needs under it.
                        await playWithRamp(preClaimedId, () => AudioEngine.load(realIndex, true));
                    }
                    return;
                }

                if (priorityCount > 0) queueFrozenRef.current = Date.now();
                const queue = await AudioEngine.getQueue();
                const priorityTracks = queue.slice(priorityStart, priorityEnd);
                for (let i = priorityEnd - 1; i >= priorityStart; i--) {
                    await AudioEngine.remove(i);
                }
                const newTargetIndex = realIndex - priorityCount;
                if (priorityTracks.length) {
                    await AudioEngine.add(priorityTracks, newTargetIndex + 1);
                }
                // The Priority songs were moved along behind the target and stay Priority: the change listener must not count the
                // landing as one of them being played (it did when the target had the same id as a Priority entry).
                jumpHandledRef.current = { idx: newTargetIndex, t: Date.now() };
                if (crossfadeReady) {
                    await AudioEngine.skip(newTargetIndex);
                } else {
                    await fadeOutCurrentIfPlaying(await getAudioRamp());
                    forceReleaseFade();
                    const preClaimedId = preClaimFadeForFreshStart();
                    // Same fix as the priority-zone branch above — see its
                    // comment.
                    await playWithRamp(preClaimedId, () => AudioEngine.load(newTargetIndex, true));
                }
                // topUpQueueIfNeeded only adds QUEUE_TOPUP_BATCH (4) songs per
                // call — enough for the steady-state "a song just finished,
                // drip-feed a few more" case it was actually designed for, but
                // jumping straight to a row well into "Up Next" can leave the
                // window far short of a full QUEUE_WINDOW_SIZE (25) in one
                // step; nothing here ever topped it back up afterward at all.
                // Calling it repeatedly (bounded, not truly unbounded) restores
                // a full window regardless of how big the jump was — each call
                // re-reads the current state, so it naturally stops early once
                // genuinely caught up or the logical queue itself runs out.
                for (let i = 0; i < Math.ceil(QUEUE_WINDOW_SIZE / QUEUE_TOPUP_BATCH); i++) {
                    await topUpQueueIfNeeded();
                }
            } catch (e) { queueFrozenRef.current = 0; console.error('jumpToQueueIndex:', e); }
        });
    }, []);

    // Loading an entire large playlist into TrackPlayer's native queue in one
    // AudioEngine.add() call was both the "queue takes a while to load" and
    // (very likely) the "queue ends up empty at the end" bug: that add() is
    // wrapped in a 6s withTimeout, and for a big enough playlist the native
    // add can still be in flight past that window, silently leaving the
    // tail never actually added. Paginating avoids both — only ~50 tracks
    // are ever pushed to the native queue at once, topped up as playback
    // gets close to the end of what's loaded. The FULL order still lives in
    // currentPlaylist.queue / session storage (unpaginated) since that's
    // what shuffle "memory" and resuming a session depend on — only what's
    // actually sitting in TrackPlayer's native queue is windowed.
    const QUEUE_WINDOW_SIZE = 25;
    const QUEUE_INITIAL_BATCH = 10;
    const QUEUE_TOPUP_BATCH = 4;
    // Triggers a top-up once the loaded NORMAL (non-priority) upcoming count
    // drops to 23, adding 4 back to reach 27 — keeps it oscillating in the
    // 23-27 range around a ~25 steady state. Priority is intentionally
    // excluded from this count entirely (see topUpQueueIfNeeded below) —
    // queuing or clearing priority tracks shouldn't grow or shrink the
    // normal window at all.
    const QUEUE_TOPUP_THRESHOLD = 23;
    // How much of the not-yet-loaded order is written into a saved session
    // (see saveSession). Only the loaded window lives natively, so a saved
    // session has to carry the rest of the logical order with it or the queue
    // comes back as just that window. Bounded because this is written on
    // every track change and a whole-library shuffle can have thousands of
    // songs ahead: 500 upcoming entries is far more than a session gets
    // through, and past the cap the existing "the playlist finished a round"
    // logic takes over exactly as it does today.
    const MAX_SAVED_TAIL = 500;
    const logicalQueueRef = useRef([]);
    const loadedThroughRef = useRef(0);
    // Smart/Dumb reassessment state: round intervals in logicalQueue positions,
    // and the loadedThrough value random order last reassessed at.
    const queueRoundsRef = useRef([]);
    const randomBaseRef = useRef(0);
    const reassessGenRef = useRef(0);
    // Call after loadedThroughRef is set for the new queue.
    const resetReassess = (rounds) => {
        queueRoundsRef.current = rounds || [];
        randomBaseRef.current = loadedThroughRef.current;
        reassessGenRef.current += 1;
    };
    // A top-up reads loadedThroughRef, awaits the native add, and only then
    // advances it. Two of them overlapping (a track-change event landing while
    // a remove/jump is still going) read the same value, compute the SAME
    // slice, and add it twice, the same upcoming track then exists twice in
    // the native queue. One at a time is all this ever needed to be.
    const topUpRunningRef = useRef(false);
    // A request that arrives while one is running used to be dropped. It is
    // remembered instead, and one more pass runs when the current one ends.
    const topUpPendingRef = useRef(false);
    // Every window fill (the first 15 after a tap, and every later top-up) goes
    // through this one chain, so two can never read the same loadedThroughRef
    // and append the same songs twice. A queue rebuild also waits for it before
    // reset()/add(), so a top-up that was already in flight cannot land in the
    // freshly built queue and put old songs into it. While a rebuild is in the
    // middle of changing the native queue, a new fill waits and runs afterwards.
    const windowLockRef = useRef(Promise.resolve());
    const queueRebuildRef = useRef(0);
    // Which playlist a tap/Play/Shuffle/load action is building a queue for. Set
    // synchronously, before the action's first await, and cleared when the action
    // (or the queued retry it handed off to) finishes. Opening the Player in the
    // middle of a tap used to fire PlayerScreen's mount effect, which saw the OLD
    // currentPlaylist and called loadPlaylist for the same playlist — a second
    // rebuild that replaced the queue the tap had just built. Both loadPlaylist
    // and that mount effect now check this and skip.
    const activePlaylistPathRef = useRef(null);
    const activePlaylistTokenRef = useRef(null);
    const activePlaylistAtRef = useRef(0);
    // A real build finishes well under this; the timeout only stops a lost action
    // (e.g. its queued retry got replaced) from blocking this playlist forever.
    const ACTIVE_PLAYLIST_MAX_MS = 20000;
    const isPlaylistActionInFlight = useCallback((path = null) => {
        if (!activePlaylistTokenRef.current) return false;
        if ((Date.now() - activePlaylistAtRef.current) >= ACTIVE_PLAYLIST_MAX_MS) return false;
        return path ? activePlaylistPathRef.current === path : true;
    }, []);
    const beginPlaylistAction = useCallback((path) => {
        const token = {};
        activePlaylistPathRef.current = path;
        activePlaylistTokenRef.current = token;
        activePlaylistAtRef.current = Date.now();
        return token;
    }, []);
    const endPlaylistAction = useCallback((token) => {
        if (activePlaylistTokenRef.current !== token) return;
        activePlaylistPathRef.current = null;
        activePlaylistTokenRef.current = null;
        activePlaylistAtRef.current = 0;
    }, []);
    const runWindowLocked = (fn) => {
        const next = windowLockRef.current.then(fn, fn);
        windowLockRef.current = next;
        return next;
    };
    const releaseQueueRebuild = () => {
        // A count, not a flag: two rebuilds can overlap, and the earlier one finishing must
        // not say "safe" while the later one is still changing the native queue.
        queueRebuildRef.current = Math.max(0, queueRebuildRef.current - 1);
        if (queueRebuildRef.current === 0 && topUpPendingRef.current) { topUpPendingRef.current = false; topUpQueueIfNeeded(); }
    };

    // Resets TrackPlayer to a fresh window of `fullQueue` starting at logical
    // index `anchorIndex` — native index 0 IS anchorIndex, so there's no
    // separate "skip to index" step needed after this, unlike before.
    //
    // Only actually loads QUEUE_INITIAL_BATCH (10) up front now, not the
    // full 25 — AudioEngine.add() is a real native bridge call whose cost
    // scales with how many tracks are in it, so a smaller first batch means
    // less time between tapping something and it actually being ready to
    // play. The rest of the window (up to 25) gets topped up right after,
    // in the background, via the exact same path (topUpQueueIfNeeded) that
    // already handles keeping it filled as songs play — this is just an
    // extra call to it immediately rather than waiting for the threshold.
    const primeNativeQueue = async (fullQueue, anchorIndex = 0, rounds = []) => {
        logicalQueueRef.current = fullQueue;
        const batch = stampQids(fullQueue.slice(anchorIndex, anchorIndex + QUEUE_INITIAL_BATCH));
        primedQidRef.current = batch[0]?._qid ?? null;
        queueRebuildRef.current += 1;
        try {
            // Let any fill that is already running finish its native add first; a fill
            // that arrives after this point is deferred until the new queue is in place.
            await windowLockRef.current.catch(() => { });
            await AudioEngine.reset();
            playedPriQidsRef.current.clear();
            lastIndexRef.current = null;   // a new queue: the old index says nothing about it (would read as a back skip)
            await withTimeout(AudioEngine.add(batch), 6000);
            loadedThroughRef.current = anchorIndex + batch.length;
            resetReassess(rounds);
            console.log(`[QUEUE] prime: ${fullQueue.length} logical, ${batch.length} added at native 0, loadedThrough=${loadedThroughRef.current}`);
        } finally {
            releaseQueueRebuild();
        }
        // Deliberately NOT calling fillRestOfWindow() here — callers that
        // also need to re-insert priority tracks (restorePriorityTracks) do
        // that FIRST and call fillRestOfWindow() themselves right after.
        // Firing it from in here would race that insert — both are
        // AudioEngine.add() calls, one inserting at a specific index and
        // one appending, and interleaving them is asking for a scrambled
        // queue order.
    };

    // Real bug found here (there wasn't a fix for it before — this function
    // didn't exist): loadPlaylist/playPlaylistOrdered/playPlaylistShuffled/
    // playSongFromPlaylist all went through primeNativeQueue above, which
    // ALWAYS calls AudioEngine.reset() first — reset() hard-stops the
    // currently-playing audio node immediately (see its native comment).
    // That's why NONE of those four could ever crossfade even with
    // Crossfade on and a song already playing: reset() kills the exact
    // audio a crossfade needs to fade OUT of before a crossfade could ever
    // get a chance to start. "Clicking songs / hitting Play/Shuffle still
    // doesn't crossfade — it's not a crossfade at all" was accurate.
    //
    // Fix reuses the crossfade AudioEngine.skip(index) already does for a
    // manual skip (see its own comment) instead of duplicating that logic:
    // insert the new queue right after the currently-playing track instead
    // of wiping the queue first, skip() to it (which crossfades under the
    // same conditions a Skip does), THEN remove everything else that was
    // in the old queue. The outgoing track's own audio node is never
    // touched by any of this — it's the same node startCrossfade() already
    // knows how to fade out on its own.
    //
    // Returns whether it actually crossfaded, so the caller knows whether
    // it still needs to run the ramp-in (preClaimFadeForFreshStart +
    // playWithRamp) itself — a crossfade owns its own fade-in natively, a
    // plain reset+ramp fresh-start doesn't.
    const primeQueueForTransition = async (fullQueue, rampDuration, anchorIndex = 0, rounds = []) => {
        emitSkipPress();   // a new song is about to start: the DJ disc dims right away
        pendingNextPlaylistRef.current = null;   // a fresh start replaces the whole queue
        const wasPlaying = (await AudioEngine.getState()) === State.Playing;
        const skipCrossfadeDuration = await getCrossfadeDurationSkip();
        const crossfadeReady = wasPlaying
            && (await getCrossfadeEnabled())
            && skipCrossfadeDuration > 0.05;

        if (!crossfadeReady) {
            await fadeOutCurrentIfPlaying(rampDuration);
            // A newer action replaced this one while it was ramping out: stop here and leave the volume
            // alone (that action is already ramping out and will load its own song).
            if (isActionPreempted()) throw ACTION_SUPERSEDED;
            forceReleaseFade();
            const preClaimedId = preClaimFadeForFreshStart();
            // Real bug found here: this branch claimed the fade lock and then
            // handed the id to the caller to release by calling playWithRamp.
            // If primeNativeQueue threw (a native reset/add failing), the
            // caller never got an id, the lock was never released, and
            // isTransitionLocked() stayed true for the rest of the session,
            // every later play/pause/skip and every queue action went to
            // queueAction, which then never drains. The crossfade branch below
            // already guards this with a finally; this one didn't.
            try {
                await primeNativeQueue(fullQueue, anchorIndex, rounds);
            } catch (e) {
                forceReleaseFade();
                throw e;
            }
            if (isActionPreempted()) { releaseFadeById(preClaimedId); throw ACTION_SUPERSEDED; }
            return { preClaimedId, crossfaded: false };
        }

        // Real bug found here (matches "Play/Shuffle/tapping a song shows
        // the wrong song mid-crossfade" + "queues another of the same song,
        // only sometimes"): this whole insert->skip->remove sequence is 3
        // separate awaited native calls, and NOTHING here claimed the
        // transition lock across them — isTransitionLocked() stayed false
        // the entire time. checkRampWindow's natural-end-of-track poll
        // checks that exact lock before deciding to start its own fade, so
        // a poll tick landing in any of the gaps between these 3 calls
        // could run concurrently with this sequence, shifting native's
        // queue/index state out from under the toRemove math below (which
        // is only correct if nothing else touches the queue between
        // reading oldQueue/curIdx and the final remove()) — explaining both
        // a stray leftover duplicate entry (an old index that should've
        // been removed, wasn't) and a brief flash of the wrong track. Only
        // reproduces when the timing happens to line up, matching "only
        // sometimes". Fixed by claiming the same fade lock the non-
        // crossfade branch above already uses for this — checkRampWindow
        // backs off entirely while it's held, same as it already does for
        // every other transition.
        preClaimFadeForFreshStart();
        try {
            queueRebuildRef.current += 1;
            // No window fill may be mid-add while the queue is read, reordered and trimmed below.
            await windowLockRef.current.catch(() => { });
            const oldQueue = await AudioEngine.getQueue();
            const curIdx = await AudioEngine.getCurrentTrack();
            logicalQueueRef.current = fullQueue;
            const batch = stampQids(fullQueue.slice(anchorIndex, anchorIndex + QUEUE_INITIAL_BATCH));
            primedQidRef.current = batch[0]?._qid ?? null;
            playedPriQidsRef.current.clear();
            lastIndexRef.current = null;   // a new queue: the old index says nothing about it (would read as a back skip)
            const insertAt = curIdx + 1;
            await withTimeout(AudioEngine.add(batch, insertAt), 6000);
            loadedThroughRef.current = anchorIndex + batch.length;
            resetReassess(rounds);
            console.log(`[QUEUE] crossfade prime: ${fullQueue.length} logical, ${batch.length} inserted at native ${insertAt}, loadedThrough=${loadedThroughRef.current}`);
            // crossfadeToIndex instead of skip() — skip() re-derives its
            // own crossfade decision from native's state at the moment it
            // runs, which is exactly the race described above (a real gap
            // this function's own lock doesn't close, since it can't touch
            // native's independent natural-end detection). Everything
            // crossfadeToIndex needs was already confirmed true, above,
            // before any of this started.
            await AudioEngine.crossfadeToIndex(insertAt, skipCrossfadeDuration);
            // Everything at or before curIdx kept its original position (the
            // insert above only affects insertAt and later); everything after
            // curIdx got pushed up by batch.length by that same insert. Remove
            // it all — including curIdx itself, now that we've already
            // skip()'d away from it — leaving only the freshly-inserted batch,
            // which then becomes indices 0..batch.length-1 exactly like a
            // normal primeNativeQueue result.
            const toRemove = [];
            for (let i = 0; i < oldQueue.length; i++) toRemove.push(i <= curIdx ? i : i + batch.length);
            if (toRemove.length) await AudioEngine.remove(toRemove);
        } finally {
            // Native owns the actual crossfade audio from here — this lock
            // was only ever guarding the queue-mutation sequence above, not
            // the crossfade itself, so it's safe to release the moment
            // that sequence is done rather than waiting on the crossfade's
            // own duration.
            forceReleaseFade();
            releaseQueueRebuild();
        }
        return { preClaimedId: null, crossfaded: true };
    };

    // What a fresh start (tap, Play, Shuffle, back-wrap) shows, and WHEN. Without a crossfade the song is shown at once (the
    // audio starts a moment later). With a crossfade it is shown the way a skip shows it: native announces the new song halfway
    // through the crossfade, and only then do the cover, title, playlist name, bar and row visualizer switch (the listener
    // below applies `pendingShowRef` when that announcement arrives). A timer applies it anyway if the announcement never
    // came, but only if nothing else has changed the shown song in the meantime.
    const pendingShowRef = useRef(null);
    const showStartedSong = (crossfaded, song, pl, finishFn) => {
        const apply = () => {
            if (pl) { playlistRef.current = pl; setCurrentPlaylist(pl); }
            setCurrentTrack(prev => (prev?.id === song?.id && prev?.artwork ? { ...primedTrack(song), artwork: prev.artwork } : primedTrack(song)));
        };
        // The row visualizer follows the tapped song from the moment of the tap (setVizPending at the start of the action):
        // during a crossfade it is on the new song's row at once while the old song is still fading out. It is released when
        // the shown song changes (here, or in the track listener at the halfway point).
        if (!crossfaded) { apply(); clearVizPending(); }
        else {
            const pend = { qid: primedQidRef.current, pl, from: currentTrackRef.current?._qid ?? null };
            pendingShowRef.current = pend;
            setTimeout(() => {
                if (pendingShowRef.current !== pend) return;
                pendingShowRef.current = null;
                if ((currentTrackRef.current?._qid ?? null) !== pend.from) return;   // something else changed the shown song already
                apply();
                clearVizPending();
            }, 10000);
        }
        if (finishFn) finishFn();
    };

    const fillRestOfWindow = () => runWindowLocked(async () => {
        // A queue rebuild is running: it fills the window itself once the new
        // queue is in place, so an add landing now would go into the wrong queue.
        if (queueRebuildRef.current > 0) { console.log('[QUEUE] fill skipped: queue rebuild in progress'); return; }
        try {
            // This fill loads up to 15 songs at once, so a round starting anywhere in that group must be
            // reassessed before any of it goes into the native queue (the lookahead has to cover the fill).
            const room = Math.max(0, Math.min(QUEUE_WINDOW_SIZE - QUEUE_INITIAL_BATCH,
                logicalQueueRef.current.length - loadedThroughRef.current));
            if (room > 0) await maybeReassessUpcoming(room);
            // A rebuild can have started while the play counts were read.
            if (queueRebuildRef.current > 0) return;
            const rest = stampQids(logicalQueueRef.current.slice(loadedThroughRef.current, loadedThroughRef.current + (QUEUE_WINDOW_SIZE - QUEUE_INITIAL_BATCH)));
            if (rest.length) {
                await withTimeout(AudioEngine.add(rest), 6000);
                loadedThroughRef.current += rest.length;
                console.log(`[QUEUE] fill: ${rest.length} added, loadedThrough=${loadedThroughRef.current}/${logicalQueueRef.current.length}`);
                setQueueEpoch(e => e + 1);   // the queue just grew: an open Up Next sheet looks again
            }
        } catch (e) { console.error('fillRestOfWindow:', e); }
    });

    // Wrap around the ENTIRE body of loadPlaylist/playPlaylistOrdered/
    // playPlaylistShuffled/playSongFromPlaylist. The currently-RUNNING
    // action always finishes (an in-flight AudioEngine.reset/add can't be
    // safely interrupted), but a NEW tap arriving while a previous one is
    // still just QUEUED (not yet started) replaces it entirely instead of
    // both running one after another. Without this, rapid taps queued up
    // strictly FIFO and every single one played out in full — tapping
    // through several songs felt like each tap got added to a playback
    // queue instead of the latest tap just taking over.
    const queueJumpTokenRef = useRef(0);   // the newest song picked in the queue sheet (older ones give up while held)
    const playActionLockRef = useRef(Promise.resolve());
    const latestPendingRef = useRef(null);
    const actionRunningRef = useRef(false);
    const runExclusivePlayAction = (fn) => {
        const entry = {};
        latestPendingRef.current = entry;
        // One counter for song taps AND queue-sheet picks, so whichever came last wins even when they are held across paths.
        const myPick = ++queueJumpTokenRef.current;
        // An earlier action is still running (ramping out, loading or ramping in): ramp out right now and
        // let this one, the newest, be the only one that ramps in.
        if (actionRunningRef.current) preemptForNewAction();
        const run = async () => {
            if (latestPendingRef.current !== entry) return; // superseded before it got a turn
            latestPendingRef.current = null;
            // A tap during a crossfade (either half) is held until the crossfade is over, then plays. Only ONE tap is held:
            // a newer tap replaces it (the loop gives up as soon as one arrives), so clicking a lot never makes a chain.
            {
                let phase = await crossfadePhase();
                if (phase !== 0) {
                    console.log(`[PLAY] tap held until the crossfade is done (phase ${phase})`);
                    for (let i = 0; i < 200 && phase !== 0; i++) {
                        await new Promise(r => setTimeout(r, 100));
                        if (latestPendingRef.current !== null || queueJumpTokenRef.current !== myPick) return;   // a newer tap or queue pick took over while this one waited
                        phase = await crossfadePhase();
                    }
                }
            }
            setPlayBlocked(false);   // starting a song lifts the block after a replaced song
            actionRunningRef.current = true;
            try {
                await waitForPreempt();
                setActionEpoch(getPreemptEpoch());
                await fn();
            } catch (e) {
                if (e === ACTION_SUPERSEDED) return;
                // This chain has no other catch anywhere in it — an
                // uncaught error here previously just became a silently
                // swallowed rejection (Play/Shuffle doing visibly nothing,
                // no error, no crash). Logging at minimum makes a bug like
                // that show up somewhere instead of just looking like
                // nothing happened.
                console.error('runExclusivePlayAction:', e);
            } finally {
                actionRunningRef.current = false;
                // Only the newest action restores the sound if it ended without starting a song.
                if (latestPendingRef.current === null) restoreAfterPreemptIfSilenced();
            }
        };
        const chained = playActionLockRef.current.then(run, run);
        playActionLockRef.current = chained;
        return chained;
    };

    // Smart/Dumb reassess, called inside the top-up lock before slicing the next
    // batch. Only weighted modes do anything. Random order rebuilds what is not
    // loaded yet every quarter playlist; Shuffle order rebuilds each round just
    // before its first song loads. Nothing before loadedThroughRef (the native
    // queue, so everything visible, and the priority songs) is ever touched.
    const maybeReassessUpcoming = async (lookahead = QUEUE_TOPUP_BATCH) => {
        if (pendingNextPlaylistRef.current) return;
        const mode = shuffleOnRef.current ? shuffleModeRef.current : 'off';
        if (!modeNeedsCounts(mode)) return;
        const pl = playlistRef.current;
        if (!pl?.songs?.length) return;
        let before = logicalQueueRef.current;
        const plan = reassessPlan({
            mode,
            queueLength: before.length,
            loadedThrough: loadedThroughRef.current,
            playlistLength: pl.songs.length,
            randomBase: randomBaseRef.current,
            rounds: queueRoundsRef.current,
            lookahead,
        });
        randomBaseRef.current = plan.randomBase;
        if (!plan.kind) return;
        const gen = reassessGenRef.current;
        for (const { unseenStart, unseenEnd, round } of plan.targets) {
            const source = round?.songs?.length ? round.songs : pl.songs;
            const counts = await getPlayCounts(source).catch(() => ({}));
            // The queue may have been rebuilt (shuffle toggle, another playlist,
            // session restore) while the counts loaded: those resets bump the
            // generation and the stale reassess is dropped.
            if (reassessGenRef.current !== gen) return;
            // Read again: appendToQueue adds to the end without this lock.
            const current = logicalQueueRef.current;
            // primeNativeQueue puts the new queue in place before it bumps the generation, so
            // also check that this is still the same queue (only added to at the end).
            if (current.length < before.length || before.some((t, i) => current[i] !== t)) return;
            const nextQueue = reassessQueue({
                kind: plan.kind,
                queue: current,
                unseenStart,
                unseenEnd,
                round,
                songs: source,
                mode,
                counts,
                keyOf: playCountKeyN,
                idOf: (t) => t.id,
            });
            if (nextQueue.length === current.length && nextQueue.every((t, i) => t === current[i])) continue;
            logicalQueueRef.current = nextQueue;
            before = nextQueue;
            const plNow = playlistRef.current;
            if (plNow) {
                playlistRef.current = { ...plNow, queue: nextQueue };
                setCurrentPlaylist(prev => (prev && prev.path === plNow.path ? { ...prev, queue: nextQueue } : prev));
            }
            console.log(`[REASSESS] ${mode} ${plan.kind}: rebuilt logical ${unseenStart}..${unseenEnd} with fresh counts`);
        }
    };

    const topUpQueueIfNeeded = async () => {
        if (topUpRunningRef.current) { topUpPendingRef.current = true; return; }   // see its declaration: overlapping runs add the same slice twice
        // A rebuild owns the native queue right now; a top-up read/index/add in the
        // middle of it would measure the old queue and append into the new one.
        if (queueRebuildRef.current > 0) { topUpPendingRef.current = true; return; }
        topUpRunningRef.current = true;
        return runWindowLocked(async () => {
        try {
            if (queueRebuildRef.current > 0) { topUpPendingRef.current = true; return; }
            if (loadedThroughRef.current >= logicalQueueRef.current.length) {
                // Reached the true end of the logical playlist, not just the
                // native window — previously this just returned here, so
                // playback would eventually run out and stop once you'd
                // actually played through everything, rather than looping
                // back to the start the way a "playlist" is generally
                // expected to. Extends the logical queue with a fresh pass
                // over the same playlist instead of stopping.
                //
                // Only actually loops for a real full-playlist playthrough:
                // this is the one place loadedThroughRef ever catches up to
                // logicalQueueRef's length, which only happens once every
                // song has actually been loaded through — a mid-playlist
                // skip/jump can't accidentally trigger it early.
                //
                // Reshuffles fresh for the new pass (current shuffle mode,
                // read live via the ref so a mode changed mid-playlist is
                // respected) rather than reusing the exact same shuffled
                // order the first pass used — the first pass's order stays
                // exactly what it was throughout, unaffected by this, since
                // logicalQueueRef only ever gets appended to here, never
                // rewritten from the start.
                const pend = pendingNextPlaylistRef.current;   // a queued playlist has not taken over yet: it is the one to repeat
                const pl = pend ? pend.playlist : playlistRef.current;
                if (!pl?.songs?.length) return;
                const passMode = pend ? (pend.shuffled ? pend.mode : 'off') : (shuffleOnRef.current ? shuffleModeRef.current : 'off');
                console.log(`[LOOP] playlist finished a round: next round is ${passMode !== 'off' ? 'shuffled (' + passMode + ')' : 'in order'}`);
                // An unshuffled round continues in the sort the list is showing, not the playlist's raw order.
                const passSongs = passMode === 'off'
                    ? (pl.searchOnly ? pl.songs : await getSortedOrder(pl.path, pl.songs))
                    : pl.songs;
                const nextPass = await buildQueueAsync(passSongs, passMode, logicalQueueRef.current[logicalQueueRef.current.length - 1]);
                const oldLen = logicalQueueRef.current.length;
                logicalQueueRef.current = [...logicalQueueRef.current, ...nextPass];
                if (nextPass.length) {
                    queueRoundsRef.current = [...queueRoundsRef.current, { start: oldLen, end: oldLen + nextPass.length, songs: passSongs }];
                }
            }
            const currentIndex = await AudioEngine.getCurrentTrack();
            if (currentIndex === null || currentIndex === undefined) return;
            const nativeLen = (await AudioEngine.getQueue()).length;
            // Priority tracks live in this same native queue, right after
            // the current track, so they'd otherwise count toward
            // "remaining" too — meaning queuing a few priority songs could
            // stave off a top-up that was actually needed, and clearing
            // them out could trigger one that wasn't. Subtracting them out
            // keeps this purely a normal-queue measurement, per "priority
            // is completely separate."
            const remaining = nativeLen - 1 - currentIndex - priorityRef.current.length;
            if (remaining < QUEUE_TOPUP_THRESHOLD) {
                await maybeReassessUpcoming();
                const next = stampQids(logicalQueueRef.current.slice(loadedThroughRef.current, loadedThroughRef.current + QUEUE_TOPUP_BATCH));
                if (next.length) {
                    await AudioEngine.add(next);
                    loadedThroughRef.current += next.length;
                    console.log(`[QUEUE] top-up: ${next.length} added, ${remaining} were left, loadedThrough=${loadedThroughRef.current}/${logicalQueueRef.current.length}`);
                }
            }
        } catch (e) { console.error('topUpQueue:', e); } finally {
            topUpRunningRef.current = false;
            // The deferred pass is started here, outside the window lock this run holds:
            // starting it inside would queue it behind this very lock and never run.
            if (topUpPendingRef.current && queueRebuildRef.current === 0) { topUpPendingRef.current = false; topUpQueueIfNeeded(); }
        }
        });
    };

    // Captures whatever's currently in the priority zone before a playlist
    // switch wipes the native queue — used when "Keep Priority Queue When
    // Switching Playlists" is on. Existing objects (with their real _qid
    // already stamped on) are returned as-is so re-adding them after the
    // switch doesn't need to treat them as new inserts.
    const capturePriorityTracks = async () => {
        try {
            if (!priorityRef.current.length) return [];
            const currentIndex = await AudioEngine.getCurrentTrack();
            if (currentIndex === null || currentIndex === undefined) return [];
            const queue = await AudioEngine.getQueue();
            const kept = alignPriority(priorityRef.current, queue, currentIndex);
            return queue.slice(currentIndex + 1, currentIndex + 1 + kept.length);
        } catch { return []; }
    };

    // Re-adds carried-over priority tracks right after the new current
    // track (which is always native index 0 immediately after
    // primeNativeQueue) and restores tracking for them. Falls back to
    // actually clearing priority when there's nothing to carry over, or the
    // setting is off.
    const restorePriorityTracks = async (carried) => {
        let ids = [];
        if (carried.length) {
            let added = false;
            try { await AudioEngine.add(carried, 1); added = true; } catch { }
            if (added) {
                ids = carried.map(t => t.id);
                // If the add only partly landed, do not keep tracking entries that are not in the queue.
                try { ids = alignPriority(ids, await AudioEngine.getQueue(), 0); } catch { }
            }
        }
        priorityRef.current = ids;
        setPriorityQueue(ids);
    };

    // Makes a queued playlist (see queuePlaylistNext) the current one: title,
    // shuffle state, EQ and saved session follow it from here on, and it keeps
    // repeating until something else is played.
    const finalizeNextPlaylist = async () => {
        const pend = pendingNextPlaylistRef.current;
        if (!pend) return null;
        pendingNextPlaylistRef.current = null;
        const pl = { ...pend.playlist, queue: pend.queue };
        // Refs first, so a top-up or a save that runs right now already sees it.
        playlistRef.current = pl;
        shuffleOnRef.current = pend.shuffled;
        if (pend.shuffled) shuffleModeRef.current = pend.mode;
        randomBaseRef.current = loadedThroughRef.current;
        setCurrentPlaylist(pl);
        setQueueEpoch(e => e + 1);
        setShuffleOn(pend.shuffled);
        if (pend.shuffled) setShuffleModeState(pend.mode);
        setSingleLoop(false);
        try {
            const eq = await getEQPreset(pl.path);
            applyEQPreset(eq);
            setEqPresetId(eq);
            await setShuffleOnStorage(pend.shuffled);
            if (pend.shuffled) await setShuffleMode(pend.mode);
        } catch { }
        return pl;
    };

    // Queues a whole playlist to follow the current song: everything upcoming
    // except the priority songs is replaced by this playlist's songs (in order
    // for Play, shuffled for Shuffle), and once its first song starts it is the
    // current playlist and keeps going until something else is played.
    // `orderedSongs` is the order Play would use (the playlist's sort).
    // Resolves { ok, reason }.
    const queuePlaylistNext = useCallback((playlist, shuffled, orderedSongs) => serialQueue(async () => {
        try {
            if (!playlist?.songs?.length) return { ok: false, reason: 'empty' };
            const mode = await getShuffleMode();
            // The song can end (or a transition can run) while we read the queue, which
            // would make the index and the priority slice wrong. Read, then confirm
            // nothing moved just before replacing; wait out a running transition; retry.
            let currentIndex = null, queue = null;
            for (let attempt = 0; attempt < 5; attempt++) {
                if (isTransitionLocked()) { await new Promise(r => setTimeout(r, 250)); continue; }
                const idx = await AudioEngine.getCurrentTrack();
                if (idx === null || idx === undefined) return { ok: false, reason: 'nothing-playing' };
                const q = await AudioEngine.getQueue();
                const idx2 = await AudioEngine.getCurrentTrack();
                if (idx2 === idx && !isTransitionLocked()) { currentIndex = idx; queue = q; break; }
            }
            if (currentIndex === null) return { ok: false, reason: 'busy' };
            // "Keep Priority Queue When Switching Playlists" decides whether the priority songs
            // survive; when it is off, only the playing song is kept.
            const keepPriority = await getKeepPriorityOnPlaylistSwitch();
            const keepEnd = currentIndex + 1 + (keepPriority ? priorityRef.current.length : 0);
            const priorityTracks = queue.slice(currentIndex + 1, keepEnd);
            // Unshuffled queues follow the list's sort even when called from somewhere other than the list screen.
            const ordered = !shuffled
                ? (playlist.searchOnly ? playlist.songs
                    : (orderedSongs?.length ? orderedSongs : await getSortedOrder(playlist.path, playlist.songs)))
                : null;
            // Shuffled: arranged so its first song is not the one that plays right before it.
            let rest;
            let restRounds = [];
            if (shuffled) {
                const built = await buildPaddedQueue(playlist.songs, mode, queue[keepEnd - 1], UPCOMING_BUFFER);
                rest = built.list;
                restRounds = built.rounds;
            } else {
                rest = await padToBuffer([...ordered], ordered, 'off');
            }
            if (!keepPriority && priorityRef.current.length) { priorityRef.current = []; setPriorityQueue([]); }
            // Same bulk replace as a shuffle change (reshuffleUpcoming).
            await withTimeout(AudioEngine.removeUpcomingTracks(), 4000);
            if (priorityTracks.length) await withTimeout(AudioEngine.add(priorityTracks), 4000);
            const batch = stampQids(rest.slice(0, QUEUE_WINDOW_SIZE));
            if (batch.length) await withTimeout(AudioEngine.add(batch), 6000);
            const newLogical = [...queue.slice(0, keepEnd), ...rest];
            logicalQueueRef.current = newLogical;
            loadedThroughRef.current = keepEnd + batch.length;
            resetReassess(shiftRounds(restRounds, keepEnd));
            console.log(`[QUEUE] queued playlist "${playlist.name}": ${playlist.songs.length} songs, ${rest.length} in the order, ${batch.length} added now, ${priorityTracks.length} priority kept, native queue was ${queue.length} long`);
            pendingNextPlaylistRef.current = { playlist, queue: newLogical, shuffled: !!shuffled, mode, qids: new Set(batch.map(t => t._qid)) };
            return { ok: true };
        } catch (e) { console.error('queuePlaylistNext:', e); return { ok: false, reason: 'error' }; }
    }), []);

    const loadPlaylist = useCallback((playlist, forceIndex = null, retryToken = null) => {
        if (!playlist?.path) return Promise.resolve();
        // A tap/Play/Shuffle for this same playlist is already building its queue:
        // this call is stale (PlayerScreen mounting right after the tap is the
        // common one) and rebuilding now would replace the queue that action built.
        if (!retryToken && isPlaylistActionInFlight(playlist.path)) {
            console.log(`[QUEUE] loadPlaylist skipped: ${playlist.path} is already being loaded`);
            return Promise.resolve();
        }
        const token = retryToken ?? beginPlaylistAction(playlist.path);
        // A transition-locked action hands its ownership to a queued retry instead of
        // ending it here, so the gap between "queued" and "retry runs" stays covered.
        let handedOff = false;
        return runExclusivePlayAction(async () => {
        // Previously just silently dropped the whole action if a transition
        // (most commonly someone else's natural end-of-track fade, which
        // isn't tied to runExclusivePlayAction's own lock at all) happened
        // to be in flight at this exact instant — nothing played, nothing
        // queued, no error, so tapping a playlist mid-transition looked
        // like it simply didn't work (or, from the Player screen, like it
        // was still showing the OLD playlist since nothing about the state
        // ever actually changed). Retrying once the lock clears, the same
        // way skipWithRamp already does, instead of dropping it.
        if (isTransitionLocked()) {
            handedOff = true;
            queueAction(() => {
                // The retry runs later: a newer action may own this path by then, and
                // must not be overwritten by this stale one.
                if (activePlaylistTokenRef.current !== token) {
                    console.log(`[QUEUE] queued loadPlaylist skipped: ${playlist.path} was replaced`);
                    return;
                }
                loadPlaylist(playlist, forceIndex, token);
            });
            return;
        }
        const searchOnly = !!playlist.searchOnly;
        const session = searchOnly ? null : await getSession(playlist.path);
        // This playlist's own remembered shuffle choice wins over the
        // global default, same as its remembered queue/index already do —
        // that's the whole point of per-playlist memory. Falls back to the
        // global default for a playlist that's never been played before
        // (no session yet, or an old session from before this existed).
        // Shuffle on/off and mode are GLOBAL (one setting for every playlist).
        const mode = await getShuffleMode();
        const isOn = await getShuffleOnStorage();
        const eq = await getEQPreset(playlist.path);
        applyEQPreset(eq); // fire-and-forget — doesn't need to block the play action
        // Also requires the remembered queue to actually still BE a non-empty
        // array: a corrupt/hand-edited entry (or one written by an older
        // version) could hold anything, and a non-array here would fail later
        // inside queue.slice()/primeQueueForTransition with an unhandled
        // rejection out of this callback (nothing wraps it in a try). When the
        // remembered queue is unusable the remembered index goes with it —
        // it's an index into THAT array, so carrying it over to a freshly
        // built queue would start the playlist at an unrelated song.
        const remembered = (Array.isArray(session?.queue) && session.queue.length) ? session.queue : null;
        let queue;
        let queueRounds = [];
        if (remembered) queue = remembered;
        else if (isOn) {
            const built = await buildPaddedQueue(playlist.songs, mode, undefined, UPCOMING_BUFFER + 1);
            queue = built.list;
            queueRounds = built.rounds;
        } else {
            // No saved queue: start in the order the playlist's list shows, not its raw scan order.
            // A search-only queue already holds the filtered songs in that order.
            const ordered = searchOnly ? playlist.songs : await getSortedOrder(playlist.path, playlist.songs);
            queue = await padToBuffer([...ordered], ordered, 'off', UPCOMING_BUFFER + 1);
        }
        let startIndex = forceIndex ?? (remembered ? (session.index ?? 0) : 0);
        // Both ends, not just the top: a negative index (a corrupt session, or
        // an import) used to pass straight through into queue.slice() (which
        // counts from the end) and setCurrentTrack(queue[-1]) = undefined.
        if (!Number.isInteger(startIndex) || startIndex < 0 || startIndex >= queue.length) startIndex = 0;

        const keepPriority = await getKeepPriorityOnPlaylistSwitch();
        const carriedPriority = keepPriority ? await capturePriorityTracks() : [];

        const { preClaimedId, crossfaded } = await primeQueueForTransition(queue, await getAudioRamp(), startIndex, queueRounds);
        await restorePriorityTracks(carriedPriority);
        fillRestOfWindow();
        await setQueueLoop();
        if (!crossfaded) await playWithRamp(preClaimedId);

        const pl = { ...playlist, queue };
        setQueueEpoch(e => e + 1);
        // Same reasoning as playSongFromPlaylist — don't wipe already-known art for a song that turns out to be the one
        // still playing. With a crossfade the shown song flips halfway through it (see showStartedSong).
        showStartedSong(crossfaded, queue[startIndex] ?? null, pl);
        setShuffleModeState(mode);
        setShuffleOn(isOn);
        setEqPresetId(eq);
        setSingleLoop(false);
        if (!searchOnly) await setSession(playlist.path, { queue, index: startIndex, shuffleOn: isOn, shuffleMode: mode });
        }).finally(() => { if (!handedOff) endPlaylistAction(token); });
    }, []);


    // Previous from the FIRST song of the queue used to wrap natively to the end of the loaded window (about 25 songs
    // in), so the queue then showed only the few songs topped up after that one. The song before the first is the last
    // song of the round, which the logical order already holds: it is moved to the front and the rest of the order stays
    // exactly as it was. skipWithRamp asks this (lock screen and headphone Previous included) after it has decided the
    // press is a real Previous and not a restart; anywhere else, going back is the normal skip.
    const backWrap = useCallback(async () => {
        try {
            const idx = await AudioEngine.getCurrentTrack();
            const logical = logicalQueueRef.current;
            const pl = playlistRef.current;
            if (idx === 0 && logical.length > 1 && pl?.path && queueRebuildRef.current === 0) {
                const tail = logical[logical.length - 1];
                const newLogical = [tail, ...logical.slice(0, -1)];
                await runExclusivePlayAction(async () => {
                    const carried = await capturePriorityTracks();
                    console.log(`[QUEUE] back from the first song: "${tail.title}" (end of the round) goes in front, ${newLogical.length - 1} behind it unchanged, carried priority=${carried.length}`);
                    const { preClaimedId, crossfaded } = await primeQueueForTransition(newLogical, await getSkipRamp());
                    await restorePriorityTracks(carried);
                    fillRestOfWindow();
                    await setQueueLoop();
                    if (!crossfaded) await playWithRamp(preClaimedId);
                    const next = { ...pl, queue: newLogical };
                    playlistRef.current = next;
                    setQueueEpoch(e => e + 1);
                    showStartedSong(crossfaded, tail, next);
                    if (!pl.searchOnly) await setSession(pl.path, { queue: newLogical, index: 0, shuffleOn: shuffleOnRef.current, shuffleMode: shuffleModeRef.current });
                });
                return true;
            }
        } catch (e) { console.error('backWrap:', e); }
        return false;
    }, []);
    useEffect(() => { setBackWrapHandler(backWrap); return () => setBackWrapHandler(null); }, [backWrap]);

    const playPlaylistOrdered = useCallback((playlist, orderedSongs, retryToken = null) => {
        if (!playlist?.path) return Promise.resolve();
        const token = retryToken ?? beginPlaylistAction(playlist.path);
        let handedOff = false;
        return runExclusivePlayAction(async () => {
        // Callers on a list screen pass its sorted order; other callers get the same order derived from the
        // persisted sort so "Play" never quietly means the playlist's raw scan order. A search-only queue
        // uses its filtered songs in the order the search list shows them.
        const searchOnly = !!playlist.searchOnly;
        const ordered = searchOnly ? playlist.songs
            : (orderedSongs?.length ? orderedSongs : await getSortedOrder(playlist.path, playlist.songs));
        // See loadPlaylist above for why this retries instead of dropping.
        if (ordered[0]) setVizPending(ordered[0]);
        if (isTransitionLocked()) {
            handedOff = true;
            queueAction(() => {
                if (activePlaylistTokenRef.current !== token) {
                    console.log(`[QUEUE] queued ordered play skipped: ${playlist.path} was replaced`);
                    return;
                }
                playPlaylistOrdered(playlist, ordered, token);
            });
            return;
        }
        const eq = await getEQPreset(playlist.path);
        applyEQPreset(eq); // fire-and-forget — doesn't need to block the play action
        const queue = [...ordered];
        const keepPriority = await getKeepPriorityOnPlaylistSwitch();
        const carriedPriority = keepPriority ? await capturePriorityTracks() : [];
        const { preClaimedId, crossfaded } = await primeQueueForTransition(queue, await getAudioRamp());
        await restorePriorityTracks(carriedPriority);
        fillRestOfWindow();
        await setQueueLoop();
        if (!crossfaded) await playWithRamp(preClaimedId);

        const pl = { ...playlist, queue };
        setQueueEpoch(e => e + 1);
        showStartedSong(crossfaded, queue[0] ?? null, pl);
        // (shuffle MODE is left alone: 'off' is not a mode, it is just the
        // order used for this queue. Setting it here made a later shuffle
        // toggle rebuild the queue with no shuffling at all.)
        setShuffleOn(false);
        setEqPresetId(eq);
        setSingleLoop(false);
        if (!searchOnly) {
            const existing = await getSession(playlist.path);
            await setSession(playlist.path, { ...existing, queue, index: 0, shuffleOn: false });
        }
        await setShuffleOnStorage(false);
        }).finally(() => { if (!handedOff) endPlaylistAction(token); });
    }, []);

    const playPlaylistShuffled = useCallback((playlist, retryToken = null) => {
        if (!playlist?.path) return Promise.resolve();
        const token = retryToken ?? beginPlaylistAction(playlist.path);
        let handedOff = false;
        return runExclusivePlayAction(async () => {
        // See loadPlaylist above for why this retries instead of dropping.
        if (isTransitionLocked()) {
            handedOff = true;
            queueAction(() => {
                if (activePlaylistTokenRef.current !== token) {
                    console.log(`[QUEUE] queued shuffle play skipped: ${playlist.path} was replaced`);
                    return;
                }
                playPlaylistShuffled(playlist, token);
            });
            return;
        }
        const useMode = await getShuffleMode();
        const eq = await getEQPreset(playlist.path);
        applyEQPreset(eq); // fire-and-forget — doesn't need to block the play action
        const built = await buildPaddedQueue(playlist.songs, useMode, undefined, UPCOMING_BUFFER + 1);
        const queue = built.list;
        const keepPriority = await getKeepPriorityOnPlaylistSwitch();
        const carriedPriority = keepPriority ? await capturePriorityTracks() : [];
        const { preClaimedId, crossfaded } = await primeQueueForTransition(queue, await getAudioRamp(), 0, built.rounds);
        await restorePriorityTracks(carriedPriority);
        fillRestOfWindow();
        await setQueueLoop();
        if (!crossfaded) await playWithRamp(preClaimedId);

        const pl = { ...playlist, queue };
        setQueueEpoch(e => e + 1);
        showStartedSong(crossfaded, queue[0] ?? null, pl);
        setShuffleModeState(useMode);
        setShuffleOn(true);
        setEqPresetId(eq);
        setSingleLoop(false);
        if (!playlist.searchOnly) await setSession(playlist.path, { queue, index: 0, shuffleOn: true, shuffleMode: useMode });
        await setShuffleMode(useMode);
        await setShuffleOnStorage(true);
        }).finally(() => { if (!handedOff) endPlaylistAction(token); });
    }, []);

    const playSongFromPlaylist = useCallback((playlist, songId, retryToken = null) => {
        if (!playlist?.path) return Promise.resolve();
        // Set before the first await (and before runExclusivePlayAction can make this
        // action wait): PlayerScreen's mount effect may run while the tap is still
        // ramping out/loading, and must see that this playlist is already being built.
        const token = retryToken ?? beginPlaylistAction(playlist.path);
        let handedOff = false;
        return runExclusivePlayAction(async () => {
        // See loadPlaylist above for why this retries instead of dropping —
        // this is the specific case from the report: tapping a song in a
        // different playlist while the current one's song is mid-fade
        // (natural end-of-track, or any other transition) used to just
        // silently do nothing.
        // The tapped song's row takes the visualizer right now, not when the fade-out is over.
        { const tapped = playlist.songs.find(s => s.id === songId); if (tapped) setVizPending(tapped); }
        if (isTransitionLocked()) {
            handedOff = true;
            queueAction(() => {
                if (activePlaylistTokenRef.current !== token) {
                    console.log(`[QUEUE] queued tap song skipped: ${playlist.path} was replaced`);
                    return;
                }
                playSongFromPlaylist(playlist, songId, token);
            });
            return;
        }
        const mode = await getShuffleMode();
        const isOn = await getShuffleOnStorage();
        const eq = await getEQPreset(playlist.path);
        applyEQPreset(eq); // fire-and-forget — doesn't need to block the play action
        const song = playlist.songs.find(s => s.id === songId);
        if (!song) { console.warn('Song not found:', songId); return; }

        // Real bug found here: this used to return early — no-op — when
        // the tapped song was already the current song in the same
        // playlist. That silently ate exactly the case Eric flagged:
        // toggling shuffle (or anything else about how the rest of the
        // queue gets built) and then re-tapping the currently-playing song
        // to make it take effect — the guard treated "same song" as
        // "nothing to do" and the rest of the queue never actually
        // rebuilt. Tapping a song is a deliberate "start fresh from here"
        // action; it should always fade/rebuild, same song or not.

        // Previously only kept priority when tapping a song within the SAME
        // playlist already playing, and never actually checked "Keep
        // Priority Queue When Switching Playlists" at all — inconsistent
        // with loadPlaylist/playPlaylistOrdered/playPlaylistShuffled, which
        // all respect it, and it didn't work at all tapping from a
        // different playlist or All Songs regardless of what the setting
        // said. Tapping a song is really just "switch to this playlist,
        // starting here" — so it now goes through the exact same
        // capture/restore mechanism as those, for the same consistent
        // behavior everywhere.
        const keepPriority = await getKeepPriorityOnPlaylistSwitch();
        const carriedPriority = keepPriority ? await capturePriorityTracks() : [];
        const keepSet = new Set(carriedPriority.map(t => t.id));

        console.log(`[QUEUE] tap song: "${song.title}" in ${playlist.songs.length} songs, shuffle=${isOn ? mode : 'off'}, carried priority=${carriedPriority.length}`);

        let rest;
        let restRounds = [];
        let orderedOff = null;
        if (isOn) {
            // buildQueueAsync, not a plain shuffle: Smart/Dumb/random are real
            // shuffles with their own rules, and every other shuffle entry
            // point (loadPlaylist, playPlaylistShuffled, queuePlaylistNext,
            // reshuffleUpcoming) already goes through this. Tapping a song
            // with shuffle on handed you a plain Fisher-Yates order instead.
            // `mode` was already being read here; it just wasn't used.
            const restSongs = playlist.songs.filter(s => s.id !== songId && !keepSet.has(s.id));
            const built = await buildPaddedQueue(restSongs, mode, playlist.songs.find(s => s.id === songId), UPCOMING_BUFFER);
            rest = built.list;
            restRounds = built.rounds;
        } else {
            // Continue through the list in order starting right AFTER the
            // tapped song, wrapping back around — not just "everything else
            // in whatever order it happened to be in," which read as
            // "always restarts from the top of the playlist." The order is the sort the
            // list shows, whether it was passed in on `playlist.songs` or has to be derived here.
            orderedOff = playlist.searchOnly ? playlist.songs : await getSortedOrder(playlist.path, playlist.songs);
            const idx = orderedOff.findIndex(s => s.id === songId);
            const wrapped = idx === -1 ? orderedOff : [...orderedOff.slice(idx + 1), ...orderedOff.slice(0, idx)];
            rest = wrapped.filter(s => !keepSet.has(s.id));
        }

        if (!isOn) rest = await padToBuffer(rest, orderedOff, 'off');
        const queue = [song, ...rest];
        const queueRounds = shiftRounds(restRounds, 1);

        // Uses the Skip ramp duration here, not the general Audio
        // Ramp — tapping a song is conceptually closer to a skip (jump
        // straight to a specific song) than it is to a fresh "start
        // playback from nothing" moment.
        const { preClaimedId, crossfaded } = await primeQueueForTransition(queue, await getSkipRamp(), 0, queueRounds);
        await restorePriorityTracks(carriedPriority);
        fillRestOfWindow();
        await setQueueLoop();
        if (!crossfaded) await playWithRamp(preClaimedId);

        const pl = { ...playlist, queue };
        setQueueEpoch(e => e + 1);
        console.log(`[QUEUE] tap song ready: logical=${queue.length}, crossfaded=${crossfaded}, epoch bumped`);
        // If this is the same song that was already playing (just reached
        // through a different playlist that also contains it, or the same
        // playlist replayed), keep whatever art was already resolved for it
        // instead of handing the screen a bare track object with none. The
        // audio itself doesn't actually restart in that case (see
        // primeNativeQueue), so the art shouldn't visually reset either —
        // previously it did, and nothing re-fetched it afterward since nothing
        // about the track's id had changed to re-trigger that.
        showStartedSong(crossfaded, song, pl);
        setShuffleModeState(mode);
        setShuffleOn(isOn);
        setEqPresetId(eq);
        setSingleLoop(false);
        // priority tracking is now fully owned by restorePriorityTracks
        // above (it clears it when there's nothing carried over, same as
        // when the setting is off) — no separate reset needed here.
        if (!playlist.searchOnly) await setSession(playlist.path, { queue, index: 0, shuffleOn: isOn, shuffleMode: mode });
        }).finally(() => { if (!handedOff) endPlaylistAction(token); });
    }, [currentPlaylist]);

    // Restores playback after a cold app launch. Uses the actual last-playing
    // queue (last.playlist.queue) rather than the playlist's original scan
    // order (last.playlist.songs) — using .songs was the cause of "up next
    // saves, but not the queue I actually had." This also now runs through
    // PlaybackContext properly (called from a component inside the provider),
    // so currentPlaylist/shuffleMode end up correctly populated after a
    // restore instead of the app restoring TrackPlayer directly and leaving
    // this context none the wiser.
    const restoreSession = useCallback(async (last) => {
        let restoreSeedId = null;
        try {
            const queue = last?.playlist?.queue;
            if (!queue?.length || last.index === undefined) return;
            // A saved index outside the saved queue (a damaged or imported session) would
            // load nothing and leave the player stuck: start from the first song instead.
            if (!Number.isInteger(last.index) || last.index < 0 || last.index >= queue.length) last = { ...last, index: 0, position: 0 };
            // After a reinstall or refresh (SideStore / LiveContainer) the app's folder can have a
            // new path, so every saved song path points at nothing. Loading that would leave the
            // player stuck on a song that cannot play: start empty instead.
            try {
                const cur = queue[last.index];
                const probe = cur?.url || cur?.id;
                if (probe && !(await FileSystem.getInfoAsync(probe)).exists) return;
            } catch { }
            // The native side writes its own snapshot of "which song, how far
            // in" every ~1.5s and on pause, interruption, route change and
            // backgrounding. It is newer and more reliable than the JS save
            // (JS can be suspended or killed before it gets to run), so when
            // it names a song in this queue, it wins.
            try {
                const snap = await AudioEngine.getSavedSnapshot();
                if (snap?.id && Number.isFinite(snap.position)) {
                    const snapId = rebasePath(snap.id, FileSystem.documentDirectory);   // may be from before an update
                    let found = snap.qid ? queue.findIndex(t => t._qid === snap.qid) : -1;
                    if (found === -1) {
                        // Same song id: take the occurrence closest to the JS-saved index.
                        let bestDist = Infinity;
                        queue.forEach((t, i) => {
                            if (t.id !== snapId) return;
                            const d = Math.abs(i - last.index);
                            if (d < bestDist) { bestDist = d; found = i; }
                        });
                    }
                    if (found !== -1) last = { ...last, index: found, position: snap.position };
                }
            } catch { }
            // Tell the mini player where this song is, and warm its cover, now,
            // so both are there on its first frame (the song itself takes a
            // moment longer to load).
            try {
                const cur0 = queue[last.index];
                if (cur0 && cur0.duration > 0) {
                    setProgressSeed({ id: cur0.id, qid: cur0._qid, position: Math.max(0, last.position || 0), duration: cur0.duration }, 'session restore');
                    restoreSeedId = cur0.id;
                }
                if (cur0?.artwork) {
                    Image.prefetch(cur0.artwork).catch(() => { });
                    const thumb = listArtUri(cur0.artwork);
                    if (thumb && thumb !== cur0.artwork) Image.prefetch(thumb).catch(() => { });
                }
            } catch { }
            const mode = await getShuffleMode();
            const on = await getShuffleOnStorage();
            await primeNativeQueue(queue, last.index);
            // The restored song gets a fresh slot id from priming; give the seed the same one
            // so identity checks (id + slot) match the loaded track from its first frame.
            if (restoreSeedId && primedQidRef.current) {
                const sd = getProgressSeed();
                if (sd && sd.id === restoreSeedId && sd.qid !== primedQidRef.current) {
                    setProgressSeed({
                        id: sd.id, qid: primedQidRef.current, position: sd.position, duration: sd.duration,
                    }, 'restored slot');
                }
            }
            fillRestOfWindow();
            // Real bug found here (see AudioEngine.swift's new load()
            // method for the full story): nothing between here and the
            // seek block below ever actually set the native currentIndex,
            // so loadAndScheduleCurrentTrack's own guard silently no-op'd
            // every single time — a cold-launch restore never actually
            // loaded a file. primeNativeQueue's reset()+add() only
            // populates the native queue array; it was never the thing
            // that cues a specific index. Native index 0 IS last.index
            // (primeNativeQueue slices the full queue starting there), so
            // this loads it now, paused (autoPlay: false) — deliberately
            // unconditional (not just inside the `last.position > 2`
            // branch below), since even a track that's supposed to resume
            // near its own start still needs to actually be loaded at all.
            await AudioEngine.load(0, false);
            let restoredEqId = await getEQPreset(last.playlist?.path);
            // A saved id can point at a preset that no longer exists (a custom EQ deleted, or a
            // settings file from another device). Flat is what would actually play, so say Flat.
            try {
                const customNow = await getCustomPresets();
                if (!BUILT_IN_PRESETS.some(p => p.id === restoredEqId) && !customNow.some(p => p.id === restoredEqId)) {
                    restoredEqId = 'flat';
                    setEQPreset('flat');
                }
            } catch { }
            // Real bug found here: this applied the restored preset's
            // bands to the audio engine but never told React about it —
            // eqPresetId's own useState defaults to 'flat' and nothing
            // here ever called setEqPresetId, so the EQ picker UI always
            // showed "Flat" as selected after a restore even when a
            // different preset's bands were actually the ones playing.
            // That mismatch is what "selected EQ preset doesn't save
            // between closing and reopening" was actually describing —
            // the underlying setting genuinely was being restored, just
            // not reflected anywhere the user could see it.
            setEqPresetId(restoredEqId);
            applyEQPreset(restoredEqId);
            if (last.position > 2) {
                // Seeking immediately after skip was silently getting ignored —
                // the native player hadn't finished preparing the track yet. A
                // fixed 300ms+150ms retry budget was tuned for that case (mid-
                // session, warm app) — cold app LAUNCH is the one moment
                // everything else (JS bundle parsing, audio session setup,
                // this exact restore) is ALSO competing for CPU/IO, and on a
                // sandboxed SideStore install specifically (see Settings'
                // Music Location section), file access is slower to begin
                // with. Poll for the track actually being ready instead of
                // guessing a fixed delay is enough — a populated duration is
                // a reasonable proxy, since native only reports a real one
                // once the file's genuinely loaded (see AudioEngine.swift's
                // currentDurationSeconds) — up to a longer ceiling, then seek
                // with the same retry as before as cheap extra insurance.
                const deadline = Date.now() + 4000;
                while (Date.now() < deadline) {
                    const p = await AudioEngine.getProgress().catch(() => null);
                    if (p && p.duration > 0) break;
                    await new Promise(r => setTimeout(r, 100));
                }
                try { await AudioEngine.seekTo(last.position); } catch { }
                await new Promise(r => setTimeout(r, 150));
                try { await AudioEngine.seekTo(last.position); } catch { } // retry once, cheap insurance
            }
            await setQueueLoop();

            setCurrentPlaylist({ ...last.playlist, queue });
            // The saved queue carries whatever cover path each song had when
            // the session was saved. That path can be stale after a restart
            // or reinstall (the file is gone), and a track that already
            // "has" artwork is skipped by the resolver effect, so the cover
            // never showed. Start without it and look the real one up now.
            let restoredTrack = queue[last.index] ? { ...queue[last.index], artwork: undefined } : null;
            // The song is native's first one now (primeNativeQueue above gave it its slot id). Without that id it had none,
            // or an old one saved with the session, which never matched native's.
            if (restoredTrack && primedQidRef.current) restoredTrack._qid = primedQidRef.current;
            if (restoredTrack) {
                const cachedUri = await getCachedArtFast(restoredTrack).catch(() => undefined);
                if (cachedUri) restoredTrack.artwork = cachedUri;
            }
            setCurrentTrack(restoredTrack);
            setArtNonce(n => n + 1);
            setShuffleModeState(mode);
            setShuffleOn(on);
            if (last.queueSources && typeof last.queueSources === 'object') Object.assign(queueSourceRef.current, last.queueSources);
            const priorityCount = last.priorityCount ?? 0;
            const restoredPriority = priorityCount > 0
                ? queue.slice(last.index + 1, last.index + 1 + priorityCount).map(t => t.id)
                : [];
            setPriorityQueue(restoredPriority);
            priorityRef.current = restoredPriority;
        } catch (e) { console.error('restoreSession:', e); }
    }, []);

    // Waits for AppInner's setup effect (AudioEngine.setupPlayer) before running.
    // PlaybackProvider is a CHILD of AppInner, and on a cold launch child
    // effects run first, so this used to fire while the native engine was still
    // being set up: getSavedSnapshot() and the reset()/add()/load() calls that
    // prime the restored queue could all land before the engine existed, which
    // is exactly the ordering problem App.js's own comment describes — the gate
    // had been applied to the render path at some point but never to this
    // effect. Waiting on the real readiness flag rather than a guessed delay.
    useEffect(() => {
        if (!engineReady) return;
        (async () => {
            let hadSong = false;
            try { onRestoreStart && onRestoreStart(); } catch { }   // launch timing log only
            try {
                const last = await getLastSession();
                hadSong = !!(last?.playlist?.queue?.length);
                await restoreSession(last);
            } catch { }
            // Done (restored or nothing to restore): lets the start screen know the mini player is ready to be seen.
            try { onRestoredRef.current && onRestoredRef.current(hadSong); } catch { }
        })();
    }, [engineReady, restoreSession]);

    // Rebuilds everything AFTER the current track + priority queue using the
    // new mode, leaving what's already playing/priority-queued untouched.
    // Without this, changing shuffle mode only ever affected the NEXT
    // playlist you loaded — the queue you were already listening to just
    // kept its original order, which read as "shuffle doesn't do anything."
    const reshuffleUpcoming = useCallback(async (mode) => {
        // A queued playlist takes over now (a shuffle change applies to it).
        if (pendingNextPlaylistRef.current) await finalizeNextPlaylist();
        const pl = playlistRef.current;
        if (!pl?.songs?.length) return;
        try {
            const currentIndex = await AudioEngine.getCurrentTrack();
            if (currentIndex === null || currentIndex === undefined) return;
            const queue = await AudioEngine.getQueue();
            const keepEnd = currentIndex + 1 + priorityRef.current.length;
            const priorityTracks = queue.slice(currentIndex + 1, keepEnd);
            // Count occurrences, not just ids: a playlist can hold the same song twice, and filtering by a Set of
            // used ids removed BOTH copies, silently shortening the playlist. Only the copies already consumed by the
            // current/priority block are skipped.
            const usedCounts = new Map();
            for (const t of queue.slice(0, keepEnd)) usedCounts.set(t.id, (usedCounts.get(t.id) || 0) + 1);
            // The wrapped off-mode list already leaves out the current song's own slot, so only the priority songs
            // still need to be skipped there (counting the current one again dropped a second copy of it).
            const priorityCounts = new Map();
            for (const t of queue.slice(currentIndex + 1, keepEnd)) priorityCounts.set(t.id, (priorityCounts.get(t.id) || 0) + 1);
            const withoutUsed = (list, counts = usedCounts) => {
                const left = new Map(counts);
                return list.filter(s => {
                    const n = left.get(s.id) || 0;
                    if (n > 0) { left.set(s.id, n - 1); return false; }
                    return true;
                });
            };
            let rest = withoutUsed(pl.songs);
            let restRounds = [];
            if (mode === 'off') {
                // Turning shuffle off used to just filter pl.songs down to
                // whatever's left, which — since filter() preserves original
                // order — meant "continue on in order" actually meant
                // "restart from the top of the playlist" any time the
                // current song wasn't already near the front. Same fix as
                // playSongFromPlaylist's off-mode branch: find where the
                // CURRENT track sits in the playlist's natural order and
                // wrap the upcoming list to start right after it.
                // The order is the sort the list screen shows right now — or, when no list is open, the same order
                // derived from its saved sort — not the playlist's raw order.
                const ordered = pl.searchOnly ? pl.songs : await getSortedOrder(pl.path, pl.songs);
                const curTrack = queue[currentIndex];
                const curIdx = curTrack ? ordered.findIndex(s => s.id === curTrack.id) : -1;
                if (curIdx !== -1) {
                    const wrapped = [...ordered.slice(curIdx + 1), ...ordered.slice(0, curIdx)];
                    rest = withoutUsed(wrapped, priorityCounts);
                } else {
                    rest = withoutUsed(ordered);
                }
                rest = await padToBuffer(rest, ordered, 'off');
            } else {
                // the song right before the new order: the last priority song, else the current one
                const built = await buildPaddedQueue(rest, mode, queue[keepEnd - 1], UPCOMING_BUFFER);
                rest = built.list;
                restRounds = built.rounds;
            }

            // One bulk removal instead of removing up to ~50 loaded tracks
            // one at a time (each its own native bridge round trip) — that
            // loop was very likely the real cause of the shuffle toggle
            // feeling like it takes about a second, since the button's own
            // color animation is fast but toggleShuffle awaits this whole
            // function before it's done. Priority-queued tracks get removed
            // by the bulk call too, so they're re-added right after.
            // Songs somebody added to the queue (see appendToQueue) stay queued, after the new order. Ones
            // already loaded are matched by their own queue id, because the native queue does not keep the mark.
            const loadedQids = new Set(queue.slice(keepEnd).map(t => t._qid));
            const added = logicalQueueRef.current.filter((t, i) =>
                t?._appended && (i >= loadedThroughRef.current || loadedQids.has(t._qid)));

            await withTimeout(AudioEngine.removeUpcomingTracks(), 4000);
            if (priorityTracks.length) await withTimeout(AudioEngine.add(priorityTracks), 4000);

            const batch = stampQids(rest.slice(0, QUEUE_WINDOW_SIZE));
            if (batch.length) await withTimeout(AudioEngine.add(batch), 6000);
            const newQueue = [...queue.slice(0, keepEnd), ...rest, ...added];
            logicalQueueRef.current = newQueue;
            loadedThroughRef.current = keepEnd + batch.length;
            resetReassess(shiftRounds(restRounds, keepEnd));
            setCurrentPlaylist({ ...pl, queue: newQueue });
        } catch (e) { console.error('reshuffleUpcoming:', e); }
    }, []);

    // Only flips on/off. The algorithm (shuffleMode) is left exactly as it
    // was — it's persisted independently now, so there's no more "which mode
    // do we restore to" question when re-enabling.
    const toggleShuffle = useCallback(async () => {
        const newOn = !shuffleOn;
        setShuffleOn(newOn);
        await setShuffleOnStorage(newOn);
        // Also remembered per-playlist (merged into that playlist's
        // existing session data alongside its queue/index) so switching
        // back to this playlist later restores its own last shuffle
        // choice, not just whatever's globally current.
        if (playlistRef.current?.path && !playlistRef.current.searchOnly) {
            const existing = await getSession(playlistRef.current.path);
            await setSession(playlistRef.current.path, { ...existing, shuffleOn: newOn });
        }
        await reshuffleUpcoming(newOn ? shuffleMode : 'off');
    }, [shuffleOn, shuffleMode, reshuffleUpcoming]);

    // Only changes the algorithm preference. Does NOT touch shuffleOn — this
    // used to force shuffle on any time a mode was picked in Settings, which
    // wasn't the ask ("allow the shuffle MODE to be changed without the
    // shuffle needing to be on. don't make it enable shuffle either"). If
    // shuffle happens to already be on, the upcoming queue is rebuilt with
    // the new mode; if it's off, this just remembers the preference for next
    // time shuffle gets turned on.
    const changeShuffleMode = useCallback(async (mode) => {
        setShuffleModeState(mode);
        await setShuffleMode(mode);
        if (playlistRef.current?.path && !playlistRef.current.searchOnly) {
            const existing = await getSession(playlistRef.current.path);
            await setSession(playlistRef.current.path, { ...existing, shuffleMode: mode });
        }
        if (shuffleOn) await reshuffleUpcoming(mode);
    }, [shuffleOn, reshuffleUpcoming]);

    const toggleSingleLoop = useCallback(async () => {
        const next = !singleLoop;
        setSingleLoop(next);
        try {
            await AudioEngine.setRepeatMode(next ? RepeatMode.Track : RepeatMode.Queue);
        } catch { }
    }, [singleLoop]);

    // Which assigned EQ (if any) applies to what is playing right now: song first, then playlist.
    const eqOverride = useMemo(() => {
        if (!eqLayer) return null;
        const sk = currentTrack?.id ? toStablePath(currentTrack.id) : null;
        if (sk && songEQMap[sk]) return { id: songEQMap[sk], source: 'song' };
        const pk = currentPlaylist?.path ? toStablePath(currentPlaylist.path) : null;
        if (pk && playlistEQMap[pk]) return { id: playlistEQMap[pk], source: 'playlist' };
        return null;
    }, [eqLayer, currentTrack?.id, currentPlaylist?.path, songEQMap, playlistEQMap]);
    const eqOverrideApplied = useRef(null);
    useEffect(() => {
        const next = eqOverride?.id || null;
        eqOverrideId = next;
        // Re-apply only when the assigned EQ changes (or goes away): plain song changes with no assignment
        // on either side never touch the EQ, and the current EQ applies itself when it is picked.
        if (next !== eqOverrideApplied.current) { eqOverrideApplied.current = next; applyEQPreset(eqPresetId); }
    }, [eqOverride?.id, eqPresetId]);

    // Picking a preset changes the CURRENT EQ and nothing else (it no longer saves anything per playlist).
    const changeEQPreset = useCallback(async (id) => {
        setEqPresetId(id);
        await setEQPreset(id);
        await applyEQPreset(id);
    }, []);

    // What was written last. The 5-second checkpoint used to rewrite the whole
    // queue (twice) even when nothing had changed, which stalls older phones
    // with big libraries. Now: nothing is written when the song, queue and
    // spot are all unchanged (paused), and the per-playlist copy is only
    // rewritten when the song/queue/shuffle changed.
    const lastSavedRef = useRef({ sig: '', pos: -1, at: 0 });
    // Which playlist each queued song came from, for the songs that matter after a restart:
    // the one playing and the ones waiting in Priority. Without this the Player's top label
    // fell back to a generic "Now Playing" once the app had been closed and reopened.
    const pickQueueSources = (currentId) => {
        const out = {};
        const all = queueSourceRef.current;
        for (const id of [currentId, ...priorityRef.current]) {
            if (id && all[id]) out[id] = all[id];
        }
        return out;
    };
    const saveSession = useCallback(async (force = false) => {
        const pl = playlistRef.current;
        if (!pl?.path) return;
        // A queued playlist is already in the native queue but has not taken
        // over yet: saving now would file its songs under the old playlist.
        if (pendingNextPlaylistRef.current) return;
        try {
            // Was 3 sequential awaits (getCurrentTrack, then getQueue, then
            // getProgress) before ever writing anything — on a genuine
            // force-quit, the OS gives very little time between the app
            // going to background and the process actually dying, and
            // background/foreground AppState transitions plus a real
            // fade-out (native's willTerminate handler) are already
            // competing for that same brief window. Every extra bridge
            // round-trip in sequence here is time this save might not get.
            // Running them concurrently cuts that to roughly a third.
            const [index, queue, progress] = await Promise.all([
                AudioEngine.getCurrentTrack(),
                AudioEngine.getQueue(),
                AudioEngine.getProgress().catch(() => null),
            ]);
            if (index !== null) {
                const pos = progress?.position ?? 0;
                // Use what is really in the queue for this index: a track change during the awaits above or a stale
                // entry must not make the saved priorityCount mark ordinary Up Next songs as Priority on restore.
                const priorityCount = alignPriority(priorityRef.current, queue, index).length;
                const sig = `${pl.path}|${pl.searchOnly ? 'search' : 'full'}|${index}|${queue.length}|${queue[index]?.id ?? ''}|${queue[queue.length - 1]?.id ?? ''}|${shuffleOnRef.current}|${shuffleModeRef.current}|${priorityCount}`;
                const last = lastSavedRef.current;
                // Skip the heavy write when nothing changed (full rewrite at most once a minute) and
                // only rewrite the per-playlist copy when the song/queue changed.
                const sameSong = sig === last.sig;
                if (!force && sameSong && (Date.now() - last.at < 60000 || Math.abs(pos - last.pos) < 0.5)) return;
                lastSavedRef.current = { sig, pos, at: Date.now() };
                // Merge into what is already saved: this used to replace the whole
                // entry, which erased the playlist's own shuffle on/off and mode
                // at every track change (so a later reload fell back to the
                // global shuffle setting, even after pressing Play in order).
                const shufOn = shuffleOnRef.current;
                // The queue that gets saved has to be the FULL order, not only
                // what happens to be loaded into the native window at this
                // instant. Only ~25 tracks ever live natively (see
                // primeNativeQueue), topped up as playback advances, so saving
                // getQueue() alone meant a session came back with everything
                // past ~25 upcoming songs missing. Worse, the shortened array
                // is exactly what loadPlaylist reads next time as "this
                // playlist's order", so the queue shrank further on every
                // close/reopen until it was nothing but the window.
                //
                // loadedThroughRef is, by definition, how much of the logical
                // order has already been handed to the native queue, so the
                // part that still has to be saved is the rest of that logical
                // order. The native array itself is kept as the head (so the
                // saved index keeps pointing at the same slot, and priority
                // copies stay exactly where they are), which makes this a
                // strict superset of what used to be saved.
                const tail = logicalQueueRef.current.slice(loadedThroughRef.current, loadedThroughRef.current + MAX_SAVED_TAIL);
                const savedQueue = tail.length ? [...queue, ...tail] : queue;
                if (!sameSong && !pl.searchOnly) {
                    const prevSession = await getSession(pl.path);
                    await setSession(pl.path, { ...(prevSession || {}), queue: savedQueue, index, shuffleOn: shufOn, shuffleMode: shuffleModeRef.current });
                }
                // priorityCount is enough to reconstruct which of the
                // tracks right after `index` were priority-queued on
                // restore — the queue array already preserves their actual
                // order/position, we just need to know how many of the
                // leading upcoming slots they occupy. Previously nothing
                // about priority was saved at all, so restoreSession always
                // reset it to empty — the priority tracks were still right
                // there in the restored queue, just no longer TRACKED as
                // priority, which is what "priority gets mushed together
                // with up next after closing and reopening" was describing.
                await setLastSession({ playlist: { ...pl, queue: savedQueue }, index, position: pos, priorityCount, queueSources: pickQueueSources(queue[index]?.id), shuffleOn: shuffleOnRef.current, shuffleMode: shuffleModeRef.current });
            }
        } catch { }
    }, []);

    useEffect(() => { saveSessionRef.current = saveSession; });

    // Another app taking over the audio (a call, a video, a game) is exactly
    // when this app can get suspended or killed soon after, so the spot is
    // saved right as the interruption starts instead of waiting for the
    // 5-second checkpoint.
    useEffect(() => {
        const sub = AudioEngine.addEventListener(Event.AudioInterruptionBegan, () => saveSessionRef.current?.(true));
        return () => sub?.remove?.();
    }, []);

    // Position wasn't being saved between app opens/closes — saveSession was
    // only ever called on track-change events, so closing mid-song (not at a
    // track boundary, the common case) lost the real position and resumed
    // from wherever the current song had last started instead.
    useEffect(() => {
        const sub = AppState.addEventListener('change', (state) => {
            if (state === 'background' || state === 'inactive') saveSessionRef.current?.(true);
        });
        return () => sub.remove();
    }, []);
    // Coming back to the app: if the song changed natively while the app was
    // away (a car or headphone button, an auto-advance whose event never made
    // it across), the app was left showing the old song. Ask native which song
    // is current and follow it.
    useEffect(() => {
        let wake = [];
        const sub = AppState.addEventListener('change', (state) => {
            if (state !== 'active') return;
            const wakeStartedAt = Date.now();
            Promise.resolve(followNative()).then(() => logWake('NP resync wake', wakeStartedAt));
            // Native can still be settling right after the app wakes (a song that ended while it was away): ask again.
            wake.forEach(clearTimeout);
            wake = [setTimeout(() => followNative(), 400), setTimeout(() => followNative(), 1300)];
        });
        return () => { sub.remove(); wake.forEach(clearTimeout); };
    }, [followNative]);
    useEffect(() => {
        // Was 15000ms — tightened per Eric's report that position still
        // isn't being remembered through a genuine force-quit. The
        // background/inactive-triggered save above SHOULD already cover a
        // clean quit (that event fires before the process actually dies),
        // but a force-quit's timing isn't fully in this app's control —
        // this periodic checkpoint is the backstop for whatever gap
        // remains, and a tighter interval just means whatever position
        // it last captured is closer to the truth if that specific save
        // never got to run to completion.
        const interval = setInterval(() => { saveSessionRef.current?.(); }, 5000);
        return () => clearInterval(interval);
    }, []);

    // Real bug found here (same class as ThemeContext/LibraryContext — see
    // their comments): this was a fresh object literal every render of
    // PlaybackProvider, so every usePlayback() consumer app-wide re-
    // rendered whenever ANY of this provider's own state changed, even
    // state a given consumer doesn't use at all. Every function below was
    // already useCallback-wrapped (stable), so wrapping the object itself
    // in useMemo is enough to actually get the benefit — consumers now
    // only re-render when a value they actually read changes.
    // An import brought a newer copy of a song that is already in the library (same title + artist
    // in the same playlist). Step 1, BEFORE any file is touched: if the playing song is one of the
    // old ones it ramps out and pauses, and Play stays blocked until a song is chosen or skipped to.
    const holdPlaybackForReplace = useCallback(async (oldIds) => {
        if (!oldIds?.length) return null;
        const olds = new Set(oldIds);
        let blockedId = null;
        try {
            const ci = await AudioEngine.getCurrentTrack();
            const q = await AudioEngine.getQueue();
            const cur = (ci !== null && ci !== undefined) ? q[ci] : null;
            const nxt = (ci !== null && ci !== undefined) ? q[ci + 1] : null;
            if (nxt && olds.has(nxt.id)) console.log('[REPLACE] the next song in the queue is one of the old copies: ' + nxt.id);
            if (cur && olds.has(cur.id)) {
                blockedId = cur.id;
                setPlayBlocked(true);
                if ((await AudioEngine.getState()) === State.Playing) {
                    await pauseWithRamp();
                    // pauseWithRamp can be queued behind a running fade: wait until it has really paused.
                    for (let i = 0; i < 80; i++) {
                        if ((await AudioEngine.getState()) !== State.Playing) break;
                        await new Promise(r => setTimeout(r, 100));
                    }
                }
            }
        } catch (e) { console.error('holdPlaybackForReplace:', e); }
        return blockedId;   // the id of the playing song when Play was blocked, else null
    }, []);
    // The replace did not touch the playing song after all: Play works again.
    const releasePlaybackHold = useCallback(() => { setPlayBlocked(false); }, []);

    // Sync Folder removed songs from the library: they leave the play queue too. The song that is playing is NOT stopped:
    // it plays to its end (its file is deleted afterwards). Resolves the playing song's id if it is one of them, else null.
    const dropSongsFromPlayback = useCallback(async (ids) => {
        const gone = new Set(ids || []);
        if (!gone.size) return null;
        let playing = null;
        try {
            const ci = await AudioEngine.getCurrentTrack();
            const q = await AudioEngine.getQueue();
            if (ci !== null && ci !== undefined) {
                if (q[ci] && gone.has(q[ci].id)) playing = q[ci].id;
                for (let i = q.length - 1; i > ci; i--) {      // upcoming slots, last first so the numbers stay right
                    if (q[i] && gone.has(q[i].id)) await removeFromQueue(i, q[i]._qid);
                }
            }
        } catch (e) { console.error('dropSongsFromPlayback:', e); }
        // Songs not loaded into the player yet are simply left out of what is still to come.
        const keepT = (t) => !(t && gone.has(t.id) && t.id !== playing);
        const beforeQueue = logicalQueueRef.current;
        const done = Math.max(0, loadedThroughRef.current || 0);
        logicalQueueRef.current = [...beforeQueue.slice(0, done), ...beforeQueue.slice(done).filter(keepT)];
        // Keep the round intervals for Shuffle reassessment, shifted by the songs removed from the unloaded
        // tail and with the removed songs dropped from each round's source list.
        const tailStart = Math.min(done, beforeQueue.length);
        const removedBefore = (idx) => {
            const end = Math.min(Math.max(idx, tailStart), beforeQueue.length);
            let n = 0;
            for (let i = tailStart; i < end; i++) if (!keepT(beforeQueue[i])) n++;
            return n;
        };
        queueRoundsRef.current = queueRoundsRef.current
            .map(r => ({
                ...r,
                start: r.start <= done ? r.start : r.start - removedBefore(r.start),
                end: r.end <= done ? r.end : r.end - removedBefore(r.end),
                songs: Array.isArray(r.songs) ? r.songs.filter(keepT) : r.songs,
            }))
            .filter(r => r.end > r.start && (!Array.isArray(r.songs) || r.songs.length > 0));
        reassessGenRef.current += 1;
        const prune = (pl) => (pl && Array.isArray(pl.songs)) ? { ...pl, songs: pl.songs.filter(keepT) } : pl;
        const prunedRef = prune(playlistRef.current);
        if (prunedRef) playlistRef.current = prunedRef;
        setCurrentPlaylist(prev => prune(prev));
        const pend = pendingNextPlaylistRef.current;
        if (pend) pendingNextPlaylistRef.current = { ...pend, queue: Array.isArray(pend.queue) ? pend.queue.filter(keepT) : pend.queue, playlist: prune(pend.playlist) };
        try { await saveSessionRef.current?.(true); } catch { }
        return playing;
    }, [removeFromQueue]);

    // Step 2, AFTER the files are replaced. pairs: [{ oldId, newSong }]. Every queue slot holding
    // the old song (played, playing or upcoming) is switched to the new file, so going back to it
    // plays the new copy.
    const replaceSongsInPlayback = useCallback(async (pairs) => {
        if (!pairs?.length) return;
        const byOld = new Map(pairs.map(p => [p.oldId, p.newSong]));
        try { await AudioEngine.replaceTracks(pairs.map(p => ({ oldId: p.oldId, track: { ...p.newSong } }))); }
        catch (e) { console.error('replaceSongsInPlayback (native):', e); }
        const swap = (t) => (t && byOld.has(t.id)) ? { ...t, ...byOld.get(t.id) } : t;
        logicalQueueRef.current = logicalQueueRef.current.map(swap);
        // Positions did not change, so keep the rounds and swap their source songs too; clearing the rounds
        // stopped Shuffle reassessment until another round happened to be appended.
        queueRoundsRef.current = queueRoundsRef.current.map(r => ({
            ...r,
            songs: Array.isArray(r.songs) ? r.songs.map(swap) : r.songs,
        }));
        reassessGenRef.current += 1;
        const pri = priorityRef.current.map(id => byOld.has(id) ? byOld.get(id).id : id);
        priorityRef.current = pri;
        setPriorityQueue(pri);
        for (const [oldId, ns] of byOld) {
            if (queueSourceRef.current[oldId] !== undefined && oldId !== ns.id) {
                queueSourceRef.current[ns.id] = queueSourceRef.current[oldId];
                delete queueSourceRef.current[oldId];
            }
        }
        const swapPlaylist = (pl) => (pl && Array.isArray(pl.songs)) ? { ...pl, songs: pl.songs.map(swap) } : pl;
        const swappedRef = swapPlaylist(playlistRef.current);
        if (swappedRef) playlistRef.current = swappedRef;
        setCurrentPlaylist(prev => swapPlaylist(prev));
        const pend = pendingNextPlaylistRef.current;
        if (pend) {
            pendingNextPlaylistRef.current = { ...pend, queue: Array.isArray(pend.queue) ? pend.queue.map(swap) : pend.queue, playlist: swapPlaylist(pend.playlist) };
        }
        try { await saveSessionRef.current?.(true); } catch { }
    }, []);

    const value = useMemo(() => ({
        currentPlaylist, currentTrack, shuffleOn, shuffleMode, eqPresetId, singleLoop, priorityQueue, queueSource, queueEpoch,
        loadPlaylist, playSongFromPlaylist, playPlaylistOrdered, playPlaylistShuffled, restoreSession, isPlaylistActionInFlight,
        toggleShuffle, changeShuffleMode, toggleSingleLoop, changeEQPreset, saveSession, songEQMap, assignSongEQ, playlistEQMap, assignPlaylistEQ, eqLayer, eqOverride,
        addToQueue, appendToQueue, removeFromQueue, promoteToQueue, moveInQueue, libraryFor, jumpToQueueIndex, queueFrozenRef, queuePlaylistNext, holdPlaybackForReplace, releasePlaybackHold, replaceSongsInPlayback, dropSongsFromPlayback,
        sleepTimerEndAt, sleepAtTrackEnd, setSleepTimer, setSleepTimerAtTrackEnd, cancelSleepTimer, playbackRate, setPlaybackRate,
    }), [
        currentPlaylist, currentTrack, shuffleOn, shuffleMode, eqPresetId, singleLoop, priorityQueue, queueSource, queueEpoch,
        loadPlaylist, playSongFromPlaylist, playPlaylistOrdered, playPlaylistShuffled, restoreSession, isPlaylistActionInFlight,
        toggleShuffle, changeShuffleMode, toggleSingleLoop, changeEQPreset, saveSession, songEQMap, assignSongEQ, playlistEQMap, assignPlaylistEQ, eqLayer, eqOverride,
        addToQueue, appendToQueue, removeFromQueue, promoteToQueue, moveInQueue, libraryFor, jumpToQueueIndex, queueFrozenRef, queuePlaylistNext, holdPlaybackForReplace, releasePlaybackHold, replaceSongsInPlayback, dropSongsFromPlayback,
        sleepTimerEndAt, sleepAtTrackEnd, setSleepTimer, setSleepTimerAtTrackEnd, cancelSleepTimer, playbackRate, setPlaybackRate,
    ]);

    return (
        <Ctx.Provider value={value}>
            {children}
        </Ctx.Provider>
    );
}

export const usePlayback = () => {
    const ctx = useContext(Ctx);
    if (!ctx) throw new Error('usePlayback outside PlaybackProvider');
    return ctx;
};
