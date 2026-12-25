// Motion of the launch splash stars. They turn like a loading sign for as long as the app loads: each turn slows right
// down as the stars come to the way they sit on the app icon, and speeds up again in between. Loading being done does
// not change the motion; the cover just fades.

export const TURN_MS = 1200;        // one turn
const SLOWDOWN = 0.85;              // 0 = steady speed, 1 = a full stop at the icon's position

// Share of the turn done at share `t` of its time. Speed is 1 - SLOWDOWN at the start and end, 1 + SLOWDOWN half way,
// and the same on both sides of the point where one turn hands over to the next.
export function easeTurn(t) {
    return t - (SLOWDOWN * Math.sin(2 * Math.PI * t)) / (2 * Math.PI);
}
