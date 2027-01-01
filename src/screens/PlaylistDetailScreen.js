import { holdForSwipe, releaseSwipe } from '../utils/swipeHold';
import React, { useState, useEffect, useMemo, useRef, useCallback } from 'react';
import {
    View, Text, FlatList,
    StyleSheet, TextInput, Image, Animated, Keyboard, TouchableWithoutFeedback,
} from 'react-native';
import * as ImagePicker from 'expo-image-picker';
import { pickImage } from '../utils/pickImage';
import { useNavigation, useRoute } from '@react-navigation/native';
import { usePlayback } from '../context/PlaybackContext';
import { useTheme } from '../context/ThemeContext';
import { usePreferences } from '../context/PreferencesContext';
import { artistMatches } from '../utils/artists';
import ArtistText from '../components/ArtistText';
import { subscribeDurations } from '../utils/durations';
import useLivePlayCounts from '../hooks/useLivePlayCounts';
import { getCustomPresets, getEQOverrides, toStablePath, getSongsTotalLength, subscribePlayCount, getPlaylistCovers, setPlaylistCover, persistCoverImage, getPlaylistSort, setPlaylistSort } from '../utils/storage';
import { resolveSearchQueue, isSongByArtist } from '../utils/searchQueue';
import { squircle } from '../utils/squircle';
import { useCorners } from '../utils/corners';
import { DRAG_HOLD_MS } from '../utils/holdTiming';
import { PlayIcon, ShuffleIcon, MenuBarsIcon } from '../components/Icons';
import SwipeableRow from '../components/SwipeableRow';
import DimPressable from '../components/DimPressable';
import SongVisualizer from '../components/SongVisualizer';
import SwipeQueueButton from '../components/SwipeQueueButton';
import EQModal from '../components/EQModal';
import { getPresetById } from '../utils/eq';
import QueueModal from '../components/QueueModal';
import ScreenBackground from '../components/ScreenBackground';
import { EDGE_SWIPE_WIDTH, pillPad, PILL_COVER, TOP_PAD, TOP_FADE, addedClearance, OVERLAY_HEADER, useMeasuredHeight, useTopPad } from '../utils/layout';
import { COVER_SHADOW } from '../utils/shadow';
import TopBarBack from '../components/TopBarFade';
import { useListArt, setVisibleArtIds } from '../hooks/useListArt';
import { titleKey, compareKeys, compareTrackNos } from '../utils/sortKey';
import { registerSortedOrder } from '../utils/sortedOrder';
import { vizRowId } from '../utils/vizMatch';
import { useVizPending } from '../utils/vizPending';
import { TouchableOpacity } from '../components/Touchable';

const SORTS = [
    { id: 'alpha', label: 'A–Z' },
    { id: 'alpha_r', label: 'Z–A' },
    { id: 'plays', label: 'Most Played' },
    { id: 'plays_r', label: 'Least Played' },
    { id: 'track', label: 'Track 1–9' },
    { id: 'track_r', label: 'Track 9–1' },
];

const songKey = (item) => item.id;
// The sort chosen for each playlist, kept for the session: the list opens already in its own order instead of
// showing A-Z for a moment and then re-sorting once the saved choice has been read.
const sortMemo = new Map();
// coverWrap's paddingTop: the outline sits 3 px outside the cover, which starts below this padding.
const COVER_TOP_PAD = 8;

// What this screen falls back to when it's opened without a playlist param
// (a restored navigation state, a deep link, a fast refresh in development):
// route.params is undefined in those cases, and destructuring it used to throw
// before anything rendered at all. An empty playlist instead renders the
// screen's normal "no tracks" state.
const NO_PLAYLIST = { path: '', name: '', songs: [] };

