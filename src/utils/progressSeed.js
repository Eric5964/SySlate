// Where the restored song was when the app was last closed, known the moment a
// session is restored (long before the player has reported anything). The mini
// player reads it so its progress bar is drawn on its very first frame instead
// of popping in once the first position reading arrives.
let seed = null;
const fmtNum = (v) => (Number.isFinite(v) ? v.toFixed(2) : '0.00');
export const setProgressSeed = (s, why = '') => {
    const prev = seed;
    seed = s ? { ...s, at: Number.isFinite(s.at) ? s.at : Date.now() } : null;
    if (s) {
        console.log(`[BAR] seed set: ${s.id} pos=${fmtNum(s.position)} dur=${fmtNum(s.duration)}${why ? ' (' + why + ')' : ''}`);
    } else if (prev) {
        console.log(`[BAR] seed cleared: ${prev.id} (${why || 'unspecified'})`);
    }
};
export const getProgressSeed = () => seed;
