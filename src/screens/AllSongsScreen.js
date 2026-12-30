import React, { useContext, useState, useMemo, useRef, useEffect, useCallback } from 'react';
import {
    View, Text, FlatList, Image,
    TextInput, StyleSheet, Keyboard, TouchableWithoutFeedback,
} from 'react-native';
import { useNavigation, useScrollToTop, useIsFocused } from '@react-navigation/native';
import { LibraryContext } from '../context/LibraryContext';
import { usePlayback } from '../context/PlaybackContext';
import { useTheme } from '../context/ThemeContext';
import { usePreferences } from '../context/PreferencesContext';
import { artistMatches } from '../utils/artists';
import ArtistText from '../components/ArtistText';
import SwipeableRow from '../components/SwipeableRow';
import DimPressable from '../components/DimPressable';
import SongVisualizer from '../components/SongVisualizer';
import EQModal from '../components/EQModal';
import QueueModal from '../components/QueueModal';
import { MenuBarsIcon } from '../components/Icons';
import { getPlaylistSort, setPlaylistSort, playCountKey, getCustomPresets, getEQOverrides, toStablePath } from '../utils/storage';
import { getPresetById } from '../utils/eq';
import { vizRowId } from '../utils/vizMatch';
import { useVizPending } from '../utils/vizPending';
import useLivePlayCounts from '../hooks/useLivePlayCounts';
import { useListArt, setVisibleArtIds } from '../hooks/useListArt';
import { squircle } from '../utils/squircle';
import { useCorners } from '../utils/corners';
import { COVER_SHADOW } from '../utils/shadow';
import { pillPad, PILL_COVER, TOP_PAD, TOP_FADE, addedClearance, OVERLAY_HEADER, useMeasuredHeight, useTopPad } from '../utils/layout';
import TopBarBack from '../components/TopBarFade';
import ScreenBackground from '../components/ScreenBackground';
import { titleKey, compareKeys, compareTrackNos } from '../utils/sortKey';
import { ALL_SONGS_KEY, registerSortedOrder } from '../utils/sortedOrder';
import { resolveSearchQueue, isSongByArtist } from '../utils/searchQueue';
import { TouchableOpacity } from '../components/Touchable';

// Reuses the exact same 4 sorts as the playlist screen, for the same reason
// they're offered there — this list is functionally "the All Songs
// playlist," so the same sorting makes sense here too.
const SORTS = [
    { id: 'alpha', label: 'A–Z' },
    { id: 'alpha_r', label: 'Z–A' },
    { id: 'plays', label: 'Most Played' },
    { id: 'plays_r', label: 'Least Played' },
    { id: 'track', label: 'Track 1–9' },
    { id: 'track_r', label: 'Track 9–1' },
];

const songKey = (item) => item.id;
// The saved sort, kept for the session so the list opens already in its order (no A-Z flash, then a re-sort).
const allSongsSortMemo = { v: null };

// Storage key for the persisted sort choice — reuses getPlaylistSort/
// setPlaylistSort (keyed by playlist path) rather than adding a parallel
// storage function. ALL_SONGS_KEY lives with the order helper so playback can
// derive this list's order even when this screen is not mounted.

