// Motion of the launch splash stars. The four icon stars lie on one circle in the artwork; while the app loads the
// whole group turns round that circle like a loading sign, keeping the icon spacing at all times. Each turn slows
// right down and speeds up again in between. When loading is done they finish the turn back to the icon position
// and the cover fades.

export const TURN_MS = 1200;        // one turn
export const FADE_OUT_MS = 220;     // cover fade at the end
const SLOWDOWN = 0.85;              // 0 = steady speed, 1 = a full stop once a turn

// Share of the turn done at share `t` of its time. Speed is 1 - SLOWDOWN at the start and end, 1 + SLOWDOWN half way,
// and the same on both sides of the point where one turn hands over to the next.
export function easeTurn(t) {
    return t - (SLOWDOWN * Math.sin(2 * Math.PI * t)) / (2 * Math.PI);
}

// How long to wait before starting the fade so that it ends exactly on a full-turn boundary (the icon shape).
// `elapsedMs` is the time since the turning loop started. If the next boundary is too close to fit the whole
// fade, it waits for the one after it.
export function fadeDelayMs(elapsedMs, fadeMs = FADE_OUT_MS) {
    const elapsed = ((elapsedMs % TURN_MS) + TURN_MS) % TURN_MS;
    let delay = TURN_MS - elapsed - fadeMs;
    while (delay < 0) delay += TURN_MS;
    return delay;
}

// The circle the four icon stars already sit on, in the 512 x 512 artwork. The group turns rigidly about its center
// (placed at the middle of the screen), so the distance between the stars never changes.
export const ORBIT = { x: 209.1, y: 259.9, radius: 169.3 };
