// Motion of the launch splash stars. While the app loads they are spread round one shared circle and run round it like a
// loading sign: each turn slows right down and speeds up again in between. When loading is done they finish the turn and
// gather into the way they sit on the app icon, then the cover fades.

export const TURN_MS = 1200;        // one turn
const SLOWDOWN = 0.85;              // 0 = steady speed, 1 = a full stop once a turn

// Share of the turn done at share `t` of its time. Speed is 1 - SLOWDOWN at the start and end, 1 + SLOWDOWN half way,
// and the same on both sides of the point where one turn hands over to the next.
export function easeTurn(t) {
    return t - (SLOWDOWN * Math.sin(2 * Math.PI * t)) / (2 * Math.PI);
}

export const SETTLE_MIN_MS = 450;
export const SETTLE_MAX_MS = 700;

// How long the last part of a turn takes, from `turns` (how far round the stars are) to the icon's position.
export function settleMs(turns) {
    const left = 1 - (turns % 1);
    return Math.round(Math.min(SETTLE_MAX_MS, Math.max(SETTLE_MIN_MS, left * 1000)));
}

// Where each star (smallest first) sits on the loading circle, in degrees, clockwise from the right. Spaced so the gaps
// between their edges are about even; the biggest star leads and stays where it is on the icon.
export const RING_DEGREES = [140, -147, -63, 42.7];

// For a star centered at (cx, cy) in the icon's square: `x`, `y` move it onto the circle's radius along its own icon
// direction, and `turn` degrees about the middle then take it to its place on the circle.
export function ringPose(cx, cy, size, radius, ringDeg) {
    const dx = cx - size / 2;
    const dy = cy - size / 2;
    const scale = radius / Math.hypot(dx, dy) - 1;
    let turn = ringDeg - (Math.atan2(dy, dx) * 180) / Math.PI;
    turn = ((((turn + 180) % 360) + 360) % 360) - 180;
    return { x: dx * scale, y: dy * scale, turn };
}
