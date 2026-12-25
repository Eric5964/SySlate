// Small rules about playback positions, kept free of React so they can be tested.

// How far a position may step BACK without the lyrics following it. Readings right after Play or Pause disagree by up to
// about a second and a half, which moved the lit line back and forth when the song sat right between two lines.
export const LYRIC_BACK_TOLERANCE = 1.75;

// `held` is what this returned last time: { key, pos, seekAt }. A real jump (another song or set of lines, a seek, or a
// step back bigger than the tolerance) is taken as it is; a small step back is ignored.
export function steadyPosition(held, key, pos, seekAt = 0) {
    if (held && held.key === key && held.seekAt === seekAt && pos < held.pos && held.pos - pos < LYRIC_BACK_TOLERANCE) return held;
    return { key, pos, seekAt };
}

// A song that has just been started reports the same spot until sound really comes out (the file is still being read).
// A bar that runs on the clock during that time gets ahead and then snaps back.
export const START_WINDOW_SEC = 3;
const START_MOVE_SEC = 0.02;
export function isStillStarting(prev, key, position, at) {
    if (!(position < START_WINDOW_SEC)) return false;
    if (!prev || prev.key !== key) return true;
    return !(at > prev.at && position > prev.pos + START_MOVE_SEC);
}

// The bar waits on the spot while a new song's position has not moved yet. That includes a same-song restart (repeat
// one) or a stalled start, where the bar's old run still belongs to the same track key. A bar that was already seeded
// for this song may keep running once the engine's reading has moved past the position that run started from.
export function shouldHoldBarStart({ stillStarting, run, trackKey, wasPlaying, positionSec, duration, freshReading = true }) {
    if (!stillStarting) return false;
    if (!run || run.trackKey !== trackKey || wasPlaying === false) return true;
    // The same reading looked at again (the screen redrew) says nothing new: a running bar is left alone.
    if (!freshReading) return false;
    return !(positionSec > run.from * duration + START_MOVE_SEC);
}

// Whether a new song's lyrics may appear straight away at the top. The position has to be known (no length yet means
// nothing is known), and the song no further than its first two lines. -1 is the intro before the first line: that is
// the top too.
export function lyricsStartAtTop(duration, lineIndex) {
    return duration > 0 && lineIndex <= 1;
}

// The furthest a list can really scroll: content height less the list's own height (the on-screen height is only a
// stand-in until the list has been measured).
export function scrollEnd(contentH, listH, viewH) {
    return Math.max(0, contentH - (listH > 0 ? listH : viewH));
}
