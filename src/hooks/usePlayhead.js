import { useEffect, useRef } from 'react';
import AudioEngine, {
    Event, peekLastProgress, peekLastTrackChange, peekLastGoodReading, peekDisplayFlip,
} from '../native/AudioEngine';
import { getProgressSeed } from '../utils/progressSeed';
import { advancePlayhead, playheadPosition, playheadKey, samePlayheadSong } from '../utils/playhead';

const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const normRate = (r) => (finite(r) && r > 0 ? r : 1);
const normQid = (v) => (v === undefined || v === null || v === '' ? undefined : v);
const songQid = (s) => (s ? normQid(s.qid !== undefined ? s.qid : s._qid) : undefined);
const FRESH_SAMPLE_MS = 10000;
const FRESH_CHANGE_MS = 10000;
const FRESH_SEED_MS = 10000;
const WAKE_PUSH_MS = 2500;

// Only real engine readings move the playhead; held/estimated/foreign readings are the old
// smoothing layers' guesses and the playhead has its own rules.
const isRealReading = (r) => !!(r && r.duration > 0 && finite(r.position) && finite(r.at)
    && !r.held && !r.stale && !r.estimated && !r.foreign);

// The PlaybackTrackChanged listener also copies its reading into lastProgress. A bootstrap must
// not treat that copy as a separate, newer progress sample.
const isTrackChangeCopy = (p, tc) => !!(p && tc && finite(p.at) && finite(tc.at)
    && p.at === tc.at && p.position === tc.position && p.duration === tc.duration
    && (p.id || '') === (tc.id || '') && (p.qid || '') === (tc.qid || ''));