export default function AllSongsScreen() {
    const { allSongs } = useContext(LibraryContext);
    const { playSongFromPlaylist, addToQueue, currentTrack, currentPlaylist, songEQMap, assignSongEQ, eqLayer } = usePlayback();
    const { theme, base } = useTheme();
    const corner = useCorners();
    const navigation = useNavigation();
    const [search, setSearch] = useState('');
    const [showEQ, setShowEQ] = useState(false);
    const [showQueue, setShowQueue] = useState(false);
    const [assign, setAssign] = useState(null);   // null, or { presetId, name, selected: { [songId]: true } }
    const [eqNameList, setEqNameList] = useState({ cp: [], ov: {} });
    useEffect(() => { Promise.all([getCustomPresets(), getEQOverrides()]).then(([cp, ov]) => setEqNameList({ cp, ov })); }, [assign, showEQ]);
    const [sortId, setSortId] = useState(() => allSongsSortMemo.v ?? null);
    const [showSort, setShowSort] = useState(false);
    const { showPlayCount, showSongCovers, artistSeparator, coverShape, artistDisplayJoin, topBarColor, ui, vizMode } = usePreferences();
    const topPad = useTopPad();
    const [hdrH, onHdrLayout] = useMeasuredHeight(topPad + 48 + TOP_FADE + 52);

    const listRef = useRef(null);
    // Search cleared (the x or by deleting the text): back to the top of the list.
    const prevSearchRef = useRef('');
    useEffect(() => {
        if (search === '' && prevSearchRef.current !== '') listRef.current?.scrollToOffset?.({ offset: 0, animated: false });
        prevSearchRef.current = search;
    }, [search]);
    useScrollToTop(listRef); // tapping the All Songs tab again while already on it scrolls to top

    // Tapping the All Songs tab again while already on it also clears the
    // search, same idea as tapping Playlists again backing out of a
    // playlist — "return to the top-level state of this tab."
    useEffect(() => {
        const sub = navigation.addListener('tabPress', () => {
            if (navigation.isFocused()) setSearch('');
        });
        return sub;
    }, [navigation]);

    // "Combine songs... with the same name & artist" — same song sitting in
    // multiple playlists showed up as multiple rows here. First occurrence
    // wins (order doesn't matter per Eric). Deduping HERE (not just visually)
    // means the queue built for playback also only ever has one entry per
    // song, so skip/shuffle naturally never lands on a duplicate — playlist
    // associations are dropped entirely, as confirmed not to matter.
    const dedupedSongs = useMemo(() => {
        const seen = new Set();
        const out = [];
        for (const s of allSongs) {
            const key = playCountKey(s);   // the same title + artist key play counts use, so "same song" means one thing everywhere
            if (seen.has(key)) continue;
            seen.add(key);
            out.push(s);
        }
        return out;
    }, [allSongs]);
    // Combined songs keep only their first copy, so the playing one is matched by song, not file.
    const vizPendingSong = useVizPending();
    const vizId = useMemo(
        () => (vizMode !== 'off') ? vizRowId(dedupedSongs, vizPendingSong || currentTrack) : null,
        [vizMode, dedupedSongs, currentTrack, vizPendingSong]
    );
    // Counts shown on rows go up the moment a play is counted; the ORDER only follows
    // the snapshot, which is read again when the app opens, the sort is changed, the
    // songs change, or a different queue is played.
    const { sortCounts: playCounts, live: liveCounts, refreshSort, countFor } = useLivePlayCounts(dedupedSongs);
    // Name of each song's own EQ, shown small in the row. A song counts as one song across all its copies (same title + artist).
    const songEQNames = useMemo(() => {
        const out = {};
        if (!eqLayer) return out;
        const byKey = {};
        for (const sg of allSongs) {
            const id = songEQMap[toStablePath(sg.id)];
            if (id && !byKey[playCountKey(sg)]) byKey[playCountKey(sg)] = id;
        }
        for (const sg of dedupedSongs) {
            const id = byKey[playCountKey(sg)];
            if (id) out[sg.id] = getPresetById(id, eqNameList.cp, eqNameList.ov).name;
        }
        return out;
    }, [eqLayer, songEQMap, allSongs, dedupedSongs, eqNameList]);
    const toggleAssign = useCallback((song) => {
        setAssign(a => {
            if (!a) return a;
            const selected = { ...a.selected };
            if (selected[song.id]) delete selected[song.id]; else selected[song.id] = true;
            return { ...a, selected };
        });
    }, []);
    // Gives the EQ to every copy of each picked song, so it follows the song whichever playlist it is played from.
    const applyAssign = async (presetId) => {
        const keys = new Set(dedupedSongs.filter(x => assign?.selected[x.id]).map(playCountKey));
        await assignSongEQ(allSongs.filter(x => keys.has(playCountKey(x))), presetId);
        setAssign(null);
    };
    const assignCount = assign ? Object.keys(assign.selected).length : 0;
    const vizExtra = useMemo(() => ({ liveCounts, vizId, assign }), [liveCounts, vizId, assign]);
    // Same rule as a playlist: starting a song does not re-sort the list under you, and opening it again
    // keeps its order unless another playlist was played in between.
    const playingSrcA = currentPlaylist?.path ?? currentPlaylist?.name ?? null;
    const playingSrcARef = useRef(playingSrcA);
    playingSrcARef.current = playingSrcA;
    // While this tab is on screen the order is never re-read (hold); a rebuilt list is sorted while it is away.
    const isFocused = useIsFocused();
    const isFocusedRef = useRef(isFocused);
    isFocusedRef.current = isFocused;
    useEffect(() => { refreshSort({ cacheKey: ALL_SONGS_KEY, source: playingSrcARef.current, hold: isFocusedRef.current }); }, [dedupedSongs, refreshSort]);

    useEffect(() => { getPlaylistSort(ALL_SONGS_KEY).then(id => { allSongsSortMemo.v = id; setSortId(id); }).catch(() => setSortId(prev => prev ?? 'alpha')); }, []);
    // Precomputed once per song instead of inside the sort comparator —
    // .sort() calls its comparator O(n log n) times, and recomputing
    // .toLowerCase() on the same strings that many times over adds up on a
    // real library. Also switched from .localeCompare() to plain string
    // comparison (< / >): localeCompare does real locale-aware Unicode work
    // under the hood and is well known to be substantially slower than a
    // plain comparison in JS engines (including Hermes, which RN normally
    // uses) — for a couple thousand songs, that difference across tens of
    // thousands of comparisons is exactly what "sorting is slow" was.
    const titleKeyMap = useMemo(() => {
        const m = new Map();
        for (const s of dedupedSongs) m.set(s.id, titleKey(s.title || ''));
        return m;
    }, [dedupedSongs]);

    const sorted = useMemo(() => {
        if (sortId === null) return [];   // the saved sort is still being read (first open this session)
        let songs = [...dedupedSongs];
        switch (sortId) {
            case 'alpha': songs.sort((a, b) => compareKeys(titleKeyMap.get(a.id), titleKeyMap.get(b.id))); break;
            case 'alpha_r': songs.sort((a, b) => compareKeys(titleKeyMap.get(b.id), titleKeyMap.get(a.id))); break;
            case 'plays': songs.sort((a, b) => ((playCounts[b.id] ?? 0) - (playCounts[a.id] ?? 0)) || compareKeys(titleKeyMap.get(a.id), titleKeyMap.get(b.id))); break;
            case 'plays_r': songs.sort((a, b) => ((playCounts[a.id] ?? 0) - (playCounts[b.id] ?? 0)) || compareKeys(titleKeyMap.get(a.id), titleKeyMap.get(b.id))); break;
            case 'track': songs.sort((a, b) => compareTrackNos(a, b, false) || compareKeys(titleKeyMap.get(a.id), titleKeyMap.get(b.id))); break;
            case 'track_r': songs.sort((a, b) => compareTrackNos(a, b, true) || compareKeys(titleKeyMap.get(a.id), titleKeyMap.get(b.id))); break;
        }
        return songs;
    }, [dedupedSongs, sortId, playCounts, titleKeyMap]);

    useEffect(() => { registerSortedOrder(ALL_SONGS_KEY, sorted); }, [sorted]);

    const filtered = useMemo(() => {
        if (!search.trim()) return sorted;
        const q = search.toLowerCase();
        return sorted.filter(s =>
            (s.title || '').toLowerCase().includes(q) || artistMatches(s.artist, artistSeparator, q)
        );
    }, [sorted, search, artistSeparator]);

    const artMap = useListArt(filtered, showSongCovers);
    const onViewable = useRef(({ viewableItems }) => setVisibleArtIds(viewableItems.map(v => v.item?.id).filter(Boolean))).current;
    const viewCfg = useRef({ itemVisiblePercentThreshold: 10 }).current;

    const searching = !!search.trim();
    const play = async (song) => {
        const all = { name: 'All Songs', path: ALL_SONGS_KEY, songs: sorted };
        const artistSearch = searching
            ? resolveSearchQueue({ playlist: all, listSongs: sorted, query: search, results: filtered, separators: artistSeparator })
            : null;
        const useArtistQueue = artistSearch && isSongByArtist(song, artistSearch.artist, artistSeparator);
        await playSongFromPlaylist(useArtistQueue ? artistSearch.playlist : all, song.id);
    };

    // Stable wrappers: `play` and `addToQueue` are new functions on every
    // render, which would defeat the memoized SongRow. These keep the same
    // identity and always call the latest version.
    const playRef = useRef(play);
    playRef.current = play;
    const addToQueueRef = useRef(addToQueue);
    addToQueueRef.current = addToQueue;
    const stablePlay = useCallback((song) => playRef.current(song), []);
    const stableAddToQueue = useCallback((song) => addToQueueRef.current(song, 'All Songs'), []);

    // Stable list callbacks: FlatList no longer gets a brand new renderItem and
    // keyExtractor on every render (search typing, a sheet opening, a cover
    // landing), so its cells only re-render when their own row data changes.
    const renderSong = useCallback(({ item }) => (
        <SongRow
            item={item}
            art={artMap[item.id]}
            count={countFor(item)}
            showSongCovers={showSongCovers}
            showPlayCount={showPlayCount}
            coverShape={coverShape}
            artistSeparator={artistSeparator}
            artistDisplayJoin={artistDisplayJoin}
            theme={theme}
            base={base}
            onPlay={stablePlay}
            assigning={!!assign}
            checked={!!assign?.selected[item.id]}
            onToggle={toggleAssign}
            eqName={songEQNames[item.id]}
            onQueue={stableAddToQueue}
            viz={vizId && item.id === vizId ? vizMode : 'off'}
        />
    ), [artMap, countFor, showSongCovers, showPlayCount, coverShape, artistSeparator, artistDisplayJoin, theme, base, stablePlay, assign, toggleAssign, songEQNames, stableAddToQueue, vizId, vizMode]);

    const sortLabel = SORTS.find(o => o.id === sortId)?.label ?? 'Sort';

    return (
        <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
        <ScreenBackground style={s.container}>

            {/* Same top row as the playlist screen and the player: EQ and
                queue sit in the exact same top-right spot on every screen.
                Title on the left where the back arrow would be. */}
            {/* Title row + search/sort together: with a transparent top bar this
                whole block floats over the list (which scrolls behind it). */}
            <View style={[{ zIndex: 5 }, !topBarColor && OVERLAY_HEADER, s.headerBlock]} pointerEvents={topBarColor ? 'auto' : 'box-none'} onLayout={onHdrLayout}>
                {/* First child of the whole block, so the solid back and its bottom fade cover the
                    title row, the search row and the sort chips together. */}
                {topBarColor && <TopBarBack color={base.surface} />}
            <View style={[s.topRow, { paddingTop: topPad, minHeight: topPad + 40 + 4 }]}>
                <Text style={[s.title, { color: base.text, flex: 1, marginLeft: 16 }]}>All Songs</Text>
                <View style={{ flexDirection: 'row', marginRight: -3 }}>
                    {ui.as_eq !== false && (
                        <TouchableOpacity onPress={() => setShowEQ(true)} hitSlop={CELL_HIT} style={s.topCell}>
                            <Text style={[s.eqTag, { color: theme.accent }]}>EQ</Text>
                        </TouchableOpacity>
                    )}
                    {ui.as_queue !== false && (
                        <TouchableOpacity onPress={() => setShowQueue(true)} hitSlop={CELL_HIT} style={s.topCell}>
                            <MenuBarsIcon size={20} color={theme.accent} />
                        </TouchableOpacity>
                    )}
                </View>
            </View>

            {/* Search with Sort right beside it; the sort choices open
                underneath the search bar. */}
            {true && (
            <View style={[s.searchBlock, showSort && { paddingBottom: 0 }]}>
                <View style={s.searchRow}>
                    {true ? (
                    <View style={{ flex: 1, justifyContent: 'center' }}>
                        <TextInput
                            style={[s.searchBar, { borderRadius: corner('search', 10), backgroundColor: topBarColor ? base.bg : base.surface, color: base.text }]}
                            value={search} onChangeText={setSearch}
                            placeholder="Search songs or artists"
                            placeholderTextColor={base.textFaint}
                        />
                        {search.length > 0 && (
                            <TouchableOpacity style={s.clearBtn} onPress={() => { setSearch(''); Keyboard.dismiss(); }} hitSlop={SEARCH_HIT}>
                                <Text style={[s.clearBtnText, { color: base.textFaint }]}>✕</Text>
                            </TouchableOpacity>
                        )}
                    </View>
                    ) : <View style={{ flex: 1 }} />}
                    <TouchableOpacity style={[s.sortBtn, { borderRadius: corner('button', 10) }, topBarColor && { backgroundColor: base.bg }]} onPress={() => setShowSort(v => !v)} hitSlop={SORT_HIT}>
                        <Text style={[s.sortBtnText, { color: theme.accent }]} numberOfLines={1}>{sortLabel}</Text>
                    </TouchableOpacity>
                </View>
                {showSort && (
                    <View style={s.sortRow}>
                        {SORTS.map(opt => (
                            <TouchableOpacity
                                key={opt.id}
                                style={[s.sortChip, { borderRadius: corner('chip', 20), backgroundColor: base.border }, sortId === opt.id && { backgroundColor: theme.accent }]}
                                onPress={() => { setSortId(opt.id); allSongsSortMemo.v = opt.id; setPlaylistSort(ALL_SONGS_KEY, opt.id); refreshSort({ cacheKey: ALL_SONGS_KEY, source: playingSrcARef.current, force: true }); setShowSort(false); }}
                            >
                                <Text style={[s.sortChipText, { color: base.textDim }, sortId === opt.id && { color: theme.onAccent }]}>
                                    {opt.label}
                                </Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                )}
            </View>
            )}
            </View>

            {allSongs.length === 0 ? (
                <View style={s.empty}>
                    <Text style={[s.emptyTitle, { color: base.text }]}>No songs found</Text>
                    <Text style={[s.emptyText, { color: base.textFaint }]}>Add music folders or files to your music folder{'\n'}(Settings → Music & Library shows where),{'\n'}or use Import Songs</Text>
                </View>
            ) : (
                <FlatList
                    ref={listRef}
                    data={filtered}
                    // Matches PlaylistsScreen: with a coloured top bar the rows
                    // slide up under the plate and its shadow (the plate's
                    // TOP_FADE tail is pulled back onto the list), so they
                    // disappear behind it instead of stopping below it.
                    style={topBarColor ? { marginTop: -TOP_FADE } : null}
                    onViewableItemsChanged={onViewable}
                    viewabilityConfig={viewCfg}
                    extraData={vizExtra}
                    keyExtractor={songKey}
                    contentContainerStyle={{ paddingTop: topBarColor ? TOP_FADE : hdrH, paddingBottom: 168 }}
                    scrollIndicatorInsets={topBarColor ? undefined : { top: hdrH }}
                    automaticallyAdjustKeyboardInsets
                    keyboardShouldPersistTaps="handled"
                    // A smaller first window and a narrower render window keep
                    // the initial mount and each scroll batch cheaper. Rows
                    // are a uniform height, so this does not
                    // make scrolling feel less continuous.
                    initialNumToRender={14}
                    windowSize={21}
                    maxToRenderPerBatch={10}
                    updateCellsBatchingPeriod={50}
                    onScrollBeginDrag={Keyboard.dismiss}
                    renderItem={renderSong}
                />
            )}

            <EQModal visible={showEQ} onClose={() => setShowEQ(false)} onAssign={async (id) => {
                setShowEQ(false);
                const [cp, ov] = await Promise.all([getCustomPresets(), getEQOverrides()]);
                setAssign({ presetId: id, name: getPresetById(id, cp, ov).name, selected: {} });
            }} />
            {assign ? (
                <View pointerEvents="box-none" style={[s.assignBar, { bottom: currentTrack ? 76 : 12 }]}>
                    <View style={[s.assignCard, { backgroundColor: base.surface, borderColor: base.border, borderRadius: corner('card', 16) }]}>
                        <Text style={{ color: base.text, fontSize: 13, fontWeight: '700', marginBottom: 8 }} numberOfLines={1}>
                            {assignCount === 0 ? `Tap songs to give them ${assign.name}` : `${assign.name} for ${assignCount} song${assignCount === 1 ? '' : 's'}`}
                        </Text>
                        <View style={{ flexDirection: 'row', gap: 8 }}>
                            <TouchableOpacity style={[s.assignPill, { backgroundColor: theme.accent, opacity: assignCount ? 1 : 0.4, borderRadius: corner('button', 12) }]} disabled={!assignCount} onPress={() => applyAssign(assign.presetId)}>
                                <Text style={[s.assignPillText, { color: theme.onAccent }]}>Apply</Text>
                            </TouchableOpacity>
                            <TouchableOpacity style={[s.assignPill, { borderWidth: 1, borderColor: base.border, opacity: assignCount ? 1 : 0.4, borderRadius: corner('button', 12) }]} disabled={!assignCount} onPress={() => applyAssign(null)}>
                                <Text style={[s.assignPillText, { color: base.textFaint }]}>Remove EQ</Text>
                            </TouchableOpacity>
                            <TouchableOpacity style={[s.assignPill, { borderWidth: 1, borderColor: base.border, borderRadius: corner('button', 12) }]} onPress={() => setAssign(null)}>
                                <Text style={[s.assignPillText, { color: base.textFaint }]}>Cancel</Text>
                            </TouchableOpacity>
                        </View>
                    </View>
                </View>
            ) : null}
            <QueueModal visible={showQueue} onClose={() => setShowQueue(false)} />
        </ScreenBackground>
        </TouchableWithoutFeedback>
    );
}

// Top-row cells keep their full width but stop reaching down into the search
// row. Sideways is 0 so the EQ and queue zones never overlap each other.
const CELL_HIT = { top: 10, bottom: 0, left: 0, right: 0 };   // cells touch edge to edge, so nothing extra sideways
// Search row: the clear X and Sort sit next to each other; no upward reach and
// a small downward reach only, so neither steals the other's tap.
// Search clear (inside the field) and Sort (beside it) are 14 apart: 6 + 6 of reach toward each other leaves a gap, nothing overlaps.
const SEARCH_HIT = { top: 0, bottom: 10, left: 10, right: 6 };   // clear button
const SORT_HIT = { top: 0, bottom: 10, left: 6, right: 14 };      // sort button (the screen edge is on its right)

// One song row. Memoized so that unrelated state changes on this screen
// (opening the queue or EQ sheet, a cover finishing loading for another
// row, the play counts arriving) do not re-render every visible row, which
// is what made the sheets stutter when they opened and closed.
const SongRow = React.memo(function SongRow({ assigning, checked, onToggle, eqName, item, art, count, showSongCovers, showPlayCount, coverShape, artistSeparator, artistDisplayJoin, theme, base, onPlay, onQueue, viz }) {
    const { songPillShadow } = usePreferences();
    const corner = useCorners();
    const rowRadius = corner('row', 12);
    return (
        <SwipeableRow onSwipeRight={() => onQueue(item)} rightColor={theme.accent} dimColor={base.surface} radius={rowRadius}>
            <DimPressable style={[s.row, { backgroundColor: base.surface, flexDirection: 'row', alignItems: 'center', borderRadius: rowRadius }, pillPad(showSongCovers), songPillShadow && COVER_SHADOW, checked && { borderWidth: 1.5, borderColor: theme.accent }]} onPress={() => (assigning ? onToggle(item) : onPlay(item))}>
                {viz === 'pill' ? <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, borderRadius: rowRadius, overflow: 'hidden' }}><SongVisualizer color={theme.accent} mode="pill" radius={rowRadius} /></View> : null}
                {showSongCovers && (
                    <View style={[s.thumb, { backgroundColor: base.surface, borderRadius: squircle(PILL_COVER, coverShape) }]}>
                        {art
                            ? <Image source={{ uri: art }} style={s.thumbImg} resizeMode="cover" />
                            : null
                        }
                        {viz === 'cover' ? <SongVisualizer color={theme.accent} mode="cover" radius={squircle(PILL_COVER, coverShape)} /> : null}
                        {checked ? <View pointerEvents="none" style={[StyleSheet.absoluteFill, s.checkOverlay]}><Text style={{ color: theme.onAccent, fontSize: 22, fontWeight: '800' }}>{'\u2713'}</Text></View> : null}
                    </View>
                )}
                <View style={{ flex: 1, marginRight: addedClearance(showPlayCount ? count : 0) }}>
                    <Text style={[s.rowTitle, { color: base.text }]} numberOfLines={1}>{item.title}</Text>
                    <ArtistText artist={item.artist} separators={artistSeparator} joinId={artistDisplayJoin} style={[s.rowSub, { color: base.textFaint }]} />
                </View>
                {showPlayCount && count > 0 && (
                    <Text style={[s.playCount, { color: base.textFaint }]}>{count}×</Text>
                )}
                {eqName ? <Text pointerEvents="none" numberOfLines={1} style={[s.eqName, { color: base.textFaint }]}>{eqName}</Text> : null}
            </DimPressable>
        </SwipeableRow>
    );
});

const s = StyleSheet.create({
    container: { flex: 1 },
    // One block: title row, search row and the sort chips. TOP_FADE is applied once at the bottom of
    // the whole block (headerBlock), so the fade sits below the search row, or below the chips when
    // they are open, instead of between the title and the search row.
    headerBlock: { paddingBottom: TOP_FADE },
    // minHeight keeps the bar and title where they are when every button is switched off.
    topRow: { flexDirection: 'row', alignItems: 'center', paddingTop: TOP_PAD, paddingHorizontal: 8, paddingBottom: 4, zIndex: 5, minHeight: TOP_PAD + 40 + 4 },
    searchBlock: { paddingHorizontal: 16, paddingBottom: 8 },
    // Was 'flex-end' — with paddingTop:60 identical to Playlists' own
    // header, this was the actual cause of "All Songs title sits lower
    // than Playlists" — flex-end bottom-aligns the title against the
    // sortBtn next to it instead of top-aligning it like Playlists' header
    // (flex-start) does.
    title: { color: '#e5e5e5', fontSize: 28, fontWeight: '700' },
    sortBtn: { paddingHorizontal: 12, paddingVertical: 8, borderRadius: 10 },
    sortBtnText: { fontSize: 13, fontWeight: '600' },
    sortRow: { flexDirection: 'row', flexWrap: 'wrap', paddingTop: 6, paddingBottom: 12, gap: 8 },
    sortChip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20, backgroundColor: '#1a1a1a' },
    sortChipText: { color: '#888', fontSize: 13, fontWeight: '600' },
    searchRow: { flexDirection: 'row', alignItems: 'center', gap: 6 },
    searchBar: { borderRadius: 10, paddingVertical: 9, paddingHorizontal: 14, paddingRight: 32, color: '#e5e5e5', fontSize: 14 },
    clearBtn: { position: 'absolute', right: 8, top: 0, bottom: 0, width: 24, justifyContent: 'center', alignItems: 'center' },
    clearBtnText: { color: '#555', fontSize: 14, fontWeight: '700' },
    topBtn: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
    // The right-hand buttons used to be 40 wide with a 6 gap and a 12-20 px hitSlop on every side, so the touch zones of
    // neighbours overlapped by 20-30 px and the later button stole the near half of the earlier one. Now the cells touch
    // edge to edge (46 = 40 + the old gap), so every point belongs to exactly one button. The group's marginRight -3
    // keeps every icon exactly where it was.
    topCell: { width: 46, height: 40, justifyContent: 'center', alignItems: 'center' },
    assignBar: { position: 'absolute', left: 12, right: 12 },
    eqName: { position: 'absolute', top: 11, right: 11, maxWidth: 110, fontSize: 10, opacity: 0.85 },
    assignCard: { borderWidth: 1, borderRadius: 16, padding: 12 },
    assignPill: { flex: 1, borderRadius: 12, paddingVertical: 11, alignItems: 'center' },
    assignPillText: { fontSize: 14, fontWeight: '700' },
    checkOverlay: { alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.45)' },
    eqTag: { fontSize: 16, fontWeight: "700" },
    empty: { flex: 1, justifyContent: 'center', alignItems: 'center', paddingHorizontal: 40 },
    emptyTitle: { color: '#e5e5e5', fontSize: 18, fontWeight: '600', marginBottom: 12 },
    emptyText: { color: '#555', fontSize: 14, textAlign: 'center', lineHeight: 22 },
    row: { paddingVertical: 14, paddingHorizontal: 20, marginHorizontal: 14, marginVertical: 2, borderRadius: 12, backgroundColor: '#0d0d0d' },
    rowTitle: { color: '#e5e5e5', fontSize: 15, fontWeight: '500' },
    rowSub: { color: '#555', fontSize: 12, marginTop: 3 },
    playCount: { color: '#333', fontSize: 12, marginLeft: 8 },
    thumb: { width: 44, height: 44, marginRight: 12, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
    thumbImg: { width: '100%', height: '100%' },
    thumbNote: { fontSize: 18 },
});
