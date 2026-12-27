// One playhead for the progress bars, the time label and the lyrics line.
//
// Pure (no React or native imports) so the rules can be tested. A state is an anchor: "at time
// `at`, this song was at `pos` seconds out of `dur`". A position later than `at` is that anchor
// carried forward at the playback rate, capped, and never moved backwards except by a seek, a
// restart, a paused reading correcting the last spot, or a provisional seed being corrected.
// Native readings are samples { id, qid, position, duration, at }.

export const PLAYHEAD_CARRY_MAX_SEC = 3;
export const PLAYHEAD_RESTART_WINDOW_SEC = 4;
export const PLAYHEAD_SAMPLE_TRUST_MS = 2000;
const POSITION_EPS = 0.001;
const STALE_SEEK_WINDOW_MS = 6000;
const STALE_SEEK_TOL_SEC = 5;
// "Never backwards" protects against late readings; it must not hold a wrong spot for good. A seek from the lock
// screen or a car, or Previous restarting the song there, moves the sound back with no word to JS. Two readings that
// agree with each other and are this far behind are the truth.
const PULL_BACK_MIN_SEC = 2;
const PULL_BACK_GAP_MS = 200;
const PULL_BACK_AGREE_SEC = 1.5;

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const normQid = (qid) => (qid === undefined || qid === null || qid === '' ? null : qid);
const normId = (id) => (id === undefined || id === null || id === '' ? null : id);
const normRate = (rate) => (finite(rate) && rate > 0 ? rate : 1);

const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
const clampPosition = (position, duration) => {
    const p = finite(position) ? Math.max(0, position) : 0;
    return finite(duration) && duration > 0 ? clamp(p, 0, duration) : p;
};
const carrySeconds = (fromMs, nowMs, rate, playing, maxCarrySec, trusted = true) => {
    if (!playing || !trusted) return 0;
    const elapsed = Math.max(0, (nowMs - fromMs) / 1000);
    return Math.min(elapsed * rate, maxCarrySec);
};

export function playheadKey(song) {
    if (!song) return null;
    const id = normId(song.id);
    const qid = normQid(song.qid !== undefined ? song.qid : song._qid);
    if (id !== null && qid !== null) return `i:${id}|q:${qid}`;
    if (id !== null) return `i:${id}`;
    if (qid !== null) return `q:${qid}`;
    return null;
}

// A sample belongs to a song when neither identity it does know disagrees. Two slots of the same
// file (same id, different queue slot) are different songs: the second one is a restart.
export function samePlayheadSong(a, b) {
    if (!a || !b) return false;
    const aid = normId(a.id), bid = normId(b.id);
    const aq = normQid(a.qid !== undefined ? a.qid : a._qid);
    const bq = normQid(b.qid !== undefined ? b.qid : b._qid);
    if (aid !== null && bid !== null && String(aid) !== String(bid)) return false;
    if (aq !== null && bq !== null && String(aq) !== String(bq)) return false;
    return (aid !== null && bid !== null) || (aq !== null && bq !== null);
}

function newState(song, { now, playing, rate, dur = 0, backgroundAt = 0, away = false, awayFresh = false }) {
    const id = normId(song?.id);
    const qid = normQid(song?.qid !== undefined ? song.qid : song?._qid);
    return {
        key: playheadKey(song),
        id, qid,
        pos: 0,
        at: finite(now) ? now : Date.now(),
        dur: finite(dur) && dur > 0 ? dur : 0,
        playing: !!playing,
        rate: normRate(rate),
        playingSince: 0,
        backgroundAt: finite(backgroundAt) && backgroundAt > 0 ? backgroundAt : 0,
        away: !!away,
        awayFresh: !!awayFresh,
        waiting: true,
        provisional: false,
        behind: null,
        seedAt: 0,
        seekAt: 0,
        seekFrom: null,
        seekTo: null,
        seekBackAllowed: false,
        source: 'start',
    };
}

