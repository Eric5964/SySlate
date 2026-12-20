// Tiny one-way signals between parts of the app during launch.
// The start screen (App.js) waits for the mini player's first paint so the mini player is already there
// when the screen fades instead of popping in a moment later.
let painted = false;
const subs = new Set();

export function markMiniPlayerPainted() {
    if (painted) return;
    painted = true;
    subs.forEach((fn) => { try { fn(); } catch { } });
    subs.clear();
}

export function onMiniPlayerPainted(fn) {
    if (painted) { fn(); return () => { }; }
    subs.add(fn);
    return () => { subs.delete(fn); };
}
