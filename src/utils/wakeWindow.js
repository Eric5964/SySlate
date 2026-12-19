import { AppState } from 'react-native';

// When the app last became active (JS clock), shared by the update-27 wake
// diagnostics: [GESTURE] timestamps, the [PERF] wake window stall detector and
// the [WAKE] handler timings. Registered at module load so its listener runs
// before any component's AppState handler on the same 'active' event.
let lastActiveAt = Date.now();
let isActive = AppState.currentState !== 'background' && AppState.currentState !== 'inactive';

AppState.addEventListener('change', (st) => {
    if (st === 'active') {
        lastActiveAt = Date.now();
        isActive = true;
    } else {
        isActive = false;
    }
});

export const markAppActive = (at = Date.now()) => { lastActiveAt = at; isActive = true; };
export const msSinceActive = (now = Date.now()) => Math.max(0, now - lastActiveAt);
export const inWakeWindow = (windowMs = 3000, now = Date.now()) => isActive && now - lastActiveAt <= windowMs;

export const logWake = (name, startedAt) => {
    const now = Date.now();
    const since = msSinceActive(now);
    console.log(`[WAKE] ${name} took ${Math.max(0, now - startedAt)}ms (active ${since}ms ago)`);
};
