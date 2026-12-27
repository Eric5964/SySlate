// Motion of the launch splash stars. The four icon stars lie on one circle in the artwork; while the app loads the
// whole group turns round that circle like a loading sign, keeping the icon spacing at all times. Each turn slows
// right down and speeds up again in between. When loading is done they finish the turn back to the icon position
// and the cover fades.

export const TURN_MS = 1200;        // one turn
const SLOWDOWN = 0.85;              // 0 = steady speed, 1 = a full stop once a turn

// Share of the turn done at share `t` of its time. Speed is 1 - SLOWDOWN at the start and end, 1 + SLOWDOWN half way,
// and the same on both sides of the point where one turn hands over to the next.
export function easeTurn(t) {
    return t - (SLOWDOWN * Math.sin(2 * Math.PI * t)) / (2 * Math.PI);
}

export const SETTLE_MIN_MS = 450;
export const SETTLE_MAX_MS = 700;

// How long the last part of a turn takes, from `turns` (how far round the stars are) to the end of the turn.
export function settleMs(turns) {
    const left = 1 - (turns % 1);
    return Math.round(Math.min(SETTLE_MAX_MS, Math.max(SETTLE_MIN_MS, left * 1000)));
}

// The circle the four icon stars already sit on, in the 512 x 512 artwork. The group turns rigidly about its center
// (placed at the middle of the screen), so the distance between the stars never changes.
export const ORBIT = { x: 209.1, y: 259.9, radius: 169.3 };
