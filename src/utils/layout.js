import { useState, useCallback } from 'react';
import { Dimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePreferences } from '../context/PreferencesContext';

// The strip at the left edge (15% of the screen width) that belongs to the back swipe on song rows: SwipeableRow's
// edgeExclude uses it so a swipe that starts there goes back instead of queuing the song. (The back swipe itself
// answers on the whole screen width, see App.js.)
export const EDGE_SWIPE_WIDTH = Math.round(Dimensions.get('window').width * 0.15);

// React Navigation's own back and dismiss gestures close when (distance + velocity * impact) passes half the screen.
// 0.5 (the Player's original value) lets a quick flick close from a short drag.
export const BACK_GESTURE_VELOCITY_IMPACT = 0.5;

// Pill-style rows everywhere (Playlists list layouts, All Songs, Playlist
// songs, Queue) share one height and one cover size, taken from the mini
// player (68 tall, 44 cover) and made a little shorter. The cover keeps the
// mini player's size and sits evenly spaced from the top, bottom and left.
export const PILL_H = 64;
export const PILL_COVER = 44;
export const PILL_COVER_PAD = (PILL_H - PILL_COVER) / 2;

// Top bars (Playlists, All Songs, Settings, and the same row on the Playlist
// and Player screens): the bar's solid part ends TOP_FADE above its old
// bottom edge, with a soft shadow under it. The
// bar's contents moved up by the same amount, so nothing below shifts.
export const TOP_FADE = 6;
// 56 = a notch phone's status area (47-59) plus a little. Phones with a home button (iPhone 6/7/8/SE: 667-736 tall) have
// only 20 there, so the same 56 left a 30pt gap above every header and pushed the Player's content down.
const _win = Dimensions.get('window');
export const HAS_NOTCH = Math.max(_win.width, _win.height) >= 812;
export const TOP_PAD = (HAS_NOTCH ? 56 : 29) - TOP_FADE;

// Padding for a song/playlist pill row. With a cover the cover sits the same
// distance from the left, top and bottom edges; without one the text gets
// the same pill height with ordinary side padding.
export const pillPad = (hasCover) => ({
    minHeight: PILL_H,
    paddingVertical: hasCover ? PILL_COVER_PAD : 12,
    paddingLeft: hasCover ? PILL_COVER_PAD : 16,
    paddingRight: 16,
});

// The "Added" badge shows near the right end of a swiped row. The title block used to reserve room for it
// (cutting long titles off early, on every row, all the time). It no longer does: titles use the whole row,
// and while "Added" shows, SwipeableRow dims the text under and near the badge instead (see its dimColor).
// Kept as a function so every row that calls it stays as it is.
export const addedClearance = () => 0;

// Transparent top bar: the header floats over the screen (so a list can scroll
// behind it) and the list starts lower by the header's own height, so at the
// top of the list everything sits exactly where it does with a colored bar.
// useMeasuredHeight gives that height (an estimate until the header has been
// laid out) and the onLayout to put on the header.
export const OVERLAY_HEADER = { position: 'absolute', top: 0, left: 0, right: 0 };
export function useMeasuredHeight(estimate) {
    const [h, setH] = useState(estimate);
    const onLayout = useCallback((e) => {
        const v = Math.round(e.nativeEvent.layout.height);
        if (v > 0) setH((p) => (Math.abs(p - v) > 0.5 ? v : p));
    }, []);
    return [h, onLayout];
}

// The space above a top bar. TOP_PAD is for a visible status bar. With the status bar hidden that space was kept as it was,
// as if the bar were still there. Hidden, only what the phone itself takes remains: on a notch phone the notch (about 12 pt
// less than the safe area, which also covers the status bar's own row), on a home-button phone nothing (the system already
// reports 0 there). `player` is the Player's own check: it counts as hidden for "Hide in Player" too.
export function useTopPad(player = false) {
    const { statusBar } = usePreferences();
    const insets = useSafeAreaInsets();
    const hidden = player ? statusBar !== 'show' : statusBar === 'all';
    if (!hidden) return TOP_PAD;
    return Math.max(6, (HAS_NOTCH ? insets.top - 12 : insets.top) + 3);
}
