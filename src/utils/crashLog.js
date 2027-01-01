// Crash paths that run outside React's render tree: startup failures and
// uncaught JS exceptions. Everything is appended to the same persisted Debug
// Log the UI already exposes, so a sideloaded build with no Xcode console still
// leaves a trail for the next launch / Share Log.
import { flushDebugLog, logDebug } from './debugLog';

let installed = false;

const describeError = (error) => {
    if (error && typeof error === 'object') {
        if (error.stack) return String(error.stack);
        if (error.message) return String(error.message);
    }
    return String(error);
};

// Records and immediately flushes one error. Never throws: this can be called
// from global error handlers or startup catch blocks where throwing would mask
// the original failure.
export function logCrash(context, error) {
    try {
        logDebug(`[CRASH] ${context}: ${describeError(error)}`);
        flushDebugLog();
    } catch { /* logging must never throw */ }
}

// Hooks React Native's global JS error handler. The previous handler is always
// called so development redboxes and production behavior stay unchanged.
export function installGlobalErrorLogger() {
    if (installed) return;
    installed = true;
    try {
        const errorUtils = global.ErrorUtils;
        if (!errorUtils || typeof errorUtils.setGlobalHandler !== 'function') return;
        const previous = typeof errorUtils.getGlobalHandler === 'function' ? errorUtils.getGlobalHandler() : null;
        errorUtils.setGlobalHandler((error, isFatal) => {
            logCrash(isFatal ? 'Fatal JS error' : 'Global JS error', error);
            if (typeof previous === 'function') previous(error, isFatal);
        });
    } catch { /* older/unusual runtimes may not expose ErrorUtils */ }
}