// One playhead state per consumer (the Player and the mini bar each keep one), fed by the same
// native messages through the pure rules in utils/playhead.js. It never triggers React renders
// by itself: the bars keep their native linear animations; the time label and lyrics read the
// current position from `snapshot(now)` whenever they need it.
export default function usePlayhead({ song, playing = false, rate = 1, fallbackDuration = 0, onAdvance = null } = {}) {
    const stateRef = useRef(null);
    const propsRef = useRef({});
    const onAdvanceRef = useRef(onAdvance);
    onAdvanceRef.current = onAdvance;
    const renderAdvancedRef = useRef(false);
    const advanceRef = useRef(null);
    const songKey = playheadKey(song);
    const duration = finite(fallbackDuration) && fallbackDuration > 0 ? fallbackDuration : (song?.duration || 0);
    propsRef.current = { song, playing: !!playing, rate: normRate(rate), fallbackDuration: duration };

    const bootstrap = (target, now, p) => {
        const input = { song: target, now, playing: p.playing, rate: p.rate, fallbackDuration: p.fallbackDuration };
        const tQid = songQid(target);
        const lastSeekAt = AudioEngine.getLastSeekAt ? AudioEngine.getLastSeekAt() : 0;

        // A restored session seed is the real saved spot. It outranks an old load/change message at
        // 0:00 and any reading taken before it (e.g. while the restored track was loading).
        const seed = getProgressSeed();
        const seedOk = !!(seed && finite(seed.position) && seed.duration > 0 && samePlayheadSong(target, seed)
            && (!finite(seed.at) || now - seed.at <= FRESH_SEED_MS));
        const tc = peekLastTrackChange();
        const lpRaw = peekLastProgress();
        const tcCopy = isTrackChangeCopy(lpRaw, tc);
        const lp = (isRealReading(lpRaw) && !tcCopy) ? lpRaw : null;
        const goodRaw = peekLastGoodReading(target.id, tQid);
        const good = isRealReading(goodRaw) ? goodRaw : null;
        const newestSample = (afterAt = 0) => {
            let best = null;
            for (const r of [lp, good]) {
                if (!r || !samePlayheadSong(target, r)) continue;
                const at = r.at;
                const fresh = now - at <= FRESH_SAMPLE_MS;
                const pausedStable = !p.playing && (lastSeekAt <= 0 || at >= lastSeekAt);
                if (!fresh && !pausedStable) continue;
                if (lastSeekAt > 0 && at < lastSeekAt) continue;
                if (afterAt > 0 && at < afterAt) continue;
                if (!best || at > best.at) best = r;
            }
            return best;
        };
        if (seedOk) {
            const seedAt = finite(seed.at) ? seed.at : now;
            input.seed = {
                id: target.id, qid: tQid,
                position: seed.position, duration: seed.duration,
                at: seedAt, provisional: true, restored: true, source: 'seed',
            };
            // Only a real reading taken after the seed may correct it at once; older ones wait.
            const newer = newestSample(seedAt);
            if (newer) {
                input.sample = {
                    id: newer.id || target.id, qid: normQid(newer.qid) ?? tQid,
                    position: newer.position, duration: newer.duration, at: newer.at,
                };
            }
            return input;
        }

        const tcAt = tc && finite(tc.at) ? tc.at : 0;
        const changeOk = !!(tc && finite(tc.position) && samePlayheadSong(target, tc) && tcAt > 0
            && now - tcAt <= FRESH_CHANGE_MS
            && !(lastSeekAt > 0 && tcAt < lastSeekAt));
        if (changeOk) {
            input.change = {
                id: tc.id, qid: normQid(tc.qid), position: tc.position, duration: tc.duration, at: tcAt,
            };
        }

        const best = newestSample(0);
        if (best && (!changeOk || best.at >= tcAt)) {
            input.sample = {
                id: best.id || target.id, qid: normQid(best.qid) ?? tQid,
                position: best.position, duration: best.duration, at: best.at,
            };
        }

        if (!input.change && !input.sample) {
            const flip = peekDisplayFlip(target.id);
            if (flip) {
                const pos = p.playing ? Math.min(3, Math.max(0, (now - flip.at) / 1000 - 0.08)) : 0;
                input.seed = {
                    id: target.id, qid: tQid,
                    position: p.fallbackDuration > 0 ? Math.min(pos, p.fallbackDuration) : pos,
                    duration: p.fallbackDuration, at: now, provisional: true, source: 'flip',
                };
            }
        }
        return input;
    };

    const advance = (input = {}) => {
        const p = propsRef.current;
        const target = input.song !== undefined ? input.song : p.song;
        if (!playheadKey(target)) return null;
        const now = finite(input.now) ? input.now : Date.now();
        const cur = stateRef.current;
        // A seek done anywhere in the app (the Player's bar, a lock-screen scrub through JS) is
        // learned from the engine clock, so a playhead that did not make the seek itself can still
        // take one backward step onto the new spot.
        const lastSeek = AudioEngine.getLastSeekAt ? AudioEngine.getLastSeekAt() : 0;
        const seekSync = (input.seekTo === undefined && input.seekAt === undefined && lastSeek > 0
            && (!cur || lastSeek > (cur.seekAt || 0))) ? { seekAt: lastSeek } : null;
        let next;
        if (!cur || cur.key !== playheadKey(target)) {
            const boot = bootstrap(target, now, p);
            next = advancePlayhead(cur, {
                ...boot, song: target, now, playing: p.playing, rate: p.rate,
                fallbackDuration: p.fallbackDuration, ...input, ...(seekSync || {}),
            });
        } else {
            next = advancePlayhead(cur, {
                song: target, now, playing: p.playing, rate: p.rate,
                fallbackDuration: p.fallbackDuration, ...input, ...(seekSync || {}),
            });
        }
        const changed = next !== cur;
        stateRef.current = next;
        if (changed && input.notify !== false && onAdvanceRef.current) onAdvanceRef.current(next, input);
        return next;
    };
    advanceRef.current = advance;

    // Render-time sync: a new song, or a play/pause/rate/duration change, is on the playhead
    // before the first frame. The bar hook reconciles its native animation afterwards.
    {
        const now = Date.now();
        const cur = stateRef.current;
        if (!songKey) {
            if (cur) { stateRef.current = null; renderAdvancedRef.current = true; }
        } else {
            const needSong = !cur || cur.key !== songKey;
            const needPlay = !needSong && (cur.playing !== !!playing || Math.abs((cur.rate || 1) - normRate(rate)) > 1e-9);
            const needDur = !needSong && !(cur.dur > 0) && duration > 0;
            if (needSong || needPlay || needDur) {
                advance({ song, now, playing: !!playing, rate, fallbackDuration: duration, notify: false });
                renderAdvancedRef.current = true;
            }
        }
    }

    useEffect(() => {
        const subs = [];
        const feedChange = () => {
            const p = propsRef.current;
            const tc = peekLastTrackChange();
            const now = Date.now();
            if (!p.song || !tc || !samePlayheadSong(p.song, tc) || !finite(tc.position) || !finite(tc.at)) return;
            if (now - tc.at > FRESH_CHANGE_MS) return;
            const lastSeekAt = AudioEngine.getLastSeekAt ? AudioEngine.getLastSeekAt() : 0;
            if (lastSeekAt > 0 && tc.at < lastSeekAt) return;
            advanceRef.current({
                change: {
                    id: tc.id, qid: normQid(tc.qid),
                    position: tc.position, duration: tc.duration, at: tc.at,
                },
                now,
            });
        };
        const feedProgress = () => {
            const p = propsRef.current;
            const lp = peekLastProgress();
            const now = Date.now();
            if (!p.song || !samePlayheadSong(p.song, lp) || !isRealReading(lp)) return;
            if (isTrackChangeCopy(lp, peekLastTrackChange())) return;
            if (now - lp.at > FRESH_SAMPLE_MS) return;
            const lastSeekAt = AudioEngine.getLastSeekAt ? AudioEngine.getLastSeekAt() : 0;
            if (lastSeekAt > 0 && lp.at < lastSeekAt) return;
            advanceRef.current({
                sample: {
                    id: lp.id || p.song.id, qid: normQid(lp.qid) ?? songQid(p.song),
                    position: lp.position, duration: lp.duration, at: lp.at,
                },
                now,
            });
        };
        try {
            subs.push(AudioEngine.addEventListener(Event.PlaybackTrackChanged, feedChange));
            subs.push(AudioEngine.addEventListener(Event.PlaybackProgressUpdated, feedProgress));
        } catch { /* old build without events */ }
        return () => {
            for (const s of subs) { try { s && s.remove && s.remove(); } catch { /* ignore */ } }
        };
    }, []);

    const snapshot = (now = Date.now()) => {
        const s = stateRef.current;
        if (!s) return { state: null, position: 0, duration: 0, pct: 0 };
        const position = playheadPosition(s, { now });
        const dur = s.dur > 0 ? s.dur : 0;
        return {
            state: s,
            position,
            duration: dur,
            pct: dur > 0 ? Math.max(0, Math.min(1, position / dur)) : 0,
        };
    };
    const positionNow = (now = Date.now()) => snapshot(now).position;
    const durationNow = (now = Date.now()) => snapshot(now).duration;

    const markBackground = (now = Date.now()) => advance({ markBackground: true, now });
    const wake = (now = Date.now()) => {
        const s = stateRef.current;
        const p = propsRef.current;
        let wakeSample = null;
        if (s && p.song) {
            const tc = peekLastTrackChange();
            const lp = peekLastProgress();
            const ok = (r, fromChange) => {
                if (!r || !(r.duration > 0) || !finite(r.position) || !finite(r.at)) return false;
                if (!samePlayheadSong(p.song, r)) return false;
                if (!fromChange) {
                    if (r.held || r.stale || r.estimated || r.foreign) return false;
                    if (isTrackChangeCopy(r, tc)) return false;
                }
                if (now - r.at > WAKE_PUSH_MS) return false;
                if (s.backgroundAt > 0 && r.at < s.backgroundAt - 250) return false;
                if (s.seedAt > 0 && r.at < s.seedAt) return false;
                return true;
            };
            const a = ok(lp, false) ? lp : null;
            const b = ok(tc, true) ? tc : null;
            wakeSample = a && b ? (b.at >= a.at ? b : a) : (a || b);
        }
        return advance({ wake: true, now, wakeSample });
    };
    const noteSeek = (seconds, at = Date.now()) => {
        if (!finite(seconds)) return null;
        return advance({ seekTo: seconds, seekAt: at, now: at });
    };
    const feedSample = (sample, now = Date.now(), opts = {}) => {
        if (!sample) return null;
        return advance({ sample, now, sampleBack: !!opts.allowBack, sampleSource: opts.source, notify: opts.notify });
    };
    const takeRenderAdvance = () => {
        const v = renderAdvancedRef.current;
        renderAdvancedRef.current = false;
        return v;
    };

    return {
        songKey,
        stateRef,
        advance,
        snapshot,
        positionNow,
        durationNow,
        markBackground,
        wake,
        noteSeek,
        feedSample,
        takeRenderAdvance,
    };
}
