import React, { useState, useEffect, useRef, useMemo } from 'react';
import { View, Text, Pressable, StyleSheet, Animated, AppState, Easing } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { markMiniPlayerPainted } from '../utils/launchSignals';
import { getLyrics, peekLyrics } from '../utils/lyrics';
import { listArtUri, getCachedArtFast } from '../utils/embeddedArt';
import { prefetchCover } from '../utils/coverPrefetch';
import StableArt from './StableArt';
import EdgeView from './EdgeView';
import AudioEngine, { usePlaybackState, State, useProgress, matchProgress, noteSongShown } from '../native/AudioEngine';
import { useNavigation } from '@react-navigation/native';
import { usePlayback } from '../context/PlaybackContext';
import { useTheme } from '../context/ThemeContext';
import { usePreferences } from '../context/PreferencesContext';
import { skipWithRamp, playWithRamp, pauseWithRamp } from '../services/PlaybackService';
import { PlayIcon, PauseIcon, SkipNextIcon, SkipPrevIcon } from './Icons';
import GradientCap from './GradientCap';
import SongVisualizer from './SongVisualizer';
import DimPressable from './DimPressable';
import { squircle } from '../utils/squircle';
import ArtistText from './ArtistText';
import { PILL_H, PILL_COVER, PILL_COVER_PAD } from '../utils/layout';
import { getProgressSeed } from '../utils/progressSeed';
import useBarTiming from '../hooks/useBarTiming';
import { getDeviceOrientation, isLandscapeOrientation } from '../native/deviceOrientation';
import { useCorners } from '../utils/corners';
import { samePlayheadSong } from '../utils/playhead';
import { TouchableOpacity } from './Touchable';
import { haptic } from '../utils/haptics';

const qidOf = (s) => (s && s.qid !== undefined && s.qid !== null && s.qid !== ''
    ? s.qid : (s && s._qid !== undefined && s._qid !== null && s._qid !== '' ? s._qid : undefined));
// getProgress carries an empty id/qid while native is still loading; any identity it does
// carry (id and queue slot) must agree with the song being shown.
const matchesSong = (target, r) => {
    if (!target || !r) return false;
    const tq = qidOf(target);
    if (!target.id && !tq) return true;
    if (!r.id && !r.qid) return true;
    return samePlayheadSong(
        { id: target.id || undefined, qid: tq },
        { id: r.id || undefined, qid: r.qid || undefined },
    );
};

const TAB_BAR_HEIGHT = 49;
const ART_SIZE = PILL_COVER;   // same cover size as the song pills
const SKIP_ICON_COLOR = '#bbb'; // fixed regardless of accent, including white
// Item 8 (update 36): one song change fades title, artist, bar and cover as a
// single unit. 260 ms is the cover's existing fade length (StableArt), so the
// cover timing is not retuned; the rest now matches it.
const MINI_SWAP_MS = 260;
// How long a song change may wait for the next cover to resolve/warm. With
// the next queue item's list cover prefetched this is normally instant.
const COVER_WAIT_MS = 320;

const trackSlotKey = (t) => (t ? (t._qid ?? t.id ?? null) : null);

// The URI the mini player draws for a track: the list-size copy once known.
// Returns a string, null (known to have no cover) or undefined (not resolved yet).
async function resolveMiniArt(track) {
    if (!track) return null;
    if (track.artwork) return listArtUri(track.artwork);
    let cached;
    try { cached = await getCachedArtFast(track); } catch { cached = undefined; }
    if (cached === null) return null;
    if (cached) return listArtUri(cached);
    return undefined;
}

