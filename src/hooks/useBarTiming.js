import { useEffect, useRef } from 'react';
import { Animated, AppState, Easing } from 'react-native';
import AudioEngine from '../native/AudioEngine';
import { logWake } from '../utils/wakeWindow';
import { isStillStarting, shouldHoldBarStart } from '../utils/playheadRules';

// Shared timing for the Player's progress bar and the mini player's bar. One
// native linear animation per run, judged against an age-corrected reading.
// Both bars use this so start, drift correction and wake behave the same.

const GRACE_MS = 2500;          // right after a start the audio position is still settling
const TOL_AHEAD = 0.6;          // seconds the bar may be ahead of the sound
const TOL_BEHIND = 0.3;         // seconds it may be behind
const TOL_GRACE = 1.5;          // wider tolerance during GRACE_MS, also the "large gap" limit
const TOL_WAKE = 0.1;           // fresh engine reading on wake
const DURATION_TOL = 1.0;       // ignore small song-length jitter between polls
const SPEED_TOL = 0.001;        // playbackRate change
const PAUSE_CORRECT_TOL = 0.1;  // paused bar corrected from a fresh reading
const SEEK_PENDING_MAX_MS = 4000;

const clamp01 = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
const numOr = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);

// Logging only: mid-song restarts are counted per reason and written as one
// summary line when the song changes (or the bar goes away).
const TALLY_KEYS = ['drift', 'gap', 'seek', 'rate', 'wake', 'wakeFix', 'play', 'start', 'duration', 'notRunning', 'reanchor', 'scratch'];
const TALLY_NAME = {
    'wake-clock': 'wake', 'wake-engine': 'wakeFix', 'not-running': 'notRunning', 'reanchor-engine': 'reanchor',
    scrub: 'seek', 'scrub-wait': 'seek',
};
const newTally = (key, id) => ({ key, id, ran: false, counts: {} });

