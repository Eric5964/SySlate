// Turns the raw debug buffer into short, readable lines for the Debug Log screen and for Share. The buffer itself is
// untouched (nothing is lost); this only rewrites how each line is shown:
//  - source prefixes are dropped ([JS:log] and [native] mean nothing to the reader), warnings and errors keep a mark
//  - the long [RAMP-DEBUG]/[SEEK-DEBUG] sentences are cut down to the numbers that matter
//  - identical lines in a row become one line with a count
//  - lines that are the same on every song (routine) can be hidden; they are counted so nothing disappears silently

// [pattern, replacement (string or function), routine?]. First match wins.
const RULES = [
    [/^\[RAMP-DEBUG\] handlePlaybackCompleted: STALE token \((\d+) != current (\d+)\).*$/, '[RAMP] stale completion dropped ($1≠$2)', true],
    [/^\[RAMP-DEBUG\] startCrossfade: cancelled any in-flight JS ramp.*$/, '[RAMP] JS ramp cancelled for crossfade', true],
    [/^\[RAMP-DEBUG\] reset\(\) called — clearing queue and currentIndex \(was (\S+), queue had (\d+) tracks?\)$/, '[RAMP] reset (index was $1, queue $2)'],
    [/^\[RAMP-DEBUG\] native: analysis took (\d+)ms, leadIn=(\S+) trailingCut=(\S+) \(nil analysis.*$/, '[TRIM] analysis $1ms leadIn=$2 cut=$3'],
    [/^\[TRIM\] edge ramps: in (\S+), out (\S+)$/, '[TRIM] ramps in=$1 out=$2'],
    [/^\[RAMP-DEBUG\] native: about to set activeNode\.volume=(\S+) \(volume param=(\S+) \* gainCorrection=(\S+)\), autoPlay=(\w+)$/, '[RAMP] node vol=$1 (= $2 × gain $3) autoPlay=$4'],
    [/^\[SEEK-DEBUG\] native seekTo called: seconds=(\S+) wasPlaying=(\w+) currentIndex=(\d+) isCrossfading=(\w+)$/, '[SEEK] native seek $1s (playing=$2, idx=$3, xfade=$4)'],
    [/^\[XFADE\] starting \((crossfadeToIndex from JS|lead-in timer)\): position=([\d.]+)s of [\d.]+s, duration=([\d.]+)s, to index (\d+)$/,
        (m, how, pos, dur, idx) => `[XFADE] start (${how.startsWith('lead') ? 'timer' : 'tap'}) at ${pos}s, ${dur}s → #${idx}`],
    [/^\[XFADE\] arm: outgoingTrailingCut=(\S+)$/, '[XFADE] arm: out cut=$1'],
    [/^\[POP\] crossfade arm: duration=(\S+) leadIn=(\S+) incomingVol=(\S+) outgoingVol=(\S+) mixerVol=(\S+)$/, '[XFADE] arm: $1, leadIn=$2, vol in/out=$3/$4, mixer=$5'],
    [/^\[XFADE\] lead-in armed: fires in ([\d.]+)s, length ([\d.]+)s \(audibleEnd=([\d.]+)s, trailingCut=([\d.]+)s\)$/, '[XFADE] next fade in $1s (len $2s, end $3s, cut $4s)'],
    [/^\[NP-WRITE\] title=(.*) cover=(\w+) playing=(\w+) crossfading=(\w+)$/,
        (m, title, cover, playing, xf) => `[NP] "${title}" ${playing === 'true' ? 'playing' : 'paused'}${xf === 'true' ? ' (xfade)' : ''}${cover === 'true' ? '' : ' no cover'}`],
    [/^\[NP\] telling iOS: (\w+) \(engine state=(\w+), held paused=(\w+)\)$/, '[NP] tell iOS: $1 (engine $2, held $3)'],
    [/^\[NP\] re-sent playing to iOS after (\S+)$/, '[NP] re-sent playing +$1', true],
    [/^\[NP\] reclaiming Now Playing \(other audio playing=(\w+), engine running=(\w+)(?:, route=(.*))?\)$/,
        (m, other, eng, route) => `[NP] reclaim (other audio ${other}, engine ${eng}${route ? `, out ${route}` : ''})`],
    [/^\[POP\] route change: reason=(\d+) state=(\w+) engineRunning=(\w+) mixerVol=(\S+)(?: route=(.*))?$/,
        (m, reason, state, eng, mix, route) => `[ROUTE] change (reason ${reason}, ${state}, engine ${eng}, mixer ${mix}${route ? `, out ${route}` : ''})`],
    [/^\[NP\] output changed while playing, claiming Now Playing for it$/, '[NP] output changed while playing, claiming'],
    [/^\[NP\] app became active while playing: .*$/, '[NP] foreground, already playing', true],
    [/^\[ART\] lock screen cover read straight from the song file for (.*)$/, '[ART] cover from file: $1', true],
    [/^\[ART\] native has no cover path yet for (.*)$/, '[ART] no cover path yet: $1', true],
    [/^\[SPATIAL\] check: engineRunning=true renders=(\d+) errors=0 .*$/, '[SPATIAL] ok ($1 renders)', true],
    [/^\[SPATIAL\] check: (.*)$/, '[SPATIAL] CHECK $1'],
    [/^\[SPATIAL\] effect added to the signal path \((.*)\)$/, '[SPATIAL] effect added ($1)'],
    [/^\[SESSION\] a song is starting: .*$/, '[SESSION] taking audio focus'],
    [/^\[VIZ\] no readings while playing, putting the tap in again \(try (\d+\/\d+)\)$/, '[VIZ] no readings, re-tapping ($1)'],
    [/^\[LYRICS\] active line (\d+) not measured yet.*$/, '[LYRICS] line $1 not measured yet', true],
    [/^\[BAR\] track changed: bar reset to 0, last poll said (\S+) of (\S+)$/, '[BAR] track change (last poll $1 / $2)'],
    [/^\[BAR\] seeded from the engine's last reading: (\S+) \(reading (\d+)ms old\)$/, '[BAR] seed $1 from engine ($2ms old)'],
    [/^\[BAR\] seeded from the restored session: (\S+)$/, '[BAR] seed $1 from restored session'],
    [/^\[BAR\] wake: engine says (\S+), bar was (\S+) off$/, '[BAR] wake: engine $1, bar off $2'],
    [/^\[APP\] launched, app state (\w+)$/, '[APP] launch ($1)'],
    [/^\[APP\] app state -> (\w+)$/, '[APP] $1'],
    [/^\[RAMP-DEBUG\] (t\+\d+ms): (.*)$/, '[RAMP] $1 $2'],
];

const SOURCE = /^\[(JS:(log|warn|error)|native)\] /;

// One raw buffer line -> { text, level (0 normal, 1 warn, 2 error), tag, routine }
export function compactLine(raw) {
    let s = String(raw ?? '');
    let level = 0;
    const m = s.match(SOURCE);
    if (m) {
        if (m[2] === 'warn') level = 1; else if (m[2] === 'error') level = 2;
        s = s.slice(m[0].length);
    }
    let routine = false;
    for (const [re, rep, rt] of RULES) {
        if (re.test(s)) { s = s.replace(re, rep); routine = !!rt; break; }
    }
    // Generic shortening for everything the rules above did not rewrite.
    s = s.replace(/^\[(RAMP|SEEK)-DEBUG\] (native: )?/, '[$1] ')
        .replace(/mixerVol=/g, 'mixer=').replace(/nodeVol=/g, 'node=').replace(/muteHeld=/g, 'mute=')
        .replace(/\s+/g, ' ').trim();
    const t = s.match(/^\[([A-Za-z0-9-]+)\]/);
    return { text: level === 2 ? `ERROR ${s}` : level === 1 ? `WARN ${s}` : s, level, tag: level ? 'ERR' : (t ? t[1] : 'OTHER'), routine };
}

// Whole buffer -> display entries: { id, t, text, level, tag, routine, n }. Identical neighbours are merged (n = how many).
// Every line keeps one id for its whole life (old saved lines did not store one: time plus text serves).
export function compactEntries(lines) {
    const out = [];
    for (const l of lines) {
        const c = compactLine(l.line);
        const last = out[out.length - 1];
        if (last && last.text === c.text) { last.n++; continue; }
        out.push({ id: l.id ?? `${l.t}-${l.line}`, t: l.t, ...c, n: 1 });
    }
    return out;
}

const p2 = (n, len = 2) => String(n).padStart(len, '0');
export const fmtClock = (t) => { const d = new Date(t); return `${p2(d.getHours())}:${p2(d.getMinutes())}:${p2(d.getSeconds())}.${p2(d.getMilliseconds(), 3)}`; };
export const entryText = (e) => `${fmtClock(e.t)} ${e.text}${e.n > 1 ? ` ×${e.n}` : ''}`;
