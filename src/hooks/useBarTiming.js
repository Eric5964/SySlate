import { useEffect, useLayoutEffect, useRef } from 'react';
import { Animated, AppState, Easing } from 'react-native';
import AudioEngine from '../native/AudioEngine';
import { logWake } from '../utils/wakeWindow';
import { samePlayheadSong } from '../utils/playhead';
import usePlayhead from './usePlayhead';

// Shared timing for the Player's progress bar and the mini player's bar. The position comes
// from the one playhead (utils/playhead.js); the bar itself is still one native linear
// animation, started from the playhead's position and corrected only when it drifts off it.

const TOL_AHEAD = 0.45;         // seconds the bar may be ahead of the playhead
const TOL_BEHIND = 0.3;         // seconds it may be behind
const TOL_GAP = 1.5;            // larger lags correct at once
const TOL_WAKE = 0.1;           // fresh engine reading on wake
const DURATION_TOL = 1.0;       // ignore small song-length jitter between readings
const SPEED_TOL = 0.001;        // playbackRate change

const clamp01 = (v) => (Number.isFinite(v) ? Math.max(0, Math.min(1, v)) : 0);
const numOr = (v, d) => (typeof v === 'number' && Number.isFinite(v) ? v : d);
const finite = (v) => typeof v === 'number' && Number.isFinite(v);
const qidOf = (s) => (s && s.qid !== undefined && s.qid !== null && s.qid !== ''
    ? s.qid : (s && s._qid !== undefined && s._qid !== null && s._qid !== '' ? s._qid : undefined));
// Reads from getProgress carry an empty id/qid while native is still loading; when an identity is
// present it must agree with the song, including its queue slot.
const readingMatchesSong = (target, r) => {
    if (!target || !r) return false;
    if (!target.id && !qidOf(target)) return true;
    if (!r.id && !r.qid) return true;
    return samePlayheadSong(
        { id: target.id || undefined, qid: qidOf(target) },
        { id: r.id || undefined, qid: r.qid || undefined },
    );
};

// Logging only: mid-song restarts are counted per reason and written as one
// summary line when the song changes (or the bar goes away).
const TALLY_KEYS = ['drift', 'gap', 'seek', 'rate', 'wake', 'wakeFix', 'play', 'start', 'duration', 'notRunning', 'reanchor', 'scratch'];
const TALLY_NAME = {
    'wake-clock': 'wake', 'wake-engine': 'wakeFix', 'not-running': 'notRunning', 'reanchor-engine': 'reanchor',
    scrub: 'seek', 'scrub-wait': 'seek', wakeFix: 'wakeFix',
};
const newTally = (key, id) => ({ key, id, ran: false, counts: {} });

