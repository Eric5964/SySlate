// Small helpers so every sync step leaves a readable [SYNC] line in the debug log.
// Never logs secrets, pairing codes, lyrics text or file contents.
export function slog(msg) {
    try { console.log(`[SYNC] ${msg}`); } catch { }
}

const lastErrAt = {};
// Logs a swallowed error, at most once per second per place.
export function serr(where, e) {
    try {
        const now = Date.now();
        if (now - (lastErrAt[where] || 0) < 1000) return;
        lastErrAt[where] = now;
        const m = e && (e.message || e.code) ? (e.message || e.code) : String(e);
        console.log(`[SYNC] error where=${where} msg=${String(m).slice(0, 160)}`);
    } catch { }
}