// The position a state shows at `now`. While parked in the background or waiting for the first
// real reading of a song it stays on its anchor instead of running from an assumed 0.
export function playheadPosition(state, {
    now = state?.at ?? Date.now(),
    maxCarrySec = PLAYHEAD_CARRY_MAX_SEC,
} = {}) {
    if (!state) return 0;
    if (state.away || !state.playing || state.waiting) return clampPosition(state.pos, state.dur);
    const rate = normRate(state.rate);
    const from = Math.max(state.at, state.playingSince || 0);
    const cap = finite(maxCarrySec) && maxCarrySec >= 0 ? maxCarrySec : PLAYHEAD_CARRY_MAX_SEC;
    return clampPosition(state.pos + Math.min(Math.max(0, (now - from) / 1000) * rate, cap), state.dur);
}

// A reading can move the playhead only forward, unless this is a seek, a restart, a correction
// while paused, a provisional seed's first real reading, or an explicitly allowed wake reading.
function acceptReading(state, reading, {
    now, source, maxCarrySec = PLAYHEAD_CARRY_MAX_SEC, allowBack = false, noProvisionalBack = false, blockBack = false,
}) {
    if (!reading || !finite(reading.position)) return state;
    const sampleAt = finite(reading.at) ? Math.min(reading.at, now) : now;
    if (state.backgroundAt > 0 && sampleAt < state.backgroundAt) return state;
    if (state.seekAt > 0 && sampleAt < state.seekAt) return state;
    // A seeded state is only corrected by readings taken after it was seeded: an older
    // sample must not drag it back, even while paused or explicitly allowed.
    if (state.seedAt > 0 && sampleAt < state.seedAt) return state;

    const rDur = finite(reading.duration) && reading.duration > 0 ? reading.duration : 0;
    const duration = rDur > 0 ? rDur : state.dur;
    if (!(duration > 0)) return state;
    const rawPos = clampPosition(reading.position, duration);
    const previousAtNow = playheadPosition(state, { now, maxCarrySec });

    // A reading still naming the old spot right after our own seek: ignore it until native lands.
    if (state.seekBackAllowed && state.seekTo !== null && state.seekAt > 0 && sampleAt >= state.seekAt
        && sampleAt - state.seekAt < STALE_SEEK_WINDOW_MS && state.seekFrom !== null) {
        const expected = clampPosition(state.seekTo + (state.playing ? Math.max(0, sampleAt - state.seekAt) / 1000 * state.rate : 0), duration);
        const nearFrom = Math.abs(rawPos - state.seekFrom) <= STALE_SEEK_TOL_SEC;
        const nearExpected = Math.abs(rawPos - expected) <= STALE_SEEK_TOL_SEC || Math.abs(rawPos - state.seekTo) <= STALE_SEEK_TOL_SEC;
        if (nearFrom && !nearExpected) return state;
    }

    // A reading older than the trust window is not carried forward: the app was stalled or away.
    const trusted = Math.max(0, now - sampleAt) <= PLAYHEAD_SAMPLE_TRUST_MS;
    const playClockFrom = state.playing ? Math.max(sampleAt, state.playingSince || 0) : sampleAt;
    const carrySec = carrySeconds(playClockFrom, now, state.rate, state.playing, maxCarrySec, trusted);
    const candidate = clampPosition(rawPos + carrySec, duration);
    const nearEnd = state.dur > 0 && !state.waiting && previousAtNow >= state.dur - PLAYHEAD_RESTART_WINDOW_SEC;
    const restart = rawPos <= 0.5 && nearEnd && sampleAt >= state.at - 1500;
    const backward = candidate < previousAtNow - POSITION_EPS;
    const mayBack = (!state.playing && !blockBack) || state.seekBackAllowed
        || (state.provisional && !noProvisionalBack) || allowBack;

    let pulledBack = false;
    if (backward && !restart && !mayBack) {
        if (state.away) return state;
        const farBehind = previousAtNow - candidate > PULL_BACK_MIN_SEC && trusted && state.playing;
        const first = state.behind;
        pulledBack = !!(farBehind && first && sampleAt - first.at >= PULL_BACK_GAP_MS
            && sampleAt - first.at <= PLAYHEAD_SAMPLE_TRUST_MS * 2
            && Math.abs(rawPos - (first.pos + (sampleAt - first.at) / 1000 * state.rate)) <= PULL_BACK_AGREE_SEC);
        if (!pulledBack) {
            const keepFirst = farBehind && first && sampleAt - first.at >= 0 && sampleAt - first.at < PULL_BACK_GAP_MS;
            return {
                ...state, pos: previousAtNow, at: now, dur: duration,
                behind: keepFirst ? first : (farBehind ? { pos: rawPos, at: sampleAt } : null),
            };
        }
    }

    const next = {
        ...state,
        pos: candidate,
        at: now,
        dur: duration,
        waiting: false,
        provisional: false,
        awayFresh: state.away ? true : state.awayFresh,
        behind: null,
        source: pulledBack ? 'pullback' : (restart && source === 'sample' ? 'restart' : source),
    };
    if (restart || state.seekBackAllowed) {
        next.seekBackAllowed = false;
        next.seekFrom = null;
        next.seekTo = null;
    }
    return next;
}

