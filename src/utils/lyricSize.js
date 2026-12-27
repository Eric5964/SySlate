// Lyric text size and the fixed-height row geometry that goes with it. The Player's placing maths is built on these
// numbers, so they are worked out together in one place. At the default size they are exactly what the app always used.
// No imports: the tests load this file on its own.

export const LYRIC_SIZES = [16, 20, 24, 28, 32];
export const DEFAULT_LYRIC_SIZE = 24;

export function normalizeLyricSize(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_LYRIC_SIZE;
    return LYRIC_SIZES.reduce((best, s) => (Math.abs(s - n) < Math.abs(best - n) ? s : best), DEFAULT_LYRIC_SIZE);
}

// `fontScale` is the phone's Text Size setting, held to the range the layout can take.
export function lyricMetrics(size, fontScale = 1) {
    const s = normalizeLyricSize(size);
    const scale = Math.min(1.3, Math.max(0.85, Number(fontScale) || 1));
    const lh = Math.round((34 * s) / DEFAULT_LYRIC_SIZE * scale);   // one line's row height
    const margin = 7;                                               // a row's vertical margin
    return {
        fs: Math.round(s * scale * 10) / 10,
        lh,
        half: lh / 2,                             // where an active line's middle rests
        margin,
        halfRow: (lh + 2 * margin) / 2,           // pre-roll rest: half a row below the lit spot
        arrowFs: Math.round((29 * s) / DEFAULT_LYRIC_SIZE * scale),
        arrowLh: Math.round((43 * s) / DEFAULT_LYRIC_SIZE * scale),
    };
}