export default function useBarTiming({
    label = 'main',
    initial = 0,
    isPlaying = false,
    playbackRate = 1,
    trackKey = null,
    trackId = null,
    getKnownPct = null,
} = {}) {
    const mini = label === 'mini';
    const pctVal = useRef(new Animated.Value(clamp01(initial))).current;
    const valueRef = useRef(clamp01(initial));
    const runRef = useRef(null);        // { from, at, rate, speed, duration, playing, trackKey }
    const animRef = useRef(null);       // the native animation (or a short glide)
    const graceUntilRef = useRef(0);
    const stateRef = useRef({ playing: null, speed: null, trackKey: null });
    const driftStreakRef = useRef(0);
    const lastReadRef = useRef(null);       // { key, pos, at }: tells a song that has not made a sound yet
    const driftPendingRef = useRef(null);   // { key, aheadSec }
    const seekSeenRef = useRef(AudioEngine.getLastSeekAt ? AudioEngine.getLastSeekAt() : 0);
    const seekPendingRef = useRef(0);
    const pausedAtRef = useRef(0);
    const playSinceRef = useRef(0);     // when playback last resumed: a reading from before then was taken while paused
    const propRef = useRef({});
    propRef.current = { isPlaying, playbackRate: playbackRate || 1, trackKey, trackId, getKnownPct };

    const tallyRef = useRef(newTally(trackKey, trackId));
    const logTally = () => {
        const t = tallyRef.current;
        if (t.key === null || t.key === undefined) return;
        console.log(`[BAR] summary ${label} track=${t.id ?? t.key} restarts: ${TALLY_KEYS.map(k => `${k}=${t.counts[k] || 0}`).join(' ')}`);
    };
    // The tally for the song on screen. A new song writes the old one's line first.
    const currentTally = () => {
        const { trackKey: key, trackId: id } = propRef.current;
        if (tallyRef.current.key !== key) {
            logTally();
            tallyRef.current = newTally(key, id);
        } else if (!tallyRef.current.id && id) {
            tallyRef.current.id = id;
        }
        return tallyRef.current;
    };
    // Called for every animation that actually starts. The song's first one is
    // its normal start, not a restart, and so are the 'track...' placements
    // made while a new song's real position is still coming in.
    const countRestart = (reason) => {
        const t = currentTally();
        const first = !t.ran;
        t.ran = true;
        if (first || !reason || reason.startsWith('track')) return;
        const name = TALLY_NAME[reason] || reason;
        t.counts[name] = (t.counts[name] || 0) + 1;
    };

    const pctNow = () => {
        const r = runRef.current;
        if (!r) return valueRef.current;
        return Math.min(1, r.from + ((Date.now() - r.at) / 1000) * r.rate);
    };

    const stop = () => {
        if (runRef.current) { valueRef.current = pctNow(); runRef.current = null; }
        if (animRef.current) { animRef.current.stop(); animRef.current = null; }
    };

    const setStatic = (p) => {
        const v = clamp01(p);
        valueRef.current = v;
        pctVal.setValue(v);
    };

    const place = (p) => {
        stop();
        setStatic(p);
    };

    const resetDrift = () => { driftStreakRef.current = 0; driftPendingRef.current = null; };

    const start = (fromPct, o = {}) => {
        const now = o.at ?? Date.now();
        const playing = o.playing ?? propRef.current.isPlaying;
        const speed = Math.max(0.01, numOr(o.speed, propRef.current.playbackRate || 1));
        const duration = numOr(o.duration, 0);
        const key = o.trackKey !== undefined ? o.trackKey : propRef.current.trackKey;
        const from = clamp01(fromPct);
        stop();
        valueRef.current = from;
        pctVal.setValue(from);
        resetDrift();
        seekPendingRef.current = 0;
        if (o.grace) graceUntilRef.current = now + GRACE_MS;
        const reason = o.reason || null;
        if (reason) {
            const detail = `${o.aheadSec != null ? ` bar was ${o.aheadSec.toFixed(2)}s ahead` : ''}`
                + `${o.pollPos != null && o.pollDur != null ? `, poll says ${o.pollPos.toFixed(1)}s of ${o.pollDur.toFixed(1)}s` : ''}`
                + `${o.ageMs != null ? `, age ${Math.round(o.ageMs)}ms` : ''}`;
            if (mini) {
                console.log(`[BAR] mini restart reason=${reason}${detail}`);
            } else if (reason === 'drift') {
                console.log(`[BAR] resync: bar was ${(o.aheadSec ?? 0).toFixed(1)}s ahead, poll says ${numOr(o.pollPos, 0).toFixed(1)}s of ${numOr(o.pollDur, duration).toFixed(1)}s${o.ageMs != null ? ` (age ${Math.round(o.ageMs)}ms)` : ''}`);
            } else {
                console.log(`[BAR] restart reason=${reason}${detail}`);
            }
        }
        if (!playing || !(duration > 0) || from >= 1) {
            runRef.current = null;
            return false;
        }
        const remainingMs = Math.max(0, ((1 - from) * duration * 1000) / speed);
        const run = { from, at: now, rate: speed / duration, speed, duration, playing: true, trackKey: key };
        const anim = Animated.timing(pctVal, { toValue: 1, duration: remainingMs, easing: Easing.linear, useNativeDriver: true });
        runRef.current = run;
        animRef.current = anim;
        anim.start();
        countRestart(reason);
        return true;
    };

    // Record a state change handled outside check (the Player's own paused and
    // track-change branches) so the next check still sees play/resume and rate changes.
    const markState = (s = {}) => {
        const prev = stateRef.current;
        if (s.playing === true && prev.playing === false) playSinceRef.current = Date.now();
        if (s.playing === false) playSinceRef.current = 0;
        stateRef.current = {
            playing: s.playing !== undefined ? s.playing : prev.playing,
            speed: s.speed !== undefined ? s.speed : prev.speed,
            trackKey: s.trackKey !== undefined ? s.trackKey : prev.trackKey,
        };
    };

    // Compare the running bar with one reading. The reading's position is aged
    // by (now - reading.at) * speed while playing, so a healthy bar is not
    // judged "ahead" just because the poll answer is a few hundred ms old.
    const check = ({ reading, playing, speed, trackKey: tk, now = Date.now() } = {}) => {
        const playingNow = !!playing;
        const speedNow = Math.max(0.01, numOr(speed, 1));
        const keyNow = tk !== undefined ? tk : propRef.current.trackKey;
        const prev = stateRef.current;
        const wasPlaying = prev.playing;
        const prevSpeed = prev.speed;
        const prevKey = prev.trackKey;
        stateRef.current = { playing: playingNow, speed: speedNow, trackKey: keyNow };

        const duration = reading && reading.duration > 0 ? reading.duration : 0;
        const hasReading = !!reading && duration > 0 && Number.isFinite(reading.position);
        const at = reading && Number.isFinite(reading.at) ? reading.at : now;
        if (playingNow) {
            if (wasPlaying === false) playSinceRef.current = now;
        } else {
            playSinceRef.current = 0;
        }
        // A reading sampled before playback resumed was taken while paused: only the time since
        // resuming counts as playback. A reading taken around a speed change is aged at the speed
        // that was in force when it was sampled (the old one).
        const resumedAt = playSinceRef.current;
        const ageFrom = playingNow && resumedAt > 0 ? Math.max(at, resumedAt) : at;
        const ageSpeed = (prevSpeed !== null && Math.abs(prevSpeed - speedNow) > SPEED_TOL) ? prevSpeed : speedNow;
        const rawPos = hasReading ? Math.max(0, Math.min(duration, reading.position)) : 0;
        const ageMs = hasReading ? Math.max(0, now - ageFrom) : 0;
        const effPos = hasReading ? Math.max(0, Math.min(duration, rawPos + (playingNow ? (ageMs / 1000) * ageSpeed : 0))) : 0;
        const effPct = duration > 0 ? clamp01(effPos / duration) : 0;

        if (!playingNow) {
            const r = runRef.current;
            if (r) {
                const frozen = pctNow();
                stop();
                valueRef.current = frozen;
                pctVal.setValue(frozen);
                pausedAtRef.current = now;
            } else if (wasPlaying === true) {
                pausedAtRef.current = now;
            }
            if (hasReading && at >= pausedAtRef.current - 50) {
                const keyChanged = prevKey !== null && prevKey !== keyNow;
                const aheadSec = (valueRef.current - effPct) * duration;
                if (keyChanged || Math.abs(aheadSec) > PAUSE_CORRECT_TOL) {
                    start(effPct, {
                        duration, speed: speedNow, playing: false, trackKey: keyNow,
                        grace: false, reason: keyChanged ? 'track' : 'paused',
                        aheadSec, pollPos: rawPos, pollDur: duration, ageMs, at: now,
                    });
                }
            }
            return;
        }
        if (!hasReading) return;

        // Just started and not moving yet: the bar waits on the spot instead of running ahead of the sound.
        const prevRead = lastReadRef.current;
        const starting = isStillStarting(prevRead, keyNow, rawPos, at);
        const freshReading = !prevRead || prevRead.key !== keyNow || at > prevRead.at;
        if (freshReading) lastReadRef.current = { key: keyNow, pos: rawPos, at };
        const r = runRef.current;
        if (shouldHoldBarStart({
            stillStarting: starting, run: r, trackKey: keyNow, wasPlaying, positionSec: rawPos, duration, freshReading,
        })) {
            place(clamp01(rawPos / duration));
            return;
        }
        const aheadSec = (pctNow() - effPct) * duration;
        const info = { aheadSec, pollPos: rawPos, pollDur: duration, ageMs };
        const startOpts = (grace, reason) => ({
            duration, speed: speedNow, trackKey: keyNow, playing: true,
            grace, reason, ...info, at: now,
        });

        if (!r || !r.playing) {
            // A short glide (scratch release) has no run clock but is still an animation: leave it to finish.
            if (animRef.current) return;
            start(effPct, startOpts(true, wasPlaying === false ? 'play' : 'start'));
            return;
        }
        if (r.trackKey !== keyNow || (prevKey !== null && prevKey !== keyNow)) {
            start(effPct, startOpts(true, 'track'));
            return;
        }
        if (wasPlaying === false) {
            start(effPct, startOpts(true, 'play'));
            return;
        }
        if ((prevSpeed !== null && Math.abs(prevSpeed - speedNow) > SPEED_TOL) || Math.abs(r.speed - speedNow) > SPEED_TOL) {
            start(effPct, startOpts(false, 'rate'));
            return;
        }
        if (Math.abs(r.duration - duration) > DURATION_TOL) {
            const inGrace = now < graceUntilRef.current;
            start(effPct, startOpts(inGrace, 'duration'));
            return;
        }
        if (!animRef.current) {
            start(effPct, startOpts(true, 'not-running'));
            return;
        }

        const seekAt = AudioEngine.getLastSeekAt ? AudioEngine.getLastSeekAt() : 0;
        if (seekAt > seekSeenRef.current) {
            seekSeenRef.current = seekAt;
            seekPendingRef.current = seekAt;
        }
        if (seekPendingRef.current) {
            if (now - seekPendingRef.current > SEEK_PENDING_MAX_MS) {
                seekPendingRef.current = 0;
            } else if (at < seekPendingRef.current) {
                // This reading was sampled before the seek: do not snap the bar back to it.
                resetDrift();
                return;
            } else {
                const off = Math.abs(aheadSec);
                seekPendingRef.current = 0;
                resetDrift();
                if (off >= TOL_WAKE) start(effPct, startOpts(false, 'seek'));
                return;
            }
        }

        if (Math.abs(aheadSec) > TOL_GRACE) {
            start(effPct, startOpts(false, 'gap'));
            return;
        }
        const inGrace = now < graceUntilRef.current;
        if (inGrace) {
            // A bar started a moment ago may still settle; only the large-gap limit above applies.
            resetDrift();
            return;
        }
        const tooFarAhead = aheadSec > TOL_AHEAD;
        const tooFarBehind = -aheadSec > TOL_BEHIND;
        if (!tooFarAhead && !tooFarBehind) {
            resetDrift();
            return;
        }
        const readingKey = `${at}|${rawPos.toFixed(3)}|${duration.toFixed(3)}`;
        const pending = driftPendingRef.current;
        if (pending && pending.key === readingKey) return;   // same reading evaluated again by a re-render
        driftPendingRef.current = { key: readingKey, aheadSec };
        driftStreakRef.current += 1;
        if (driftStreakRef.current >= 2) {
            start(effPct, startOpts(false, 'drift'));
        } else {
            console.log(`${mini ? '[BAR] mini drift seen' : '[BAR] drift seen'}: bar was ${aheadSec.toFixed(2)}s ahead, poll says ${rawPos.toFixed(1)}s of ${duration.toFixed(1)}s, age ${Math.round(ageMs)}ms (1/2)`);
        }
    };

    useEffect(() => { currentTally(); }, [trackKey]);   // eslint-disable-line react-hooks/exhaustive-deps

    // Wake: while in the background the native animation does not advance, so
    // the bar is parked at its clock spot once a second. On waking it is
    // re-anchored from that clock first (so it never draws 0 or a stale spot),
    // then corrected against the engine's own answer with the bridge lag allowed for.
    useEffect(() => {
        let bgTimer = null;
        let timers = [];
        const stopBg = () => { if (bgTimer) { clearInterval(bgTimer); bgTimer = null; } };
        const park = () => {
            const r = runRef.current;
            if (r && r.playing) {
                const p = pctNow();
                valueRef.current = p;
                pctVal.setValue(p);
            }
        };
        const knownPct = () => {
            try {
                const fn = propRef.current.getKnownPct;
                const v = fn ? fn() : null;
                return typeof v === 'number' && Number.isFinite(v) ? clamp01(v) : null;
            } catch { return null; }
        };
        const readEngine = (log) => {
            const askedAt = Date.now();
            const idNow = propRef.current.trackId;
            return AudioEngine.getProgress().then(p => {
                if (!p || !(p.duration > 0) || p.position > p.duration) return;
                if (p.id && idNow && p.id !== idNow) return;
                const run = runRef.current;
                // The reading was taken between asking and the answer arriving.
                const lagSec = run ? Math.min(0.5, (Date.now() - askedAt) / 2000) * run.rate * p.duration : 0;
                const nativePct = clamp01((p.position + lagSec) / p.duration);
                const offSec = (pctNow() - nativePct) * p.duration;
                const playingNow = !!propRef.current.isPlaying;
                if (log) {
                    console.log(mini
                        ? `[BAR] mini wake: engine says ${p.position.toFixed(2)}s, bar was ${offSec >= 0 ? '+' : ''}${offSec.toFixed(2)}s off`
                        : `[BAR] wake: engine says ${p.position.toFixed(2)}s, bar was ${offSec >= 0 ? '+' : ''}${offSec.toFixed(2)}s off`);
                }
                if (Math.abs(offSec) < TOL_WAKE && (animRef.current || !playingNow)) return;
                graceUntilRef.current = 0;
                start(nativePct, {
                    duration: p.duration,
                    speed: propRef.current.playbackRate || 1,
                    playing: playingNow,
                    trackKey: propRef.current.trackKey,
                    grace: false,
                    reason: 'wake-engine',
                    aheadSec: offSec,
                    pollPos: p.position,
                    pollDur: p.duration,
                    at: Date.now(),
                });
            }).catch(() => { });
        };
        let prevSt = AppState.currentState;
        const sub = AppState.addEventListener('change', (st) => {
            const wakeStartedAt = Date.now();
            const was = prevSt; prevSt = st;
            if (st === 'background') { park(); stopBg(); bgTimer = setInterval(park, 1000); return; }
            stopBg();
            if (st === 'inactive' && was !== 'background') return;   // only waking up counts, not going away
            timers.forEach(clearTimeout);
            graceUntilRef.current = 0;
            const run = runRef.current;
            if (run && run.playing) {
                const clockPct = pctNow();
                start(clockPct, {
                    duration: run.duration,
                    speed: run.speed,
                    playing: true,
                    trackKey: run.trackKey,
                    grace: false,
                    reason: 'wake-clock',
                    at: Date.now(),
                });
                if (mini) console.log(`[BAR] mini wake: drew ${clockPct.toFixed(3)} from=clock`);
            } else {
                let drawn = valueRef.current;
                if (!(drawn > 0)) {
                    const known = knownPct();
                    if (known && known > 0) drawn = known;
                }
                if (animRef.current) { animRef.current.stop(); animRef.current = null; }
                runRef.current = null;
                valueRef.current = clamp01(drawn);
                pctVal.setValue(clamp01(drawn));
                if (mini) console.log(`[BAR] mini wake: drew ${clamp01(drawn).toFixed(3)} from=basis`);
            }
            const first = readEngine(st === 'active');
            timers = [150, 450, 1200].map(ms => setTimeout(() => readEngine(false), ms));
            if (st === 'active') Promise.resolve(first).then(() => logWake(mini ? 'mini bar wake' : 'BAR wake', wakeStartedAt));
        });
        return () => {
            logTally();   // the bar is going away (Player closed): the last song still gets its line
            sub.remove();
            stopBg();
            timers.forEach(clearTimeout);
            if (animRef.current) { animRef.current.stop(); animRef.current = null; }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);

    return {
        value: pctVal,
        valueRef,
        runRef,
        animRef,
        graceRef: graceUntilRef,
        pctNow,
        stop,
        setStatic,
        place,
        start,
        markState,
        check,
    };
}