// Anchor a fresh reading on a just-created or waiting song state (change, seed, flip, sample).
function seedState(state, reading, { now, source, maxCarrySec, provisional = false, allowBack = false }) {
    const base = { ...state, waiting: true, provisional: false };
    const next = acceptReading(base, reading, { now, source, maxCarrySec, allowBack });
    if (!next || next.waiting) return next;
    if (!provisional) return next;
    return {
        ...next,
        provisional: true,
        source,
        seedAt: finite(reading.at) ? reading.at : now,
    };
}

function applyChangeConfirm(state, change, { now, playing, maxCarrySec }) {
    if (state.seekAt > 0 && finite(change.at) && change.at < state.seekAt) return state;
    if (state.backgroundAt > 0 && finite(change.at) && change.at < state.backgroundAt) return state;
    const changeAt = finite(change.at) ? Math.min(change.at, now) : now;
    if (state.seedAt > 0 && changeAt < state.seedAt) return state;
    const dur = finite(change.duration) && change.duration > 0 ? change.duration : state.dur;
    if (!(dur > 0)) return state;
    const sampleAt = finite(change.at) ? Math.min(change.at, now) : now;
    const raw = clampPosition(change.position, dur);
    const trusted = Math.max(0, now - sampleAt) <= PLAYHEAD_SAMPLE_TRUST_MS;
    const from = state.playing ? Math.max(sampleAt, state.playingSince || 0) : sampleAt;
    const carry = state.away ? 0 : carrySeconds(from, now, state.rate, state.playing, maxCarrySec, trusted);
    return {
        ...state,
        pos: clampPosition(raw + carry, dur),
        at: now,
        dur,
        waiting: false,
        provisional: false,
        awayFresh: state.away ? true : state.awayFresh,
        source: 'change',
    };
}

