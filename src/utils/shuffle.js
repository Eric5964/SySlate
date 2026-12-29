export function shuffleArray(arr) {
  const a = [...arr];
  for (let i = a.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [a[i], a[j]] = [a[j], a[i]];
  }
  return a;
}

// Independent weighted pick per slot, WITH replacement. Unlike
// shuffleArray's Fisher-Yates shuffle (a cycle round plays most of the
// playlist once), this can repeat a song sooner or skip one entirely in a
// round, so Random, Smart and Dumb never "cycle" through the whole playlist.
// The same song is never picked twice in a row (when there is more than one
// song). With every weight equal this is True Random.
function weightedPicks(arr, weightOf) {
  const n = arr.length;
  if (n === 0) return [];
  const w = arr.map(weightOf);
  const total = w.reduce((a, b) => a + b, 0);
  const pick = (skip) => {
    let totalNow = total - (skip >= 0 ? w[skip] : 0);
    let r = Math.random() * totalNow;
    for (let i = 0; i < n; i++) {
      if (i === skip) continue;
      r -= w[i];
      if (r <= 0) return i;
    }
    return skip === n - 1 ? n - 2 : n - 1;
  };
  const out = [];
  let prev = -1;
  for (let i = 0; i < n; i++) {
    const idx = n === 1 ? 0 : pick(prev);
    out.push(arr[idx]);
    prev = idx;
  }
  return out;
}

export function trueRandomArray(arr) {
  return weightedPicks(arr, () => 1);
}

// Smart shuffle: random picks that gently favor songs you've played less.
// Each song's weight is 1 / (1 + plays)^0.4, so a song played 10 times is
// still about 40% as likely as a never-played one. `counts` is
// { [song.id]: playCount }; without it this is plain random.
export function smartShuffle(tracks, counts = {}) {
  return weightedPicks(tracks, t => 1 / Math.pow(1 + Math.max(0, counts[t.id] || 0), 0.4));
}

// "Dumb" shuffle: the mirror image. Songs you have played more get the
// bigger weight, (1 + plays)^0.4, so your most-played songs come up more.
export function dumbShuffle(tracks, counts = {}) {
  return weightedPicks(tracks, t => Math.pow(1 + Math.max(0, counts[t.id] || 0), 0.4));
}

// Weighted order WITHOUT replacement: the whole list once, heavier songs
// tending to come earlier (Efraimidis-Spirakis keys). buildQueue keeps the
// first part of this order for a cycle round.
function weightedOrder(arr, weightOf) {
  return arr
    .map(t => ({ t, k: Math.pow(Math.random(), 1 / Math.max(1e-6, weightOf(t))) }))
    .sort((a, b) => b.k - a.k)
    .map(x => x.t);
}

// "Shuffle" (cycle) plays only this share of the playlist in one round, so a
// new round leaves a different fourth of the songs out and the round still
// leans the usual way (Smart toward less played songs, Dumb toward more).
export const SHUFFLE_FRACTION = 0.75;

// Songs kept in one cycle ("Shuffle") round: ~three quarters, except a tiny
// playlist of 2 or 3 songs keeps all of them.
export function shuffleRoundLength(n) {
  return n <= 3 ? n : Math.max(1, Math.round(n * SHUFFLE_FRACTION));
}

// Smart/Dumb random order reassesses every quarter of the playlist (at least
// one song), measured by growth of loadedThrough.
export function reassessEvery(playlistLength) {
  return Math.max(1, Math.round(0.25 * Math.max(0, Number(playlistLength) || 0)));
}

// A shuffle mode is a weighting (normal / smart / dumb) and an order:
//   cycle  = most of the playlist once per round ("shuffle")
//   random = each pick is independent, repeats possible, no cycle
// The saved ids are the older ones so nothing stored breaks:
//   full_cycle  normal + cycle     true_random  normal + random
//   smart_cycle smart  + cycle     smart        smart  + random
//   dumb_cycle  dumb   + cycle     dumb         dumb   + random
export const MODE_PARTS = {
  full_cycle: { weight: 'normal', order: 'cycle' },
  true_random: { weight: 'normal', order: 'random' },
  smart_cycle: { weight: 'smart', order: 'cycle' },
  smart: { weight: 'smart', order: 'random' },
  dumb_cycle: { weight: 'dumb', order: 'cycle' },
  dumb: { weight: 'dumb', order: 'random' },
};
export const modeId = (weight, order) => Object.keys(MODE_PARTS).find(k => MODE_PARTS[k].weight === weight && MODE_PARTS[k].order === order) || 'full_cycle';
export const modeNeedsCounts = (mode) => (MODE_PARTS[mode]?.weight ?? 'normal') !== 'normal';