export default function PlaylistDetailScreen() {
    const navigation = useNavigation();
    useEffect(() => {
        const subs = [
            navigation.addListener('gestureStart', holdForSwipe),
            navigation.addListener('gestureEnd', releaseSwipe),
            navigation.addListener('gestureCancel', releaseSwipe),
        ];
        return () => subs.forEach(off => off());
    }, [navigation]);
    const route = useRoute();
    const { playlist = NO_PLAYLIST, initialCover } = route.params ?? {};
    const {
        playSongFromPlaylist, playPlaylistOrdered, playPlaylistShuffled, addToQueue, queuePlaylistNext,
        currentTrack, currentPlaylist, songEQMap, assignSongEQ, eqLayer, playlistEQMap,
    } = usePlayback();
    const { theme, base } = useTheme();
    const corner = useCorners();

    const [search, setSearch] = useState('');
    const [sortId, setSortId] = useState(() => sortMemo.get(playlist.path) ?? null);
    const { sortCounts: playCounts, live: liveCounts, refreshSort, countFor } = useLivePlayCounts(playlist.songs);
    // Total length of the playlist ("3:12", hours:minutes; "~" while some songs have not been
    // played yet, since their length is not known until then).
    const [totalLenText, setTotalLenText] = useState('');
    useEffect(() => {
        let alive = true;
        const calc = () => getSongsTotalLength(playlist.songs).then(r => {
            if (!alive) return;
            if (r.none || !(r.seconds > 0)) { setTotalLenText(''); return; }
            const mins = Math.round(r.seconds / 60);
            const h = Math.floor(mins / 60), m = mins % 60;
            setTotalLenText((r.estimated ? '~' : '') + `${h}:${String(m).padStart(2, '0')}`);
        });
        calc();
        const off = subscribePlayCount(calc);   // a newly learned song length improves the total
        const off2 = subscribeDurations(calc);
        return () => { alive = false; off(); off2(); };
    }, [playlist.songs]);
    // Shown counts go up at once; the order only follows the snapshot, which is read
    // again when the screen opens, the sort is changed, or a different queue is played.
    // Starting a song from this list changes the queue, which used to read a new order and make the list
    // jump. Now the order stays put while the screen is open (numbers still go up), and opening the list
    // again keeps the order it had, unless another playlist was played in between.
    const playingSrc = currentPlaylist?.path ?? currentPlaylist?.name ?? null;
    const playingSrcRef = useRef(playingSrc);
    playingSrcRef.current = playingSrc;
    useEffect(() => { refreshSort({ cacheKey: playlist.path, source: playingSrcRef.current }); }, [playlist.songs, refreshSort]);
    const [showSort, setShowSort] = useState(false);
    const [showEQ, setShowEQ] = useState(false);
    // Assigning an EQ to songs: pick the EQ, tick the songs (a check on the cover), apply.
    const [assign, setAssign] = useState(null);   // null, or { presetId, name, selected: { [songId]: true } }
    // Name of the EQ assigned to each song here, shown after the artist.
    const [eqNameList, setEqNameList] = useState({ cp: [], ov: {} });
    useEffect(() => { Promise.all([getCustomPresets(), getEQOverrides()]).then(([cp, ov]) => setEqNameList({ cp, ov })); }, [assign, showEQ]);
    const songEQNames = useMemo(() => {
        const out = {};
        if (!eqLayer) return out;   // assignments are ignored while "EQ per playlist and song" is off
        // A song's own EQ, else the one this playlist uses: either way it is the EQ the song plays with here.
        const plId = playlistEQMap?.[toStablePath(playlist.path)];
        for (const sg of playlist.songs || []) {
            const id = songEQMap[toStablePath(sg.id)] || plId;
            if (id) out[sg.id] = getPresetById(id, eqNameList.cp, eqNameList.ov).name;
        }
        return out;
    }, [songEQMap, playlistEQMap, playlist.path, playlist.songs, eqNameList, eqLayer]);
    const toggleAssign = useCallback((song) => {
        setAssign(a => { if (!a) return a; const sel = { ...a.selected }; if (sel[song.id]) delete sel[song.id]; else sel[song.id] = true; return { ...a, selected: sel }; });
    }, []);
    const [showQueue, setShowQueue] = useState(false);
    // Starts from whatever the Playlists grid already had in memory for
    // this playlist (passed through as a nav param — see openPlaylist's own
    // comment) instead of always null. When it's available, the real cover
    // is already on screen on the very first frame — no fetch, no
    // prefetch, no gap at all — rather than just no longer flashing blank
    // while it loads.
    const [cover, setCover] = useState(initialCover ?? null);
    const { showPlayCount, showSongCovers, artistSeparator, coverShape, showPlaylistTrackCount, showPlaylistTitles, artistDisplayJoin, detailOutline, playlistCoverShadow, topBarColor, ui, vizMode } = usePreferences();
    // The visualizer shows on the playing song wherever it is listed here, also when the
    // sound is coming from another playlist or the queue (display only, nothing is re-queued).
    const vizPendingSong = useVizPending();
    const vizId = useMemo(
        () => (vizMode !== 'off') ? vizRowId(playlist.songs, vizPendingSong || currentTrack) : null,
        [vizMode, playlist.songs, currentTrack, vizPendingSong]
    );
    const vizExtra = useMemo(() => ({ liveCounts, vizId, assign }), [liveCounts, vizId, assign]);
    const topPad = useTopPad();
    const [hdrH, onHdrLayout] = useMeasuredHeight(topPad + 48 + TOP_FADE);
    useEffect(() => {
        // Real bug found here (this is the "background image flashes...
        // always when opening a playlist" report): setCover(uri) handed
        // the Image component a URI it hadn't decoded yet, so the very
        // first frame after this resolved rendered the empty/fallback
        // state while decode-from-disk caught up — a real, if brief,
        // black flash every single time, not just on a slow first load.
        // Image.prefetch() warms RN's own image cache for that URI BEFORE
        // cover ever gets set, so by the time the Image component
        // actually mounts with a real uri, it's already decoded and
        // renders on the very first frame instead of a blank one.
        getPlaylistCovers().then(covers => {
            const uri = covers[playlist.path] ?? null;
            if (!uri) { setCover(null); return; }
            Image.prefetch(uri).catch(() => { }).finally(() => setCover(uri));
        });
        getPlaylistSort(playlist.path).then(id => { sortMemo.set(playlist.path, id); setSortId(id); }).catch(() => setSortId(prev => prev ?? 'alpha'));
    }, []);

    // Same precompute-once-avoid-localeCompare reasoning as All Songs'
    // identical sort (see there for the full explanation) — playlists are
    // usually small enough that this isn't very noticeable, but there's no
    // reason for the same sort to be implemented two different ways, one
    // fast and one not, between the two screens.
    const titleKeyMap = useMemo(() => {
        const m = new Map();
        for (const s of playlist.songs) m.set(s.id, titleKey(s.ourTitle ?? s.title ?? ''));
        return m;
    }, [playlist.songs]);

    const sorted = useMemo(() => {
        // The saved sort is still being read (first open this session): nothing is drawn yet, so the rows never appear in one order and jump to another.
        if (sortId === null) return [];
        let songs = [...playlist.songs];
        switch (sortId) {
            case 'alpha': songs.sort((a, b) => compareKeys(titleKeyMap.get(a.id), titleKeyMap.get(b.id))); break;
            case 'alpha_r': songs.sort((a, b) => compareKeys(titleKeyMap.get(b.id), titleKeyMap.get(a.id))); break;
            case 'plays': songs.sort((a, b) => (playCounts[b.id] ?? 0) - (playCounts[a.id] ?? 0)); break;
            case 'plays_r': songs.sort((a, b) => (playCounts[a.id] ?? 0) - (playCounts[b.id] ?? 0)); break;
            case 'track': songs.sort((a, b) => compareTrackNos(a, b, false) || compareKeys(titleKeyMap.get(a.id), titleKeyMap.get(b.id))); break;
            case 'track_r': songs.sort((a, b) => compareTrackNos(a, b, true) || compareKeys(titleKeyMap.get(a.id), titleKeyMap.get(b.id))); break;
        }
        return songs;
    }, [playlist.songs, sortId, playCounts, titleKeyMap]);

    useEffect(() => { registerSortedOrder(playlist.path, sorted); }, [sorted]);

    const filtered = useMemo(() => {
        if (!search.trim()) return sorted;
        const q = search.toLowerCase();
        return sorted.filter(s =>
            (s.ourTitle ?? s.title ?? '').toLowerCase().includes(q) ||
            artistMatches(s.ourArtist ?? s.artist, artistSeparator, q)
        );
    }, [sorted, search, artistSeparator]);

    const artMap = useListArt(filtered, showSongCovers);
    const onViewable = useRef(({ viewableItems }) => setVisibleArtIds(viewableItems.map(v => v.item?.id).filter(Boolean))).current;
    const viewCfg = useRef({ itemVisiblePercentThreshold: 10 }).current;

    // Tapping a song no longer force-opens the full player — the mini player
    // appearing at the bottom is the signal that something started playing.
    const searching = !!search.trim();
    // A search that matches one artist queues that artist's songs in this list
    // and loops them; every other search behaves as if there were no search.
    const artistSearch = useMemo(() => (
        searching
            ? resolveSearchQueue({ playlist, listSongs: sorted, query: search, results: filtered, separators: artistSeparator })
            : null
    ), [searching, playlist, sorted, search, filtered, artistSeparator]);

    const play = async (song) => {
        const useArtistQueue = artistSearch && isSongByArtist(song, artistSearch.artist, artistSeparator);
        await playSongFromPlaylist(useArtistQueue ? artistSearch.playlist : playlist, song.id);
    };

    // Stable wrappers: `play` and `addToQueue` are new functions on every
    // render, which would defeat the memoized SongRow. These keep the same
    // identity and always call the latest version.
    const playRef = useRef(play);
    playRef.current = play;
    const addToQueueRef = useRef(addToQueue);
    addToQueueRef.current = addToQueue;
    const stablePlay = useCallback((song) => playRef.current(song), []);
    const stableAddToQueue = useCallback((song) => addToQueueRef.current(song, playlist?.name), [playlist?.name]);

    // Stable renderItem/keyExtractor: FlatList no longer rebuilds
    // its cell callbacks on every screen render, and fixed-height rows let it
    // skip measurement. The header height is included in the offsets because
    // it is a ListHeaderComponent above the first song.
    const renderSong = useCallback(({ item }) => (
        <SongRow
            assigning={!!assign}
            checked={!!assign?.selected[item.id]}
            onToggle={toggleAssign}
            eqName={songEQNames[item.id]}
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
            onQueue={stableAddToQueue}
            viz={vizId && item.id === vizId ? vizMode : 'off'}
        />
    ), [assign, toggleAssign, songEQNames, artMap, countFor, showSongCovers, showPlayCount, coverShape, artistSeparator, artistDisplayJoin, theme, base, stablePlay, stableAddToQueue, vizId, vizMode]);

    // A search that matches nothing has nothing to play.
    const nothingFound = searching && filtered.length === 0;

    const handlePlay = async () => {
        if (nothingFound) return;
        // Always starts in order — shuffle is something you turn ON, not a
        // state Play inherits from wherever shuffle was last left.
        if (artistSearch) await playPlaylistOrdered(artistSearch.playlist, artistSearch.songs);
        else await playPlaylistOrdered(playlist, sorted);
    };

    const handleShuffle = async () => {
        if (nothingFound) return;
        // Simple and direct: starts this playlist shuffled, every time you
        // tap it — not a live toggle. The Player screen's own shuffle icon
        // already covers "toggle shuffle on what's currently playing
        // without restarting it," so this doesn't need to duplicate that.
        await playPlaylistShuffled(artistSearch ? artistSearch.playlist : playlist);
    };

    // Swiping a button right queues this playlist to take over after the
    // current song (Play = in order, Shuffle = shuffled); the button shows a
    // quick "Added". With nothing playing there is nothing to wait for, so it
    // just starts.
    const swipeQueue = async (shuffled) => {
        const target = artistSearch ? artistSearch.playlist : playlist;
        const ordered = artistSearch ? artistSearch.songs : sorted;
        const r = await queuePlaylistNext(target, shuffled, shuffled ? undefined : ordered);
        if (!r.ok && r.reason === 'nothing-playing') { if (shuffled) handleShuffle(); else handlePlay(); }
    };

    const changeCover = async () => {
        const result = await pickImage('Allow Photos access in Settings to set a playlist cover.', {
            mediaTypes: ImagePicker.MediaTypeOptions.Images,
            // No crop step: it forces iOS's old picker, which takes seconds to appear. Covers are drawn center-cropped.
            // Was 0.8 — these are grid thumbnails (~150px), not full-screen
            // images, so there's no real visual cost to compressing harder,
            // and a smaller file is faster to read off disk and decode on
            // every render. Doesn't reduce the actual pixel dimensions
            // (the native crop can still hand back a multi-megapixel
            // image — a real fix for that needs an image-resize library
            // this project doesn't have yet), but should meaningfully help
            // the flash/reload feel regardless.
            quality: 0.4,
        });
        if (result.canceled || !result.assets?.[0]?.uri) return;
        const permanentUri = await persistCoverImage(result.assets[0].uri, 600);
        await setPlaylistCover(playlist.path, permanentUri);
        setCover(permanentUri);
    };

    const bg = base.surface; // neutral placeholder, see PlaylistsScreen's matching comment
    const sortLabel = SORTS.find(s => s.id === sortId)?.label ?? 'Sort';
    return (
        <View style={{ flex: 1 }}>
        <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
        <ScreenBackground ownImage style={s.container}>

            {/* Top bar: back, centered search, EQ + queue */}
            <View collapsable={false} style={[s.topBar, OVERLAY_HEADER, { zIndex: 5, paddingTop: topPad }]} pointerEvents={topBarColor ? 'auto' : 'box-none'} onLayout={onHdrLayout}>
                {topBarColor && <TopBarBack color={base.surface} />}
                {ui.pd_back !== false ? (
                    <TouchableOpacity onPress={() => navigation.goBack()} hitSlop={HEAD_HIT} style={s.topBtn}>
                        <Text style={[s.backIcon, { color: theme.accent }]}>←</Text>
                    </TouchableOpacity>
                ) : <View style={s.topBtn} />}
                {ui.pd_search !== false ? (
                <View style={{ flex: 1, marginHorizontal: 4, justifyContent: 'center' }}>
                    <TextInput
                        style={[s.searchBar, { borderRadius: corner('search', 10), backgroundColor: base.surface, marginHorizontal: 0, color: base.text }]}
                        value={search}
                        onChangeText={setSearch}
                        placeholder="Search songs or artists"
                        placeholderTextColor="#444"
                        textAlign="center"
                    />
                    {search.length > 0 && (
                        <TouchableOpacity style={s.clearBtn} onPress={() => { setSearch(''); Keyboard.dismiss(); }} hitSlop={SEARCH_HIT}>
                            <Text style={[s.clearBtnText, { color: base.textFaint }]}>✕</Text>
                        </TouchableOpacity>
                    )}
                </View>
                ) : <View style={{ flex: 1 }} />}
                {/* Wrapped with the same gap:6 PlayerScreen/AllSongsScreen use
                    between EQ and queue — this row had no gap at all before,
                    so the two 40x40 buttons sat flush against each other with
                    their 12px hitSlop zones actually overlapping. */}
                <View style={{ flexDirection: 'row', marginRight: -3 }}>
                    {ui.pd_eq !== false ? (
                    <TouchableOpacity onPress={() => setShowEQ(true)} hitSlop={CELL_HIT} style={s.topCell}>
                        <Text style={[s.eqTag, { color: theme.accent }]}>EQ</Text>
                    </TouchableOpacity>
                    ) : <View style={s.topCell} />}
                    {ui.pd_queue !== false ? (
                    <TouchableOpacity onPress={() => setShowQueue(true)} hitSlop={CELL_HIT} style={s.topCell}>
                        <MenuBarsIcon size={20} color={theme.accent} />
                    </TouchableOpacity>
                    ) : <View style={s.topCell} />}
                </View>
            </View>

            <FlatList
                data={filtered}
                onViewableItemsChanged={onViewable}
                viewabilityConfig={viewCfg}
                extraData={vizExtra}
                keyExtractor={songKey}
                // Colored bar: the list runs up under the bar's soft fade (as on
                // Playlists and Settings) instead of starting below it, which
                // used to cut the rows off with a band of plain background.
                // The bar floats over the list (always above it, so its buttons
                // can be tapped); rows start under the bar's fade.
                contentContainerStyle={{ flexGrow: 1 }}
                scrollIndicatorInsets={topBarColor ? undefined : { top: hdrH }}
                automaticallyAdjustKeyboardInsets
                keyboardShouldPersistTaps="handled"
                keyboardDismissMode="on-drag"
                onScrollBeginDrag={Keyboard.dismiss}
                // A smaller first window and a narrower render window keep
                // the initial mount and each scroll batch cheaper. Rows are
                // a uniform height, so this does not make
                // scrolling feel less continuous.
                initialNumToRender={14}
                windowSize={21}
                maxToRenderPerBatch={10}
                updateCellsBatchingPeriod={50}
                ListFooterComponent={<View collapsable={false} style={{ flexGrow: 1, minHeight: 160, marginTop: 8 }} />}
                ListHeaderComponent={
                    <View>
                        {/* The space under the top bar. It used to be padding on the
                            list; as a real view a right swipe on it can go back. */}
                        <View collapsable={false} style={{ height: topBarColor ? Math.max(0, hdrH - TOP_FADE) : hdrH }} />
                        {ui.pd_cover !== false && (
                        <View collapsable={false} style={s.coverWrap}>
                            {/* Card-style outline, same look as the cards on the Playlists screen. */}
                            {detailOutline && (
                                <View pointerEvents="none" style={[{ position: 'absolute', width: 186, height: 186, top: COVER_TOP_PAD - 3, borderRadius: (() => { const cr = corner('tile', squircle(180, coverShape)); return cr > 0 ? cr + 3 : 0; })(), backgroundColor: base.surface }, playlistCoverShadow && COVER_SHADOW]} />
                            )}
                            <TouchableOpacity
                                style={[s.cover, { backgroundColor: bg, overflow: 'hidden', borderRadius: corner('tile', squircle(180, coverShape)) }]}
                                onLongPress={changeCover}
                                delayLongPress={DRAG_HOLD_MS}
                                activeOpacity={0.85}
                            >
                                {cover
                                    ? <Image source={{ uri: cover }} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
                                    : null
                                }
                            </TouchableOpacity>
                        </View>
                        )}

                        <View collapsable={false} style={s.actionRow}>
                            {ui.pd_play !== false && (
                            <SwipeQueueButton raise onSwipe={() => swipeQueue(false)} radius={corner('button', 24)}>
                            {(added) => (
                            <TouchableOpacity style={[s.playBtn, { borderRadius: corner('button', 24), backgroundColor: theme.accent }]} onPress={handlePlay}>
                                {/* The label swaps for "Added" inside the same pill: same size, same colours. */}
                                <Animated.View style={[s.btnInner, { opacity: added.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }) }]}>
                                    <PlayIcon size={16} color={theme.onAccent} />
                                    <Text style={[s.playBtnText, { color: theme.onAccent }]}>Play</Text>
                                </Animated.View>
                                <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, s.btnAdded, { opacity: added }]}>
                                    <Text style={[s.playBtnText, { color: theme.onAccent }]}>Added</Text>
                                </Animated.View>
                            </TouchableOpacity>
                            )}
                            </SwipeQueueButton>
                            )}
                            {ui.pd_shuffle !== false && (
                            <SwipeQueueButton onSwipe={() => swipeQueue(true)} radius={corner('button', 24)}>
                            {(added) => (
                            <TouchableOpacity style={[s.shuffleBtn, { borderRadius: corner('button', 24), borderColor: theme.accentDim }]} onPress={handleShuffle}>
                                <Animated.View style={[s.btnInner, { opacity: added.interpolate({ inputRange: [0, 1], outputRange: [1, 0] }) }]}>
                                    <ShuffleIcon size={24} color={theme.accent} style={{ marginVertical: -4 }} />
                                    <Text style={[s.shuffleBtnText, { color: theme.accent }]}>Shuffle</Text>
                                </Animated.View>
                                <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, s.btnAdded, { opacity: added }]}>
                                    <Text style={[s.shuffleBtnText, { color: theme.accent }]}>Added</Text>
                                </Animated.View>
                            </TouchableOpacity>
                            )}
                            </SwipeQueueButton>
                            )}
                        </View>

                        <View collapsable={false} style={s.titleRow}>
                            <View style={{ flex: 1 }}>
                                <Text style={[s.title, { color: showPlaylistTitles !== false ? base.text : 'transparent' }]} numberOfLines={1}>{showPlaylistTitles !== false ? playlist.name : ' '}</Text>
                                {(showPlaylistTrackCount !== false || (ui.pd_hours !== false && totalLenText)) && <Text style={[s.subtitle, { color: base.textFaint }]}>{[showPlaylistTrackCount !== false ? `${playlist.songs.length} ${playlist.songs.length === 1 ? 'track' : 'tracks'}` : null, ui.pd_hours !== false ? totalLenText : null].filter(Boolean).join(' · ')}</Text>}
                            </View>
                            <TouchableOpacity style={[s.sortBtn, { borderRadius: corner('button', 10) }]} onPress={() => setShowSort(v => !v)}>
                                <Text style={[s.sortBtnText, { color: theme.accent }]}>{sortLabel}</Text>
                            </TouchableOpacity>
                        </View>

                        {showSort && (
                            <View collapsable={false} style={s.sortRow}>
                                {SORTS.map(opt => (
                                    <TouchableOpacity
                                        key={opt.id}
                                        style={[s.sortChip, { borderRadius: corner('chip', 20), backgroundColor: base.border }, sortId === opt.id && { backgroundColor: theme.accent }]}
                                        onPress={() => { setSortId(opt.id); sortMemo.set(playlist.path, opt.id); if (playlist.path) setPlaylistSort(playlist.path, opt.id); refreshSort({ cacheKey: playlist.path, source: playingSrcRef.current, force: true }); setShowSort(false); }}
                                    >
                                        <Text style={[s.sortChipText, { color: base.textDim }, sortId === opt.id && { color: theme.onAccent }]}>
                                            {opt.label}
                                        </Text>
                                    </TouchableOpacity>
                                ))}
                            </View>
                        )}
                    </View>
                }
                renderItem={renderSong}
            />

            <EQModal visible={showEQ} onClose={() => setShowEQ(false)} playlistPath={playlist.path} onAssign={async (id) => {
                // Uses the EQ that is selected right now: no second menu.
                setShowEQ(false);
                const [cp, ov] = await Promise.all([getCustomPresets(), getEQOverrides()]);
                setAssign({ presetId: id, name: getPresetById(id, cp, ov).name, selected: {} });
            }} />
            {assign ? (
                <View pointerEvents="box-none" style={[s.assignBar, { bottom: currentTrack ? 76 : 12 }]}>
                    <View style={[s.assignCard, { backgroundColor: base.surface, borderColor: base.border, borderRadius: corner('card', 16) }]}>
                        <Text style={{ color: base.text, fontSize: 13, fontWeight: '700', marginBottom: 8 }} numberOfLines={1}>
                            {Object.keys(assign.selected).length === 0 ? `Tap songs to give them ${assign.name}` : `${assign.name} for ${Object.keys(assign.selected).length} song${Object.keys(assign.selected).length === 1 ? '' : 's'}`}
                        </Text>
                        <View style={{ flexDirection: 'row', gap: 8 }}>
                            <TouchableOpacity style={[s.assignPill, { backgroundColor: theme.accent, opacity: Object.keys(assign.selected).length ? 1 : 0.4, borderRadius: corner('button', 12) }]} disabled={!Object.keys(assign.selected).length}
                                onPress={async () => { await assignSongEQ((playlist.songs || []).filter(x => assign.selected[x.id]), assign.presetId); setAssign(null); }}>
                                <Text style={[s.assignPillText, { color: theme.onAccent }]}>Apply</Text>
                            </TouchableOpacity>
                            <TouchableOpacity style={[s.assignPill, { borderWidth: 1, borderColor: base.border, opacity: Object.keys(assign.selected).length ? 1 : 0.4, borderRadius: corner('button', 12) }]} disabled={!Object.keys(assign.selected).length}
                                onPress={async () => { await assignSongEQ((playlist.songs || []).filter(x => assign.selected[x.id]), null); setAssign(null); }}>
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
        </View>
    );
}