export default function useBarTiming({
    label = 'main',
    initial = 0,
    isPlaying = false,
    playbackRate = 1,
    trackKey = null,
    trackId = null,
    song = null,
    fallbackDuration = 0,
} = {}) {
    const mini = label === 'mini';
    const propRef = useRef({});
    propRef.current = {
        isPlaying: !!isPlaying, playbackRate: playbackRate || 1, trackKey, trackId, song,
    };
    const reconcileRef = useRef(null);
    const playhead = usePlayhead({
        song,
        playing: !!isPlaying,
        rate: playbackRate || 1,
        fallbackDuration: fallbackDuration || 0,
        onAdvance: (state, input) => {
            if (!reconcileRef.current) return;
            const reason = input.markBackground ? 'background'
                : input.wake ? 'wake'
                : input.seekTo !== undefined ? 'seek'
                : input.sampleSource === 'wakePoll' ? 'wakeFix'
                : (state && state.source === 'restart' && input.sample) ? 'track'
                : 'sync';
            const readKey = input.sample ? `${input.sample.at}|${Number(input.sample.position).toFixed(3)}`
                : input.change ? `ch|${input.change.at}|${Number(input.change.position).toFixed(3)}` : '';
            reconcileRef.current({
                ...input, now: input.now, reason, readKey,
                force: !!(input.wake || input.seekTo !== undefined || reason === 'track'),
                bypassHold: !!(input.markBackground || input.wake || input.seekTo !== undefined || input.sampleSource === 'wakePoll'),
            });
        },
    });

    const firstSnap = playhead.snapshot();
    const startPct = firstSnap.duration > 0 ? firstSnap.pct : clamp01(initial);
    const pctVal = useRef(new Animated.Value(startPct)).current;
    const valueRef = useRef(startPct);
    const runRef = useRef(null);        // { from, at, rate, speed, duration, playing, trackKey }
    const animRef = useRef(null);       // the native animation (or a short glide)
    const glideRef = useRef(null);      // the 150 ms scratch hand-over glide, if running
    const driftStreakRef = useRef(0);
    const driftPendingRef = useRef(null);   // { key, aheadSec }
    const barKeyRef = useRef(trackKey);
    const lastPlayingRef = useRef(!!isPlaying);
    const heldRef = useRef(false);
    const resetDrift = () => { driftStreakRef.current = 0; driftPendingRef.current = null; };

    const pctNowAt = (now = Date.now()) => {
        const r = runRef.current;
        if (!r) return valueRef.current;
        return Math.min(1, r.from + ((now - r.at) / 1000) * r.rate);
    };
    const pctNow = () => pctNowAt(Date.now());

    const stop = () => {
        if (runRef.current) { valueRef.current = pctNow(); runRef.current = null; }
        if (animRef.current) {
            if (animRef.current === glideRef.current) glideRef.current = null;
            animRef.current.stop();
            animRef.current = null;
        }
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

    const tallyRef = useRef(newTally(trackKey, trackId));
    const logTally = () => {
        const t = tallyRef.current;
        if (t.key === null || t.key === undefined) return;
        console.log(`[BAR] summary ${label} track=${t.id ?? t.key} restarts: ${TALLY_KEYS.map(k => `${k}=${t.counts[k] || 0}`).join(' ')}`);
    };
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
    const countRestart = (reason) => {
        const t = currentTally();
        const first = !t.ran;
        t.ran = true;
        if (first || !reason || reason.startsWith('track')) return;
        const name = TALLY_NAME[reason] || reason;
        t.counts[name] = (t.counts[name] || 0) + 1;
    };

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

    // Move the native animation onto the playhead's current position. Only called when the
    // playhead moved, a real reading arrived, or the app woke; otherwise the run is left alone.
    const reconcile = (input = {}) => {
        if ((heldRef.current || glideRef.current) && !input.bypassHold) return;
        const now = finite(input.now) ? input.now : Date.now();
        const p = playhead.snapshot(now);
        const s = p.state;
        if (!s) return;
        const props = propRef.current;
        const playing = !!props.isPlaying;
        const speed = Math.max(0.01, numOr(props.playbackRate, 1));
        const key = props.trackKey;
        const playingNow = playing && !s.away;
        const dur = p.duration;
        const reason = input.reason || 'sync';
        const trackSwitched = key !== null && key !== undefined && barKeyRef.current !== key;
        if (!playingNow || !(dur > 0) || s.waiting) {
            stop();
            resetDrift();
            setStatic(p.pct);
            if (trackSwitched) {
                barKeyRef.current = key;
                console.log(mini
                    ? `[BAR] mini track parked ${p.position.toFixed(2)}s of ${dur.toFixed(2)}s`
                    : `[BAR] track changed: parked at ${p.position.toFixed(2)}s of ${dur.toFixed(2)}s`);
            }
            return;
        }
        const r = runRef.current;
        const currentPct = r ? pctNowAt(now) : valueRef.current;
        const diffSec = (currentPct - p.pct) * dur;
        let why = null;
        if (input.force || reason === 'track') {
            why = reason === 'sync' ? 'reanchor' : reason;
        } else if (trackSwitched) {
            why = 'track';
        } else if (!r || !r.playing) {
            if (animRef.current && !r) return;   // a short hand-over glide still running
            why = reason === 'wake' ? 'wake' : reason === 'play' ? 'play' : reason === 'wakeFix' ? 'wakeFix' : 'start';
        } else if (r.trackKey !== key) {
            why = 'track';
        } else if (Math.abs(r.speed - speed) > SPEED_TOL) {
            why = 'rate';
        } else if (Math.abs(r.duration - dur) > DURATION_TOL) {
            why = 'duration';
        } else {
            const abs = Math.abs(diffSec);
            const gapTol = reason === 'wakeFix' ? TOL_WAKE : TOL_GAP;
            if (abs > gapTol) {
                why = reason === 'seek' ? 'seek' : reason === 'wakeFix' ? 'wakeFix'
                    : reason === 'wake' ? 'wake' : reason === 'rate' ? 'rate'
                    : reason === 'reanchor' ? 'reanchor' : 'gap';
            } else if (diffSec > TOL_AHEAD || -diffSec > TOL_BEHIND) {
                const rk = input.readKey || `${s.at}|${s.pos.toFixed(3)}|${dur.toFixed(3)}`;
                const pending = driftPendingRef.current;
                if (pending && pending.key === rk) return;   // same reading evaluated again
                driftPendingRef.current = { key: rk, aheadSec: diffSec };
                driftStreakRef.current += 1;
                if (driftStreakRef.current >= 2) {
                    why = 'drift';
                } else {
                    console.log(`${mini ? '[BAR] mini drift seen' : '[BAR] drift seen'}: bar was ${diffSec.toFixed(2)}s ahead, poll says ${p.position.toFixed(1)}s of ${dur.toFixed(1)}s (1/2)`);
                    return;
                }
            } else {
                resetDrift();
            }
        }
        if (!why) return;
        if (trackSwitched || why === 'track') barKeyRef.current = key;
        const info = { aheadSec: diffSec, pollPos: p.position, pollDur: dur, at: now };
        if (why === 'track') {
            console.log(mini
                ? `[BAR] mini track start ${p.position.toFixed(2)}s of ${dur.toFixed(2)}s (${s.source})`
                : `[BAR] track changed: start at ${p.position.toFixed(2)}s of ${dur.toFixed(2)}s (${s.source})`);
        }
        start(p.pct, { duration: dur, speed, playing: true, trackKey: key, reason: why, ...info });
    };
    reconcileRef.current = reconcile;

    useLayoutEffect(() => {
        const playing = !!propRef.current.isPlaying;
        const wasPlaying = lastPlayingRef.current;
        lastPlayingRef.current = playing;
        if (playhead.takeRenderAdvance()) {
            const reason = playing && !wasPlaying ? 'play' : (!playing && wasPlaying ? 'pause' : 'render');
            const trackSwitched = barKeyRef.current !== null && barKeyRef.current !== undefined
                && barKeyRef.current !== propRef.current.trackKey;
            reconcile({ reason, bypassHold: reason === 'play' || reason === 'pause' || trackSwitched });
        }
    });

    // Feed one native or synthetic reading into the playhead and keep the bar in step.
    const feed = (reading, opts = {}) => {
        if (!reading || !finite(reading.position) || !(reading.duration > 0)) return;
        if (reading.held || reading.stale || reading.estimated || reading.foreign) return;
        const now = finite(opts.now) ? opts.now : Date.now();
        const target = propRef.current.song || { id: propRef.current.trackId };
        const qidReading = reading.qid !== undefined && reading.qid !== null && reading.qid !== '' ? reading.qid : undefined;
        const sample = {
            id: reading.id !== undefined && reading.id !== null && reading.id !== ''
                ? reading.id : (target && target.id),
            qid: qidReading !== undefined ? qidReading : qidOf(target),
            position: reading.position,
            duration: reading.duration,
            at: finite(reading.at) ? reading.at : now,
        };
        const source = opts.source || 'engine';
        playhead.feedSample(sample, now, { allowBack: !!opts.allowBack, source, notify: false });
        reconcile({
            now, reason: opts.reason || (source === 'wakePoll' ? 'wakeFix' : 'sync'),
            force: !!opts.force, bypassHold: !!opts.bypassHold,
            readKey: opts.readKey || `${sample.at}|${Number(sample.position).toFixed(3)}`,
        });
    };

    // The screens still hand over progress readings; synthetic estimates/held/foreign values are
    // skipped here because the playhead already has its own change/seed/flip anchoring rules.
    const check = ({ reading, now = Date.now() } = {}) => {
        const usable = reading && reading.duration > 0 && finite(reading.position)
            && !reading.estimated && !reading.held && !reading.stale && !reading.foreign;
        if (usable) {
            feed(reading, { now, reason: 'sync' });
        } else {
            reconcile({ now, reason: 'sync' });
        }
    };

    const setHold = (on) => {
        const v = !!on;
        if (heldRef.current === v) return;
        heldRef.current = v;
        if (!v) reconcile({ reason: 'sync', bypassHold: true });
    };

    const noteSeek = (seconds, at = Date.now()) => {
        if (!finite(seconds)) return;
        // The seek commit owns the bar now, even if the finger was still holding a scrub preview.
        heldRef.current = false;
        // noteSeek sets seekTo, so onAdvance reconciles with reason seek and force; only make
        // sure the bar lands on the target if there was no state to advance (no song yet).
        const next = playhead.noteSeek(seconds, at);
        if (!next) reconcile({ now: at, reason: 'seek', force: true, bypassHold: true });
    };

    // Scratch hand-over: put the playhead on the final scratch position, then snap (under
    // 0.25 s away) or glide to it before real time resumes from there.
    const settleTo = (seconds, opts = {}) => {
        if (!finite(seconds)) return;
        const now = finite(opts.at) ? opts.at : Date.now();
        const target = propRef.current.song || { id: propRef.current.trackId };
        const durNow = playhead.durationNow(now) || (target && target.duration) || 0;
        if (!(durNow > 0)) { setHold(false); reanchor('scratch', true); return; }
        const targetPct = clamp01(seconds / durNow);
        const qid = target && (target.qid !== undefined ? target.qid : target._qid);
        playhead.feedSample({
            id: target && target.id, qid, position: seconds, duration: durNow, at: now,
        }, now, { allowBack: true, source: 'scratch', notify: false });
        const currentPct = runRef.current ? pctNowAt(now) : valueRef.current;
        const diffSec = Math.abs(targetPct - currentPct) * durNow;
        heldRef.current = false;
        if (opts.hold || diffSec < 0.25) {
            reconcile({ now, reason: 'scratch', force: true, bypassHold: true });
            return;
        }
        stop();
        setStatic(currentPct);
        runRef.current = null;
        const glide = Animated.timing(pctVal, { toValue: targetPct, duration: 150, easing: Easing.out(Easing.quad), useNativeDriver: true });
        animRef.current = glide;
        glideRef.current = glide;
        glide.start(({ finished }) => {
            if (glideRef.current !== glide) return;
            glideRef.current = null;
            if (animRef.current === glide) animRef.current = null;
            if (!finished) return;
            reconcile({ now: Date.now(), reason: 'scratch', force: true, bypassHold: true });
        });
    };

    const reanchor = (reason = 'reanchor', fromEngineIfIdle = false) => {
        if (heldRef.current) return;
        const target = propRef.current.song || { id: propRef.current.trackId };
        if (!propRef.current.isPlaying && fromEngineIfIdle) {
            AudioEngine.getProgress().then(p => {
                if (!p || !(p.duration > 0) || p.position > p.duration) return;
                if (!readingMatchesSong(target, p)) return;
                const now = Date.now();
                feed({ ...p, at: now }, {
                    now, allowBack: true, source: 'engine', reason: 'reanchor-engine',
                    force: true, bypassHold: true,
                });
            }).catch(() => { });
        }
        reconcile({ now: Date.now(), reason: reason === 'reanchor' ? 'reanchor' : reason, force: true });
    };

    useEffect(() => {
        currentTally();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [trackKey]);

    useEffect(() => {
        let bgTimer = null;
        let timers = [];
        let gone = false;
        const stopBg = () => { if (bgTimer) { clearInterval(bgTimer); bgTimer = null; } };
        const park = () => {
            if (gone) return;
            const p = playhead.snapshot(Date.now());
            if (p.state && (p.state.away || p.state.waiting)) { valueRef.current = p.pct; pctVal.setValue(p.pct); }
        };
        const readEngine = (log, allowBack) => {
            const askedAt = Date.now();
            const target = propRef.current.song || { id: propRef.current.trackId };
            return AudioEngine.getProgress().then(p => {
                if (gone) return;
                if (!p || !(p.duration > 0) || p.position > p.duration) return;
                if (!readingMatchesSong(target, p)) return;
                const now = Date.now();
                const before = playhead.snapshot(now);
                const playingNow = !!propRef.current.isPlaying;
                const lagSec = playingNow ? Math.min(0.5, (now - askedAt) / 2000) * (propRef.current.playbackRate || 1) : 0;
                const samplePos = Math.min(p.duration, Math.max(0, p.position + lagSec));
                const offSec = before.pct * (before.duration || p.duration) - samplePos;
                if (log) {
                    console.log(mini
                        ? `[BAR] mini wake: engine says ${p.position.toFixed(2)}s, bar was ${offSec >= 0 ? '+' : ''}${offSec.toFixed(2)}s off`
                        : `[BAR] wake: engine says ${p.position.toFixed(2)}s, bar was ${offSec >= 0 ? '+' : ''}${offSec.toFixed(2)}s off`);
                }
                feed({ ...p, position: samplePos, at: now }, {
                    now, allowBack: !!allowBack, source: 'wakePoll', reason: 'wakeFix',
                    bypassHold: true, force: false,
                    readKey: `eng|${now}|${p.position.toFixed(3)}`,
                });
            }).catch(() => { });
        };
        let prevSt = AppState.currentState;
        const sub = AppState.addEventListener('change', (st) => {
            if (gone) return;
            const wakeStartedAt = Date.now();
            const was = prevSt; prevSt = st;
            if (st === 'background') {
                stopBg();
                timers.forEach(clearTimeout); timers = [];
                const now = Date.now();
                playhead.markBackground(now);
                bgTimer = setInterval(park, 1000);
                return;
            }
            if (st === 'inactive' && was !== 'background') return;
            stopBg();
            timers.forEach(clearTimeout); timers = [];
            const now = Date.now();
            playhead.wake(now);
            if (mini) console.log(`[BAR] mini wake: drew ${clamp01(valueRef.current).toFixed(3)} from=playhead`);
            const first = readEngine(st === 'active', true);
            timers = [150, 450, 1200].map(ms => setTimeout(() => readEngine(false, false), ms));
            if (st === 'active') Promise.resolve(first).then(() => logWake(mini ? 'mini bar wake' : 'BAR wake', wakeStartedAt));
        });
        return () => {
            gone = true;
            logTally();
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
        pctNow,
        stop,
        setStatic,
        place,
        start,
        check,
        feed,
        setHold,
        noteSeek,
        settleTo,
        reanchor,
        snapshot: playhead.snapshot,
        positionNow: playhead.positionNow,
        durationNow: playhead.durationNow,
    };
}