// Moves songs so the same song never plays twice in a row. `keyOf` says what counts as the
// same song (title + artist, so two files of one song count too), `prevKey` is the song that
// plays right before the first one (the last song of the round before, or the current song).
// A song that clashes is swapped with the nearest later one that fits; if nothing fits (a
// playlist of one song, or only copies of it) the order is left alone.
export function separateRepeats(list, keyOf, prevKey) {
  const out = [...list];
  const n = out.length;
  if (n < 2 && prevKey == null) return out;
  const keys = out.map(keyOf);
  const clash = (i) => i >= 0 && i < n && (i === 0 ? (prevKey != null && keys[0] === prevKey) : keys[i] === keys[i - 1]);
  for (let i = 0; i < n; i++) {
    if (!clash(i)) continue;
    for (let k = i + 1; k < n; k++) {
      if (keys[k] === keys[i]) continue;
      [out[i], out[k]] = [out[k], out[i]];
      [keys[i], keys[k]] = [keys[k], keys[i]];
      if (!clash(i) && !clash(i + 1) && !clash(k) && !clash(k + 1)) break;
      [out[i], out[k]] = [out[k], out[i]];
      [keys[i], keys[k]] = [keys[k], keys[i]];
    }
  }
  if (!out.some((_, i) => clash(i))) return out;
  // Swaps alone could not untangle it (several copies of one song close together). Rebuild
  // the order by always taking the next song of whichever song has the most copies left that
  // is not the one just played; a song with copies left but no other choice goes last.
  const groups = new Map();
  for (let i = 0; i < n; i++) {
    if (!groups.has(keys[i])) groups.set(keys[i], []);
    groups.get(keys[i]).push(out[i]);
  }
  const res = [];
  let prev = prevKey;
  for (let i = 0; i < n; i++) {
    let best = null;
    for (const [k, arr] of groups) {
      if (!arr.length || k === prev) continue;
      if (best === null || arr.length > groups.get(best).length || (arr.length === groups.get(best).length && Math.random() < 0.5)) best = k;
    }
    if (best === null) { for (const [k, arr] of groups) if (arr.length) { best = k; break; } }
    res.push(groups.get(best).shift());
    prev = best;
  }
  return res;
}

function weightOfMode(mode, counts = {}) {
  const m = MODE_PARTS[mode] || MODE_PARTS.full_cycle;
  const c = (t) => Math.max(0, counts[t.id] || 0);
  if (m.weight === 'smart') return (t) => 1 / Math.pow(1 + c(t), 0.4);
  if (m.weight === 'dumb') return (t) => Math.pow(1 + c(t), 0.4);
  return () => 1;
}

// opts.keyOf: what makes two songs "the same" (default: same id). opts.prevKey: key of the song
// that plays just before this list starts, so the first song cannot repeat it.
export function buildQueue(tracks, mode, counts = {}, opts = {}) {
  if (mode === 'off') return [...tracks];
  const m = MODE_PARTS[mode] || MODE_PARTS.full_cycle;
  const weightOf = weightOfMode(mode, counts);
  const built = m.order === 'random' ? weightedPicks(tracks, weightOf)
    : m.weight === 'normal' ? shuffleArray(tracks) : weightedOrder(tracks, weightOf);
  // Only the cycle ("Shuffle") order is shortened: keep the first ~three
  // quarters of it. For normal that is a uniform random subset; for smart and
  // dumb it is a weighted sample without replacement, so the same gentle
  // weighting decides both which songs are kept and how early they come. A
  // tiny playlist (2 or 3 songs) keeps all of them. The slice is inside
  // buildQueue, so every fresh round draws its own subset.
  const keep = shuffleRoundLength(built.length);
  const kept = m.order === 'cycle' ? built.slice(0, keep) : built;
  return separateRepeats(kept, opts.keyOf || (t => t.id), opts.prevKey);
}