export function advancePlayhead(prev, input = {}) {
    const now = finite(input.now) ? input.now : Date.now();
    const song = input.song !== undefined ? input.song : (prev ? { id: prev.id, qid: prev.qid } : null);
    const key = playheadKey(song);
    if (!key) return null;
    const rate = normRate(input.rate !== undefined ? input.rate : prev?.rate);
    const playing = input.playing !== undefined ? !!input.playing : !!(prev && prev.playing);
    const maxCarrySec = finite(input.maxCarrySec) && input.maxCarrySec >= 0 ? input.maxCarrySec : PLAYHEAD_CARRY_MAX_SEC;
    const fallbackDuration = finite(input.fallbackDuration) && input.fallbackDuration > 0 ? input.fallbackDuration : 0;
    const songChanged = !prev || prev.key !== key;

    let s;
    if (songChanged) {
        const away = input.away !== undefined ? !!input.away : !!(prev && prev.away);
        s = newState(song, {
            now, playing, rate,
            dur: fallbackDuration,
            backgroundAt: finite(input.backgroundAt) ? input.backgroundAt : (away ? (prev?.backgroundAt || 0) : 0),
            away,
            awayFresh: away ? !!(prev && prev.awayFresh) : false,
        });
    } else {
        s = { ...prev };
        if (input.away !== undefined) s.away = !!input.away;
        if (finite(input.backgroundAt)) s.backgroundAt = input.backgroundAt;
        if (s.dur <= 0 && fallbackDuration > 0) s.dur = fallbackDuration;
    }

    if (input.markBackground) {
        const parked = songChanged ? s.pos : playheadPosition(s, { now, maxCarrySec });
        s = {
            ...s,
            pos: clampPosition(parked, s.dur),
            at: now,
            playing, rate,
            playingSince: playing ? now : 0,
            away: true,
            awayFresh: false,
            backgroundAt: now,
        };
    } else if (input.wake) {
        const ws = input.wakeSample;
        const wsFresh = !!(ws && samePlayheadSong(song, ws) && finite(ws.position) && finite(ws.at)
            && (s.backgroundAt <= 0 || ws.at >= s.backgroundAt - 250)
            && (s.seedAt <= 0 || ws.at >= s.seedAt)
            && Math.max(0, now - ws.at) <= PLAYHEAD_SAMPLE_TRUST_MS + 500);
        if (wsFresh) {
            const dur = finite(ws.duration) && ws.duration > 0 ? ws.duration : s.dur;
            const sampleAt = Math.min(ws.at, now);
            const raw = clampPosition(ws.position, dur);
            const carry = carrySeconds(sampleAt, now, rate, playing, maxCarrySec, true);
            s = {
                ...s,
                pos: clampPosition(raw + carry, dur),
                at: now,
                dur,
                away: false,
                awayFresh: false,
                waiting: false,
                provisional: false,
                playing, rate,
                playingSince: playing ? now : 0,
                source: 'wake',
            };
        } else {
            const carry = s.awayFresh && !s.waiting
                ? carrySeconds(Math.max(s.at, s.playingSince || 0), now, s.rate, playing, maxCarrySec, true)
                : 0;
            s = {
                ...s,
                pos: clampPosition(s.pos + carry, s.dur),
                at: now,
                away: false,
                awayFresh: false,
                playing, rate,
                playingSince: playing ? now : 0,
            };
        }
    } else if (!songChanged) {
        const rateChanged = Math.abs(s.rate - rate) > 1e-9;
        const playChanged = s.playing !== playing;
        if (rateChanged || playChanged) {
            const posNow = playheadPosition(s, { now, maxCarrySec });
            s = {
                ...s,
                pos: posNow,
                at: now,
                playing, rate,
                playingSince: playing ? (playChanged ? now : (s.playingSince || now)) : 0,
            };
        }
    }

    // A new song starts from its change message (or restored seed / tap estimate), never from an
    // assumed 0. A sample passed in the same call then moves it on to the real spot.
    if (songChanged) {
        const ch = input.change;
        const seed = input.seed;
        const chOk = !!(ch && samePlayheadSong(song, ch) && finite(ch.position)
            && !(s.backgroundAt > 0 && finite(ch.at) && ch.at < s.backgroundAt - 250));
        const seedOk = !!(seed && samePlayheadSong(song, seed) && finite(seed.position)
            && !(s.backgroundAt > 0 && finite(seed.at) && seed.at < s.backgroundAt - 250));
        const restoredSeed = !!(seedOk && (seed.restored || seed.source === 'seed'));
        const provisional = !!(seed && seed.provisional);
        const seedSource = seed ? (seed.source || (provisional ? 'flip' : 'seed')) : 'seed';
        if (restoredSeed) {
            // A restored seed is the real saved spot, not a guess: an old load/change message at
            // 0:00 must not replace it.
            s = seedState(s, seed, { now, source: 'seed', maxCarrySec, provisional });
        } else if (chOk) {
            s = seedState(s, ch, { now, source: 'change', maxCarrySec });
        } else if (seedOk) {
            s = seedState(s, seed, { now, source: seedSource, maxCarrySec, provisional });
        }
    } else if (input.change && samePlayheadSong(song, input.change) && finite(input.change.position)) {
        // The song already on screen (a tap shown before native changed): the change message at
        // the crossfade midpoint confirms it, and may correct a tap estimate backwards once.
        // A restored seed is not a tap estimate: a same-song change can only move it forward.
        if (s.provisional && s.source === 'flip') {
            s = applyChangeConfirm(s, input.change, { now, playing, maxCarrySec });
        } else {
            const restoredSeed = s.source === 'seed';
            s = acceptReading(s, input.change, {
                now, source: 'change', maxCarrySec,
                noProvisionalBack: restoredSeed,
                blockBack: restoredSeed,
            });
        }
    }

    if (!songChanged && input.seed && s.waiting && samePlayheadSong(song, input.seed) && finite(input.seed.position)
        && !(s.backgroundAt > 0 && finite(input.seed.at) && input.seed.at < s.backgroundAt - 250)) {
        const provisional = !!input.seed.provisional;
        const seedSource = input.seed.source || (input.seed.restored ? 'seed' : (provisional ? 'flip' : 'seed'));
        s = seedState(s, input.seed, {
            now, source: seedSource, maxCarrySec, provisional,
        });
    }

    if (finite(input.seekTo)) {
        const seekAt = finite(input.seekAt) ? input.seekAt : now;
        const fromPos = playheadPosition(s, { now, maxCarrySec });
        const target = clampPosition(input.seekTo, s.dur);
        s = {
            ...s,
            pos: target,
            at: now,
            playing, rate,
            playingSince: playing ? now : 0,
            waiting: false,
            provisional: false,
            seekAt: Math.max(s.seekAt || 0, seekAt),
            seekFrom: finite(input.seekFrom) ? input.seekFrom : fromPos,
            seekTo: target,
            seekBackAllowed: true,
            source: 'seek',
        };
    } else if (finite(input.seekAt) && input.seekAt > (s.seekAt || 0)) {
        // The engine's time for a seek this playhead already knows the target of (noted a few ms earlier): keep the
        // target, or a late reading from the old spot is taken as the new one.
        const own = s.seekBackAllowed && s.seekTo !== null && s.seekAt > 0 && input.seekAt - s.seekAt < 1000;
        s = own ? { ...s, seekAt: input.seekAt } : {
            ...s,
            seekAt: input.seekAt,
            seekFrom: playheadPosition(s, { now: Math.min(now, input.seekAt), maxCarrySec }),
            seekTo: null,
            seekBackAllowed: true,
        };
    }

    if (input.restart) {
        const at = finite(input.restartAt) ? input.restartAt : now;
        s = {
            ...s,
            pos: 0,
            at,
            playing, rate,
            playingSince: playing ? at : 0,
            waiting: false,
            provisional: false,
            seekAt: Math.max(s.seekAt || 0, at),
            seekFrom: null,
            seekTo: null,
            seekBackAllowed: true,
            source: 'restart',
        };
    }

    if (input.sample && samePlayheadSong(song, input.sample)) {
        s = acceptReading(s, input.sample, {
            now,
            source: input.sampleSource || 'sample',
            maxCarrySec,
            allowBack: !!input.sampleBack,
        });
    }

    return s;
}