export default function MiniPlayer({ withTabBar = true }) {
    const navigation = useNavigation();
    const { currentTrack, playbackRate } = usePlayback();
    const { theme, base } = useTheme();
    const { coverShape, showSongCovers, artistSeparator, artistDisplayJoin, miniPlayerShadow, vizMode, playerRotation } = usePreferences();
    const corner = useCorners();
    const showViz = vizMode !== 'off';   // same setting and rules as the song lists
    const playbackState = usePlaybackState();
    const isPlaying = playbackState.state === State.Playing;
    const rawProgress = useProgress(500);
    // The MiniPlayer is always mounted while the Player screen is not, so this is the one place that sees every song
    // change and refreshes the shared matcher clock (a song shown earlier in the session came back with a stale time).
    const slotKey = currentTrack?._qid ?? currentTrack?.id;
    const shownSongRef = useRef(slotKey);
    if (shownSongRef.current !== slotKey) {
        shownSongRef.current = slotKey;
        noteSongShown(currentTrack?.id, currentTrack?._qid);
    }
    const currentTrackRef = useRef(currentTrack);
    currentTrackRef.current = currentTrack;

    // Item 8 (update 36): title, artist, bar and cover all change together
    // once the new cover is ready. `display` is what the pill is showing;
    // while the next song's cover resolves/warms it still holds the old one,
    // then the whole content crossfades in 260 ms (swap 0 -> 1).
    const [display, setDisplay] = useState(null);
    const [prevDisplay, setPrevDisplay] = useState(null);
    const displayRef = useRef(null);
    const displayKeyRef = useRef(null);
    const swap = useRef(new Animated.Value(1)).current;
    const swapAnimRef = useRef(null);
    const swapTokenRef = useRef(0);
    const shown = display ? display.track : currentTrack;
    const shownSlotKey = display ? display.key : slotKey;
    const shownArt = display ? display.art : (currentTrack?.artwork ? listArtUri(currentTrack.artwork) : null);

    // Only readings that belong to the song being shown count (a late reading
    // from before a skip used to make the bar jump to the old song's spot).
    const progress = useMemo(
        () => matchProgress(rawProgress, shown?._qid, shown?.duration, shown?.id),
        [rawProgress, shown?._qid, shown?.duration, shown?.id]
    );
    const bar = useBarTiming({
        label: 'mini',
        isPlaying,
        playbackRate,
        trackKey: shownSlotKey,
        trackId: shown?.id,
        song: shown,
        fallbackDuration: shown?.duration || 0,
    });
    const shownSnap = bar.snapshot();
    const insets = useSafeAreaInsets();

    useEffect(() => {
        if (!currentTrack) {
            swapTokenRef.current += 1;
            if (swapAnimRef.current) { swapAnimRef.current.stop(); swapAnimRef.current = null; }
            displayRef.current = null;
            displayKeyRef.current = null;
            setDisplay(null);
            setPrevDisplay(null);
            swap.setValue(1);
            return undefined;
        }
        const key = trackSlotKey(currentTrack);
        if (key === displayKeyRef.current) {
            const cur = displayRef.current;
            if (cur && cur.track !== currentTrack) {
                const art = currentTrack.artwork ? listArtUri(currentTrack.artwork) : cur.art;
                const next = { ...cur, track: currentTrack, art };
                displayRef.current = next;
                setDisplay(next);
            }
            return undefined;
        }
        let cancelled = false;
        const token = ++swapTokenRef.current;
        const nextKey = key;
        const startedAt = Date.now();
        const wait = (ms) => new Promise(r => { setTimeout(r, Math.max(0, ms)); });
        const commit = (track, art) => {
            if (cancelled || token !== swapTokenRef.current) return;
            const prev = displayRef.current;
            const prevPct = prev ? bar.pctNow() : 0;
            const entry = { key: nextKey, track, art };
            displayRef.current = entry;
            displayKeyRef.current = nextKey;
            if (!prev) { setDisplay(entry); return; }
            if (swapAnimRef.current) { swapAnimRef.current.stop(); swapAnimRef.current = null; }
            swap.setValue(0);
            setPrevDisplay({ ...prev, barPct: prevPct });
            setDisplay(entry);
            const anim = Animated.timing(swap, {
                toValue: 1, duration: MINI_SWAP_MS, easing: Easing.inOut(Easing.quad), useNativeDriver: true,
            });
            swapAnimRef.current = anim;
            anim.start(({ finished }) => {
                if (swapAnimRef.current !== anim) return;
                swapAnimRef.current = null;
                if (finished) setPrevDisplay(null);
            });
        };
        (async () => {
            let uri = await resolveMiniArt(currentTrack);
            if (cancelled) return;
            while (uri === undefined && !cancelled && Date.now() < startedAt + COVER_WAIT_MS) {
                await wait(startedAt + COVER_WAIT_MS - Date.now());
                if (cancelled) return;
                const latest = currentTrackRef.current;
                if (!latest || trackSlotKey(latest) !== nextKey) return;
                uri = await resolveMiniArt(latest);
            }
            if (cancelled) return;
            const latest = currentTrackRef.current;
            if (!latest || trackSlotKey(latest) !== nextKey) return;
            const art = uri || (latest.artwork ? listArtUri(latest.artwork) : null);
            if (art) {
                const remaining = Math.max(0, COVER_WAIT_MS - (Date.now() - startedAt));
                await Promise.race([prefetchCover(art), wait(remaining)]);
                if (cancelled) return;
            }
            commit(latest, art);
        })();
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [slotKey, currentTrack]);

    // Hand the polled reading to the playhead. Synthetic readings (stale/estimated/held/foreign) are
    // skipped there; the playhead has its own change/seed/flip rules and its own push listener.
    useEffect(() => {
        if (!shown) return;
        bar.check({ reading: progress, now: Date.now() });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [progress, shown?.id, shownSlotKey]);

    // On play/pause ask the engine for the exact spot (a pause from the lock screen or Control Center otherwise
    // left the bar a beat behind/ahead). The playhead decides whether the reading moves it.
    useEffect(() => {
        const idAtStart = shown?.id;
        if (!idAtStart) return undefined;
        const qidAtStart = shown?._qid;
        const songAtStart = { id: idAtStart, qid: qidAtStart };
        let cancelled = false;
        AudioEngine.getProgress().then(p => {
            if (cancelled || !p || !(p.duration > 0) || p.position > p.duration) return;
            if (!matchesSong(songAtStart, p)) return;
            const now = Date.now();
            bar.feed({
                id: p.id || idAtStart, qid: p.qid ?? qidAtStart,
                position: p.position, duration: p.duration, at: now,
            }, { now, allowBack: !isPlaying, source: 'engine' });
        }).catch(() => { });
        return () => { cancelled = true; };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [isPlaying, shownSlotKey]);

    // Loads the playing song's lyrics once it has played 8 seconds (songs that are skipped through cost nothing), so the
    // Player can open on them already in memory. One lookup per song, only with Auto Show Lyrics on and the app active.
    const { autoShowLyrics: prefetchAutoLyrics, lyricsMode: prefetchLyricsMode } = usePreferences();
    const playedEnough = shownSnap.position >= 8;
    const lyricsPrefetchedForRef = useRef(null);
    useEffect(() => {
        if (!currentTrack?.id || !playedEnough || !prefetchAutoLyrics || prefetchLyricsMode === 'off') return;
        if (lyricsPrefetchedForRef.current === currentTrack.id || AppState.currentState !== 'active') return;
        lyricsPrefetchedForRef.current = currentTrack.id;
        if (peekLyrics(currentTrack.id) !== undefined) return;
        const t0 = Date.now();
        const label = String(currentTrack.title || currentTrack.id).slice(0, 40);
        getLyrics(currentTrack).then(() => console.log(`[LYRICS] prefetched in ${Date.now() - t0} ms song="${label}"`)).catch(() => { });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentTrack?.id, playedEnough, prefetchAutoLyrics, prefetchLyricsMode]);

    const firstPaintRef = useRef(false);
    const lastShownRef = useRef({ key: null, position: 0, duration: 0 });
    // Tells the start screen the mini player has been drawn (one frame after its first render with a song).
    const hasTrackForSignal = !!currentTrack;
    useEffect(() => {
        if (!hasTrackForSignal) return undefined;
        const id = requestAnimationFrame(() => markMiniPlayerPainted());
        return () => cancelAnimationFrame(id);
    }, [hasTrackForSignal]);

    if (!currentTrack) return null;

    const bottom = (withTabBar ? TAB_BAR_HEIGHT : 0) + insets.bottom + 6;
    const title = currentTrack.ourTitle ?? currentTrack.title ?? '';
    const exitOpacity = swap.interpolate({ inputRange: [0, 1], outputRange: [1, 0], extrapolate: 'clamp' });
    const infoFor = (track) => {
        const t = track;
        if (!t) return null;
        return (
            <>
                <Text style={[styles.title, { color: base.text }]} numberOfLines={1}>{t.ourTitle ?? t.title ?? ''}</Text>
                <ArtistText artist={t.ourArtist ?? t.artist ?? ''} separators={artistSeparator} joinId={artistDisplayJoin} style={[styles.artist, { color: base.textFaint }]} />
            </>
        );
    };
    if (!firstPaintRef.current) {
        firstPaintRef.current = true;
        const src = !shownSnap.state ? 'none'
            : shownSnap.state.waiting ? 'none'
            : (shownSnap.state.source === 'seed' || shownSnap.state.source === 'flip') ? 'seed' : 'engine';
        console.log(`[BAR] first paint: source=${src} pos=${(shownSnap.position || 0).toFixed(2)} dur=${(shownSnap.duration || 0).toFixed(2)}`);
    }
    {
        const prevShown = lastShownRef.current;
        const loaded = isPlaying || playbackState.state === State.Ready || playbackState.state === State.Paused;
        if (loaded && prevShown.key === shownSlotKey && prevShown.position > 0.5 && (shownSnap.position || 0) <= 0.05) {
            const why = `source=${shownSnap.state?.source || 'none'} was=${prevShown.position.toFixed(2)}/${prevShown.duration.toFixed(2)} now=${(shownSnap.position || 0).toFixed(2)}/${(shownSnap.duration || 0).toFixed(2)} playing=${isPlaying} state=${playbackState.state} poll=${Number(progress.position || 0).toFixed(2)}/${Number(progress.duration || 0).toFixed(2)} stale=${!!progress.stale} estimated=${!!progress.estimated} held=${!!progress.held} seed=${getProgressSeed() ? 'yes' : 'no'}`;
            console.log(`[BAR] bar went to 0 (${why}, track=${title})`);
        }
        lastShownRef.current = { key: shownSlotKey, position: shownSnap.position || 0, duration: shownSnap.duration || 0 };
    }

    // The app stays portrait. When the phone is already sideways and the
    // Player is set to Auto, the Player opens with a short fade and draws its
    // own content rotated; nothing behind it is hidden, dimmed or moved.
    // The param only picks the open/close animation, so it is read from the
    // physical orientation at navigate time.
    const openPlayer = async () => {
        let openLandscape = false;
        let landscapeDeg = '90deg';
        if (playerRotation === 'auto' || playerRotation === 'landscape') {
            try {
                const orientation = await getDeviceOrientation();
                openLandscape = isLandscapeOrientation(orientation);
                landscapeDeg = orientation === 'landscapeRight' ? '-90deg' : '90deg';
            } catch (e) { }
            if (playerRotation === 'landscape') openLandscape = true;   // sideways even with the phone upright (it slides in from the left)
        }
        navigation.navigate('Player', openLandscape ? { openedLandscape: true, landscapeDeg } : {});
    };
    return (
        <>
        {/* The 6 px gap between the pill and the tab bar used to belong to
            whatever list row was underneath, so tapping it opened a song
            instead of the Player. This invisible full-width strip fills
            exactly that gap (not one pixel of the pill) and does the same
            thing as the pill. MiniPlayer renders after the navigator, so it
            is above every list row and receives the touch first. */}
        <Pressable
            style={{ position: 'absolute', left: 0, right: 0, height: 6, bottom: bottom - 6 }}
            onPress={() => { haptic.tap(); openPlayer(); }}
            accessibilityRole="button"
            accessibilityLabel="Open player"
        />
        <DimPressable
            style={[styles.shell, miniPlayerShadow && styles.shellShadow, { bottom, backgroundColor: base.surface, borderRadius: corner('mini', 16) }]}
            onPress={openPlayer}
        >
          {/* Outer shell carries the shadow (a shadow can't coexist with
              overflow: hidden on the same view on iOS). This inner view owns
              the outline and clips everything inside it, the gradient,
              progress fill and content, to the exact same rounded shape, so
              nothing can stop short of or poke past the outline on either
              side. */}
          <View style={[styles.container, { borderColor: theme.accentDim, backgroundColor: base.surface, borderRadius: corner('mini', 16) }, !showSongCovers && { paddingLeft: 18 }]}>
            <GradientCap color={theme.accent} height={PILL_H} style={{ opacity: 0.5 }} />
            {showViz && vizMode === 'pill' ? <SongVisualizer color={theme.accent} mode="pill" radius={corner('mini', 16)} /> : null}
            <View pointerEvents="none" style={styles.miniProgressTrack}>
                {prevDisplay && (
                    <Animated.View key={`cur-${prevDisplay.key}`} style={[StyleSheet.absoluteFill, { opacity: exitOpacity }]}>
                        <MiniProgressStatic pct={prevDisplay.barPct} color={theme.accent} />
                    </Animated.View>
                )}
                {/* Never re-keyed: replacing this view drops the bar's Animated.Value for a frame, and
                    React Native then stops its running animation. */}
                <Animated.View style={[StyleSheet.absoluteFill, { opacity: swap }]}>
                    <MiniProgressFill bar={bar} color={theme.accent} />
                </Animated.View>
            </View>
            {/* "Show Song Covers In Lists" previously only applied to All
                Songs/Playlist rows and the Queue sheet - the mini player
                always showed art regardless, unlike everywhere else covers
                appear. */}
            {showSongCovers && (
                <View style={[styles.art, { backgroundColor: base.surface, overflow: 'hidden', borderRadius: squircle(ART_SIZE, coverShape) }]}>
                    {/* One StableArt: it already cross-fades a new cover over the old one in the same 260 ms,
                        and leaves an unchanged one alone (two faded copies blinked between songs of an album). */}
                    {shownArt ? <StableArt uri={shownArt} style={{ width: '100%', height: '100%' }} resizeMode="cover" /> : null}
                    {showViz && vizMode === 'cover' ? <SongVisualizer color={theme.accent} mode="cover" radius={squircle(ART_SIZE, coverShape)} /> : null}
                </View>
            )}
            <View style={styles.info}>
                {prevDisplay && (
                    <Animated.View key={`cur-${prevDisplay.key}`} style={[StyleSheet.absoluteFill, { opacity: exitOpacity }]} pointerEvents="none">
                        {infoFor(prevDisplay.track)}
                    </Animated.View>
                )}
                <Animated.View key={`cur-${shownSlotKey}`} style={{ opacity: swap }}>
                    {infoFor(shown)}
                </Animated.View>
            </View>
            <TouchableOpacity onPress={() => skipWithRamp('prev')} style={styles.btn} hitSlop={HIT}>
                <SkipPrevIcon size={23} color={SKIP_ICON_COLOR} />
            </TouchableOpacity>
            <TouchableOpacity
                onPress={() => isPlaying ? pauseWithRamp() : playWithRamp()}
                style={styles.btn} hitSlop={HIT}
            >
                {isPlaying ? <PauseIcon size={23} color={theme.accent} /> : <PlayIcon size={21} color={theme.accent} />}
            </TouchableOpacity>
            <TouchableOpacity onPress={() => skipWithRamp('next')} style={styles.btn} hitSlop={HIT}>
                <SkipNextIcon size={23} color={SKIP_ICON_COLOR} />
            </TouchableOpacity>
          </View>
        </DimPressable>
        </>
    );
}

// Item 7 (update 36): one solid view, no image tail. The sub-pixel smoothness
// comes from EdgeView (native layer.allowsEdgeAntialiasing = YES), instead of
// the old solid fill plus tinted image strip.
// The moving progress fill. It uses the same shared timing hook as the Player's
// bar (useBarTiming: one native linear animation, age-corrected drift check,
// wake handling), so both bars move the same way. Keeps the 6 pt square fill.
function MiniProgressFill({ bar, color }) {
    const [w, setW] = useState(0);
    const pctVal = bar.value;
    const translateX = useMemo(() => pctVal.interpolate({ inputRange: [0, 1], outputRange: [-w, 0] }), [pctVal, w]);
    const opacity = useMemo(() => pctVal.interpolate({ inputRange: [0, 0.001], outputRange: [0, 1], extrapolate: 'clamp' }), [pctVal]);
    return (
        <View style={{ width: '100%', height: 6, overflow: 'hidden' }} onLayout={(e) => setW(e.nativeEvent.layout.width)}>
            {w > 0 && (
                <Animated.View style={{ height: 6, width: w, opacity, transform: [{ translateX }] }}>
                    <EdgeView style={{ position: 'absolute', left: 0, top: 0, bottom: 0, right: 0, backgroundColor: color }} />
                </Animated.View>
            )}
        </View>
    );
}

// The outgoing bar held at the progress it had when the song change started,
// fading out with the old title and cover.
function MiniProgressStatic({ pct, color }) {
    const [w, setW] = useState(0);
    const p = Math.max(0, Math.min(1, pct || 0));
    return (
        <View style={{ width: '100%', height: 6, overflow: 'hidden' }} onLayout={(e) => setW(e.nativeEvent.layout.width)}>
            {w > 0 && p > 0.001 && (
                <View style={{ height: 6, width: w, transform: [{ translateX: -w * (1 - p) }] }}>
                    <EdgeView style={{ position: 'absolute', left: 0, top: 0, bottom: 0, right: 0, backgroundColor: color }} />
                </View>
            )}
        </View>
    );
}

const HIT = { top: 16, bottom: 16, left: 16, right: 16 };

const styles = StyleSheet.create({
    shell: { position: 'absolute', left: 10, right: 10, height: PILL_H, borderRadius: 16, borderCurve: 'continuous' },
    shellShadow: { shadowColor: '#000', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.4, shadowRadius: 12 },
    container: { flex: 1, borderRadius: 16, borderCurve: 'continuous', borderWidth: 1, flexDirection: 'row', alignItems: 'center', paddingLeft: PILL_COVER_PAD - 1, paddingRight: 14, overflow: 'hidden' },
    art: { width: ART_SIZE, height: ART_SIZE, marginRight: 12, backgroundColor: '#0f0f0f', justifyContent: 'center', alignItems: 'center' },
    info: { flex: 1, marginRight: 4 },
    title: { color: '#e5e5e5', fontSize: 14, fontWeight: '600' },
    artist: { color: '#555', fontSize: 12, marginTop: 2 },
    // marginHorizontal added — the three buttons sat directly adjacent with
    // no gap at all, just their own 40px width apart, which read as too
    // close together.
    btn: { width: 40, height: 40, marginHorizontal: 3, justifyContent: 'center', alignItems: 'center' },
    miniProgressTrack: { position: 'absolute', left: 0, right: 0, bottom: 0, height: 6, backgroundColor: 'transparent' },
    miniProgressFill: { height: 6, borderRadius: 0 },
});