// Decides whether Smart/Dumb reassessment is due. Pure: the caller keeps the
// returned randomBase. Only weighted modes reassess; Normal (and off) never do.
//   random: due once loadedThrough has grown by reassessEvery(playlist length)
//           since randomBase. Going backwards cannot grow loadedThrough, so it
//           never triggers. Rebuilds everything not loaded yet.
//   cycle:  due when the next load (`lookahead` songs) is about to take the
//           first song of a round (rounds: [{ start, end, songs }] in logical
//           queue positions). The whole round is rebuilt while the round before
//           it is still playing, so none of it has been loaded or seen yet.
// Returns { kind: 'random' | 'cycle' | null, randomBase,
//           targets: [{ unseenStart, unseenEnd, round }] }.
export function reassessPlan({
  mode,
  queueLength,
  loadedThrough,
  playlistLength,
  randomBase = 0,
  rounds = [],
  lookahead = 1,
}) {
  const m = MODE_PARTS[mode];
  const idle = { kind: null, randomBase, targets: [] };
  if (!m || m.weight === 'normal') return idle;
  if (m.order === 'random') {
    const step = reassessEvery(playlistLength);
    if (loadedThrough - randomBase < step) return idle;
    if (loadedThrough >= queueLength) return { ...idle, randomBase: loadedThrough };
    return {
      kind: 'random', randomBase: loadedThrough,
      targets: [{ unseenStart: loadedThrough, unseenEnd: queueLength, round: null }],
    };
  }
  // Tiny playlists can have more than one round starting inside one load.
  const targets = rounds
    .filter(r => r.start >= loadedThrough && r.start < loadedThrough + lookahead && r.start < queueLength)
    .map(r => ({ unseenStart: r.start, unseenEnd: Math.min(queueLength, r.end), round: r }));
  return targets.length ? { kind: 'cycle', randomBase, targets } : idle;
}

// Rebuilds ONLY [unseenStart, unseenEnd) of the logical queue from fresh
// counts; everything before unseenStart (loaded/native queue) and after
// unseenEnd is kept exactly as it is. Songs somebody added to the queue
// (`_appended`, see appendToQueue) keep their exact slot.
//   kind 'random': fresh weighted passes over the song list, same length.
//   kind 'cycle':  a fresh weighted sample over the round's playlist songs
//                  that are not already loaded for this round, so a Shuffle
//                  round still has no duplicate song.
// `keyOf` is the "same song" key (title + artist in the app), `idOf` matches
// source songs against the round's already loaded entries.
export function reassessQueue({
  kind,
  queue,
  unseenStart,
  unseenEnd,
  round = null,
  songs,
  mode,
  counts = {},
  keyOf = (t) => t.id,
  idOf = (t) => t.id,
  prevKey,
}) {
  const source = Array.isArray(songs) ? songs : [];
  if (!Array.isArray(queue) || !source.length) return [...(queue || [])];
  const start = Math.max(0, Math.min(queue.length, unseenStart));
  const end = Math.max(start, Math.min(queue.length, unseenEnd));
  if (end <= start) return [...queue];
  const m = MODE_PARTS[mode] || MODE_PARTS.full_cycle;
  const weightOf = weightOfMode(mode, counts);
  let need = 0;
  for (let i = start; i < end; i++) if (!queue[i]?._appended) need++;
  let replacement = [];
  if (kind === 'random' || m.order === 'random') {
    let prevSong = start > 0 ? queue[start - 1] : null;
    for (let guard = 0; replacement.length < need && guard < 1000; guard++) {
      const pass = buildQueue(source, mode, counts, {
        keyOf,
        prevKey: prevSong ? keyOf(prevSong) : prevKey,
      });
      if (!pass.length) break;
      replacement.push(...pass);
      prevSong = replacement[replacement.length - 1];
    }
    replacement = replacement.slice(0, need);
  } else {
    // Songs already loaded for this round (its loaded prefix) cannot be
    // picked again, and cannot be touched: the native queue holds them.
    const used = new Map();
    const beforeRound = round ? queue.slice(Math.max(0, round.start), start) : queue.slice(0, start);
    for (const t of beforeRound) {
      const k = idOf(t);
      used.set(k, (used.get(k) || 0) + 1);
    }
    const candidates = [];
    for (const s of source) {
      const k = idOf(s);
      const n = used.get(k) || 0;
      if (n > 0) used.set(k, n - 1);
      else candidates.push(s);
    }
    const picked = weightedOrder(candidates, weightOf).slice(0, Math.min(need, candidates.length));
    replacement = separateRepeats(picked, keyOf, start > 0 ? keyOf(queue[start - 1]) : prevKey);
  }
  const middle = [];
  let next = 0;
  for (let i = start; i < end; i++) {
    if (queue[i]?._appended) middle.push(queue[i]);
    else if (next < replacement.length) middle.push(replacement[next++]);
  }
  return [...queue.slice(0, start), ...middle, ...queue.slice(end)];
}
