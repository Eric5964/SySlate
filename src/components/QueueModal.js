import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import { View, Text, Image, FlatList, StyleSheet, Animated, Easing, PanResponder, Dimensions, unstable_batchedUpdates, LayoutAnimation } from 'react-native';
import DimPressable from './DimPressable';
import AudioEngine, { Event } from '../native/AudioEngine';
import { usePlayback } from '../context/PlaybackContext';
import { useTheme } from '../context/ThemeContext';
import SongVisualizer from './SongVisualizer';
import { squircle } from '../utils/squircle';
import { COVER_SHADOW } from '../utils/shadow';
import { pillPad, PILL_COVER, addedClearance } from '../utils/layout';
import SwipeableRow from './SwipeableRow';
import BottomSheet, { useSheetGuard, useSheetBottomPad } from './BottomSheet';
import { usePlayerFrame } from '../context/PlayerFrameContext';
import { useListArt } from '../hooks/useListArt';
import { listArtUri } from '../utils/embeddedArt';
import { usePreferences } from '../context/PreferencesContext';
import { useCorners } from '../utils/corners';
import { DRAG_HOLD_MS } from '../utils/holdTiming';
import { scrollEnd } from '../utils/playheadRules';
import ArtistText from './ArtistText';
import { getPlayCounts, playCountKey, playCountKeyN, subscribePlayCount } from '../utils/storage';
import { haptic } from '../utils/haptics';

// Fixed estimate of a row's rendered height (thumb + padding + margins) —
// used instead of measuring each row via onLayout, which would need an
// extra render pass before the animation could even start (and risks a
// one-frame flash at full size while waiting on that measurement). Queue
// rows are a consistent height regardless of content (thumb is fixed size,
// title/artist are single-line truncated), so a constant is close enough
// that the couple of px of slop is not visible.
const ROW_HEIGHT = 68;   // pill height (64) + 2 + 2 margin
// Rows built when the sheet opens (about a screenful and a half), then more
// shortly after the open animation, then more as the list is scrolled.
const INITIAL_ROWS = 16;
// Holding a row for DRAG_HOLD_MS picks it up (same value as playlists).
// Which list cell is being dragged, so its cell can be drawn above the rest,
// and where every cell sits (measured), so a drag can find the slot under the
// finger even after the list has scrolled.
let draggedListIndex = -1;
const cellLayouts = {};
// Layouts are also kept by the row's own key: when the queue changes under a
// held row (the song ends and everything moves up one), list indexes shift
// but a key still points at the same row.
const cellLayoutsByKey = {};
// Called whenever a cell is measured while a row is held, so the held row's
// position and slot are recomputed from the fresh layout.
let dragLayoutHook = null;
function Cell({ children, style, index, item, onLayout, ...props }) {
    const key = item ? item.key : null;
    useEffect(() => () => { if (key != null) delete cellLayoutsByKey[key]; }, [key]);
    return (
        <View
            {...props}
            onLayout={(e) => {
                cellLayouts[index] = e.nativeEvent.layout;
                if (key != null) cellLayoutsByKey[key] = e.nativeEvent.layout;
                if (onLayout) onLayout(e);
                if (draggedListIndex >= 0 && dragLayoutHook) dragLayoutHook();
            }}
            style={[style, { zIndex: index === draggedListIndex ? 50 : 0 }]}
        >
            {children}
        </View>
    );
}
// Every cell's position if a drag ended at `to`, with `endPri`/`topUN`
// deciding the section of the held row. The list's real order (and which
// section each row belongs to) is fixed by `moveInQueue`, so this mirrors it:
// remove the held row, insert it at `to`, then lay out the cells with the
// section headers that remain. Compared against the current cell positions
// this gives the exact offset for every row and header, including a section
// whose header disappears (the last Priority row leaving, or the last Up Next
// row becoming Priority).
function computeDragPositions(list, fromIndex, toIndex, endPri, topUN, hasNowPlaying, heldKey) {
    const held = list[fromIndex];
    if (!held) return null;
    const to = Math.max(0, Math.min(list.length - 1, toIndex));
    const target = list[to];
    if (!target) return null;
    const pc = list.filter(r => r.isPriority).length;
    let pcFinal = pc;
    if (held.isPriority) {
        if (topUN || !target.isPriority) pcFinal = pc - 1;
    } else if (endPri || target.isPriority) {
        pcFinal = pc + 1;
    }
    const finalRows = list.slice();
    finalRows.splice(fromIndex, 1);
    finalRows.splice(to, 0, held);
    const measured = (key, fallback) => {
        const l = cellLayoutsByKey[key];
        return l && typeof l.height === 'number' && l.height > 0 ? l.height : fallback;
    };
    const npH = measured('now-playing', 80);
    const pillPriH = measured('pill-priority', 41);
    const pillUnH = measured('pill-upnext', 41);
    const divH = measured('divider', 9);
    const layout = (rowList, priorityCount) => {
        const out = {};
        let y = 0;
        if (hasNowPlaying) {
            out['now-playing'] = { y, height: npH };
            y += npH;
        }
        if (priorityCount > 0) {
            out['pill-priority'] = { y, height: pillPriH };
            y += pillPriH;
            for (let i = 0; i < priorityCount; i++) {
                const r = rowList[i];
                if (!r) continue;
                const h = measured(r.stableKey, ROW_HEIGHT);
                out[r.stableKey] = { y, height: h };
                y += h;
            }
        }
        if (priorityCount > 0 && rowList.length > priorityCount) {
            out['divider'] = { y, height: divH };
            y += divH;
        }
        if (rowList.length > priorityCount) {
            out['pill-upnext'] = { y, height: pillUnH };
            y += pillUnH;
            for (let i = priorityCount; i < rowList.length; i++) {
                const r = rowList[i];
                if (!r) continue;
                const h = measured(r.stableKey, ROW_HEIGHT);
                out[r.stableKey] = { y, height: h };
                y += h;
            }
        }
        return out;
    };
    // Both layouts use the same height per key, so the difference between a
    // cell's final and current y cancels every row the held one did not cross
    // (and stays exact even for cells that scrolled out of the mounted window).
    const pos = layout(finalRows, pcFinal);
    const curPos = layout(list, pc);
    return { pos, curPos, pcFinal, finalRows, heldY: pos[heldKey] ? pos[heldKey].y : null };
}

const EDGE = 64;          // auto-scroll zone at the top and bottom of the list
const MAX_SCROLL_PX_S = 330;   // px per second at the very edge (eases in from 0 at the zone's inner border)
const DRAG_SLOP = 6;
// Rows built shortly after the open animation, then more as the list is scrolled.
const MORE_ROWS = 80;