// Back/search clear: full top reach is not needed, and the bottom must not
// reach into the list. Top-right cells own their own width.
const HEAD_HIT = { top: 10, bottom: 0, left: 12, right: 6 };
const CELL_HIT = { top: 10, bottom: 0, left: 0, right: 0 };   // cells touch edge to edge, so nothing extra sideways
// Search clear (inside the field) and Sort (beside it) are 14 apart: 6 + 6 of reach toward each other leaves a gap, nothing overlaps.
const SEARCH_HIT = { top: 0, bottom: 10, left: 10, right: 6 };   // clear button

// One song row. Memoized so that unrelated state changes on this screen
// (opening the queue or EQ sheet, a cover finishing loading for another
// row, the play counts arriving) do not re-render every visible row, which
// is what made the sheets stutter when they opened and closed.
const SongRow = React.memo(function SongRow({ assigning, checked, onToggle, eqName, item, art, count, showSongCovers, showPlayCount, coverShape, artistSeparator, artistDisplayJoin, theme, base, onPlay, onQueue, viz }) {
    const { songPillShadow } = usePreferences();
    const corner = useCorners();
    const rowRadius = corner('row', 12);
    return (
        <SwipeableRow onSwipeRight={() => onQueue(item)} rightColor={theme.accent} overBackSwipe edgeExclude={EDGE_SWIPE_WIDTH} dimColor={base.surface} radius={rowRadius}>
            <DimPressable style={[s.row, { backgroundColor: base.surface, borderRadius: rowRadius }, pillPad(showSongCovers), songPillShadow && COVER_SHADOW, checked && { borderWidth: 1.5, borderColor: theme.accent }]} onPress={() => (assigning ? onToggle(item) : onPlay(item))}>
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
                    <Text style={[s.rowTitle, { color: base.text }]} numberOfLines={1}>{item.ourTitle ?? item.title}</Text>
                    <ArtistText artist={item.ourArtist ?? item.artist} separators={artistSeparator} joinId={artistDisplayJoin} style={[s.rowSub, { color: base.textFaint }]} />
                </View>
                {showPlayCount && count > 0 && (
                    <Text style={[s.playCount, { color: base.textFaint }]}>{count}×</Text>
                )}
                {/* The name of this song's own EQ, small, in the top right corner (the play count does not move). */}
                {eqName ? <Text pointerEvents="none" numberOfLines={1} style={[s.eqName, { color: base.textFaint }]}>{eqName}</Text> : null}
            </DimPressable>
        </SwipeableRow>
    );
});

