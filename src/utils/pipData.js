// The lyric lines as the Player lays them out, shared with Picture in Picture so both show the same thing.
// No imports: the tests load this file on its own.

// With a Blank Line Gap set, the lyrics start on a blank line (when the intro is at least a gap long) and end on one
// (after the last line), the same kind of empty row a long wordless stretch gets, so the first and last lines sit one row
// away from where the active line rests instead of right on it. The end one starts when the last line has had
// a full gap's worth of time (or at the file's own trailing empty timestamp, if it has one). Off = untouched.
export function withGapRows(base, gapSec) {
    if (!base || !base.length || !(gapSec > 0)) return base;
    const firstText = base.findIndex(l => l.text);
    if (firstText < 0) return base;
    let lastText = base.length - 1;
    while (lastText > firstText && !base[lastText].text) lastText--;
    const body = base.slice(firstText, lastText + 1);
    const trailing = base[lastText + 1];
    // The end row starts a full gap after the last line (a file's own trailing empty timestamp counts only if it is later).
    const endTime = Math.max(trailing ? trailing.time : 0, base[lastText].time + gapSec);
    // The last entry only exists so the end row counts as a gap row (a gap row needs an entry after it); it is
    // never reached, so the view stays on the end row until the song ends.
    // The start follows the same rule as any other gap: the stretch from 0 s to the first line must be at least the
    // gap long to get its own blank row (then the song opens on that row, first line one row below). A shorter
    // intro has no blank row.
    const startBlank = body[0].time >= gapSec ? [{ time: -1000, text: '' }] : [];
    return [
        ...startBlank,
        ...body,
        { time: endTime, text: '' },
        { time: 1e9, text: '' },
    ];
}

// What Picture in Picture is sent: the time, the words, and whether the entry takes a row of its own.
export function pipLines(data, gapSec) {
    if (!data) return [];
    return data.map((line, i) => ({
        t: line.time,
        x: line.text || '',
        r: !!line.text || (gapSec > 0 && !!data[i + 1] && data[i + 1].time - line.time >= gapSec),
    }));
}

// The songs worth handing over: the one before (it is still the one shown in the first half of a crossfade), the
// current one and the next two.
export function pipWindow(queue, index) {
    if (!Array.isArray(queue) || !Number.isInteger(index) || index < 0) return [];
    return queue.slice(Math.max(0, index - 1), index + 3).filter(t => t && t.id);
}