// Grows a newly-added row in from nothing instead of it just abruptly
// appearing in the list (same idea as Spotify's queue-add animation) — both
// its height (so surrounding rows make room for it smoothly instead of
// space just appearing) and its own opacity/scale animate together.
// Existing rows render at full size immediately — only ones QueueModal
// marks as newly added (via `isNew`) animate.
// Rows are added and removed with LayoutAnimation (see refresh() and remove()): the system animates
// the new row in and the rows around it, on the UI thread, so it stays smooth when JS is busy. The
// old version animated heights from JS every frame, which got choppy, and swapped this wrapper for a
// different one when the "new" flag cleared, which rebuilt the row (the cover image flashed black).
// The wrapper is always the same view now, so nothing is rebuilt.
// While the list is scrolled down the system animation cannot be used for the rows around the new one (see
// refresh): the list holds the visible rows in place by itself and the two fight. There the new row itself
// grows from nothing to its full height (and fades in), one view doing it, so the space opens smoothly
// instead of just appearing. At the top the system animation does it, as before.
let GROW_BY_HEIGHT = false;
let LAST_ADD_AT = 0;   // when the sheet last got a newly added row (debug lines below only run around that moment)
// The row that was just added (and the Priority label / line that appear with it) grows in by its own scale, on the
// native driver. This used to be the system layout animation's "create" effect, but that one applies to EVERY view
// created in that commit, and the list creates a view for the row at the far end of its window whenever the rows
// shift by one, so the bottom row of the screen grew in as if it were the new one. Only a view that mounts with
// isNew set animates here; the value starts at 0, so there is no frame at full size first.
function useScaleIn(isNew) {
    const born = useRef(isNew && !GROW_BY_HEIGHT);
    const v = useRef(new Animated.Value(born.current ? 0 : 1)).current;
    const [on, setOn] = useState(born.current);
    useEffect(() => {
        if (!born.current) return;
        born.current = false;
        Animated.timing(v, { toValue: 1, duration: 240, easing: Easing.out(Easing.quad), useNativeDriver: true }).start(() => setOn(false));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    return on ? { transform: [{ scaleY: v }] } : null;
}
function GrowInRow({ children, isNew }) {
    const scaleStyle = useScaleIn(isNew);
    const g = useRef(new Animated.Value(1)).current;
    const [growing, setGrowing] = useState(false);
    useEffect(() => {
        if (!isNew || !GROW_BY_HEIGHT) return;
        setGrowing(true);
        g.setValue(0);
        Animated.timing(g, { toValue: 1, duration: 260, easing: Easing.out(Easing.cubic), useNativeDriver: false }).start(() => setGrowing(false));
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isNew]);
    return (
        <Animated.View style={scaleStyle || (growing ? { height: g.interpolate({ inputRange: [0, 1], outputRange: [0, ROW_HEIGHT] }), opacity: g, overflow: 'hidden' } : null)}>
            {children}
        </Animated.View>
    );
}

// Mirrors GrowInRow — shrinks a row's height AND content out before it's
// actually removed from the list, instead of it just vanishing the instant
// the data updates (which is what "the space doesn't close naturally" was
// describing — the content faded/scaled away already, but the space it sat
// in didn't shrink until the row was actually removed, so it just snapped
// shut at the end). The row stays in `rows` (and keeps its layout slot) for
// the duration of this animation and is only actually removed once it's
// finished.
const REMOVE_COLLAPSE_MS = 260;
const REMOVE_ANIM_MS = REMOVE_COLLAPSE_MS + 20;
function ShrinkOutRow({ removing, children }) {
    // The box closes with a system layout animation (configured in remove(), same render as the
    // `removing` flag), so the gap closing and the rows below gliding up run on the UI thread. Only the
    // fade is an Animated value, on the native driver too. The same two views are always rendered.
    const o = useRef(new Animated.Value(1)).current;
    useEffect(() => {
        if (!removing) return;
        Animated.timing(o, { toValue: 0, duration: REMOVE_COLLAPSE_MS * 0.8, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [removing]);
    return (
        <View style={removing ? { height: 0, overflow: 'hidden' } : null}>
            <Animated.View style={removing ? { height: ROW_HEIGHT, opacity: o } : null}>{children}</Animated.View>
        </View>
    );
}

// A "Priority" / "Up Next" label (or the line between them) that closes up
// smoothly when the last row under it is being removed: the box shrinks to
// nothing while its content shrinks and fades, in step with the row's own
// removal, instead of vanishing at the end.
function CollapseBlock({ collapsing, growing, children }) {
    const scaleStyle = useScaleIn(!!growing);
    const o = useRef(new Animated.Value(1)).current;
    useEffect(() => {
        if (!collapsing) return;
        Animated.timing(o, { toValue: 0, duration: REMOVE_COLLAPSE_MS * 0.8, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [collapsing]);
    return (
        <View style={collapsing ? { height: 0, overflow: 'hidden' } : null}>
            <Animated.View style={collapsing ? { opacity: o } : scaleStyle}>{children}</Animated.View>
        </View>
    );
}

// The "Priority" and "Up Next" pills get a fade-in (FadePill above) tied to
// the exact same isNew flag as their own first row — see FadePill's comment
// for why an independent timer was the actual bug in an earlier attempt at
// animating these. Removal is still a plain unrender, not a fade-out: doing
// that properly would mean tracking a lingering "ghost pill" the same way
// removingKeys does for rows (a pill whose rows just emptied out has no row
// of its own left to key its fade-out off of), which is a bigger, riskier
// change than this pass — the appearing half was the specific complaint.

// Always an animated value (never a plain 0), so a row's style never switches
// between animated and plain numbers while it is on the native driver.
const ZERO_SHIFT = new Animated.Value(0);

// Slides the Priority / Up Next labels and the line between them out of the
// way while a row is being moved, exactly like the rows do, so a held row never
// passes over (or under) them.
function ShiftBox({ shift, live, hidden, children }) {
    const a = useRef(new Animated.Value(0)).current;
    useEffect(() => {
        if (live) Animated.timing(a, { toValue: shift, duration: 150, easing: Easing.out(Easing.quad), useNativeDriver: true }).start();
        else a.setValue(0);
    }, [shift, live, a]);
    return <Animated.View style={{ opacity: hidden ? 0 : 1, transform: [{ translateY: live ? a : ZERO_SHIFT }] }}>{children}</Animated.View>;
}

// One queue row. Memoized: a refresh builds brand new row objects even when
// nothing changed, and art / play-count lookups land one at a time, so
// without this every visible row re-rendered on each of those.
const QueueRow = React.memo(function QueueRow({ row, isNew, added, removing, art, playCount, showSongCovers, showPlayCount, coverShape, artistSeparator, artistDisplayJoin, theme, base, actions, editing, dragging, shift, live, dragY }) {
    const { songPillShadow } = usePreferences();
    const corner = useCorners();
    const rowRadius = corner('row', 12);
    const { song, realIndex, isPriority, stableKey } = row;
    // Debug: rows (re)built right after an add are logged, to see which row the list throws away and rebuilds.
    useEffect(() => {
        const t = song.ourTitle ?? song.title;
        if (Date.now() - LAST_ADD_AT < 1500) console.log(`[QUEUE] row built: "${t}" at ${realIndex}`);
        return () => { if (Date.now() - LAST_ADD_AT < 1500) console.log(`[QUEUE] row dropped: "${t}"`); };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    // Rows between the dragged one and its target slide out of the way.
    const shiftAnim = useRef(new Animated.Value(0)).current;
    useEffect(() => {
        const to = shift;
        if (live) Animated.timing(shiftAnim, { toValue: to, duration: 150, easing: Easing.out(Easing.quad), useNativeDriver: true }).start();
        else shiftAnim.setValue(0);
    }, [shift, live, shiftAnim]);
    return (
        <GrowInRow isNew={isNew}>
            <ShrinkOutRow removing={removing}>
                <Animated.View style={[{ transform: [{ translateY: dragging ? dragY : (live ? shiftAnim : ZERO_SHIFT) }, { scale: dragging ? 1.03 : 1 }] }, dragging && s.dragged]}>
                <SwipeableRow
                    onSwipeLeft={editing ? undefined : () => actions.remove(realIndex, stableKey, song._qid)}
                    // Up Next row: promote it to Priority (a copy plays sooner).
                    // Priority row: add another copy of it to the end of Priority.
                    onSwipeRight={editing ? undefined : () => (isPriority ? actions.addCopy(song) : actions.promote(realIndex, song._qid))}
                    added={added}
                    onAdded={() => actions.added(stableKey)}
                    rightColor={theme.accent}
                    leftColor="#dc2626"
                    dimColor={base.border}
                    radius={rowRadius}
                >
                    <DimPressable haptics={false} disabledDim={dragging} style={[s.qRow, { backgroundColor: base.border, borderRadius: rowRadius }, pillPad(showSongCovers), songPillShadow && COVER_SHADOW]} onPress={() => actions.jump(realIndex)} onPressIn={(e) => actions.pressIn(stableKey, e && e.nativeEvent ? e.nativeEvent : null)} onPressOut={() => actions.pressOut()}>
                        {showSongCovers && (
                            <View style={[s.thumb, { backgroundColor: base.surface, borderRadius: squircle(PILL_COVER, coverShape) }]}>
                                {art
                                    ? <Image source={{ uri: art }} style={s.thumbImg} resizeMode="cover" />
                                    : null
                                }
                            </View>
                        )}
                        <View style={{ flex: 1, marginRight: addedClearance(showPlayCount ? playCount : 0) }}>
                            <Text style={[s.qTitle, { color: base.text }]} numberOfLines={1}>{song.ourTitle ?? song.title}</Text>
                            <ArtistText artist={song.ourArtist ?? song.artist} separators={artistSeparator} joinId={artistDisplayJoin} style={[s.qArtist, { color: base.textFaint }]} />
                        </View>
                        {showPlayCount && playCount > 0 && (
                            <Text style={[s.qPlayCount, { color: base.textFaint }]}>{playCount}×</Text>
                        )}
                    </DimPressable>
                </SwipeableRow>
                </Animated.View>
            </ShrinkOutRow>
        </GrowInRow>
    );
}, (prev, next) => {
    for (const k in next) {
        if (k === 'row') continue;
        if (prev[k] !== next[k]) return false;
    }
    const a = prev.row, b = next.row;
    return a.stableKey === b.stableKey && a.realIndex === b.realIndex && a.isPriority === b.isPriority
        && a.song.id === b.song.id && a.song.title === b.song.title && a.song.artist === b.song.artist
        && a.song.ourTitle === b.song.ourTitle && a.song.ourArtist === b.song.ourArtist;
});

export default function QueueModal({ visible, onClose }) {
    const { theme, base } = useTheme();
    const bottomPad = useSheetBottomPad();
    const playerFrame = usePlayerFrame();
    const { priorityQueue, jumpToQueueIndex, removeFromQueue, promoteToQueue, moveInQueue, currentTrack, addToQueue, libraryFor, queueFrozenRef, queueEpoch } = usePlayback();
    const { showSongCovers, showPlayCount, artistSeparator, coverShape, artistDisplayJoin, songPillShadow, vizMode } = usePreferences();
    const corner = useCorners();
    const rowRadius = corner('row', 12);
    const showViz = vizMode !== 'off';   // the visualizer on the Now Playing row, as on the song lists
    // allRows is the whole upcoming queue; only the first `visibleCount` are
    // ever turned into list items, cover lookups and row components. A queue
    // built from All Songs can be thousands long, and building all of it on
    // open (and again on every song change) was a large part of the choppy
    // opening and scrolling. More rows are added as the list is scrolled.
    const [allRows, setRows] = useState([]); // [{ realIndex, song, isPriority, stableKey }]
    const [visibleCount, setVisibleCount] = useState(INITIAL_ROWS);
    const rows = useMemo(
        () => (allRows.length > visibleCount ? allRows.slice(0, visibleCount) : allRows),
        [allRows, visibleCount]
    );
    const [newKeys, setNewKeys] = useState(() => new Set());
    const [removingKeys, setRemovingKeys] = useState(() => new Set());
    // "Added" badge flash, owned by the sheet instead of the row: a row's cell can be rebuilt when a row is inserted
    // above it, and the row's own local timer was lost with it (the badge dropped after a frame or two). Keyed by the
    // row's stableKey and held for the badge's hold; SwipeableRow fades it out when the key is dropped.
    const [addedKeys, setAddedKeys] = useState(() => new Set());
    const addedTimers = useRef(new Map());
    const markAdded = useCallback((key) => {
        if (!key) return;
        const old = addedTimers.current.get(key);
        if (old) clearTimeout(old);
        setAddedKeys(prev => { if (prev.has(key)) return prev; const n = new Set(prev); n.add(key); return n; });
        addedTimers.current.set(key, setTimeout(() => {
            addedTimers.current.delete(key);
            setAddedKeys(prev => { if (!prev.has(key)) return prev; const n = new Set(prev); n.delete(key); return n; });
        }, 500));
    }, []);
    useEffect(() => () => { for (const t of addedTimers.current.values()) clearTimeout(t); addedTimers.current.clear(); }, []);
    const [playCounts, setPlayCounts] = useState({});
    // Distinguishes "still working through the retry loop above" from
    // "genuinely nothing queued" — without this, both looked identical
    // (rows.length === 0) and the sheet showed "Nothing up next" during
    // that first loading window too, which read as the queue being empty
    // rather than just not loaded yet.
    const [hasLoadedOnce, setHasLoadedOnce] = useState(false);
    // Keeping the visible rows anchored when content is added above them is
    // only wanted once the list is scrolled down. At the very top it made the
    // list jump to the newly added row instead of staying at the top.
    const [anchorOn, setAnchorOn] = useState(false);
    // The list keeps what is on screen in place when rows change above it (maintainVisibleContentPosition
    // below). That is wrong at the moment a dragged row is dropped: the rows between the slot and the
    // place the row came from were only MOVED ON SCREEN (a transform; their real position did not
    // change) while the row was held. The list measures from the real positions, so when the order is
    // applied and the transforms are cleared it scrolled by the height of one row to "keep" a row that
    // had been shifted: the whole list snapped up by a row on release. It is switched off from the
    // moment a row is picked up until just after the drop has been applied.
    const [anchorBlocked, setAnchorBlocked] = useState(false);
    const anchorRef = useRef(false);
    const { guard: sheetGuard, contentDragging } = useSheetGuard();
    // A row that is picked up or being dragged belongs to the list, not to the sheet.
    sheetGuard.current.isBlocked = () => armedKey.current != null || dragging.current;

    // remove()/promote() already call refresh() explicitly, right after
    // their own native change, with the correct priorityOverride for that
    // exact moment. refresh() closing over `priorityQueue` (via the
    // dependency array below) meant its identity changed on every priority
    // update too — including the ones remove()/promote() themselves just
    // caused — which re-fired the "refresh on open" effect further down a
    // SECOND, uncoordinated time with no override, racing the deliberate
    // call. That race is what produced the empty-gap flash when removing
    // the last Priority row: one refresh reading the native queue before
    // the removal had landed, the other after, each briefly rendering a
    // different (both individually reasonable, but inconsistent) view.
    // Reading priorityQueue through a ref instead keeps refresh's identity
    // stable so only the explicit calls trigger it.
    const priorityQueueRef = useRef(priorityQueue);
    useEffect(() => { priorityQueueRef.current = priorityQueue; }, [priorityQueue]);
    // The song the app currently shows as playing (what the Now Playing row is built from). During a crossfade the native
    // index is already on the incoming song while this still says the outgoing one: the rows follow THIS, so the list
    // changes once, all at the same moment as the Now Playing row, not in two halves.
    const currentTrackRef = useRef(currentTrack);
    currentTrackRef.current = currentTrack;
    // The sheet skipped rebuilds while an Up Next jump was in flight (see refresh); rebuild right when the shown song switches.
    const shownQid = currentTrack?._qid ?? currentTrack?.id ?? null;
    const shownQidSeen = useRef(shownQid);
    // Passive triggers (the native track event, a queueEpoch bump, the shown
    // song changing) can all fire for the same song change within a few
    // hundred ms. They share one debounced request instead of each rebuilding
    // the whole sheet and logging its own "[QUEUE] sheet refresh" line.
    const isVisibleRef = useRef(visible);
    isVisibleRef.current = visible;
    const refreshTimer = useRef(null);

    const refresh = useCallback(async (priorityOverride, justAddedRealIndex, afterApply, smooth) => {
        // An explicit refresh (a remove/promote/jump) supersedes a queued
        // passive one, so the sheet does not rebuild twice for the same change.
        if (refreshTimer.current) { clearTimeout(refreshTimer.current); refreshTimer.current = null; }
        try {
            // An Up Next jump is in flight: the native queue is already reordered but the song has not switched, so a rebuild
            // now would show the Priority songs gone. The sheet rebuilds once the shown song changes (or after 5 s).
            if (queueFrozenRef?.current && Date.now() - queueFrozenRef.current < 5000) { console.log('[QUEUE] sheet refresh skipped: jump in flight'); return; }
            // Tapping a song to play resets TrackPlayer's queue entirely and
            // re-adds the new window right after — there's a brief real gap
            // between those two steps where the native queue is legitimately
            // empty and has no current track. If this runs during exactly
            // that gap (e.g. opening the queue sheet right after tapping a
            // song), it used to take that as "nothing's playing" and show a
            // permanently blank sheet, since nothing else ever re-triggers a
            // refresh on its own. Retrying briefly instead of taking the
            // first empty read as final rides out that gap — it's normally
            // gone well within a couple hundred ms.
            let queue, currentIndex;
            for (let attempt = 0; attempt < 5; attempt++) {
                // These were two sequential awaits (getQueue then
                // getCurrentTrack) — each a separate bridge round trip.
                // Running them together halves the round trips on every
                // attempt, which is most of what "queue takes a second to
                // load" was: the sheet showing genuinely blank while this
                // loop worked through its retries one slow step at a time.
                [queue, currentIndex] = await Promise.all([AudioEngine.getQueue(), AudioEngine.getCurrentTrack()]);
                if (currentIndex !== null && currentIndex !== undefined && queue.length > 0) break;
                if (attempt < 4) await new Promise(r => setTimeout(r, 120));
            }
            if (currentIndex === null || currentIndex === undefined) { console.log('[QUEUE] sheet refresh: no current track, showing empty'); setRows([]); return; }
            console.log(`[QUEUE] sheet refresh: native=${queue.length} songs, current=${currentIndex}, shown="${currentTrackRef.current?.title ?? '?'}"`);
            // Which slot is "current" for the list: the one the Now Playing row shows. Native moves its index at the START of a
            // crossfade (and the Priority bookkeeping follows a moment later), so asking native alone showed the incoming song
            // already gone from Priority while the Now Playing row still said the outgoing one, and the next song jumped into
            // Priority for a second before everything settled.
            let curIdx = currentIndex;
            const shown = currentTrackRef.current;
            if (shown?._qid && queue[currentIndex]?._qid !== shown._qid) {
                for (let back = 1; back <= 2; back++) {
                    if (queue[currentIndex - back]?._qid === shown._qid) { curIdx = currentIndex - back; break; }
                }
            }
            const activePriority = priorityOverride ?? priorityQueueRef.current;
            // How many of the slots after the current one are Priority. Normally all of the Priority list. But right when a
            // Priority song becomes the current one, the list can still hold it for a moment: then the song that is now
            // current is the first entry, and only the entries after it are still upcoming.
            // Rows count as Priority only while they really are the songs of the Priority list, in order. The list can be
            // briefly out of step with the queue (a change just landed, or an entry went stale); labelling by position alone
            // then turned the next Up Next song into a Priority one.
            const prefixLen = (k) => {
                let m = 0;
                while (k + m < activePriority.length && queue[curIdx + 1 + m]?.id === activePriority[k + m]) m++;
                return m;
            };
            let priorityCount = prefixLen(0);
            if (priorityCount === 0) {
                // The song that just became current can still be the first entry of the list: only what follows it is upcoming.
                for (let k = 1; k <= activePriority.length; k++) {
                    if (queue[curIdx]?.id === activePriority[k - 1]) { priorityCount = prefixLen(k); break; }
                }
            }
            const priorityEnd = curIdx + 1 + priorityCount;
            let justAddedKey = null;
            const upcoming = queue.slice(curIdx + 1).map((song, i) => {
                const realIndex = curIdx + 1 + i;
                // Every track gets a unique _qid stamped on the moment it's
                // added to the native queue (see stampQid in
                // PlaybackContext) — using that directly as the row key
                // instead of computing one from song id + occurrence means
                // a row's identity is tied to the actual queue slot it is,
                // permanently, regardless of what gets added or removed
                // elsewhere. Occurrence numbers (which copy of this song is
                // this) shifted whenever a duplicate got added/removed
                // earlier in the list, which was making an UNRELATED
                // existing row look like it had moved or been replaced.
                const stableKey = song._qid ?? `${song.id}#${realIndex}`;
                if (realIndex === justAddedRealIndex) justAddedKey = stableKey;
                return {
                    realIndex,
                    song,
                    // Purely positional — a slot is "priority" based on where
                    // it sits, not by matching song id against a list. That's
                    // what the insertAt math elsewhere already assumes, and
                    // it naturally handles multiple genuine copies of the
                    // same song (each a distinct slot) correctly, unlike
                    // id-matching which can only ever mark one of them.
                    isPriority: realIndex < priorityEnd,
                    stableKey,
                };
            });
            // One commit for the new rows AND whatever the caller wants cleared
            // with them (the end of a drag): otherwise the rows were already in
            // their new order while the old "make room" shifts were still on,
            // so everything jumped for a moment and then snapped back.
            // When the list is scrolled down it keeps the visible rows in place by itself (maintainVisibleContentPosition),
            // so the rows must NOT also be animated to their new places: the two fought and the whole list slid up and back.
            // A row added ABOVE what is on screen (a promoted song goes to the top while the list is scrolled down) cannot
            // be seen growing in, but its growing height was a JS-driven animation fighting the list's own hold on the
            // visible rows, frame by frame: the bottom rows wobbled and their covers flashed. Such a row just takes its place.
            const addedAbove = !!justAddedKey && !!anchorRef.current && ((justAddedRealIndex - (curIdx + 1)) + 2) * ROW_HEIGHT < scrollY.current;
            GROW_BY_HEIGHT = !!anchorRef.current && !addedAbove;
            if (justAddedKey) { LAST_ADD_AT = Date.now(); console.log(`[QUEUE] sheet add: row ${justAddedRealIndex - (curIdx + 1)} of ${upcoming.length}, anchored=${!!anchorRef.current}, above=${addedAbove}, scrollY=${Math.round(scrollY.current)}`); }
            // Only the rows' move is animated by the system here (the new row's own grow-in is GrowInRow's); no "create" effect.
            if (justAddedKey && !anchorRef.current) LayoutAnimation.configureNext({ duration: 240, update: { type: LayoutAnimation.Types.easeOut } });
            // The song just became the current one: the rows below it move up smoothly instead of jumping.
            else if (smooth && !anchorRef.current) LayoutAnimation.configureNext({ duration: 260, update: { type: LayoutAnimation.Types.easeOut }, delete: { type: LayoutAnimation.Types.easeOut, property: LayoutAnimation.Properties.opacity } });
            unstable_batchedUpdates(() => {
                setNewKeys(justAddedKey && !addedAbove ? new Set([justAddedKey]) : new Set());
                setRows(upcoming);
                if (afterApply) afterApply();
            });
        } catch { setRows([]); } finally { setHasLoadedOnce(true); }
    }, []);

    const scheduleRefresh = useCallback((...args) => {
        if (refreshTimer.current) clearTimeout(refreshTimer.current);
        refreshTimer.current = setTimeout(() => {
            refreshTimer.current = null;
            if (!isVisibleRef.current) return;
            refresh(...args);
        }, 220);
    }, [refresh]);
    useEffect(() => () => { if (refreshTimer.current) clearTimeout(refreshTimer.current); }, []);

    useEffect(() => {
        if (shownQidSeen.current === shownQid) return;
        shownQidSeen.current = shownQid;
        if (visible && !(queueFrozenRef?.current)) scheduleRefresh();
    }, [shownQid, visible, scheduleRefresh]);

    useEffect(() => {
        // Was deferred until the sheet's open animation settled, to stop
        // content-loading from competing with that animation. That traded
        // one complaint for a worse one — the sheet opening instantly but
        // sitting empty for a beat reads as "broken" in a way slow-but-
        // together doesn't. Loading immediately again; the retry-on-open
        // logic below still means a slow first read doesn't show as
        // permanently empty.
        // Deliberately only depends on `visible` now — see the note above
        // refresh's definition for why depending on refresh's identity
        // (which used to shift with every priorityQueue change) was wrong.
        if (!visible) return;
        setHasLoadedOnce(false);
        setVisibleCount(INITIAL_ROWS);
        refresh();
        // The rest of the first window is added once the open animation has
        // finished, so building it never competes with that animation.
        const t = setTimeout(() => setVisibleCount(c => Math.max(c, MORE_ROWS)), 450);
        return () => clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [visible]);

    // Keeps retrying on its own while the sheet is open and showing nothing,
    // instead of only trying once at open time. The retry-with-backoff at
    // open covers the ordinary "queue reset mid-flight" gap, but if
    // something is still wrong past that (or state legitimately hasn't
    // settled yet for some other reason), there was nothing to ever try
    // again — the sheet just sat there empty until closed and reopened.
    // Capped at 10 tries (~10s) so this doesn't poll forever in the one
    // case where "nothing" is actually correct (nothing has ever played
    // yet this session).
    useEffect(() => {
        if (!visible || rows.length > 0) return;
        let cancelled = false;
        let tries = 0;
        const id = setInterval(() => {
            if (cancelled) return;
            tries++;
            if (tries > 10) { clearInterval(id); return; }
            refresh();
        }, 1000);
        return () => { cancelled = true; clearInterval(id); };
    }, [visible, rows.length, refresh]);

    // A tap on a song builds the native queue in two steps: the first window right away, then the
    // rest of it a moment later. Opening the sheet in that gap showed only the first batch, and
    // nothing refreshed it once the rest landed. Every rebuild (and that second step) bumps
    // queueEpoch, so the sheet takes one more look then.
    useEffect(() => {
        if (!visible) return;
        scheduleRefresh();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [queueEpoch]);

    // The sheet previously only ever refreshed when it opened, or right
    // after a remove/promote/jump it triggered itself — nothing refreshed
    // it as playback naturally advanced from one song to the next while it
    // stayed open. Songs kept playing correctly (this doesn't touch
    // playback), the list just silently fell behind what was actually
    // playing until you closed and reopened the sheet.
    useEffect(() => {
        if (!visible) return;
        // Matches PlaybackService.js's own listener — this project targets
        // the PlaybackTrackChanged event (RNTP's older API, `{ nextTrack }`),
        // not the newer PlaybackActiveTrackChanged one, so staying
        // consistent with what's already proven to fire elsewhere in this
        // codebase rather than assuming the newer event is also available.
        // The debounce itself is the "second look" after a back skip: the
        // Priority songs are moved up natively just after the change, and the
        // queueEpoch bump that follows joins the same pending rebuild.
        const sub = AudioEngine.addEventListener(Event.PlaybackTrackChanged, () => scheduleRefresh());
        return () => { sub.remove(); };
    }, [visible, scheduleRefresh]);

    // The Now Playing row follows the app's current song, which changes a moment AFTER native's event (and during a
    // crossfade, well after it started). Rebuilding the rows when it does makes the Now Playing row and the list change
    // together, smoothly, instead of the list changing first and the row catching up.
    const shownKey = currentTrack ? (currentTrack._qid ?? currentTrack.id) : null;
    const lastShownKey = useRef(shownKey);
    useEffect(() => {
        if (lastShownKey.current === shownKey) return;
        lastShownKey.current = shownKey;
        if (visible) scheduleRefresh(undefined, undefined, undefined, true);
    }, [shownKey, visible, scheduleRefresh]);

    const priorityRows = rows.filter(r => r.isPriority);
    const upNextRows = rows.filter(r => !r.isPriority);

    // useListArt restarts its whole effect whenever the array reference it's
    // given changes — `rows.map(r => r.song)` built a brand new array on
    // every render, including renders caused by useListArt's OWN state
    // updates. That's a feedback loop: effect runs -> resolves cached art ->
    // updates state -> re-render -> new array -> effect runs again -> ...
    // with nothing to stop it while the sheet stayed open. It used to be
    // throttled enough (everything gated behind an interaction+300ms delay)
    // that this was only mildly wasteful; making cache hits apply instantly
    // removed that throttle and let it spin as fast as it could, which is
    // almost certainly what was starving the dismiss gesture of JS-thread
    // time.
    //
    // Memoizing on raw `rows` identity wasn't actually enough on its own
    // once the sheet started refreshing itself live (see the
    // PlaybackTrackChanged listener above, and the Now Playing swipe
    // handler below) — `rows` is a brand new array from every refresh()
    // call, EVEN when the actual songs and order in it haven't changed
    // (e.g. a refresh that only affects priority, or one that's just a
    // no-op re-sync), so memoizing on it still restarted the extraction
    // phase constantly, which is what "covers take forever / stay black"
    // actually was — genuinely slow real-file extractions kept getting
    // cancelled and restarted from scratch before they ever finished.
    // Comparing by an actual VALUE signature (the song ids in order) instead
    // of by array identity means a refresh that doesn't change what's
    // actually being shown keeps the same songsForArt reference, and
    // useListArt's effect only restarts when the visible song list
    // genuinely changed.
    const songsForArtRef = useRef({ sig: '', arr: [] });
    const songsForArtSig = rows.map(r => r.song.id).join('\u0001');
    if (songsForArtRef.current.sig !== songsForArtSig) {
        songsForArtRef.current = { sig: songsForArtSig, arr: rows.map(r => r.song) };
    }
    const songsForArt = songsForArtRef.current.arr;
    const artMap = useListArt(songsForArt, showSongCovers);

    useEffect(() => {
        // songsForArt only ever holds the UPCOMING rows (priority + up
        // next) — currentTrack was never included, so playCounts[current
        // Track.id] was always undefined and the Now Playing row's count
        // could never show, no matter the setting or the song's actual
        // count. Fetching currentTrack alongside it here fixes that; the
        // early-return also used to bail whenever songsForArt was empty
        // (a queue with nothing but the currently-playing song), which
        // would've skipped fetching currentTrack's count too even after
        // adding it to the list below.
        if (!showPlayCount || (!songsForArt.length && !currentTrack)) return;
        const toFetch = currentTrack ? [currentTrack, ...songsForArt] : songsForArt;
        // Counted by the library's copy of each song (see libraryFor), so two entries of one song show one count.
        const pairs = toFetch.map(sg => [sg, libraryFor ? (libraryFor(sg) || sg) : sg]);
        getPlayCounts(pairs.map(p => p[1])).then(c => {
            const out = {};
            pairs.forEach(([orig, lib]) => { out[orig.id] = c[lib.id]; });
            setPlayCounts(out);
        });
    }, [songsForArt, showPlayCount, currentTrack, libraryFor]);

    // ---- Moving rows (hold to pick up, drag, let go) ---------------------
    // Works like moving playlists: same hold times, the list scrolls by
    // itself when the finger nears the top or bottom edge, and the held row
    // follows the finger while the list scrolls under it.
    const [editMode, setEditMode] = useState(false);
    const [dragKey, setDragKey] = useState(null);     // the row being held
    const [dragTo, setDragTo] = useState(null);       // the slot it is over (index in `rows`)
    // A song held from Up Next that is over the gap between the last Priority row and the first Up Next
    // row (the divider and Up Next label sit there): its slot is index `dragTo` (the first Up Next row)
    // like a drop at the top of Up Next, but it is going into Priority, below the last Priority row. The
    // list alone cannot say which of the two a drop on that slot means, so this says it.
    const endPriRef = useRef(false);
    const [dragEndPri, setDragEndPri] = useState(false);
    // A song held from Priority over that same gap, or over the first Up Next row: dropped there it becomes
    // the FIRST Up Next song. The slot below the last Priority row is the same index as the top of Up Next,
    // so, like endPri, the list alone cannot tell "stay last in Priority" from "leave Priority at the top of
    // Up Next".
    const [dragTopUN, setDragTopUN] = useState(false);
    const topUNRef = useRef(false);
    useEffect(() => {
        if (dragKey != null) { setAnchorBlocked(true); return undefined; }
        const t = setTimeout(() => setAnchorBlocked(false), 450);
        return () => clearTimeout(t);
    }, [dragKey]);
    const editRef = useRef(false);
    const holdTimer = useRef(null);
    const armedKey = useRef(null);
    const suppressPress = useRef(false);
    const dragging = useRef(false);
    const startIdx = useRef(0);
    const toIdx = useRef(0);
    const dragY = useRef(new Animated.Value(0)).current;
    const rowsRef = useRef(rows);
    rowsRef.current = rows;
    // A play that is counted while the queue is open shows at once. Only the number
    // shown changes; the queue itself is not touched.
    useEffect(() => subscribePlayCount(({ key, n, counts, reset }) => setPlayCounts(prev => {
        if (reset) {   // every number in the queue goes to zero
            const z = {};
            rowsRef.current.forEach(r => { if (r.song) z[r.song.id] = 0; });
            if (currentTrack) z[currentTrack.id] = 0;
            return z;
        }
        let next = null;
        const consider = (song) => {
            const lib = song ? (libraryFor ? (libraryFor(song) || song) : song) : null;
            if (!song) return;
            let v = n;
            if (counts) {   // a reset or restore: everything at once
                const hit = [playCountKey(lib), playCountKeyN(lib)].find(k => counts[k] !== undefined);
                if (hit === undefined) return;
                v = counts[hit];
            } else if (!(playCountKey(lib) === key || playCountKeyN(lib) === key)) return;
            if (prev[song.id] !== v) { if (!next) next = { ...prev }; next[song.id] = v; }
        };
        rowsRef.current.forEach(r => consider(r.song));
        consider(currentTrack);
        return next || prev;
    })), [currentTrack, libraryFor]);
    const totalRowsRef = useRef(0);
    totalRowsRef.current = allRows.length;
    const visibleRef = useRef(0);
    visibleRef.current = visibleCount;
    const listRef = useRef(null);
    const boxRef = useRef(null);
    const scrollY = useRef(0);
    const viewH = useRef(0);
    const contentH = useRef(0);
    const listH = useRef(0);   // the list's own height (viewH is only the part of it on screen)
    const listTop = useRef(0);
    // Inside the rotated Player frame the sheet is drawn sideways, so every
    // screen coordinate the queue drag used to read directly (finger, list
    // rect) has to be turned back into the frame's logical Y. Outside the
    // rotated frame this is the identity.
    const playerFrameRef = useRef(playerFrame);
    playerFrameRef.current = playerFrame;
    const screenYToLogical = (px, py) => {
        const f = playerFrameRef.current;
        if (!f?.rotated) return py;
        return f.deg === '-90deg' ? px : f.height - px;
    };
    // Screen-axis translation -> logical vertical translation.
    const screenToLogicalDy = (dx, dy) => {
        const f = playerFrameRef.current;
        if (!f?.rotated) return dy;
        return f.deg === '-90deg' ? dx : -dx;
    };
    const frameLogicalHeight = () => {
        const f = playerFrameRef.current;
        return f?.rotated ? f.height : Dimensions.get('window').height;
    };
    // The list box in logical coordinates. measureInWindow reports the box's
    // screen rectangle, which for a quarter turn is the same rectangle with
    // width/height swapped: its logical top and height come from the screen
    // x/width, not y/height.
    const measureBox = useCallback(() => {
        if (!boxRef.current) return;
        boxRef.current.measureInWindow((x, y, w, h) => {
            const f = playerFrameRef.current;
            if (f?.rotated && w > 0) {
                listTop.current = f.deg === '-90deg' ? x : Math.max(0, f.height - (x + w));
                viewH.current = Math.max(1, w);
                return;
            }
            if (y > 0) listTop.current = y;
            if (h > 0) viewH.current = Math.min(h, Math.max(1, frameLogicalHeight() - (y > 0 ? y : listTop.current)));
        });
    }, []);
    const drag = useRef({ dy: 0, scroll0: 0, fingerY: -1 });
    const primaryTouch = useRef(null);   // the finger that picked the row up; any other finger is ignored
    // The identifier of the finger that held the row down (recorded on press
    // in, which is the only place a specific touch can be identified
    // reliably). Read at drag start so the drag can never pick up a second
    // finger that happens to be first in the event's touch array.
    const pressTouchId = useRef(null);
    // Where that finger was when it came down. The drag is measured from here: the first move that starts a drag can
    // already be well away (a quick flick), and measuring from there left the row that far off the finger for good.
    const pressPoint = useRef(null);
    // Throttle for the [QUEUE] autoscroll diagnostic line.
    const lastScrollLog = useRef(0);
    const scrollTimer = useRef(null);
    const rowListIdx = useRef([]);     // rows index -> index in the list data
    const finishRef = useRef(null);
    const refreshDragRef = useRef(null);
    const edgeSince = useRef(0);   // when the finger entered the edge zone (for the slight speed-up)

    const stopAutoScroll = () => { if (scrollTimer.current != null) cancelAnimationFrame(scrollTimer.current); scrollTimer.current = null; };

    const layoutOfRow = (i) => {
        const r = rowsRef.current[i];
        return (r && cellLayoutsByKey[r.stableKey]) || cellLayouts[rowListIdx.current[i]];
    };
    const refreshDrag = () => {
        const d = drag.current;
        if (!dragging.current || armedKey.current == null) return;
        // The held row is found by its key every time, never by a remembered
        // position: the queue can change under it (the song ends, everything
        // moves up one).
        const si = rowsRef.current.findIndex(r => r.stableKey === armedKey.current);
        if (si < 0) {
            // The held row is gone (it just became the playing song): put it down.
            stopAutoScroll();
            dragging.current = false; armedKey.current = null; editRef.current = false;
            draggedListIndex = -1;
            setDragKey(null); setDragTo(null); endPriRef.current = false; setDragEndPri(false); topUNRef.current = false; setDragTopUN(false); setEditMode(false);
            dragY.setValue(0);
            return;
        }
        if (si !== startIdx.current) { toIdx.current = Math.max(0, Math.min(rowsRef.current.length - 1, toIdx.current + si - startIdx.current)); startIdx.current = si; }
        const startL = layoutOfRow(si);
        if (!startL) return;
        if (typeof d.cell0 !== 'number') d.cell0 = startL.y;
        // How far the row is drawn from its own cell: the finger's travel, plus
        // how far the list has scrolled, plus how far the cell itself has moved
        // since the pick-up (rows removed or added above it).
        const ty = d.dy + (scrollY.current - d.scroll0) + (d.cell0 - startL.y);
        // The row is DRAWN inside the visible list: dragging to the very top or bottom edge (to scroll) used to push it
        // out past the list, where it was cut off and looked as if it had disappeared. Where it lands (the slot below)
        // still follows the finger, only the drawing is kept in view.
        let drawY = ty;
        const hRow = startL.height || ROW_HEIGHT;
        // Also kept between the first and the last row of the list itself: a list shorter than the sheet used to let the
        // held row float down into the empty space under the last song (and up above the first one), far from any slot.
        {
            const rl = rowsRef.current;
            const f0 = layoutOfRow(0), fL = layoutOfRow(rl.length - 1);
            if (f0 && fL) {
                const top = startL.y + drawY;
                const lo = f0.y;
                const hi = Math.max(lo, fL.y + fL.height - hRow);
                drawY += Math.max(lo, Math.min(hi, top)) - top;
            }
        }
        if (viewH.current > 0) {
            const vis = startL.y + drawY - scrollY.current;
            const clamped = Math.max(0, Math.min(Math.max(0, viewH.current - hRow - 24), vis));
            drawY += clamped - vis;
        }
        dragY.setValue(drawY);
        // Where the dragged row's own CENTRE is now, in list (content)
        // coordinates (not the finger: the grab point is preserved).
        const h = startL.height || ROW_HEIGHT;
        const pos = startL.y + ty + h / 2;
        const list = rowsRef.current;
        let best = toIdx.current;
        const first = layoutOfRow(0), last = layoutOfRow(list.length - 1);
        if (first && pos < first.y + first.height / 2) best = 0;
        else if (last && pos > last.y + last.height / 2) best = list.length - 1;
        else {
            for (let j = 0; j < list.length; j++) {
                const l = layoutOfRow(j);
                if (l && pos >= l.y && pos < l.y + l.height) { best = j; break; }
            }
        }
        // The space between the last Priority row and the first Up Next row is the
        // only gap inside the list (the divider and the Up Next label sit in it).
        // For a Priority row held there it is the top of Up Next; for an Up Next row
        // it is the end of Priority. Rows themselves map to their own index (the
        // held row takes that row's place), so the hit test never has to guess
        // inside a row which section a drop means.
        let endPri = false;
        let topUN = false;
        let gapLog = '';
        const heldRow = list[si];
        const pc = list.filter(r => r.isPriority).length;
        if (heldRow && pc > 0 && pc < list.length) {
            const lastP = layoutOfRow(pc - 1), firstU = layoutOfRow(pc);
            if (lastP && firstU) {
                const gapTop = lastP.y + lastP.height;
                const gapBottom = firstU.y;
                gapLog = Math.round(gapTop) + '..' + Math.round(gapBottom);
                if (pos >= gapTop && pos < gapBottom) {
                    if (heldRow.isPriority) { topUN = true; best = pc - 1; }
                    else { endPri = true; best = pc; }
                }
            }
        }
        if (best !== toIdx.current || endPri !== endPriRef.current || topUN !== topUNRef.current) {
            toIdx.current = best; endPriRef.current = endPri; topUNRef.current = topUN;
            setDragTo(best); setDragEndPri(endPri); setDragTopUN(topUN);
            const model = computeDragPositions(list, si, best, endPri, topUN, !!currentTrackRef.current, heldRow ? heldRow.stableKey : null);
            const targetRow = list[best];
            const section = heldRow ? (heldRow.isPriority ? 'Priority' : 'UpNext') : '?';
            const targetSection = endPri ? 'Priority-end' : topUN ? 'UpNext-top' : (targetRow ? (targetRow.isPriority ? 'Priority' : 'UpNext') : '?');
            const off = (key) => {
                if (!model || !key || !model.pos[key] || !model.curPos[key]) return '?';
                return Math.round(model.pos[key].y - model.curPos[key].y);
            };
            console.log('[QDRAG] from=' + si + ' to=' + best + ' ' + section + '->' + targetSection
                + ' dragY=' + Math.round(ty) + ' gapY=' + (model && model.heldY != null ? Math.round(model.heldY) : '?')
                + ' pos=' + Math.round(pos)
                + ' rowOff=src:' + off(heldRow && heldRow.stableKey) + ',tgt:' + off(targetRow && targetRow.stableKey)
                + ' pillOff=' + off('pill-priority') + ',' + off('pill-upnext') + ',' + off('divider')
                + (gapLog ? ' headerGap=' + gapLog : ''));
        }
    };
    refreshDragRef.current = refreshDrag;

    useEffect(() => {
        dragLayoutHook = () => { if (dragging.current && refreshDragRef.current) refreshDragRef.current(); };
        return () => { dragLayoutHook = null; };
    }, []);
    useEffect(() => { if (dragging.current && refreshDragRef.current) refreshDragRef.current(); }, [rows]);

    const exitEdit = useCallback(() => {
        clearTimeout(holdTimer.current);
        stopAutoScroll();
        armedKey.current = null;
        dragging.current = false;
        editRef.current = false;
        draggedListIndex = -1;
        setEditMode(false); setDragKey(null); setDragTo(null); endPriRef.current = false; setDragEndPri(false); topUNRef.current = false; setDragTopUN(false);
        dragY.setValue(0);
    }, [dragY]);
    useEffect(() => { if (!visible) exitEdit(); }, [visible, exitEdit]);

    const arm = useCallback((key) => {
        const idx = rowsRef.current.findIndex(r => r.stableKey === key);
        if (idx < 0) return;
        haptic.hold();
        armedKey.current = key;
        suppressPress.current = true;        // letting go after the hold must not play the song
        startIdx.current = idx; toIdx.current = idx;
        endPriRef.current = false; setDragEndPri(false); topUNRef.current = false; setDragTopUN(false);
        dragY.setValue(0);
        editRef.current = true;
        measureBox();
        // More rows are built while a row is held, so there is always list
        // below to scroll into (rows are only ever appended, so the held
        // row and the slots measured so far keep their places).
        setVisibleCount(c => (c < totalRowsRef.current ? Math.min(totalRowsRef.current, c + MORE_ROWS) : c));
        setEditMode(true);
        setDragKey(key);
        setDragTo(idx);
    }, [dragY]);

    const pressIn = useCallback((key, touch) => {
        clearTimeout(holdTimer.current);
        suppressPress.current = false;
        // The finger that starts the hold owns the drag from here on (see the
        // pan responder's move handler): recorded here because this is the one
        // place a specific touch can be identified, and because it is the hand
        // that is actually on the row. Any other finger is ignored.
        const touchId = touch ? touch.identifier : null;
        if (touchId !== undefined && touchId !== null) pressTouchId.current = touchId;
        pressPoint.current = touch && typeof touch.pageY === 'number' ? { x: touch.pageX, y: touch.pageY } : null;
        // Same timing as moving playlists.
        holdTimer.current = setTimeout(() => arm(key), DRAG_HOLD_MS);
    }, [arm]);
    const pressOut = useCallback(() => {
        clearTimeout(holdTimer.current);
        // Held and let go without dragging: the row is just put back down
        // (no separate "editing" state is left behind).
        if (armedKey.current && !dragging.current) {
            armedKey.current = null; editRef.current = false; draggedListIndex = -1;
            setDragKey(null); setDragTo(null); endPriRef.current = false; setDragEndPri(false); topUNRef.current = false; setDragTopUN(false); setEditMode(false);
        }
    }, []);

    const finishDrag = useCallback(async () => {
        stopAutoScroll();
        if (!dragging.current) return;
        dragging.current = false;
        haptic.tap();
        const list = rowsRef.current;
        const heldKey = armedKey.current;
        const heldIdx = list.findIndex(r => r.stableKey === heldKey);
        const from = heldIdx >= 0 ? heldIdx : startIdx.current, to = Math.min(toIdx.current, list.length - 1);
        const endPri = endPriRef.current;
        const topUN = topUNRef.current;
        armedKey.current = null;
        const fromL = layoutOfRow(from), toL = layoutOfRow(to);
        const dropModel = computeDragPositions(list, from, to, endPri, topUN, !!currentTrackRef.current, heldKey);
        // The model works from estimated heights for rows outside the mounted
        // window; line it up with the real layout using the target row (right
        // next to the held row's final slot) so the settle position is exact.
        let settleY = toL ? toL.y : fromL ? fromL.y : 0;
        if (dropModel && dropModel.heldY != null) {
            const anchorKey = list[to] ? list[to].stableKey : null;
            const anchorL = anchorKey ? cellLayoutsByKey[anchorKey] : null;
            const anchorC = anchorKey ? dropModel.curPos[anchorKey] : null;
            const off = anchorL && anchorC ? anchorL.y - anchorC.y : 0;
            settleY = dropModel.heldY + off;
            dropModel.heldY = settleY;
        }
        console.log('[QDRAG] drop from=' + from + ' to=' + to
            + ' ' + (list[from] && list[from].isPriority ? 'Priority' : 'UpNext')
            + '->' + (endPri ? 'Priority-end' : topUN ? 'UpNext-top' : (list[to] && list[to].isPriority ? 'Priority' : 'UpNext'))
            + ' settleY=' + Math.round(settleY));
        // Moving a row is not a mode: once it is dropped everything is back to
        // normal (swiping and tapping work again, no Done button). Run in the
        // same commit as the reordered rows (see refresh).
        const clear = () => {
            draggedListIndex = -1;
            editRef.current = false;
            setDragKey(null); setDragTo(null); endPriRef.current = false; setDragEndPri(false); topUNRef.current = false; setDragTopUN(false); setEditMode(false);
            dragY.setValue(0);
        };
        let glided = false;
        try {
            if ((from !== to || endPri || topUN) && list[from] && list[to] && fromL && toL) {
                // Settle the held row into its exact final slot (same layout the make-room
                // shifts above use), then do the real move so nothing jumps on release.
                // The last Priority song dropped into Up Next: the whole Priority block (label, slot, line) goes away.
                // The real move takes a moment (the native queue is rewritten first), and the block used to sit there
                // empty until it was done and then vanish in one frame. Now the new order is shown AT ONCE: the rows
                // close the gap with the system animation while the dropped row keeps the spot where the finger let go
                // (dragY) and glides to its real place at the same speed. The real move follows and replaces the rows
                // with identical ones.
                const pcNow = list.filter(r => r.isPriority).length;
                const closesPriority = !endPri && !anchorRef.current && !!list[from].isPriority && pcNow === 1
                    && (topUN || !list[to].isPriority);
                if (closesPriority) {
                    const held = list[from];
                    const optimistic = list.slice();
                    optimistic.splice(from, 1);
                    optimistic.splice(topUN ? from : to, 0, { ...held, isPriority: false });
                    let releasedDy = 0;
                    try { releasedDy = dragY.__getValue(); } catch { }
                    // Offset from the held row's new cell at the moment of release.
                    const keptDy = (fromL.y + releasedDy) - settleY;
                    LayoutAnimation.configureNext({
                        duration: 300,
                        update: { type: LayoutAnimation.Types.easeOut },
                        delete: { type: LayoutAnimation.Types.easeOut, property: LayoutAnimation.Properties.opacity },
                    });
                    unstable_batchedUpdates(() => {
                        setRows(optimistic);
                        setDragKey(null); setDragTo(null); setDragEndPri(false); setDragTopUN(false); setEditMode(false);
                        dragY.setValue(keptDy);
                    });
                    draggedListIndex = -1; editRef.current = false; endPriRef.current = false; topUNRef.current = false;
                    Animated.timing(dragY, { toValue: 0, duration: 300, easing: Easing.out(Easing.cubic), useNativeDriver: true }).start();
                    glided = true;
                    const next = await moveInQueue(held.realIndex, list[to].realIndex, endPri, topUN);
                    await refresh(next);
                } else {
                    Animated.timing(dragY, { toValue: settleY - fromL.y, duration: 120, easing: Easing.out(Easing.quad), useNativeDriver: true }).start();
                    const next = await moveInQueue(list[from].realIndex, list[to].realIndex, endPri, topUN);
                    await refresh(next, undefined, clear);
                }
            }
        } catch (e) { console.log('[QUEUE] move failed: ' + e); }
        if (!glided) clear();
    }, [dragY, moveInQueue, refresh]);
    finishRef.current = finishDrag;

    const dragPan = useRef(PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        // Only once a row has been picked up, and the finger has moved a little.
        onMoveShouldSetPanResponderCapture: (_e, g) => armedKey.current != null
            && Math.abs(screenToLogicalDy(g.dx || 0, g.dy || 0)) > DRAG_SLOP,
        onPanResponderTerminationRequest: () => false,
        onPanResponderGrant: (e, g) => {
            dragging.current = true;
            const idx = rowsRef.current.findIndex(r => r.stableKey === armedKey.current);
            if (idx >= 0) { startIdx.current = idx; toIdx.current = idx; }
            drag.current = { dy: 0, scroll0: scrollY.current, fingerY: screenYToLogical(e.nativeEvent.pageX, e.nativeEvent.pageY) };
            { const l0 = layoutOfRow(startIdx.current); if (l0) drag.current.cell0 = l0.y; }
            edgeSince.current = 0;
            // The sheet may still have been sliding in when it was measured
            // (open the queue and grab a row straight away): measure again now.
            measureBox();
            const touches0 = e.nativeEvent.touches || [];
            primaryTouch.current = pressTouchId.current != null
                ? pressTouchId.current
                : (touches0.length ? touches0[0].identifier : null);
            // Where THIS finger was at the start. g.y0 is the average of every finger on the glass, so a
            // second finger down at that moment used to shift the row away from the finger holding it.
            const mine0 = primaryTouch.current != null ? touches0.find(t => t.identifier === primaryTouch.current) : null;
            drag.current.startY = pressPoint.current
                ? screenYToLogical(pressPoint.current.x, pressPoint.current.y)
                : mine0
                    ? screenYToLogical(mine0.pageX, mine0.pageY)
                    : screenYToLogical(g?.x0 ?? 0, (g && typeof g.y0 === 'number') ? g.y0 : e.nativeEvent.pageY);
            drag.current.dy = drag.current.fingerY - drag.current.startY;
            console.log('[QUEUE] drag start: touch=' + primaryTouch.current + ' of ' + touches0.length
                + ' listTop=' + Math.round(listTop.current) + ' viewH=' + Math.round(viewH.current)
                + ' contentH=' + Math.round(contentH.current) + ' fingerY=' + Math.round(drag.current.fingerY));
            stopAutoScroll();
            let lastT = Date.now();
            // One step per screen frame (a 16 ms timer drifted against the display and stepped unevenly,
            // which showed as choppy scrolling).
            const stepScroll = () => {
                const now = Date.now();
                const dt = Math.min(100, now - lastT);   // ms since the last step
                lastT = now;
                if (!dragging.current) return;
                // Only the very edge of the list scrolls it, and gently:
                // speed grows with how far into the zone the finger is.
                const zone = Math.min(EDGE, viewH.current * 0.2);
                // The list's height was never reported on the phone (the log showed
                // viewH=0 all through a drag), so there was no scrolling. The sheet
                // is bottom-anchored with 34 px of padding under the list, so the
                // height can be worked out from where the list starts.
                if (!(viewH.current > 0) && listTop.current > 0) viewH.current = Math.max(0, frameLogicalHeight() - listTop.current - 34);
                if (!(listTop.current > 0) || !(viewH.current > 0)) {
                    // Not measured yet (or the measurement came back as 0): measure again
                    // instead of never scrolling, and say so once in the log.
                    measureBox();
                    if (now - lastScrollLog.current > 1500) { lastScrollLog.current = now; console.log('[QUEUE] autoscroll waiting: listTop=' + Math.round(listTop.current) + ' viewH=' + Math.round(viewH.current)); }
                    return;
                }
                const fy = drag.current.fingerY - listTop.current;
                let v = 0;
                // k is 0 at the inner border of the zone and 1 (never more) at the edge
                // or beyond it, so the speed can never exceed MAX_SCROLL_PX_S.
                if (fy < zone) { const k = Math.min(1, Math.max(0, (zone - fy) / zone)); v = -k * k * MAX_SCROLL_PX_S; }
                else if (fy > viewH.current - zone) { const k = Math.min(1, Math.max(0, (fy - (viewH.current - zone)) / zone)); v = k * k * MAX_SCROLL_PX_S; }
                if (!v) { edgeSince.current = 0; return; }
                // A speed-up the longer the finger stays at the edge: up to 2x after about 1.5 seconds.
                if (!edgeSince.current) edgeSince.current = now;
                { const held = Math.min(1, (now - edgeSince.current) / 1500); v *= 1 + held * (2 - held); }
                const step = (v * dt) / 1000;
                // The real end of the scroll uses the list's own height. With the on-screen height (smaller) the count
                // here ran on past the end: the held row was then drawn and dropped a few rows below the finger.
                const maxY = scrollEnd(contentH.current, listH.current, viewH.current);
                // [QUEUE] diagnostic: everything the touch-based auto-scroll
                // depends on, so a recording shows which part is wrong when it
                // doesn't move.
                if (now - lastScrollLog.current > 500) {
                    lastScrollLog.current = now;
                    console.log('[QUEUE] autoscroll v=' + Math.round(v) + ' fy=' + Math.round(fy)
                        + ' zone=' + Math.round(zone) + ' scrollY=' + Math.round(scrollY.current)
                        + '/' + Math.round(maxY) + ' rows=' + visibleRef.current + '/' + totalRowsRef.current);
                }
                if (step > 0 && scrollY.current > maxY - viewH.current * 1.5 && visibleRef.current < totalRowsRef.current) {
                    setVisibleCount(c => (c < totalRowsRef.current ? Math.min(totalRowsRef.current, c + MORE_ROWS) : c));
                }
                const ny = Math.max(0, Math.min(maxY, scrollY.current + step));
                if (ny === scrollY.current) return;
                scrollY.current = ny;
                if (listRef.current) listRef.current.scrollToOffset({ offset: ny, animated: false });
                refreshDrag();
            };
            const loop = () => {
                if (!dragging.current) { scrollTimer.current = null; return; }
                stepScroll();
                scrollTimer.current = requestAnimationFrame(loop);
            };
            scrollTimer.current = requestAnimationFrame(loop);
        },
        onPanResponderMove: (e, g) => {
            // Follow only the finger that picked the row up. g.dy and g.moveY
            // are the CENTROID of every finger on the glass, so falling back to
            // them (which this did whenever the identified finger wasn't found)
            // put the row straight back onto "the average of the two fingers".
            // If our finger isn't in this event the row is left where it is.
            const touches = e.nativeEvent.touches || [];
            const mine = primaryTouch.current != null ? touches.find(t => t.identifier === primaryTouch.current) : null;
            const use = mine || (touches.length === 1 ? touches[0] : null);
            if (use) {
                drag.current.fingerY = screenYToLogical(use.pageX, use.pageY);
                drag.current.dy = drag.current.fingerY - (typeof drag.current.startY === 'number' ? drag.current.startY : screenYToLogical(g.x0 || 0, g.y0 || 0));
            }
            refreshDrag();
        },
        onPanResponderRelease: () => { finishRef.current(); },
        onPanResponderTerminate: () => { finishRef.current(); },
    })).current;
    useEffect(() => () => { if (scrollTimer.current != null) cancelAnimationFrame(scrollTimer.current); }, []);

    const jump = async (realIndex) => {
        if (suppressPress.current || editRef.current) return;
        haptic.tap();
        await jumpToQueueIndex(realIndex); await refresh();
    };
    const remove = async (realIndex, stableKey, qid) => {
        // Let the shrink play out first, then do the real removal + refresh
        // — see ShrinkOutRow above for why.
        // One system layout animation closes the row (and its Priority label / divider when it was the
        // last one) and slides everything below up, in the same render as the flag.
        LayoutAnimation.configureNext({ duration: REMOVE_COLLAPSE_MS, update: { type: LayoutAnimation.Types.easeOut } });
        setRemovingKeys(prev => new Set(prev).add(stableKey));
        await new Promise(r => setTimeout(r, REMOVE_ANIM_MS));
        const next = await removeFromQueue(realIndex, qid);
        await refresh(next);
        setRemovingKeys(prev => { const n = new Set(prev); n.delete(stableKey); return n; });
    };
    const promote = async (realIndex, qid) => {
        const { priority, insertedAt } = await promoteToQueue(realIndex, qid);
        await refresh(priority, insertedAt);
    };
    // Swipe right on a Priority row: another copy goes to the end of Priority.
    const addCopy = async (song) => {
        const priority = await addToQueue(song);
        const cur = await AudioEngine.getCurrentTrack();
        await refresh(priority, cur !== null && cur !== undefined ? cur + priority.length : undefined);
    };

    // Real cause of "queue screen laggy/choppy, inconsistent animations"
    // found here: this whole sheet was a plain ScrollView + .map over every
    // row — Now Playing, every Priority row, every Up Next row — all
    // mounted at once regardless of what's actually scrolled into view.
    // Each one carries its own SwipeableRow (its own pan gesture handler)
    // plus two nested Animated views for the grow/shrink transitions. A
    // queue of any real size (a 25-track playlist, let alone a big "All
    // Songs" shuffle) meant dozens of simultaneously-mounted gesture
    // handlers and animated nodes competing for the same JS thread as the
    // scroll/dismiss gesture itself — exactly what "inconsistent
    // animations" feels like under load. Switching to FlatList windows
    // this down to roughly what's actually on screen (plus a small
    // overscan buffer) at any moment, same as the other lists in this app
    // (AllSongsScreen, PlaylistDetailScreen) already do.
    //
    // The Now Playing row, the Priority/Up Next pills, and the divider
    // between them weren't part of `rows` before — they were separate JSX
    // interleaved with the two `.map(renderRow)` calls. FlatList needs a
    // single flat `data` array to virtualize correctly, so they're folded
    // into one list here with a `type` tag per entry, and renderItem below
    // switches on it. Content and behavior are unchanged — same rows, same
    // pills, same divider, same conditions for when each appears.
    const listData = useMemo(() => {
        const items = [];
        if (currentTrack) items.push({ type: 'nowplaying', key: 'now-playing' });
        // The last row of a section is being removed: its label (and the line
        // between the sections) close up together with it.
        const priGone = priorityRows.length > 0 && priorityRows.every(r => removingKeys.has(r.stableKey));
        const upGone = upNextRows.length > 0 && upNextRows.every(r => removingKeys.has(r.stableKey));
        if (priorityRows.length > 0) {
            items.push({ type: 'pill', key: 'pill-priority', label: 'Priority', isNew: newKeys.has(priorityRows[0].stableKey), collapsing: priGone });
            for (const r of priorityRows) items.push({ type: 'row', key: r.stableKey, row: r });
        }
        if (priorityRows.length > 0 && upNextRows.length > 0) items.push({ type: 'divider', key: 'divider', collapsing: priGone || upGone, isNew: newKeys.has(priorityRows[0].stableKey) });
        if (upNextRows.length > 0) {
            items.push({ type: 'pill', key: 'pill-upnext', label: 'Up Next', isNew: newKeys.has(upNextRows[0].stableKey), collapsing: upGone });
            for (const r of upNextRows) items.push({ type: 'row', key: r.stableKey, row: r });
        }
        // An empty last cell. When a row is added above while the list is scrolled, the list does not move its render
        // window along (the first item, Now Playing, never changes, so it sees no shift), so the cell at the END of the
        // window falls out for a moment and is rebuilt: the last real row lost its cover for a frame or two. With this
        // spacers at the end, the cells that fall out and are rebuilt are the spacers, which nobody can see. There are five
        // because the window can lag by more than one item: the first Priority row also brings its label and the line
        // under it (three items), and with a single spacer that first add still rebuilt the bottom row (its swipe
        // spring and glow were cut short, so only the first swipe felt snappy).
        if (items.length) for (let t = 0; t < 5; t++) items.push({ type: 'tail', key: 'tail' + t });
        return items;
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [rows, currentTrack, newKeys, removingKeys]);
    draggedListIndex = dragKey == null ? -1 : listData.findIndex(it => it.key === dragKey);
    // The queue can change while a row is held (the song ends and every row
    // moves up one). The held row and its target slot are followed by key so
    // the make-room gaps never show one slot off.
    if (dragKey != null) {
        const si = rows.findIndex(r => r.stableKey === dragKey);
        if (si >= 0 && si !== startIdx.current) {
            toIdx.current = Math.max(0, Math.min(rows.length - 1, toIdx.current + si - startIdx.current));
            startIdx.current = si;
        }
    }
    const toEff = dragKey != null && dragTo != null ? toIdx.current : null;
    {
        const byKey = new Map();
        listData.forEach((it, i) => { if (it.type === 'row') byKey.set(it.key, i); });
        rowListIdx.current = rows.map(r => byKey.get(r.stableKey));
    }

    // Stable handlers so memoized rows are not re-rendered just because the
    // parent re-rendered (every closure above is new on each render).
    const actionsRef = useRef({});
    actionsRef.current = { remove, promote, addCopy, jump, pressIn, pressOut, added: markAdded };
    const rowActions = useRef({
        pressIn: (k, id) => actionsRef.current.pressIn(k, id),
        pressOut: () => actionsRef.current.pressOut(),
        remove: (i, k, q) => actionsRef.current.remove(i, k, q),
        promote: (i, q) => actionsRef.current.promote(i, q),
        addCopy: (song) => actionsRef.current.addCopy(song),
        jump: (i) => actionsRef.current.jump(i),
        added: (k) => actionsRef.current.added(k),
    }).current;

    // Where every cell sits if the row is dropped at the current target. Each
    // row/header slides by the difference from its measured position, so the
    // open gap is exactly the held row's final slot (even across sections and
    // when a section's label and line go away).
    const dragModel = (dragKey != null && toEff != null)
        ? computeDragPositions(rows, startIdx.current, toEff, dragEndPri, dragTopUN, !!currentTrack, dragKey)
        : null;
    const rowShift = (key) => {
        if (!dragModel || key === dragKey) return 0;
        const p = dragModel.pos[key], c = dragModel.curPos[key];
        return p && c ? p.y - c.y : 0;
    };
    const dragItemState = (key) => {
        if (!dragModel) return { shift: 0, hidden: false };
        const p = dragModel.pos[key];
        if (!p) return { shift: 0, hidden: true };
        const c = dragModel.curPos[key];
        return { shift: c ? p.y - c.y : 0, hidden: false };
    };

    const renderRow = (row) => (
        <QueueRow
            key={row.stableKey}
            row={row}
            isNew={newKeys.has(row.stableKey)}
            added={addedKeys.has(row.stableKey)}
            removing={removingKeys.has(row.stableKey)}
            art={artMap[row.song.id]}
            playCount={playCounts[row.song.id]}
            showSongCovers={showSongCovers}
            showPlayCount={showPlayCount}
            coverShape={coverShape}
            artistSeparator={artistSeparator}
            artistDisplayJoin={artistDisplayJoin}
            theme={theme}
            base={base}
            actions={rowActions}
            editing={editMode}
            dragging={dragKey === row.stableKey}
            live={toEff != null}
            shift={rowShift(row.stableKey)}
            dragY={dragY}
        />
    );

    // Dispatches by the `type` tag listData built above. Content for each
    // branch is exactly what used to sit inline in the ScrollView below —
    // moved here only because FlatList needs one renderItem, not four
    // separate JSX blocks.
    const dragLive = toEff != null;
    const renderItem = ({ item, index }) => {
        if (item.type === 'nowplaying') {
            return (
                <>
                    <View style={[s.groupPill, { backgroundColor: base.surface, borderRadius: corner('chip', 8) }]}><Text style={[s.groupLabel, { color: base.textDim }]}>Now Playing</Text></View>
                    <SwipeableRow onSwipeRight={() => {
                        // Adding the playing song puts a row right under it;
                        // from the top, the list stays at the top.
                        const atTop = scrollY.current < 8;
                        (async () => {
                            const priority = await addToQueue(currentTrack);
                            const cur = await AudioEngine.getCurrentTrack();
                            await refresh(priority, cur !== null && cur !== undefined ? cur + priority.length : undefined);
                            if (atTop) {
                                listRef.current?.scrollToOffset({ offset: 0, animated: false });
                                setTimeout(() => listRef.current?.scrollToOffset({ offset: 0, animated: false }), 80);
                            }
                        })();
                    }} rightColor={theme.accent} dimColor={base.border} radius={rowRadius}>
                        <View style={[s.qRow, { backgroundColor: base.border, borderRadius: rowRadius }, pillPad(showSongCovers), songPillShadow && COVER_SHADOW]}>
                            {showViz && vizMode === 'pill' ? <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, borderRadius: rowRadius, overflow: 'hidden' }}><SongVisualizer color={theme.accent} mode="pill" radius={rowRadius} /></View> : null}
                            {showSongCovers && (
                                <View style={[s.thumb, { backgroundColor: base.surface, borderRadius: squircle(PILL_COVER, coverShape) }]}>
                                    {currentTrack.artwork
                                        ? <Image source={{ uri: listArtUri(currentTrack.artwork) }} style={s.thumbImg} resizeMode="cover" />
                                        : null
                                    }
                                    {showViz && vizMode === 'cover' ? <SongVisualizer color={theme.accent} mode="cover" radius={squircle(PILL_COVER, coverShape)} /> : null}
                                </View>
                            )}
                            <View style={{ flex: 1, marginRight: addedClearance(showPlayCount ? playCounts[currentTrack.id] : 0) }}>
                                <Text style={[s.qTitle, { color: base.text }]} numberOfLines={1}>{currentTrack.ourTitle ?? currentTrack.title}</Text>
                                <ArtistText artist={currentTrack.ourArtist ?? currentTrack.artist} separators={artistSeparator} joinId={artistDisplayJoin} style={[s.qArtist, { color: base.textFaint }]} />
                            </View>
                            {showPlayCount && playCounts[currentTrack.id] > 0 && (
                                <Text style={[s.qPlayCount, { color: base.textFaint }]}>{playCounts[currentTrack.id]}×</Text>
                            )}
                        </View>
                    </SwipeableRow>
                </>
            );
        }
        if (item.type === 'tail') return <View style={{ height: 1 }} />;
        if (item.type === 'pill') {
            const st = dragItemState(item.key);
            return <ShiftBox shift={st.shift} hidden={st.hidden} live={dragLive}><CollapseBlock collapsing={!!item.collapsing} growing={!!item.isNew} estH={41}><View style={[s.groupPill, { backgroundColor: base.surface, borderRadius: corner('chip', 8) }]}><Text style={[s.groupLabel, { color: base.textDim }]}>{item.label}</Text></View></CollapseBlock></ShiftBox>;
        }
        if (item.type === 'divider') {
            const st = dragItemState(item.key);
            return <ShiftBox shift={st.shift} hidden={st.hidden} live={dragLive}><CollapseBlock collapsing={!!item.collapsing} growing={!!item.isNew} estH={9}><View style={[s.divider, { backgroundColor: base.border }]} /></CollapseBlock></ShiftBox>;
        }
        return renderRow(item.row);
    };

    return (
        <BottomSheet visible={visible} onClose={onClose} guard={sheetGuard} expandable selfPadded header={
            <View style={s.headerRow}>
                <Text style={[s.sheetTitle, { color: base.text }]}>Queue</Text>
            </View>
        }>
            {rows.length === 0 && hasLoadedOnce ? (
                <View style={{ flex: 1, justifyContent: 'center' }}>
                    <Text style={[s.empty, { color: base.textFaint }]}>Nothing up next</Text>
                </View>
            ) : rows.length === 0 ? (
                // Loaded-once hasn't landed yet (still inside refresh()'s
                // retry loop) — stay visually blank instead of claiming
                // "Nothing up next" for a state we don't actually know is
                // true yet. Sheet still opens instantly; this just stops it
                // from asserting something false for that first stretch.
                <View style={{ flex: 1 }} />
            ) : (
                <View ref={boxRef} style={{ flex: 1 }} onLayout={(e) => { listH.current = e.nativeEvent.layout.height; viewH.current = Math.min(e.nativeEvent.layout.height, Math.max(1, frameLogicalHeight() - (listTop.current > 0 ? listTop.current : 0))); measureBox(); }} {...dragPan.panHandlers}>
                <FlatList
                    ref={listRef}
                    scrollEventThrottle={16}
                    onScroll={(e) => {
                        const y = e.nativeEvent.contentOffset.y;
                        scrollY.current = y;
                        // The list's real height and content height, straight from the scroll view. Without them the
                        // auto-scroll counted on past the real end, and a held row was drawn that far below the finger.
                        if (e.nativeEvent.layoutMeasurement?.height > 0) listH.current = e.nativeEvent.layoutMeasurement.height;
                        if (e.nativeEvent.contentSize?.height > 0) contentH.current = e.nativeEvent.contentSize.height;
                        sheetGuard.current.atTop = y <= 2;
                        const on = y > 8;
                        if (on !== anchorRef.current) { anchorRef.current = on; setAnchorOn(on); }
                    }}
                    onContentSizeChange={(w, h) => { contentH.current = h; }}
                    data={listData}
                    scrollEnabled={dragKey == null && !contentDragging}
                    CellRendererComponent={Cell}
                    keyExtractor={item => item.key}
                    renderItem={renderItem}
                    showsVerticalScrollIndicator={false}
                    style={{ flex: 1 }}
                    contentContainerStyle={{ paddingBottom: bottomPad }}
                    // Same fix as before, FlatList supports the same prop —
                    // keeps whatever's currently on screen anchored in place
                    // when a promote/remove changes content above it,
                    // instead of the view visually jumping.
                    maintainVisibleContentPosition={anchorOn && !anchorBlocked ? { minIndexForVisible: 0 } : undefined}
                    // renderItem above is a fresh closure every render (it
                    // closes over artMap/playCounts/newKeys/removingKeys,
                    // all of which live outside `listData`) — extraData
                    // tells FlatList's cells to actually re-render when any
                    // of those change, since none of them are part of the
                    // `data` items themselves. Without this, art/play-count/
                    // grow-shrink updates could land in state but not
                    // actually repaint an already-mounted, off-window-edge
                    // row.
                    extraData={{ artMap, playCounts, newKeys, addedKeys, removingKeys, editMode, dragKey, dragTo, dragEndPri, dragTopUN }}
                    // Row height is a known constant (see ROW_HEIGHT above)
                    // for ordinary rows — pill/divider/now-playing rows are
                    // shorter, so this is deliberately just an estimate
                    // (getItemLayout would need per-type-accurate heights to
                    // be exact), enough to help FlatList size its initial
                    // window reasonably without a measurement pass.
                    initialNumToRender={10}
                    // While a row is held the list is scrolled fast: many more rows are kept built, and
                    // new ones are built right away, so rows are not being created as they scroll in.
                    maxToRenderPerBatch={dragKey != null ? 24 : 8}
                    updateCellsBatchingPeriod={dragKey != null ? 16 : 60}
                    windowSize={dragKey != null ? 21 : 7}
                    onEndReachedThreshold={1.5}
                    onEndReached={() => setVisibleCount(c => (c < allRows.length ? Math.min(allRows.length, c + MORE_ROWS) : c))}
                />
                </View>
            )}
        </BottomSheet>
    );
}

const s = StyleSheet.create({
    // Matches SettingsScreen's "New EQ Preset" sheet title font — that was
    // the reference Eric pointed at (bigger/brighter, not the small dim
    // uppercase "eyebrow" style this used before).
    sheetTitle: { color: '#e5e5e5', fontSize: 16, fontWeight: '700', marginBottom: 4 },
    headerRow: { width: '100%', flexDirection: 'row', alignItems: 'center', paddingHorizontal: 24 },
    dragged: { shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.42, shadowRadius: 3, elevation: 6 },
    groupPill: { marginHorizontal: 24, marginTop: 14, marginBottom: 6, alignSelf: 'flex-start', backgroundColor: '#1a1a1a', paddingHorizontal: 10, paddingVertical: 4, borderRadius: 8 },
    groupLabel: { color: '#999', fontSize: 11, fontWeight: '800', letterSpacing: 1, textTransform: 'uppercase' },
    divider: { height: 1, backgroundColor: '#1e1e1e', marginHorizontal: 24, marginTop: 8 },
    empty: { color: '#333', fontSize: 14, textAlign: 'center' },
    qRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 14, paddingHorizontal: 20, marginHorizontal: 14, marginVertical: 2, borderRadius: 12 },
    qTitle: { color: '#e5e5e5', fontSize: 15, fontWeight: '500' },
    qArtist: { color: '#555', fontSize: 12, marginTop: 3 },
    qPlayCount: { color: '#333', fontSize: 12, marginLeft: 8 },
    thumb: { width: 44, height: 44, marginRight: 12, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
    thumbImg: { width: '100%', height: '100%' },
    thumbNote: { fontSize: 18 },
});