const s = StyleSheet.create({
    container: { flex: 1 },
    topBar: { flexDirection: 'row', alignItems: 'center', paddingTop: TOP_PAD, paddingHorizontal: 8, paddingBottom: 8 + TOP_FADE },
    topBtn: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
    // The right-hand buttons used to be 40 wide with a 6 gap and a 12-20 px hitSlop on every side, so the touch zones of
    // neighbours overlapped by 20-30 px and the later button stole the near half of the earlier one. Now the cells touch
    // edge to edge (46 = 40 + the old gap), so every point belongs to exactly one button. The group's marginRight -3
    // keeps every icon exactly where it was.
    topCell: { width: 46, height: 40, justifyContent: 'center', alignItems: 'center' },
    backIcon: { fontSize: 24 },
    eqTag: { fontSize: 16, fontWeight: "700" },
    searchBar: { flex: 1, marginHorizontal: 4, backgroundColor: '#141414', borderRadius: 10, paddingVertical: 9, paddingRight: 28, color: '#e5e5e5', fontSize: 14 },
    clearBtn: { position: 'absolute', right: 6, top: 0, bottom: 0, width: 24, justifyContent: 'center', alignItems: 'center' },
    clearBtnText: { color: '#555', fontSize: 14, fontWeight: '700' },
    coverWrap: { alignItems: 'center', paddingTop: COVER_TOP_PAD, paddingBottom: 18 },
    cover: { width: 180, height: 180, borderRadius: 16, justifyContent: 'center', alignItems: 'center' },
    coverNote: { fontSize: 60, color: 'rgba(255,255,255,0.4)' },
    actionRow: { flexDirection: 'row', justifyContent: 'center', gap: 12, paddingBottom: 22 },
    playBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 24, paddingVertical: 12, borderRadius: 24 },
    assignBar: { position: 'absolute', left: 12, right: 12 },
    eqName: { position: 'absolute', top: 11, right: 11, maxWidth: 110, fontSize: 10, opacity: 0.85 },
    assignCard: { borderWidth: 1, borderRadius: 16, padding: 12 },
    assignPill: { flex: 1, borderRadius: 12, paddingVertical: 11, alignItems: 'center' },
    assignPillText: { fontSize: 14, fontWeight: '700' },
    checkOverlay: { alignItems: 'center', justifyContent: 'center', backgroundColor: 'rgba(0,0,0,0.45)' },
    btnInner: { flexDirection: 'row', alignItems: 'center', gap: 8 },
    btnAdded: { alignItems: 'center', justifyContent: 'center' },
    playBtnText: { fontSize: 15, fontWeight: '700' },
    shuffleBtn: { flexDirection: 'row', alignItems: 'center', gap: 8, paddingHorizontal: 22, paddingVertical: 12, borderRadius: 24, borderWidth: 1.5 },
    shuffleBtnText: { fontSize: 15, fontWeight: '700' },
    titleRow: { flexDirection: 'row', alignItems: 'flex-end', paddingHorizontal: 20, paddingBottom: 10 },
    title: { color: '#f0f0f0', fontSize: 22, fontWeight: '700', letterSpacing: -0.3 },
    subtitle: { color: '#555', fontSize: 13, marginTop: 4 },
    sortBtn: { paddingHorizontal: 12, paddingVertical: 8 },
    sortBtnText: { fontSize: 13, fontWeight: '600' },
    sortRow: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 20, paddingBottom: 10, gap: 8 },
    sortChip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20, backgroundColor: '#1a1a1a' },
    sortChipText: { color: '#888', fontSize: 13, fontWeight: '600' },
    row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 14, paddingHorizontal: 20, marginHorizontal: 14, marginVertical: 2, borderRadius: 12, backgroundColor: '#0d0d0d' },
    rowTitle: { color: '#e5e5e5', fontSize: 15, fontWeight: '500' },
    rowSub: { color: '#555', fontSize: 12, marginTop: 3 },
    playCount: { color: '#333', fontSize: 12, marginLeft: 8 },
    thumb: { width: 44, height: 44, marginRight: 12, overflow: 'hidden', alignItems: 'center', justifyContent: 'center' },
    thumbImg: { width: '100%', height: '100%' },
    thumbNote: { fontSize: 18 },
});
