'use strict';
// Monotonic clock offset and playback snapshot interpolation.
// Uses device uptime seconds (ProcessInfo.systemUptime / DispatchTime), never
// wall-clock time, so clock jumps do not jitter lyrics or the scrubber.

function median(values) {
    if (!values.length) return 0;
    const sorted = values.slice().sort((a, b) => a - b);
    const mid = Math.floor(sorted.length / 2);
    return sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2;
}

/**
 * Four-sample NTP-style exchange.
 * sample = { t0: clientSend, t1: serverRecv, t2: serverSend, t3: clientRecv }
 * offset = ((t1 - t0) + (t2 - t3)) / 2  (hostUptime - clientUptime)
 */
function estimateClockOffset(samples) {
    const valid = (Array.isArray(samples) ? samples : []).filter((s) =>
        s && [s.t0, s.t1, s.t2, s.t3].every(Number.isFinite) && s.t3 >= s.t0);
    if (!valid.length) return { offsetSec: 0, rttSec: Infinity, samples: 0 };
    const offsets = [];
    const rtts = [];
    for (const s of valid) {
        offsets.push(((s.t1 - s.t0) + (s.t2 - s.t3)) / 2);
        rtts.push((s.t3 - s.t0) - (s.t2 - s.t1));
    }
    return { offsetSec: median(offsets), rttSec: Math.min(...rtts), samples: valid.length };
}

/** Converts this device's uptime into the Host's uptime using the estimated offset. */
function hostUptimeFromLocal(localUptimeSec, offsetSec) {
    return localUptimeSec + (Number.isFinite(offsetSec) ? offsetSec : 0);
}

/**
 * snapshot: { isPlaying, positionSeconds, anchorHostUptimeSec, playbackRate, durationSec? }
 * hostNowUptimeSec: estimated Host uptime at the moment being rendered.
 */
function interpolatePosition(snapshot, hostNowUptimeSec, durationSec) {
    if (!snapshot) return 0;
    let pos = Number(snapshot.positionSeconds) || 0;
    if (snapshot.isPlaying) {
        const rate = Number.isFinite(snapshot.playbackRate) && snapshot.playbackRate !== 0
            ? snapshot.playbackRate
            : 1;
        const anchor = Number(snapshot.anchorHostUptimeSec) || 0;
        const elapsed = (Number(hostNowUptimeSec) || 0) - anchor;
        if (elapsed > 0) pos += elapsed * rate;
    }
    const dur = Number.isFinite(durationSec) && durationSec > 0
        ? durationSec
        : (Number.isFinite(snapshot.durationSec) && snapshot.durationSec > 0 ? snapshot.durationSec : 0);
    if (dur > 0) return Math.min(dur, Math.max(0, pos));
    return Math.max(0, pos);
}

module.exports = {
    median,
    estimateClockOffset,
    hostUptimeFromLocal,
    interpolatePosition,
};
