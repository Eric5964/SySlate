import { holdForSwipe, releaseSwipe } from '../utils/swipeHold';
import React, { useEffect, useLayoutEffect, useState, useRef, useCallback, useMemo, startTransition } from 'react';
import { View, Text, StyleSheet, Animated, Easing, AppState, useWindowDimensions, PanResponder, StatusBar, PixelRatio } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { playerArtUri, getCachedArtFast, subscribeArtReady } from '../utils/embeddedArt';
import StableArt from '../components/StableArt';
import MaskedView from '@react-native-masked-view/masked-view';
import { LinearGradient } from 'expo-linear-gradient';
import AudioEngine, { useProgress, usePlaybackState, matchProgress, noteSongShown, State } from '../native/AudioEngine';
import { useNavigation, useRoute } from '@react-navigation/native';
import { TransitionPresets } from '@react-navigation/stack';
import { liteMotion } from '../utils/liteMotion';
import { usePlayback } from '../context/PlaybackContext';
import { useLibrary } from '../context/LibraryContext';
import { usePreferences } from '../context/PreferencesContext';
import ArtistText from '../components/ArtistText';
import { getLyrics, activeLyricIndex, peekLyrics, forgetBackgroundMisses } from '../utils/lyrics';
import { steadyPosition, lyricsStartAtTop } from '../utils/playheadRules';
import { lyricMetrics } from '../utils/lyricSize';
import { isNeutralColor } from '../utils/color';
import { withGapRows } from '../utils/pipData';
import { togglePip, subscribePip, isPipArmed, pipSupported } from '../services/pip';
import { lyricsLayoutKey, getCachedLyricsLayout, saveLyricsRowLayout, lyricsRowTarget } from '../utils/lyricsLayout';
import { useTheme } from '../context/ThemeContext';
import { skipWithRamp, playWithRamp, pauseWithRamp, isTransitionLocked } from '../services/PlaybackService';
import { PlayIcon, PauseIcon, SkipNextIcon, SkipPrevIcon, ShuffleIcon, LoopIcon, MenuBarsIcon, MoonIcon, PipIcon } from '../components/Icons';
import SleepTimerSheet from '../components/SleepTimerSheet';
import { PanGestureHandler, TapGestureHandler, State as GHState } from 'react-native-gesture-handler';
import EQModal from '../components/EQModal';
import QueueModal from '../components/QueueModal';
import ScreenBackground from '../components/ScreenBackground';
import GradientCap from '../components/GradientCap';
import DJDisc from '../components/DJDisc';
import PlaybackSpeedSheet, { formatSpeed } from '../components/PlaybackSpeedSheet';
import { squircle, cardRadius } from '../utils/squircle';
import SongVisualizer from '../components/SongVisualizer';
import { mixHex } from '../utils/color';
import { getPlayCounts, peekPlayCount, playCountKey, playCountKeyN, subscribePlayCount } from '../utils/storage';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { BACK_GESTURE_VELOCITY_IMPACT, useTopPad } from '../utils/layout';
import { sidewaysSpringConfig, sidewaysTransitionSpec } from '../utils/landscapeSpring';
import useDeviceOrientation from '../hooks/useDeviceOrientation';
import { isLandscapeOrientation } from '../native/deviceOrientation';
import { useCardAnimation } from '@react-navigation/stack';
import { PlayerFrameContext } from '../context/PlayerFrameContext';
import { logWake, msSinceActive } from '../utils/wakeWindow';
import useBarTiming from '../hooks/useBarTiming';
import { samePlayheadSong } from '../utils/playhead';
import { TouchableOpacity } from '../components/Touchable';
import { haptic } from '../utils/haptics';

const qidOf = (s) => (s && s.qid !== undefined && s.qid !== null && s.qid !== ''
    ? s.qid : (s && s._qid !== undefined && s._qid !== null && s._qid !== '' ? s._qid : undefined));
// A reading from getProgress carries an empty id/qid while loading; any identity it does carry
// (id and queue slot) must match the song on screen.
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

// Player view fades (disc, cover, lyrics, visualizer): one soft cross-fade, both directions together.
const VIEW_FADE_MS = 350;
// Item 8 (update 36): the Player's title, artist and bar fade with the cover on a song change (same 260 ms fade
// as StableArt and the mini player), waiting at most this long for the new cover to be ready.
const TRACK_SWAP_MS = 260;
const TRACK_COVER_WAIT_MS = 320;

const CONTENT_MAX = 640;
// Opening/closing the Player while it is drawn sideways: slide along the
// screen's logical bottom, which is a physical side edge. '90deg' comes from
// and leaves through the physical LEFT, '-90deg' through the physical RIGHT.
// Same duration/easing as the portrait slide. These mirror App.js.
const playerLandscapeSlide = (deg) => ({ current, layouts: { screen } }) => {
    const from = deg === '-90deg' ? screen.width : -screen.width;
    return {
        cardStyle: {
            transform: [{ translateX: current.progress.interpolate({ inputRange: [0, 1], outputRange: [from, 0], extrapolate: 'clamp' }) }],
        },
    };
};
const playerSlideLite = ({ current, inverted, layouts: { screen } }) => ({
    cardStyle: {
        transform: [{ translateY: Animated.multiply(current.progress.interpolate({ inputRange: [0, 1], outputRange: [screen.height, 0], extrapolate: 'clamp' }), inverted) }],
    },
});

// The elapsed time, read from the one playhead (the same position the bar and the lyrics use).
// In its own small component so only this text re-renders on its 200 ms tick while playing.
const LiveTime = React.memo(function LiveTime({ getPosition, playing, style }) {
    const [, tick] = useState(0);
    useEffect(() => {
        if (!playing) return undefined;
        // Nobody sees the clock while the app is in the background (screen off): skip the re-render, the next tick after waking catches up.
        const t = setInterval(() => { if (AppState.currentState !== 'background') tick(x => x + 1); }, 200);
        return () => clearInterval(t);
    }, [playing]);
    return <Text style={style}>{fmt(getPosition ? getPosition() : 0)}</Text>;
});

function fmt(sec) {
    // A position a hair below zero (a song just starting) used to print as "-1:-1".
    if (!sec || isNaN(sec) || sec < 0) return '0:00';
    return `${Math.floor(sec / 60)}:${String(Math.floor(sec % 60)).padStart(2, '0')}`;
}

// The lyrics box fades its top and bottom edges by MASKING the text, not by painting
// background-coloured bands over it: with a background picture on, those bands hid the
// picture and read as solid strips. The mask is one gradient layer: transparent at both edges, opaque in the
// middle (only its alpha counts, so the picture and the text behind show through as they are). It is static, so
// scrolling only moves the text underneath it.
// The fade is long (160 px, at most 40% of the box at each edge) and its curve is a smootherstep sampled at 13 points, so the
// text eases out over a wide area with no visible start or end of the fade.
const LYRICS_FADE_PX = 160;
const FADE_STEPS = 12;
const SMOOTH = Array.from({ length: FADE_STEPS + 1 }, (_, i) => { const t = i / FADE_STEPS; return t * t * t * (t * (6 * t - 15) + 10); });
function LyricsFadeMask({ height }) {
    const f = Math.min(LYRICS_FADE_PX, Math.max(12, height * 0.4)) / height;   // the fade's share of the box
    const colors = [...SMOOTH, ...[...SMOOTH].reverse()].map(a => `rgba(0, 0, 0, ${a.toFixed(4)})`);
    const locations = [...SMOOTH.map((_, i) => f * (i / FADE_STEPS)), ...SMOOTH.map((_, i) => 1 - f + f * (i / FADE_STEPS))];
    return <LinearGradient colors={colors} locations={locations} style={{ flex: 1 }} />;
}

export default function PlayerScreen() {
    const navigation = useNavigation();
    const route = useRoute();
    // Lyric geometry for the chosen size. Lyric text also follows the phone's Text Size setting; the rows are fixed
    // height, so the font and row height are scaled together here instead of letting each Text scale on its own.
    const { lyricsSize } = usePreferences();
    const [pipOn, setPipOn] = useState(isPipArmed);
    useEffect(() => { setPipOn(isPipArmed()); return subscribePip(setPipOn); }, []);
    const {
        fs: LYR_FS, lh: LYR_LH, half: LYR_HALF, margin: LYR_MARGIN, halfRow: LYR_HALF_ROW,
        arrowFs: LYR_ARROW_FS, arrowLh: LYR_ARROW_LH,
    } = lyricMetrics(lyricsSize, PixelRatio.getFontScale());
    const { playlist } = route.params ?? {};
    const { theme, base } = useTheme();
    const insets = useSafeAreaInsets();
    const { width: winW, height: winH } = useWindowDimensions();
    const setPlayerOptions = useCallback((opts, caller) => {
        if (Object.prototype.hasOwnProperty.call(opts, 'gestureEnabled')) {
            console.log(`[GESTURE] setOptions gestureEnabled=${opts.gestureEnabled} caller=${caller} (active ${msSinceActive()}ms ago)`);
        }
        navigation.setOptions(opts);
    }, [navigation]);
    // The app is portrait-only now: P_W/P_H are the device's portrait width
    // and height and never change while the Player is open. The cover keeps
    // the same size in both arrangements (a rotated Player doesn't resize
    // anything, it only draws the content sideways).
    const P_W = Math.min(winW, winH);
    const P_H = Math.max(winW, winH);
    // Same sideways spring everywhere: the portrait one scaled to the short side
    // (see utils/landscapeSpring.js), used by the navigator and the swipe dismiss.
    const landscapeSpring = useMemo(() => sidewaysSpringConfig(P_W, P_H), [P_W, P_H]);
    const playerLandscapeSpec = useMemo(() => sidewaysTransitionSpec(P_W, P_H), [P_W, P_H]);
    // Phones: the cover fills the width (as always). Tablets: COVER would be taller than the room above the
    // controls, so the cover is limited by the screen height, and the info / progress / buttons stay a readable width.
    // Short phones (iPhone 7 / SE: 375x667): the stack around the cover (top bar, title, bar, buttons, bottom margin) needs about 375pt plus the top padding and the bottom inset, so the
    // cover is limited by the height that is left, or the bottom of the Player ran off the screen. Tall phones are unchanged.
    const topPad = useTopPad(true);
    const COVER = P_W >= 600
        ? Math.round(Math.min(P_W - 56, P_H * 0.42, 560))
        : Math.round(Math.min(P_W - 56, Math.max(190, P_H - topPad - insets.bottom - 375)));
    const CONTENT_W = Math.min(P_W, CONTENT_MAX);
    const lyricNeutral = isNeutralColor(theme.accent);
    const lyricActiveColor = lyricNeutral ? base.text : theme.accent;
    const lyricIdleColor = lyricNeutral ? base.textFaint : base.textDim;
    // Turned-off buttons (shuffle, loop, sleep timer, speed at 1x) get their own color, clearly
    // further from the "on" color than the artist / small text gray (base.textFaint), which stays
    // as it is. Dark themes: darker than that gray. Light themes: lighter.
    const offColor = mixHex(base.textFaint, base.bg, 0.5);

    const {
        currentPlaylist, queueSource, playbackRate, currentTrack, shuffleOn, singleLoop, libraryFor,
        loadPlaylist, toggleShuffle, toggleSingleLoop, isPlaylistActionInFlight,
        sleepTimerEndAt, sleepAtTrackEnd,
    } = usePlayback();
    // Last resort for the top label: a song that is not in the loaded playlist and has no
    // remembered source (e.g. queued before the app was last restarted) is named after a
    // playlist that contains it, instead of a generic "Now Playing".
    const { playlists: libraryPlaylists } = useLibrary();
    const curId = currentTrack?.id;
    const homePlaylistName = React.useMemo(() => {
        if (!curId || !Array.isArray(libraryPlaylists)) return null;
        for (const p of libraryPlaylists) {
            if (p?.songs?.some(x => x.id === curId)) return p.name;
        }
        return null;
    }, [curId, libraryPlaylists]);

    // The length of the song as remembered from an earlier reading, shown while the player has not reported one yet
    // (right after a tap the time used to read 0:00 / 0:00 for about a second).
    // Kept with the song it belongs to: right after a change the old song's length was still here, for the new song.
    const [knownDurFor, setKnownDurFor] = useState({ id: null, d: 0 });
    const knownDur = knownDurFor.id === currentTrack?.id ? knownDurFor.d : 0;
    useEffect(() => {
        let c = false;
        if (!currentTrack) return undefined;
        const id = currentTrack.id;
        AsyncStorage.getItem('pdur:' + playCountKey(currentTrack).slice(4)).then(v => { if (!c) setKnownDurFor({ id, d: parseFloat(v) || 0 }); }).catch(() => { });
        return () => { c = true; };
    }, [currentTrack?.id]);
    const rawProgress = useProgress(500);
    // Before matching: tell the matcher this song has only just been put on screen (during render on purpose).
    const shownSongRef = useRef(currentTrack?._qid ?? currentTrack?.id);
    if (shownSongRef.current !== (currentTrack?._qid ?? currentTrack?.id)) {
        shownSongRef.current = currentTrack?._qid ?? currentTrack?.id;
        noteSongShown(currentTrack?.id, currentTrack?._qid);
    }
    // Only readings that belong to the song being shown count (a late reading
    // from before a skip used to drag the bar to the old song's spot).
    const progress = useMemo(
        () => matchProgress(rawProgress, currentTrack?._qid, currentTrack?.duration || knownDur, currentTrack?.id),
        [rawProgress, currentTrack?._qid, currentTrack?.duration, currentTrack?.id, knownDur]
    );
    // Only true right after the CURRENTLY-PLAYING track actually changes —
    // not on every mount. Before, this effect fired on mount regardless of
    // whether currentTrack.id had genuinely changed (that's just how effects
    // work on the dependency they're given), which is why opening the player
    // — even mid-song — briefly showed 0:00 before jumping to the real
    // position. prevTrackIdRef starts equal to the first render's id, so the
    // mount case is a no-op; only a later, real change fires this.
    // The song's SLOT (the per-play _qid), not just its file id: the same song can sit in the queue twice (a Priority copy next to
    // the original), and a change from one copy to the other has to count as a song change for the bar, or the bar stayed full
    // for up to half a second and then jumped back.
    const slotKey = currentTrack?._qid ?? currentTrack?.id;
    const playbackState = usePlaybackState();
    const isPlaying = playbackState.state === State.Playing;

    // const [showEQ, setShowEQ] = useState(false); // EQ hidden
    const [showQueue, setShowQueue] = useState(false);
    const [showSleepTimer, setShowSleepTimer] = useState(false);
    const [showSpeed, setShowSpeed] = useState(false);
    // Two-line titles grow UPWARD from the one-line position, so nothing else
    // on the Player moves. titleLines/titleLineH come from the title's own
    // layout and only drive how far the Show Lyrics/Disc button lifts.
    const [titleLines, setTitleLines] = useState(1);
    const [titleLineH, setTitleLineH] = useState(27);
    const [showEQ, setShowEQ] = useState(false);
    const [pc, setPc] = useState({ id: null, n: 0 });
    // This used to be its own local `useState(true)`, loaded once on mount
    // via getShowPlayCount() and never touched again — every OTHER screen
    // (All Songs, Playlist Detail, Queue) reads this from the shared
    // PreferencesContext specifically so a toggle in Settings reaches an
    // already-mounted screen immediately (see that context's own comment).
    // Player being the one screen that kept its own stale local copy meant
    // it just wouldn't notice a toggle flip while already open — since
    // Player tends to stay mounted for the whole session, this is likely
    // why play count looked "off" here even after confirming the actual
    // preference was on.
    const { playerVizCover, playerVizBehind, showPlayCount, artistSeparator, lyricsResyncSec, lyricsOffsetSec, lyricsGapSec, lyricsArrows, coverShape, showPlayerCover, coverShadow, lyricsScrollLocked, lyricsOverCover, coverUnderEffect, artistDisplayJoin, lyricsMode, djDisc, djDiscType, djDiscAssist, discSpinOn, djDiscTouch, autoShowLyrics, autoShowDisc, discRpmValue, playerOutline, playerBtns, crossfadeEnabled, crossfadeDuration, crossfadeDurationEndOfTrack, playerRotation, statusBar } = usePreferences();

    // The app never rotates. When the phone is physically sideways and the
    // Player's rotation setting is Auto, the Player draws its content rotated
    // 90 degrees inside a frame whose logical width/height are swapped. The
    // frame flip happens under a short veil; nothing outside the Player
    // changes, moves, dims or fades.
    const deviceOrientation = useDeviceOrientation();
    // "Hide in Player": the status bar goes away once the Player is about halfway open and comes back once it is about
    // halfway closed (the card's own progress, so a swipe-down close follows the finger too).
    const cardAnim = useCardAnimation();
    const [barPastHalf, setBarPastHalf] = useState(false);
    useEffect(() => {
        const prog = cardAnim?.current?.progress;
        if (!prog || typeof prog.addListener !== 'function') { setBarPastHalf(true); return undefined; }
        const id = prog.addListener(({ value }) => { const past = value > 0.5; setBarPastHalf(prev => (prev === past ? prev : past)); });
        return () => prog.removeListener(id);
    }, [cardAnim]);
    // 'landscape' always draws the Player sideways: when the phone is upright or flat it keeps the last sideways direction.
    const lastLandscapeRef = useRef(route.params?.landscapeDeg === '-90deg' ? 'landscapeRight' : 'landscapeLeft');
    if (isLandscapeOrientation(deviceOrientation)) lastLandscapeRef.current = deviceOrientation;
    const wantRotated = playerRotation === 'landscape' || (playerRotation === 'auto' && isLandscapeOrientation(deviceOrientation));
    const rotationSource = (playerRotation === 'landscape' && !isLandscapeOrientation(deviceOrientation)) ? lastLandscapeRef.current : deviceOrientation;
    const wantDeg = rotationSource === 'landscapeRight' ? '-90deg' : '90deg';
    const [frameRotated, setFrameRotated] = useState(wantRotated);
    const [frameDeg, setFrameDeg] = useState(wantDeg);
    const frameRotatedRef = useRef(frameRotated);
    frameRotatedRef.current = frameRotated;
    const frameDegRef = useRef(frameDeg);
    frameDegRef.current = frameDeg;
    const P_WRef = useRef(P_W);
    P_WRef.current = P_W;
    // The veil is inside the Player frame: fade it in (~90 ms), swap the
    // arrangement underneath, fade it out (~160 ms). Never outside the Player.
    const rotationVeil = useRef(new Animated.Value(0)).current;
    useEffect(() => {
        if (frameRotatedRef.current === wantRotated && frameDegRef.current === wantDeg) return undefined;
        rotationVeil.stopAnimation();
        let cancelled = false;
        Animated.timing(rotationVeil, { toValue: 1, duration: 90, useNativeDriver: true }).start(({ finished }) => {
            if (!finished || cancelled) return;
            setFrameRotated(wantRotated);
            setFrameDeg(wantDeg);
            Animated.timing(rotationVeil, { toValue: 0, duration: 160, useNativeDriver: true }).start();
        });
        return () => { cancelled = true; };
    }, [wantRotated, wantDeg, rotationVeil]);
    // Virtual insets of the rotated frame: the notch/home area moves to the
    // logical left/right sides, while the logical top/bottom get a small
    // fixed breathing room.
    const fInset = frameRotated
        ? { top: 16, bottom: 16, left: insets.top, right: insets.top }
        : insets;
    const frameW = frameRotated ? P_H : P_W;
    const frameH = frameRotated ? P_W : P_H;
    // The cover keeps its portrait size and is vertically centred in the
    // logical frame; the right column starts one 24 pt gap after it and is
    // one single absolutely-positioned column (top buttons / info+progress /
    // controls) exactly as tall as the cover.
    // Centred between the two real edges of the screen (not between the top and the bottom inset), so the cover, the disc and
    // the lyrics box have the same space above and below.
    const landscapeCoverTop = Math.max(fInset.top, Math.round((frameH - COVER) / 2));
    const rightColumnLeft = fInset.left + COVER + 44;
    const rightColumnRight = fInset.right + 16;
    const landscapeVizTop = Math.round(landscapeCoverTop + COVER / 2);
    const frameValue = useMemo(() => ({
        rotated: frameRotated,
        width: frameW,
        height: frameH,
        insets: fInset,
        deg: frameDeg,
    }), [frameRotated, frameW, frameH, fInset.top, fInset.bottom, fInset.left, fInset.right, frameDeg]);
    // A sideways frame never uses the navigator's screen-axis dismiss gesture.
    // It enters/leaves with a slide along its logical bottom (a physical side
    // edge), and the route param tells App.js which side, so a frame flip while
    // the screen is open updates the direction too. Back in portrait the
    // ordinary transition is restored, so closing while upright still slides
    // down as it always has.
    useEffect(() => {
        navigation.setParams({ openedLandscape: frameRotated, landscapeDeg: frameRotated ? frameDeg : undefined });
        if (frameRotated) {
            setPlayerOptions({
                gestureEnabled: false,
                detachPreviousScreen: false,
                cardStyleInterpolator: playerLandscapeSlide(frameDeg),
                transitionSpec: playerLandscapeSpec,
            }, 'frameRotation landscape');
            return;
        }
        setPlayerOptions({
            ...TransitionPresets.ModalSlideFromBottomIOS,
            detachPreviousScreen: true,
            cardStyleInterpolator: liteMotion.on
                ? playerSlideLite
                : TransitionPresets.ModalSlideFromBottomIOS.cardStyleInterpolator,
            gestureEnabled: !showQueueRef.current,
            gestureResponseDistance: P_H,
            gestureVelocityImpact: BACK_GESTURE_VELOCITY_IMPACT,
        }, 'frameRotation portrait');
    }, [frameRotated, frameDeg, navigation, P_H, playerLandscapeSpec, setPlayerOptions]);

    // The count is credited once a song passes half way, so the shown count is read again
    // at that moment (it used to stay stale until the next song). The `cancelled` flag stops a
    // slow read for the previous song from landing on the new one after a quick skip.
    const pastHalf = progress.duration > 0 && progress.position / progress.duration >= 0.5;
    // Where the visualizer behind the controls starts: halfway between the bottom of the cover and the top of the title.
    // The cover, the title group and the title row each report their own position inside their parent;
    // the pieces are added up here once all four are known.
    const [vizTop, setVizTop] = useState(null);
    const vizLay = useRef({ artBottom: null, wrapY: null, groupY: null, infoY: null });
    const recomputeVizTop = () => {
        const l = vizLay.current;
        if (l.artBottom == null || l.wrapY == null || l.groupY == null || l.infoY == null) return;
        const titleTop = l.wrapY + l.groupY + l.infoY;
        const top = Math.max(0, Math.round((l.artBottom + titleTop) / 2));
        setVizTop(prev => (prev === top ? prev : top));
    };
    useEffect(() => {
        if (!currentTrack?.id) { setPc({ id: null, n: 0 }); return; }
        let cancelled = false;
        const id = currentTrack.id;
        const t = setTimeout(() => {
            // Looked up with the library's copy of the song, the same one the lists use, so the number here
            // and the number in the list are always the same one.
            const lib = (libraryFor && libraryFor(currentTrack)) || currentTrack;
            getPlayCounts([lib]).then(counts => { if (!cancelled) setPc({ id, n: counts[lib.id] ?? 0 }); });
        }, pastHalf ? 400 : 0);
        return () => { cancelled = true; clearTimeout(t); };
    }, [currentTrack?.id, pastHalf, libraryFor]);

    // Show the new count the moment this song's play is counted.
    useEffect(() => subscribePlayCount(({ key, n, counts, reset }) => {
        if (reset) { if (currentTrack?.id) setPc({ id: currentTrack.id, n: 0 }); return; }
        const lib = (libraryFor && libraryFor(currentTrack)) || currentTrack;
        if (counts) {
            const hit = [playCountKey(lib), playCountKeyN(lib)].find(k => counts[k] !== undefined);
            if (currentTrack?.id && hit !== undefined) setPc({ id: currentTrack.id, n: counts[hit] });
            return;
        }
        if (currentTrack?.id && (playCountKey(lib) === key || playCountKeyN(lib) === key)) setPc({ id: currentTrack.id, n });
    }), [currentTrack, libraryFor]);

    const shownCount = pc.id === currentTrack?.id ? pc.n : (peekPlayCount(currentTrack?.id) ?? 0);
    const progressRef = useRef(null);
    const controlsRef = useRef(null);
    // The rotated Player content lives inside this frame. Measuring relative
    // to it gives logical (unrotated) coordinates for the progress bar and
    // the controls row, which is what the sideways layout needs.
    const frameRef = useRef(null);
    const progressLayout = useRef({ x: 28, y: 0, width: CONTENT_W - 56, height: 0 });
    const [dragRatio, setDragRatio] = useState(null);
    const [barW, setBarW] = useState(CONTENT_W - 56);
    const seekChainRef = useRef(Promise.resolve());
    const latestSeekRatioRef = useRef(null);
    const clearDragTimer = useRef(null);
    const committedRef = useRef(false);
    const gestureTrackIdRef = useRef(null);
    // Real cause of "the progress bar moves with my taps/drags but never
    // actually seeks, then snaps back" (no [SEEK-DEBUG] line ever appeared
    // in a real capture — the commit was being dropped BEFORE reaching
    // seekTo): the gesture handlers below are created once (useRef(...)
    // .current, deliberately, to stay referentially stable mid-gesture) so
    // anything they read directly from render scope is frozen at whatever
    // it was on the FIRST render. gestureTrackIdRef was being set from that
    // frozen currentTrack, while onScrub's "did the track change while you
    // were dragging?" check compares it against the CURRENT one — so as
    // soon as the playing track differed from whatever was loaded when this
    // screen first mounted, every seek got dropped as "track changed under
    // us". Taps were worse: they never set gestureTrackIdRef at all (null
    // -> always "changed") and never reset committedRef either. This ref is
    // refreshed every render, so the stable handlers can read it fresh.
    const nowTrackIdRef = useRef(currentTrack?._qid ?? currentTrack?.id ?? null);
    nowTrackIdRef.current = currentTrack?._qid ?? currentTrack?.id ?? null;
    // Set whenever the lyrics view's active line is about to move for a
    // reason OTHER than natural playback advancing one line at a time — a
    // manual seek (below) or a track change (see the lyrics reset effect
    // further down). Both are "jumps": the correct line could be anywhere
    // in the list, so the scroll should SNAP straight there, not animate
    // through everything in between the way a normal line-to-line advance
    // does. Consumed (and cleared) by the scroll-to-line effect itself.
    const lyricsJustJumpedRef = useRef(false);
    // Set on commit to the ratio we just asked the native side to seek to;
    // cleared once the polled position actually agrees (see the
    // convergence effect below) rather than on a fixed timer. See onScrub's
    // commit branch for why the fixed timer this replaced caused a visible
    // "jumps back" glitch.
    const pendingSeekRatioRef = useRef(null);
    // See the dedup check in onScrub's commit branch — tracks the last
    // ratio/time a native seekTo actually fired for.
    const lastNativeSeekRef = useRef({ ratio: -1, at: 0 });
    // Where the lyrics should be right after a seek is released: the target itself, immediately, instead of waiting for the
    // next position reading (which can still be the pre-seek one). Cleared after a moment, when real readings are trusted again.
    const [lyricSeek, setLyricSeek] = useState(null);   // { id, pos, at }
    const lyricSeekRef = useRef(null);
    lyricSeekRef.current = lyricSeek;
    // Backstop: if no terminal gesture state ever arrives after a touch
    // starts (this has been the recurring symptom — the bar freezes and
    // STAYS frozen, even across later songs, only unstuck by a real drag),
    // force a commit anyway after 500ms so a touch can never leave dragRatio
    // stuck forever. This doesn't depend on correctly diagnosing which
    // gesture-handler state transition is or isn't firing.
    const stuckSafetyTimer = useRef(null);
    // True from the first scrub move until its release is committed. A position reading that landed in that gap used to
    // restart the bar at the song's real spot for one frame (the "jump back" flash right after grabbing the bar).
    const scrubHoldRef = useRef(false);
    const lastTouchPoint = useRef({ x: 0, y: 0 });
    const P_HRef = useRef(P_H);
    P_HRef.current = P_H;

    // One playhead (step 3): the bar's native animation starts from its position and corrects to it,
    // and the time label and lyrics read the same position.
    const bar = useBarTiming({
        label: 'main',
        initial: 0,
        isPlaying,
        playbackRate,
        trackKey: slotKey,
        trackId: currentTrack?.id,
        song: currentTrack,
        fallbackDuration: currentTrack?.duration || knownDur,
    });
    const animPct = bar.value;
    const stopAnim = bar.stop;
    const playheadSnap = bar.snapshot();
    const playheadPos = playheadSnap.position;
    const playheadDur = playheadSnap.duration;

    // Item 8 (update 36): title, artist and bar are drawn for `infoDisplay`. On a song change the old ones stay
    // until the new cover starts fading in (or the short wait ends), then all of them crossfade together in 260 ms.
    // The real timing bar, seeking and playhead stay on currentTrack; only the visible layer is held.
    const [infoDisplay, setInfoDisplay] = useState(() => ({ key: slotKey, track: currentTrack }));
    const [infoPrev, setInfoPrev] = useState(null);
    const infoDisplayRef = useRef({ key: slotKey, track: currentTrack });
    const infoSwap = useRef(new Animated.Value(1)).current;
    const infoExit = useMemo(() => infoSwap.interpolate({ inputRange: [0, 1], outputRange: [1, 0], extrapolate: 'clamp' }), [infoSwap]);
    const infoSwapAnimRef = useRef(null);
    const infoPendingRef = useRef(null);   // { art, timer } while a change waits for its cover
    const infoHeldRef = useRef(null);      // the outgoing song's title, bar and times
    const infoBarSnapRef = useRef(null);   // the bar as of the last commit (written after the swap effect below)

    // A layout swap (portrait <-> rotated frame) or a width change gives the
    // bar a new native view / a new pixel scale. Re-anchor from the playhead
    // (or the engine's real position when paused) so the new view carries on.
    const reanchorBar = (fromEngineIfIdle = false) => {
        if (scrubHoldRef.current) return;
        bar.reanchor('reanchor', fromEngineIfIdle);
    };

    // After a frame swap the bar has just been laid out in its new place.
    // Wait one tick so the new native view exists, then re-anchor it.
    useEffect(() => {
        const t = setTimeout(() => reanchorBar(true), 0);
        return () => clearTimeout(t);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [frameRotated, frameDeg]);

    // --- DJ disc scratch -> progress bar -------------------------------
    // While the disc is scratched the real-time bar is stopped and follows
    // the disc's own position. When the finger lifts the bar is held where it
    // was until the native hand-over confirms the final position, then it is
    // snapped there (under 0.25 s) or glided there in 150 ms, and real time
    // resumes. It never races to catch up.
    const scratchBarRef = useRef(false);
    const scratchTrackRef = useRef(null);
    const scratchWatchdogRef = useRef(null);
    const discWatchActiveRef = useRef(false);
    const handleScratchStart = () => {
        scratchBarRef.current = true;
        scratchTrackRef.current = slotKey;
        clearTimeout(discResyncTimer.current);
        discResyncTimer.current = null;
        bar.setHold(true);
        stopAnim();
        syncPausedUntil.current = Number.MAX_SAFE_INTEGER;
        clearTimeout(scratchWatchdogRef.current);
        // If the touch ends before the disc hold takes effect and no native hand-over arrives,
        // this releases the bar instead of leaving it held forever.
        scratchWatchdogRef.current = setTimeout(() => {
            scratchWatchdogRef.current = null;
            if (!scratchBarRef.current || discHeldRef.current || discWatchActiveRef.current) return;
            scratchBarRef.current = false;
            syncPausedUntil.current = Date.now() + 250;
            bar.setHold(false);
            reanchorBar(true);
        }, 1500);
    };
    const handleScratchProgress = (seconds) => {
        if (!scratchBarRef.current) return;
        const dur = playheadDur > 0 ? playheadDur : (bar.durationNow() || progress.duration || knownDur);
        if (!(dur > 0) || !Number.isFinite(seconds)) return;
        const now = Date.now();
        // The time label and lyrics follow the same spot while the scratch moves.
        bar.feed({
            id: currentTrack?.id, qid: currentTrack?._qid,
            position: Math.max(0, Math.min(dur, seconds)), duration: dur, at: now,
        }, { now, allowBack: true, source: 'scratch' });
        const pct = Math.max(0, Math.min(1, seconds / dur));
        bar.place(pct);
    };
    const handleScratchRelease = () => {
        // The bar stays exactly where the disc left it (held), including
        // through the release ease, until the native hand-over answers.
    };
    const handleScratchEnd = (finalSec) => {
        if (!scratchBarRef.current) return;
        scratchBarRef.current = false;
        clearTimeout(discResyncTimer.current);
        clearTimeout(scratchWatchdogRef.current);
        scratchWatchdogRef.current = null;
        if (scratchTrackRef.current !== slotKey) {
            syncPausedUntil.current = 0;
            bar.setHold(false);
            return;   // the song-change path owns the bar now
        }
        syncPausedUntil.current = Date.now() + 250;
        const dur = playheadDur > 0 ? playheadDur : (bar.durationNow() || progress.duration || knownDur);
        if (!(dur > 0) || !(finalSec >= 0)) { bar.setHold(false); reanchorBar(true); return; }
        // The playhead moves to the hand-over spot, the bar snaps or glides there, and
        // real time resumes from the playhead.
        bar.settleTo(finalSec, { at: Date.now(), reason: 'scratch' });
    };

    const measureProgress = () => {
        const node = progressRef.current;
        if (!node) return;
        if (frameRotatedRef.current && frameRef.current) {
            node.measureLayout(frameRef.current, (x, y, w, h) => {
                if (w > 0) progressLayout.current = { x, y, width: w, height: h };
            }, () => { });
            return;
        }
        node.measure((_x, _y, w, h, pageX, pageY) => {
            if (w > 0) progressLayout.current = { x: pageX, y: pageY, width: w, height: h };
        });
    };

    // RN reports absolute screen coordinates. Inside the rotated frame the
    // logical bar runs along the physical screen's other axis, so the touch
    // is mapped back into the frame before it is turned into a ratio:
    //   90deg:  logicalX = screenY
    //  -90deg:  logicalX = frameWidth - screenY   (frameWidth = portrait height)
    const screenToLogicalX = (sx, sy) => {
        if (!frameRotatedRef.current) return sx;
        return frameDegRef.current === '-90deg' ? P_HRef.current - sy : sy;
    };

    const touchToRatio = (absoluteX, absoluteY) => Math.max(0.002, Math.min(0.99,
        (screenToLogicalX(absoluteX, absoluteY) - progressLayout.current.x) / progressLayout.current.width
    ));

    // A gesture that was taken over (a vertical swipe starting on the bar closes the screen instead) must not seek: since the
    // scrub only starts once the pan has really moved sideways, such a gesture never touches dragRatio in the first place.

    const onScrub = (absoluteX, absoluteY, commit, src) => {
        if (commit) scrubHoldRef.current = false;
        // Already committed this gesture (the safety timer, or the tap handler): a second commit leaves the bar alone
        // (it used to stop the bar at the touch spot until the next poll).
        if (commit && committedRef.current) { console.log('[SEEK-DEBUG] commit ignored: already committed this gesture'); bar.setHold(false); if (pendingSeekRatioRef.current === null) setDragRatio(null); return; }
        // A release or a safety timer that lands on the spot the last seek went to is a repeat. It used to run the lines
        // below first (hold the time text, STOP the bar, move it to the touch spot) and only then notice it was a
        // repeat, so every release left the bar stopped at the spot, 0:00 when released at the start, until the next
        // poll started it again from the real position: the bar sat still and then jumped.
        if (commit && (src === 'timer' || src === 'end')) {
            const lastSeek = lastNativeSeekRef.current;
            const repeatId = currentTrack?._qid ?? currentTrack?.id ?? null;
            if (Math.abs(touchToRatio(absoluteX, absoluteY) - lastSeek.ratio) < 0.005 && lastSeek.id === repeatId && Date.now() - lastSeek.at < 350) {
                console.log('[SEEK-DEBUG] commit skipped: same spot as the seek just made', { src });
                committedRef.current = true;
                clearTimeout(stuckSafetyTimer.current);
                bar.setHold(false);
                if (pendingSeekRatioRef.current === null) setDragRatio(null);
                return;
            }
        }
        lastTouchPoint.current = { x: absoluteX, y: absoluteY };
        const ratio = touchToRatio(absoluteX, absoluteY);
        scrubHoldRef.current = !commit;
        if (!commit) bar.setHold(true);
        setDragRatio(ratio);
        bar.place(ratio);

        if (!commit) {
            // Visual feedback only — nothing is seeked until release, so
            // audio keeps playing from wherever it actually is while
            // dragging. Re-arms the stuck-safety backstop on every update
            // (not just once at BEGAN) so it's a true "500ms since
            // anything last happened" watchdog rather than a fixed timeout
            // from touch-start, which used to fire mid-drag on any gesture
            // that simply took longer than 500ms start-to-finish.
            clearTimeout(stuckSafetyTimer.current);
            stuckSafetyTimer.current = setTimeout(() => {
                if (gestureEndedRef.current) return;   // the finger is already up: nothing is waiting to be committed
                onScrubRef.current(lastTouchPoint.current.x, lastTouchPoint.current.y, true, 'timer');
            }, 1200);
            return;
        }

        // Commit — release, a tap, or the stuck-safety backstop. Only
        // fires once per gesture: without this guard, a real release
        // landing right after the safety backstop already fired would
        // seek twice to (almost) the same spot.
        committedRef.current = true;
        clearTimeout(stuckSafetyTimer.current);

        clearTimeout(clearDragTimer.current);

        // Abuse case flagged explicitly: held long enough that the track
        // actually changed under us (natural end-of-track, a remote skip,
        // etc.) while still dragging — the position being released at no
        // longer corresponds to whatever's playing now, so drop the seek
        // instead of applying it to the wrong track.
        const nowTrackId = currentTrack?._qid ?? currentTrack?.id ?? null;
        if (nowTrackId !== gestureTrackIdRef.current) { console.log('[SEEK-DEBUG] commit dropped: track id mismatch', { nowTrackId, gesture: gestureTrackIdRef.current }); bar.setHold(false); setDragRatio(null); return; }
        // Right after a song change (a crossfade's midpoint, a skip) a reading can still hold the OLD song's length for a
        // moment; a tap then landed at the right spot on the bar but was turned into seconds of the wrong song, and the bar
        // jumped back a moment later. When the reading is far from the song's own length, the song's length wins.
        const targetRatio = ratio;
        const playheadNow = bar.snapshot();
        let duration = playheadNow.duration > 0 ? playheadNow.duration : (progress.duration || 0);
        const ownDur = playheadNow.duration > 0 ? playheadNow.duration : (currentTrack?.duration || knownDur);
        if (ownDur > 0 && (!(duration > 0) || Math.abs(duration - ownDur) / ownDur > 0.15)) duration = ownDur;

        if (duration > 0) {
            // Moved ahead of everything below (was only guarding the final
            // seekTo call) — now also guards the isTransitionLocked()
            // interrupt-cleanup just below. Best working theory for BOTH
            // this and the double-audio bug: a real pan-gesture release can
            // apparently still be followed by a spurious extra BEGAN→END
            // from the simultaneous tap handler at the same position (see
            // realDragMovedRef's comment elsewhere in this file for the
            // general fragility here), which resets committedRef for what
            // LOOKS like a fresh gesture and lets a second, redundant
            // commit through to the same spot. That second commit's own
            // isTransitionLocked() cleanup (forceReleaseFade +
            // setVolume(1)) firing a beat later — possibly after the user
            // has already tapped Play and a fresh ramp-in has started —
            // would forcibly kill that ramp and slam volume to 1, matching
            // "swipe while paused, hit play, doesn't ramp." Bailing out
            // this early means a redundant commit does nothing at all
            // instead of just skipping the seek call.
            const now = Date.now();
            if (Math.abs(targetRatio - lastNativeSeekRef.current.ratio) < 0.005 && lastNativeSeekRef.current.id === nowTrackId && now - lastNativeSeekRef.current.at < 350) {
                console.log('[SEEK-DEBUG] commit skipped: same spot as the seek just made', { src });
                bar.setHold(false);
                if (pendingSeekRatioRef.current === null) setDragRatio(null);   // otherwise the time text stayed frozen at this spot
                return;
            }
            lastNativeSeekRef.current = { ratio: targetRatio, at: now, id: nowTrackId };
            // The playhead (bar, time label and lyrics) moves to the seek target now; stale readings from the old
            // spot are ignored by the playhead until native lands.
            bar.noteSeek(targetRatio * duration, now);
            setDragRatio(null);
            { const ls = { id: nowTrackId, pos: targetRatio * duration, at: now }; setLyricSeek(ls); setTimeout(() => { if (lyricSeekRef.current === ls) setLyricSeek(null); }, 1000); }
            latestSeekRatioRef.current = targetRatio;
            // A seek can land the active lyric line anywhere — see
            // lyricsJustJumpedRef's declaration for why that means the
            // lyrics scroll-to-line effect should snap instead of animate.
            lyricsJustJumpedRef.current = true;
            // "Double-plays when sliding the bar" with ramping on: seekTo
            // never checked for an in-flight ramp before running. Native
            // seekTo reschedules and immediately resumes playback at
            // whatever volume the node is CURRENTLY at (mid-fade, e.g.
            // 0.4) — but the JS ramp timer that was already running had no
            // idea a seek just happened, and kept firing its own volume
            // steps / its own eventual pause() on top of the freshly
            // resumed audio. Releasing the fade lock (its remaining steps
            // check ownership before touching volume, so this makes them
            // no-op cleanly — see forceReleaseFade above) and restoring
            // full volume before the seek lands means there's exactly one
            // thing driving playback state through a seek, not two.
            // A fade (play ramp-in or pause ramp-out) that is running keeps
            // running: the seek moves the song position underneath it, the
            // bar shows the new spot at once, and the fade finishes on its
            // own (a pause ramp still ends in the pause). It used to cut the
            // fade and set the volume to full, which left a pause half done.
            if (isTransitionLocked()) console.log('[SEEK-DEBUG] seek during a fade: fade left running');
            // Was: clearDragTimer fired unconditionally 300ms after commit,
            // regardless of whether this seek had actually landed natively
            // yet. Once dragRatio cleared, the drift-correction effect
            // re-armed immediately — and if the polled position (500ms
            // interval) hadn't caught up to the seek yet, it read that
            // STALE pre-seek position as "drift" and snapped the bar back
            // to it, then snapped forward again once the next poll finally
            // agreed. That's the "shows the movement but then jumps back"
            // symptom. Now dragRatio stays held (bar shows the target
            // position) until the polled position actually agrees — see
            // the convergence effect below — with this timer only as a
            // backstop in case a seek silently fails to land.
            pendingSeekRatioRef.current = targetRatio;
            clearDragTimer.current = setTimeout(() => {
                pendingSeekRatioRef.current = null;
                setDragRatio(null);
            }, 2500);
            // [SEEK-DEBUG] Temporary — same pattern as [RAMP-DEBUG]. Reported:
            // bar shows the drag, snaps back after ~0.5s, playback position
            // never actually changes. Every plausible cause I could confirm
            // by reading (bridge wiring, native seekTo/seekWithinCurrentTrack,
            // the dragRatio-holds-until-convergence logic) checked out fine
            // on paper, so this logs the one thing static reading can't
            // settle: whether AudioEngine.seekTo actually gets called, what
            // it resolves/throws, and whether the polled position (pct) ever
            // moves afterward. Safe to strip once diagnosed.
            console.log('[SEEK-DEBUG] committing seek', { src, targetRatio, targetSeconds: targetRatio * duration, duration });
            seekChainRef.current = seekChainRef.current.then(async () => {
                if (latestSeekRatioRef.current !== targetRatio) {
                    console.log('[SEEK-DEBUG] superseded before its turn, skipped', { targetRatio });
                    return;
                }
                // The engine ignores a seek made during the first half of a crossfade (the bar being dragged is the
                // NEW song's, but the engine is still on the old one). The bar used to jump to the dragged spot, nothing
                // happened, and it snapped back 2.5 s later. Now the bar waits at the spot and the seek is made the
                // moment the engine has handed over, so it lands on the right song.
                let waited = false;
                for (let i = 0; i < 40; i++) {
                    let first = false;
                    try { first = !!(await AudioEngine.getCrossfadeFirstHalf()); } catch { }
                    if (!first) break;
                    if (!waited) {
                        waited = true;
                        console.log('[SEEK-DEBUG] seek waits: first half of a crossfade', { targetRatio });
                        bar.setHold(true);
                        bar.place(targetRatio);
                    }
                    await new Promise(r => setTimeout(r, 100));
                    if (latestSeekRatioRef.current !== targetRatio || nowTrackIdRef.current !== nowTrackId) {
                        console.log('[SEEK-DEBUG] waiting seek dropped: another seek or a song change came first', { targetRatio });
                        bar.setHold(false);
                        return;
                    }
                }
                if (waited) {
                    // Everything that was timed from the release starts again from the real seek.
                    clearTimeout(clearDragTimer.current);
                    clearDragTimer.current = setTimeout(() => { pendingSeekRatioRef.current = null; setDragRatio(null); }, 2500);
                    const ls2 = { id: nowTrackId, pos: targetRatio * duration, at: Date.now() };
                    setLyricSeek(ls2); setTimeout(() => { if (lyricSeekRef.current === ls2) setLyricSeek(null); }, 1000);
                    bar.noteSeek(targetRatio * duration, Date.now());
                }
                try {
                    await AudioEngine.seekTo(targetRatio * duration);
                    console.log('[SEEK-DEBUG] seekTo resolved', { targetRatio });
                    // Landing check: 700 ms later the engine should be at the target (plus the 0.7 s it has played).
                    // If it is not, say so in the log and try the seek once more.
                    const askedSec = targetRatio * duration;
                    const askedForSong = nowTrackId;
                    setTimeout(async () => {
                        try {
                            if (latestSeekRatioRef.current !== targetRatio || nowTrackIdRef.current !== askedForSong) return;
                            if (await AudioEngine.getCrossfadeFirstHalf().catch(() => false)) return;
                            const [p, st] = await Promise.all([AudioEngine.getProgress(), AudioEngine.getState()]);
                            const playingNow = st === State.Playing || st === State.Buffering;
                            const pos = Number(p?.position) || 0;
                            const expect = askedSec + (playingNow ? 0.7 : 0);
                            const missed = Math.abs(pos - expect) > 1.5;
                            console.log(`[SEEK] check target=${askedSec.toFixed(1)}s engine=${pos.toFixed(1)}s ${missed ? 'MISS' : 'ok'} (state=${st})`);
                            if (missed && latestSeekRatioRef.current === targetRatio) {
                                console.log('[SEEK] retry');
                                await AudioEngine.seekTo(askedSec);
                            }
                        } catch (e) { console.log(`[SEEK] check failed ${e?.message || e}`); }
                    }, 700);
                } catch (e) {
                    console.log('[SEEK-DEBUG] seekTo THREW', { targetRatio, error: String(e) });
                }
            });
        } else {
            console.log('[SEEK-DEBUG] commit skipped: no duration known yet');
            // No known duration to seek within — nothing was actually
            // asked of native, so there's nothing to wait on converging.
            bar.setHold(false);
            clearDragTimer.current = setTimeout(() => setDragRatio(null), 300);
        }
    };

    // The whole screen now has its own active vertical swipe-to-close gesture
    // (via React Navigation), which was winning gesture arbitration against
    // the progress bar's old plain-Responder touch handling for any drag with
    // even a slight vertical component — "only tap works now, not swipe."
    // Rebuilt on gesture-handler with activeOffsetX so a horizontal drag on
    // the bar correctly claims priority over the screen's vertical gesture.
    const onScrubRef = useRef(onScrub);
    useEffect(() => { onScrubRef.current = onScrub; });

    // These MUST stay referentially stable across renders (recreating them
    // mid-gesture is what caused the earlier RNGH crash), so they delegate
    // through onScrubRef instead of closing over onScrub directly — closing
    // directly would freeze `progress` at whatever it was on the very first
    // render (duration likely still 0), which is why dragging updated the
    // visual position but never actually called seekTo.
    // Set the moment the PAN handler actually reports movement (which only
    // happens once real dragging has crossed activeOffsetX below) — lets
    // the tap handler's onTapStateChange know a real drag is already
    // underway, so it can bail out below instead of double-committing.
    const realDragMovedRef = useRef(false);
    // True from the moment the pan ends until the next one begins. A move event that arrives after the release used to
    // un-commit the gesture and re-arm the 1.2 s safety timer, which then committed the same seek a second time.
    const gestureEndedRef = useRef(true);
    // When the last pan ended, and whether the pan now running was refused. Right after a release a new "began" can
    // arrive for the same finger; taking it for a new gesture froze the bar again and re-armed the safety timer.
    const lastReleaseAtRef = useRef(0);
    const refusedGestureRef = useRef(false);

    const onProgressGestureEvent = useRef((e) => {
        if (gestureEndedRef.current) return;
        // Only a side-to-side drag scrubs. gesture-handler can report the pan as
        // active from a few pixels of sideways jitter while the finger is really
        // heading down (the screen's swipe-to-close), which used to grab the bar
        // and hold it at a spot the finger never meant to choose. Wait for a
        // move that is genuinely more horizontal than vertical before taking it.
        if (!realDragMovedRef.current) {
            // Screen-axis translation -> logical translation. A sideways
            // Player means the bar runs along the physical screen's other
            // axis, so all direction checks use the mapped values.
            const rawX = e.nativeEvent.translationX || 0;
            const rawY = e.nativeEvent.translationY || 0;
            const logicalX = frameRotatedRef.current
                ? (frameDegRef.current === '-90deg' ? -rawY : rawY)
                : rawX;
            const logicalY = frameRotatedRef.current
                ? (frameDegRef.current === '-90deg' ? rawX : -rawX)
                : rawY;
            const tx = Math.abs(logicalX);
            const ty = Math.abs(logicalY);
            // Natural scrubbing drifts up and down a little: anything up to about 55 degrees off horizontal still counts.
            if (tx < 8 || ty >= tx * 1.5) return;
        }
        if (!realDragMovedRef.current) haptic.select();
        realDragMovedRef.current = true;
        // The safety timer may already have committed a seek while the finger rested on the bar (a hold). If the
        // finger then moves on, the release must still commit its own, final spot: before, it was ignored as
        // "already committed", the bar showed the drag, and then snapped back to where the sound really was.
        committedRef.current = false;
        onScrubRef.current(e.nativeEvent.absoluteX, e.nativeEvent.absoluteY, false);
    }).current;

    const onProgressStateChange = useRef((e) => {
        const { state, absoluteX } = e.nativeEvent;
        if (state === GHState.BEGAN && Date.now() - lastReleaseAtRef.current < 120) {
            console.log('[SEEK-DEBUG] a new touch right after a release is ignored');
            refusedGestureRef.current = true;
            return;
        }
        if (state === GHState.BEGAN) {
            refusedGestureRef.current = false;
            gestureEndedRef.current = false;
            holdDismissRef.current(true);
            measureProgress();
            committedRef.current = false;
            realDragMovedRef.current = false;
            gestureTrackIdRef.current = nowTrackIdRef.current;
            // Nothing is grabbed yet. The pan only becomes a scrub once it has
            // actually moved sideways past activeOffsetX (see
            // onProgressGestureEvent), so touching the bar and pulling down —
            // the screen's own swipe-to-close — leaves the bar and the audio
            // alone. Arm the backstop timer there too; arming it here meant a
            // long vertical pull could commit a seek to the touch point after
            // 1.2 s even though the drag was never horizontal.
            clearTimeout(stuckSafetyTimer.current);
        }
        if (state === GHState.END || state === GHState.CANCELLED || state === GHState.FAILED) {
            if (refusedGestureRef.current) { refusedGestureRef.current = false; return; }   // the refused touch above: nothing to commit
            gestureEndedRef.current = true;
            lastReleaseAtRef.current = Date.now();
            clearTimeout(stuckSafetyTimer.current);
            // A touch that never turned into a horizontal drag was a tap (the
            // tap handler owns that) or a vertical swipe, not a scrub. It must
            // not commit or move the bar: the released spot was never chosen,
            // and restarting the bar from the last polled position (up to half
            // a second behind) is what read as an unexplained jump.
            if (!realDragMovedRef.current) {
                holdDismissRef.current(false);
                return;
            }
            onScrubRef.current(absoluteX, e.nativeEvent.absoluteY, true, 'end');
            scrubHoldRef.current = false;
            holdDismissRef.current(false);
        }
    }).current;

    // A plain stationary tap has been the one case that's stayed broken
    // across several attempts at handling it through PanGestureHandler's own
    // BEGAN/END states — this hands taps to a purpose-built TapGestureHandler
    // running SIMULTANEOUSLY with the pan handler instead, which is the
    // standard gesture-handler pattern for "tap or drag on the same view."
    // It fires reliably on ACTIVE for a genuine tap regardless of whatever
    // the pan handler's own state transitions do for a zero-movement touch,
    // and simply fails (no-op here) for anything that turns into a real
    // drag, since the pan handler already covers that case above.
    //
    // Real bug found here: "fails for anything that turns into a real drag"
    // was the intent, but TapGestureHandler's default recognition window was
    // loose enough to still fire ACTIVE for the first moment of a genuine
    // drag — before enough movement had accrued to fail it out. That meant a
    // drag could trigger an early, premature commit here (seeking to wherever
    // the finger was in that first instant) via this handler, and then the
    // pan handler's OWN later END commit got silently dropped by
    // committedRef's already-committed guard — audible as the position
    // jumping to the wrong place first, then not responding to the actual
    // release ("double-plays when dragging"). maxDist (below) closes that for
    // movement in any direction; checking realDragMovedRef here — set the
    // moment the pan handler reports a real horizontal move — closes the
    // window as well: once a real drag has started, this handler is never
    // allowed to commit, full stop, regardless of its own state.
    const panRef = useRef(null);
    const tapRef = useRef(null);
    const onTapStateChange = useRef((e) => {
        if (e.nativeEvent.state === GHState.BEGAN) holdDismissRef.current(true);
        if (e.nativeEvent.state === GHState.END || e.nativeEvent.state === GHState.CANCELLED || e.nativeEvent.state === GHState.FAILED) holdDismissRef.current(false);
        if (e.nativeEvent.state === GHState.ACTIVE && !realDragMovedRef.current) {
            measureProgress();
            // A tap is its own complete gesture: it must start from a
            // clean slate (see nowTrackIdRef's comment) instead of
            // inheriting whatever the last drag left behind.
            committedRef.current = false;
            gestureTrackIdRef.current = nowTrackIdRef.current;
            haptic.select();
            onScrubRef.current(e.nativeEvent.absoluteX, e.nativeEvent.absoluteY, true, 'tap');
        }
    }).current;

    useEffect(() => {
        if (!playlist) return;
        if (currentPlaylist && currentPlaylist.path === playlist.path) return;
        // A tap/Play/Shuffle is already building a queue (the route param can still
        // point at the playlist the tap came from). Loading it here as well used to
        // rebuild the queue that action had just built, so opening the Player right
        // after tapping a song could throw away the tapped song's order.
        if (isPlaylistActionInFlight()) {
            console.log(`[QUEUE] player mount load skipped: an action is already building ${playlist.path}`);
            return;
        }
        loadPlaylist(playlist);
    }, []);

    const titleOf = (t) => t?.ourTitle ?? t?.title ?? '—';
    const artistOf = (t) => t?.ourArtist ?? t?.artist ?? '';
    // currentTrack.artwork is attached by PlaybackContext — from the cover cache at the moment the song changes, or by
    // the background extraction a moment later — and a cover found by any other screen is now pushed into it there too
    // (see subscribeArtUpdates in PlaybackContext). This is only the last resort for the one case that can still miss
    // it (a restored or primed song whose artwork was not attached): one in-memory cache read, not a watch loop. A cover
    // that turns up after this arrives through PlaybackContext, and the 720px copy through subscribeArtReady below.
    const [artFallback, setArtFallback] = useState(null);   // { id, uri }
    useEffect(() => {
        const id = currentTrack?.id;
        if (!id || currentTrack?.artwork) return undefined;
        let dead = false;
        getCachedArtFast(currentTrack).then(uri => { if (!dead && uri) setArtFallback({ id, uri }); }).catch(() => { });
        return () => { dead = true; };
    }, [currentTrack?.id, currentTrack?.artwork]);
    // The 720px copy of a cover is made on its first draw (see playerArtUri). When it is ready the screen has to redraw
    // to pick it up: keeping the full-size picture means iOS decodes it again on every opening and rotation, because it
    // does not hold images that large in its decoded-image cache — which is what a late or blank cover looked like.
    const [, setArtRevision] = useState(0);
    useEffect(() => subscribeArtReady(() => setArtRevision(v => v + 1)), []);
    const artwork = playerArtUri(currentTrack?.artwork || (artFallback && artFallback.id === currentTrack?.id ? artFallback.uri : undefined));
    const pct = playheadSnap.pct;

    // Lyrics: 'off' never even attempts a .lrc lookup (no wasted file I/O
    // for anyone who doesn't use this). 'manual' and 'auto' both look up
    // lyrics for every new track; the only difference is whether
    // `showingLyrics` starts true or false for a track that has them —
    // 'auto' defaults to showing them, 'manual' still defaults to the
    // cover but makes the toggle available. Either way this resets on
    // every track change, not just once — a manual toggle from a previous
    // song shouldn't carry over to the next one.
    const initialLyricsPeek = peekLyrics(currentTrack?.id);
    // Both are tagged with the song they belong to. Right after a song change (the title switches at the
    // crossfade midpoint) the old song's lyrics, or its "lyrics showing" state, were still what rendered
    // until the new lookup finished; now anything that is not for the current song counts as not there.
    const [lyricsRaw, setLyricsRaw] = useState(() => ({ id: currentTrack?.id, data: initialLyricsPeek !== undefined ? initialLyricsPeek : null }));
    const [showingRaw, setShowingRaw] = useState(() => ({ id: currentTrack?.id, on: autoShowLyrics && !!initialLyricsPeek }));
    const nowId = currentTrack?.id;
    const nowIdRef = useRef(nowId);
    nowIdRef.current = nowId;
    const lyricsBase = lyricsRaw.id === nowId ? lyricsRaw.data : (peekLyrics(nowId) ?? null);
    // Blank rows for a long intro, long wordless stretches and the end (see utils/pipData.js).
    const lyricsData = useMemo(() => withGapRows(lyricsBase, lyricsGapSec), [lyricsBase, lyricsGapSec]);
    const lyricsPadH = (frameRotated && lyricsArrows) ? 30 : 6;
    const lyricsLayoutCacheKey = lyricsLayoutKey(lyricsBase, lyricsGapSec, COVER, lyricsPadH, lyricsSize);
    const cachedLyricsLayout = getCachedLyricsLayout(lyricsLayoutCacheKey, lyricsData?.length || 0);
    const showingLyrics = showingRaw.id === nowId ? showingRaw.on : (autoShowLyrics && !!peekLyrics(nowId));
    // When this song became the current one. A view change that comes right after it (a song with lyrics follows one
    // without) is part of the song change, not a button press, and is shown at once: see the view effect below.
    const trackChangeIdRef = useRef(nowId);
    const trackChangedAtRef = useRef(0);
    if (trackChangeIdRef.current !== nowId) { trackChangeIdRef.current = nowId; trackChangedAtRef.current = Date.now(); }
    // The cover's visualizer overlay (which also dims the cover) stays mounted until the cover has finished fading
    // out. It used to go the moment the lyrics came on, so the fading cover showed at full brightness.
    const [vizHold, setVizHold] = useState(showingLyrics);
    useEffect(() => {
        if (!showingLyrics) { setVizHold(false); return undefined; }
        const t = setTimeout(() => setVizHold(true), 420);
        return () => clearTimeout(t);
    }, [showingLyrics]);
    const setLyricsData = useCallback((data) => setLyricsRaw({ id: nowIdRef.current, data }), []);
    const setShowingLyrics = useCallback((on) => setShowingRaw({ id: nowIdRef.current, on }), []);
    // Reading the next songs' lyrics ahead of time (the .lrc files are tiny): a skip or a crossfade to a song with
    // lyrics then finds them already read, so the lyrics are there the moment the title switches instead of the
    // cover showing for a split second first.
    useEffect(() => {
        if (!currentTrack?.id) return undefined;
        let cancelled = false;
        (async () => {
            try {
                const [q, idx] = await Promise.all([AudioEngine.getQueue(), AudioEngine.getCurrentTrack()]);
                if (cancelled || !Array.isArray(q) || typeof idx !== 'number') return;
                for (const t of q.slice(idx + 1, idx + 6)) {
                    if (cancelled) return;
                    if (t?.id && peekLyrics(t.id) === undefined) await getLyrics(t);
                }
            } catch { }
        })();
        return () => { cancelled = true; };
    }, [currentTrack?.id]);
    // Bumped when the app wakes and the current song's "no lyrics" answer was given in the background (not trusted).
    const [lyricsRetryTick, setLyricsRetryTick] = useState(0);
    useEffect(() => {
        if (!currentTrack?.id || lyricsMode === 'off') {
            setLyricsData(null);
            setShowingLyrics(false);
            return;
        }
        // Already resolved this song's lyrics earlier this session (common
        // — reopening the Player, or a background prefetch already ran) —
        // apply immediately instead of always going through the promise
        // below, which was the actual source of the "cover shows for a
        // split second before lyrics" report: even a cache-hit promise
        // still resolves a tick after first paint, so the cover-first frame
        // rendered every time regardless of how fast the real lookup was.
        const cached = peekLyrics(currentTrack.id);
        if (cached !== undefined) {
            setLyricsData(cached);
            setShowingLyrics(autoShowLyrics && !!cached);
            return;
        }
        let cancelled = false;
        let retryTimer = null;
        const startedAt = Date.now();
        // A read that fails (the disk busy with a library scan or cover work, a file still being
        // written) used to leave this song without lyrics until the next song. It is now tried
        // again every 1.5 s, up to 20 times. A slow lookup is written to the Debug Log.
        const attempt = (n) => {
            getLyrics(currentTrack).then(data => {
                if (cancelled) return;
                if (data === undefined && n < 20) {
                    console.log(`[LYRICS] reading the lyrics file failed (try ${n + 1}), trying again`);
                    retryTimer = setTimeout(() => attempt(n + 1), 1500);
                    return;
                }
                const took = Date.now() - startedAt;
                if (took > 1000) console.log(`[LYRICS] lyrics lookup took ${took} ms (${n} retries)`);
                setLyricsData(data || null);
                setShowingLyrics(autoShowLyrics && !!data);
            });
        };
        attempt(0);
        return () => { cancelled = true; if (retryTimer) clearTimeout(retryTimer); };
    }, [currentTrack?.id, autoShowLyrics, lyricsMode, lyricsRetryTick]);

    // Only polls directly when useProgress doesn't yet have real data to
    // offer — either genuinely paused (position isn't moving on its own, so
    // one read per pause/track-change is enough), or playing but
    // useProgress hasn't ticked yet since mount/track-change (its own poll
    // interval hasn't landed once yet). That second case is why lyrics
    // previously stayed on the wrong line until the NEXT natural line
    // change caught it up — activeLine was gated on progress.duration but
    // nothing seeded a real value in the meantime. Deliberately NOT
    // continuous while progress.duration is already known and playing:
    // getProgress() and setVolume() share the same JS-bridge queue, so a
    // second poller running throughout playback could delay fadeVol's
    // ~25/sec setVolume steps — audible as jitter, and very likely the
    // actual cause of the newly-reported "ramping is glitchy/jumpy going
    // into a song" after this was first added as an always-on interval.
    // Real gap found here (opening straight into lyrics from a cold-launch
    // restore, paused, before ever pressing Play): this always started at
    // position:0/duration:0 regardless of what was already known, so even
    // though activeLine's own gate (below) is correct, there was still a
    // real — if brief — window right as showingLyrics flips true where
    // activeLine had nothing to work with yet, landing on the activeLine<0
    // branch (scrolls to the top / whatever it last was) before the first
    // getProgress() round trip below actually resolves a moment later and
    // the real position takes over. useProgress's own poll (progress,
    // above) may well already have a real value by the time lyrics finish
    // resolving — seeding from that instead of a hardcoded zero closes the
    // gap for that common case instead of always eating one avoidable
    // async round trip's worth of wrong-content flash.
    // Lyrics read the same playhead as the bar and the time label. The playhead
    // already holds the position steady (no backward steps, pause, away, wake).
    const lyricSeekActive = !!(lyricSeek && lyricSeek.id === (currentTrack?._qid ?? currentTrack?.id ?? null));
    // Small backward steps are ignored for the lit line (see playheadRules). A seek, a scratch or
    // another song starts over.
    const lyricHeldRef = useRef(null);
    const steadyLyricPos = (pos) => {
        const key = `${currentTrack?._qid ?? currentTrack?.id}|${lyricsData?.length || 0}`;
        lyricHeldRef.current = steadyPosition(scratchBarRef.current ? null : lyricHeldRef.current, key, pos,
            AudioEngine.getLastSeekAt ? AudioEngine.getLastSeekAt() : 0);
        return lyricHeldRef.current.pos;
    };
    const baseActiveLine = lyricSeekActive && lyricsData
        ? activeLyricIndex(lyricsData, lyricSeek.pos + lyricsOffsetSec)
        : (lyricsData && playheadDur > 0) ? activeLyricIndex(lyricsData, steadyLyricPos(playheadPos) + lyricsOffsetSec) : -1;

    // While the lyrics are showing and the song is playing, the lit line is read from the
    // playhead every 60 ms, so it changes on time and follows seeks, pauses and wake with it.
    const [liveLine, setLiveLine] = useState(null);
    const barRef = useRef(bar);
    barRef.current = bar;
    const steadyLyricPosRef = useRef(steadyLyricPos);
    steadyLyricPosRef.current = steadyLyricPos;
    const lyricsLive = !!(showingLyrics && isPlaying && lyricsData && playheadDur > 0);
    useEffect(() => {
        if (!lyricsLive) { setLiveLine(null); return undefined; }
        const tick = () => {
            if (AppState.currentState === 'background') return;
            const hold = lyricSeekRef.current;
            const snap = barRef.current.snapshot();
            if (!(snap.duration > 0)) return;
            let pos;
            if (hold && hold.id === (currentTrack?._qid ?? currentTrack?.id ?? null)) pos = hold.pos;
            else pos = steadyLyricPosRef.current(snap.position);
            const idx = activeLyricIndex(lyricsData, pos + lyricsOffsetSec);
            setLiveLine(prev => ((prev && prev.d === lyricsData && prev.i === idx) ? prev : { d: lyricsData, i: idx }));
        };
        tick();
        // In the background keep the lit line on the playhead's parked value once a second.
        let lastAway = 0;
        const id = setInterval(() => {
            if (AppState.currentState !== 'background') { tick(); return; }
            if (Date.now() - lastAway < 1000) return;
            lastAway = Date.now();
            const snap = barRef.current.snapshot();
            if (!(snap.duration > 0)) return;
            const idx = activeLyricIndex(lyricsData, steadyLyricPosRef.current(snap.position) + lyricsOffsetSec);
            setLiveLine(prev => ((prev && prev.d === lyricsData && prev.i === idx) ? prev : { d: lyricsData, i: idx }));
        }, 60);
        return () => clearInterval(id);
    }, [lyricsLive, lyricsData, lyricsOffsetSec, playbackRate, currentTrack?._qid, currentTrack?.id]);
    // The live line only counts for the lyrics it was worked out on: right after a song change it
    // still held the old song's line number for a moment, which was then used on the new lyrics.
    const rawActiveLine = (lyricsLive && liveLine && liveLine.d === lyricsData) ? liveLine.i : baseActiveLine;
    // A timestamp with no words (an instrumental stretch) is not shown at all and lights nothing up: while the
    // song is in one, no line is active (-3) and the lyrics sit halfway between the line before and the line after.
    // With a Blank Line Gap set, a wordless stretch at least that long keeps its own empty line of space (and can be the
    // active line, so the lyrics rest on it); shorter ones stay invisible as before.
    const isGapLine = (i) => lyricsGapSec > 0 && !!lyricsData && !!lyricsData[i] && !lyricsData[i].text
        && !!lyricsData[i + 1] && (lyricsData[i + 1].time - lyricsData[i].time) >= lyricsGapSec;
    const activeLine = (rawActiveLine >= 0 && lyricsData && !lyricsData[rawActiveLine]?.text && !isGapLine(rawActiveLine)) ? -3 : rawActiveLine;

    // B5: when the Player opens on a song whose lyrics and row positions were already measured, place
    // the list on the current line before its first frame (no hidden top frame, no late fade). The
    // cached layout is only used on the first render; every later change goes through the normal paths.
    const initialLyricsPlacementRef = useRef(undefined);
    if (initialLyricsPlacementRef.current === undefined) {
        let placement = null;
        if (showingLyrics && lyricsData?.length && cachedLyricsLayout && playheadDur > 0) {
            const target = lyricsRowTarget({
                data: lyricsData, ys: cachedLyricsLayout.ys, hs: cachedLyricsLayout.hs,
                activeLine, rawActiveLine, cover: COVER, lh: LYR_LH, half: LYR_HALF, margin: LYR_MARGIN,
            });
            if (target !== null) placement = { target };
        }
        initialLyricsPlacementRef.current = placement;
    }
    const initialLyricsPlacement = initialLyricsPlacementRef.current;
    const initialLyricsPreplaced = !!initialLyricsPlacement;

    // Seeded from the same initial guess as showingLyrics above (not always
    // 0/cover) so a cache-hit mount goes straight to lyrics without playing
    // the 280ms crossfade on first paint — that fade is for a real
    // cover<->lyrics transition, not something that should visibly happen
    // every time the Player screen opens.
    // DJ disc view. Lives alongside the lyrics view: the button under the
    // cover cycles cover -> lyrics (if the song has them) -> disc (if the
    // setting is on) -> cover. At most one of the two is showing.
    // Starts already on the disc when Auto Disc is on, so reopening the Player
    // does not show the cover for a moment and then fade over to the disc.
    const [showingDisc, setShowingDisc] = useState(() => !!(autoShowDisc && !autoShowLyrics));
    const discFade = useRef(new Animated.Value(showingDisc ? 1 : 0)).current;
    // True from the moment the disc is chosen until it has completely faded
    // out again: the disc keeps spinning for that whole time, so switching
    // away looks like it is still playing in the background.
    const [discActive, setDiscActive] = useState(() => !!(autoShowDisc && !autoShowLyrics));
    useEffect(() => { if (showingDisc) setDiscActive(true); }, [showingDisc]);
    // Auto Disc: every new song opens on the disc (like Auto-show lyrics does
    // for lyrics; the two settings can never both be on). Otherwise each new
    // song goes back to the cover unless the lyrics view claims it.
    // A new song opens on lyrics if Auto Show Lyrics is on and the song has
    // them, else on the disc if Auto Show Disc is on, else the cover (also
    // the fallback when all three are off). The lyrics part is decided in the
    // lyrics effect above once the lyrics are known.
    useEffect(() => {
        if (autoShowDisc && !(autoShowLyrics && peekLyrics(currentTrack?.id))) setShowingDisc(true);
        else setShowingDisc(false);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [currentTrack?.id, autoShowDisc, autoShowLyrics]);
    // The Player's swipe-down-to-close works from anywhere above the controls,
    // which would close it whenever the disc is dragged downward. It is turned
    // off only while a finger is on the disc itself (see DJDisc's onTouching).
    // True while a play/pause fade is running. The disc ignores fingers meanwhile (scratching in the
    // middle of a fade left the song's volume half-ramped), and the play button ignores presses
    // while the disc is being scratched.
    const [fadeBusy, setFadeBusy] = useState(false);
    const fadeBusyTimer = useRef(null);
    useEffect(() => () => { if (fadeBusyTimer.current) clearTimeout(fadeBusyTimer.current); }, []);
    const [discHeld, setDiscHeld] = useState(false);
    const discHeldRef = useRef(false);
    const discHeldTimer = useRef(null);
    const setDiscTouching = useCallback((touching) => {
        discHeldRef.current = !!touching;
        // Straight to the navigator, NOT through a state change and an effect: that route
        // re-rendered this whole screen first, and the swipe-down gesture could take the
        // touch from the disc before it was switched off ("touch taken over", 10-90 ms in).
        // Nothing is switched off here any more: the disc follows the finger with a native gesture
        // handler (see DJDisc), which the swipe-down-to-close cannot take a touch from. Switching the
        // navigator at the moment of the touch re-rendered it right when the scratch had to start.
        // discHeld only steers the progress bar. Setting it re-renders this whole screen, and doing that at the
        // moment of the lift landed in the middle of the release ease (the 20 ms timer that drives the sound's
        // speed and the disc was starved: a small stutter you could hear and see). It is applied a little
        // later, as a low-priority update, instead.
        if (discHeldTimer.current) clearTimeout(discHeldTimer.current);
        discHeldTimer.current = setTimeout(() => {
            discHeldTimer.current = null;
            startTransition(() => setDiscHeld(discHeldRef.current));
        }, touching ? 150 : 500);
    }, [navigation]);
    useEffect(() => () => { if (discHeldTimer.current) clearTimeout(discHeldTimer.current); }, []);
    useEffect(() => () => setPlayerOptions({ gestureEnabled: true }, 'unmount restore'), [setPlayerOptions]);
    // While the queue sheet is open, the Player's own swipe-down-to-close must be off:
    // dragging a queue row down (or up and then down) started it, and the whole Player
    // followed the finger ("the page moves"). The sheet closes from its own handle.
    // Swipe-down-to-close is off while the queue sheet is open. While a finger is on the disc
    // it is switched off too, but that is done directly in setDiscTouching (fast path above).
    const showQueueRef = useRef(false);
    showQueueRef.current = showQueue;
    // Any sheet or popup on top of the Player. A sideways frame renders them
    // inline (not in a Modal), so the Player's own dismiss swipe must stay out
    // of their way just like the navigator's gesture stays disabled while the
    // queue is open.
    const sheetsOpenRef = useRef(false);
    sheetsOpenRef.current = showEQ || showQueue || showSleepTimer || showSpeed;
    // Lyrics that are showing and allowed to scroll keep their own vertical
    // drag; the dismiss swipe stays off there (it still works when the lyrics
    // are locked, exactly like the upright Player's own gesture).
    const lyricsDragRef = useRef(false);
    lyricsDragRef.current = !!(showingLyrics && !lyricsScrollLocked);
    useEffect(() => { setPlayerOptions({ gestureEnabled: !showQueue && !frameRotatedRef.current }, 'queue sheet'); }, [setPlayerOptions, showQueue]);
    // Swipe-down-to-close is also off while a finger is on the progress bar or on any button (a scrub or a press with
    // a little downward drift used to close the Player). Released as soon as the finger lifts; a backstop timer lets
    // go anyway if a lift is ever missed, so the gesture can never stay off.
    const dismissHoldTimer = useRef(null);
    const holdActiveRef = useRef(false);
    const holdDismiss = useCallback((on) => {
        holdActiveRef.current = !!on;
        if (dismissHoldTimer.current) { clearTimeout(dismissHoldTimer.current); dismissHoldTimer.current = null; }
        if (on) dismissHoldTimer.current = setTimeout(() => { dismissHoldTimer.current = null; setPlayerOptions({ gestureEnabled: !showQueueRef.current && !frameRotatedRef.current }, 'holdDismiss timeout (20s)'); }, 20000);
        setPlayerOptions({ gestureEnabled: on ? false : (!showQueueRef.current && !frameRotatedRef.current) }, on ? 'holdDismiss on' : 'holdDismiss off');
    }, [setPlayerOptions]);
    useEffect(() => () => { if (dismissHoldTimer.current) clearTimeout(dismissHoldTimer.current); }, []);
    const holdDismissRef = useRef(holdDismiss);
    holdDismissRef.current = holdDismiss;
    const HOLD = { onPressIn: () => holdDismissRef.current(true), onPressOut: () => holdDismissRef.current(false) };
    // Backstop for a missed release: when the LAST finger lifts anywhere on the Player (or the touch is cancelled), swipe-down-to-close
    // is switched back on if a hold is still active. A touch on the progress bar could end without a terminal gesture state
    // reaching the handlers, which left the gesture off (it only came back after a button press).
    const releaseHoldOnLift = useRef((e) => {
        const t = e?.nativeEvent?.touches;
        if (holdActiveRef.current && (!t || t.length === 0)) holdDismissRef.current(false);
    }).current;
    // Leaving the disc view always lets go of a finger-on-disc state and turns the gesture back on.
    useEffect(() => { if (!showingDisc && discHeldRef.current) { discHeldRef.current = false; setDiscHeld(false); setPlayerOptions({ gestureEnabled: !showQueueRef.current && !frameRotatedRef.current }, 'leaving disc view'); } }, [showingDisc, setPlayerOptions]);
    // The swipe-down-to-close gesture is only switched off AFTER a finger lands on
    // the disc, and that takes a moment to reach the native side, so it is sent
    // straight to the navigator (see setDiscTouching) to keep that moment as short as
    // possible. Swipe-down-to-close works from anywhere above the controls.
    const discAreaRef = useRef(null);
    const discTopRef = useRef(0);
    const controlsYRef = useRef(0);
    const discZoneOn = useRef(false);
    // A sideways frame cannot use the navigator's screen-axis dismiss gesture,
    // so it gets its own logical-down swipe. It may start anywhere except on
    // the progress bar, a button, the disc/cover when disc touch is on, an
    // open sheet, or scrollable lyrics that are not at their top.
    const rotatedDismissStart = useRef({ y: 0, inCover: false, inProgress: false, ok: false });
    // The cover's rectangle in logical frame coordinates. Kept in a ref
    // because the PanResponder below is created once; its handlers must read
    // the current arrangement, not the one from the first render.
    const coverGeomRef = useRef({ left: fInset.left, top: landscapeCoverTop, size: COVER });
    coverGeomRef.current = { left: fInset.left, top: landscapeCoverTop, size: COVER };
    const pageToLogical = (px, py) => {
        if (!frameRotatedRef.current) return { x: px, y: py };
        return frameDegRef.current === '-90deg'
            ? { x: P_HRef.current - py, y: px }
            : { x: py, y: P_WRef.current - px };
    };
    const mapLogicalDelta = (dx, dy) => (
        frameDegRef.current === '-90deg'
            ? { x: -dy, y: dx }
            : { x: dy, y: -dx }
    );
    // Sideways Player: the card follows the finger down (logical) and out through the side it came in from, as the
    // portrait one does with the navigator's own gesture. That gesture is not used here because it would take the
    // lyrics list's scrolling, which runs along the same physical axis.
    const landscapeDismiss = useRef(new Animated.Value(0)).current;   // physical x
    const landscapeClosingRef = useRef(false);
    const exitSign = () => (frameDegRef.current === '-90deg' ? 1 : -1);   // physical side the Player leaves through
    // Finger velocity from PanResponder is in points per millisecond; Animated.spring
    // takes points per second, in the direction of the values being animated.
    const landscapeVelocity = (speed) => (Number.isFinite(speed) ? exitSign() * speed * 1000 : 0);
    const settleLandscapeBack = (speed = 0) => {
        if (landscapeClosingRef.current) return;
        Animated.spring(landscapeDismiss, {
            toValue: 0, useNativeDriver: true, ...landscapeSpring, velocity: landscapeVelocity(speed),
        }).start();
    };
    const finishLandscapeClose = (travelled, speed) => {
        landscapeClosingRef.current = true;
        Animated.spring(landscapeDismiss, {
            toValue: exitSign() * P_WRef.current, useNativeDriver: true, ...landscapeSpring, restSpeedThreshold: 60, velocity: landscapeVelocity(speed),
        })
            .start(({ finished }) => {
                if (!finished) return;
                // It is already off screen: leave without the card sliding out a second time.
                navigation.setOptions({ animationEnabled: false });
                requestAnimationFrame(() => navigation.goBack());
            });
    };
    const settleLandscapeBackRef = useRef(settleLandscapeBack);
    settleLandscapeBackRef.current = settleLandscapeBack;
    const finishLandscapeCloseRef = useRef(finishLandscapeClose);
    finishLandscapeCloseRef.current = finishLandscapeClose;
    useEffect(() => {
        if (!landscapeClosingRef.current) landscapeDismiss.setValue(0);
    }, [frameRotated, frameDeg, landscapeDismiss]);
    const rotatedDismissPan = useRef(PanResponder.create({
        onStartShouldSetPanResponder: () => false,
        onStartShouldSetPanResponderCapture: (e) => {
            if (!frameRotatedRef.current) return false;
            const p = pageToLogical(e.nativeEvent.pageX, e.nativeEvent.pageY);
            const cg = coverGeomRef.current;
            const inCover = p.x >= cg.left - 6 && p.x <= cg.left + cg.size + 6
                && p.y >= cg.top - 6 && p.y <= cg.top + cg.size + 6;
            const pg = progressLayout.current;
            const inProgress = pg.width > 0
                && p.x >= pg.x - 8 && p.x <= pg.x + pg.width + 8
                && p.y >= pg.y - 8 && p.y <= pg.y + (pg.height || 0) + 8;
            rotatedDismissStart.current = { y: p.y, inCover, inProgress, ok: true };
            return false;   // taps and presses are never stolen
        },
        onMoveShouldSetPanResponderCapture: (_e, g) => {
            if (!frameRotatedRef.current) return false;
            const s = rotatedDismissStart.current;
            if (!s.ok || sheetsOpenRef.current || landscapeClosingRef.current) return false;
            // The progress bar owns its scrub, a pressed button owns its tap,
            // and the disc owns drags that start on it (scratching).
            if (s.inProgress || holdActiveRef.current) return false;
            if (s.inCover && discZoneOn.current) return false;
            // Over scrollable lyrics, only a logical-down drag at the very top
            // is a dismiss; anywhere else the list scrolls.
            if (s.inCover && lyricsDragRef.current && lyricsOffsetRef.current > 1) return false;
            const l = mapLogicalDelta(g.dx || 0, g.dy || 0);
            return l.y > 14 && l.y > Math.abs(l.x) * 1.35;
        },
        // ROOT CAUSE of the lyrics going out of sync in landscape: this pan takes the touch over from the lyrics list in the
        // middle of its drag. The list had already reported "drag began" (manual scroll mode: stop following the song) and,
        // having lost the touch, never reports that the drag ended, so the mode stayed on and the list stopped following the
        // lit line. The list's drag is over the moment this pan owns the touch.
        onPanResponderGrant: () => {
            holdForSwipe();
            landscapeDismiss.stopAnimation();
            if (lyricsResyncTimer.current) { clearTimeout(lyricsResyncTimer.current); lyricsResyncTimer.current = null; }
            setLyricsManualScroll(false);
        },
        onPanResponderMove: (_e, g) => {
            if (!frameRotatedRef.current || landscapeClosingRef.current) return;
            holdForSwipe();   // a long, slow drag stays held
            const l = mapLogicalDelta(g.dx || 0, g.dy || 0);
            landscapeDismiss.setValue(Math.max(0, l.y) * exitSign());
        },
        onPanResponderTerminationRequest: () => false,
        onPanResponderRelease: (_e, g) => {
            releaseSwipe();
            const l = mapLogicalDelta(g.dx || 0, g.dy || 0);
            const v = mapLogicalDelta(g.vx || 0, g.vy || 0);
            // Same thresholds as before; a flick back up cancels.
            const close = frameRotatedRef.current && rotatedDismissStart.current.ok
                && v.y > -0.3 && (l.y > 96 || (l.y > 28 && v.y > 0.45));
            if (close) finishLandscapeCloseRef.current(Math.max(0, l.y), Math.max(0, v.y));
            else settleLandscapeBackRef.current(v.y);
        },
        onPanResponderTerminate: () => { releaseSwipe(); settleLandscapeBackRef.current(0); },
    })).current;
    const applyDismissZone = useCallback(() => {
        const d = controlsYRef.current;   // swipe-down works from anywhere above the controls (the disc box excepted, see DJDisc)
        if (d > 0) navigation.setOptions({ gestureResponseDistance: d });
    }, [navigation]);
    const measureDiscArea = useCallback(() => {
        if (discAreaRef.current) discAreaRef.current.measureInWindow((x, y) => { if (y > 60 && y < 500) { discTopRef.current = y; applyDismissZone(); } });
    }, [applyDismissZone]);
    // The controls are measured while the Player is still sliding up, so the swipe-down zone could be
    // set from a position the screen was not going to stay at (and was only corrected by touching
    // something). Measured again when the open animation has finished, and whenever the screen is focused.
    useEffect(() => {
        const remeasure = () => {
            controlsRef.current?.measureInWindow((x, y) => { if (y > 0) { controlsYRef.current = y; applyDismissZone(); } });
            measureDiscArea();
        };
        const u1 = navigation.addListener('transitionEnd', (e) => { if (!e?.data?.closing) remeasure(); });
        const u2 = navigation.addListener('focus', () => { setTimeout(remeasure, 50); });
        const t = setTimeout(remeasure, 600);
        return () => { u1(); u2(); clearTimeout(t); };
    }, [navigation, applyDismissZone, measureDiscArea]);
    useEffect(() => {
        const make = (name) => () => {
            if (name === 'gestureStart') holdForSwipe(); else releaseSwipe();
            console.log(`[GESTURE] ${name} (active ${msSinceActive()}ms ago)`);
        };
        const u1 = navigation.addListener('gestureStart', make('gestureStart'));
        const u2 = navigation.addListener('gestureEnd', make('gestureEnd'));
        const u3 = navigation.addListener('gestureCancel', make('gestureCancel'));
        return () => { u1(); u2(); u3(); };
    }, [navigation]);
    useEffect(() => {
        discZoneOn.current = !!(showingDisc && djDisc);
        measureDiscArea();
        applyDismissZone();
    }, [showingDisc, djDisc, measureDiscArea, applyDismissZone]);
    // Flipping the frame mid-song changes where the progress bar sits and
    // where the controls row is. Re-measure both once the new arrangement has
    // settled, so scrubbing and the swipe-down zone keep using live logical
    // coordinates.
    useEffect(() => {
        const t = setTimeout(() => {
            measureProgress();
            controlsRef.current?.measureInWindow((x, y) => { if (y > 0) { controlsYRef.current = y; applyDismissZone(); } });
            measureDiscArea();
        }, 120);
        return () => clearTimeout(t);
    }, [frameRotated]);
    useEffect(() => { if (showingLyrics && showingDisc) setShowingDisc(false); }, [showingLyrics, showingDisc]);
    const hasLyricsView = !!lyricsData;
    // The disc only exists when the DJ Disc setting is on.
    useEffect(() => { if (!djDisc) setShowingDisc(false); }, [djDisc]);
    const lyricsWasOnRef = useRef(showingLyrics);
    const manualViewChangeAtRef = useRef(0);
    const cycleView = () => {
        manualViewChangeAtRef.current = Date.now();
        // cover -> lyrics -> disc -> cover, skipping what is unavailable.
        if (showingLyrics) { lyricsWasOnRef.current = false; setShowingLyrics(false); if (djDisc) setShowingDisc(true); return; }
        if (showingDisc) { setShowingDisc(false); return; }
        if (hasLyricsView) { setShowingLyrics(true); return; }
        if (djDisc) setShowingDisc(true);
    };
    const nextViewLabel = showingLyrics ? (djDisc ? 'Show disc' : 'Show cover')
        : showingDisc ? 'Show cover'
        : hasLyricsView ? 'Show lyrics' : 'Show disc';
    // Protected zones for scratching: start of the song, and the end where a
    // crossfade or fade-out runs, plus a safety margin.
    // The start of a song that came in by crossfade overlaps the end of the
    // one before it for the crossfade's length, so the disc keeps out of that too.
    const scratchStartGuard = Math.max(crossfadeEnabled ? Math.max(crossfadeDuration || 0, crossfadeDurationEndOfTrack || 0) : 0, 2) + 1;
    const scratchEndGuard = Math.max(crossfadeEnabled ? Math.max(crossfadeDuration || 0, crossfadeDurationEndOfTrack || 0) : 0, 2) + 8;
    // Cover / lyrics / disc share one slot. Each has ONE opacity (no nested
    // fades, no scaling: stacked fades on the shadowed cover were what made
    // its outline flash). The outgoing view fades out first and the incoming
    // one starts a moment later, so the two never sit on screen half
    // transparent on top of each other (the old cover-peeking-through).
    // The lyrics view was up for the previous song and this song's lyrics are not known yet (still being read): the cover
    // must not show meanwhile. It used to fade in for that moment and sit behind the lyrics when they arrived. It stays
    // out of sight until the answer is "no lyrics" (or 2.5 s have passed, so a failed read cannot keep it away).
    useEffect(() => {
        if (showingLyrics) lyricsWasOnRef.current = true;
        else if (!autoShowLyrics || Date.now() - trackChangedAtRef.current > 1500) lyricsWasOnRef.current = false;
    }, [showingLyrics, autoShowLyrics]);
    const lyricsPending = !!(autoShowLyrics && !showingDisc && !showingLyrics && lyricsWasOnRef.current
        && peekLyrics(nowId) === undefined && Date.now() - trackChangedAtRef.current < 2500);
    // ONE answer to "is the lyrics layer what should be on screen": it is while the lyrics are showing AND while the
    // next song's lyrics are still being read (the old lines stay up, still, until the answer is in). Everything below
    // (the fades, the cover, the touch handling) follows this, so a song change never passes through an in-between view
    // with neither the lyrics nor the cover on screen.
    const lyricsLayerOn = showingLyrics || lyricsPending;
    // lyricsPending ends by the clock (2.5 s) as well as by an answer, and nothing else re-renders for a clock.
    const [, setPendingTick] = useState(0);
    useEffect(() => {
        if (!lyricsPending) return undefined;
        const t = setTimeout(() => setPendingTick(x => x + 1), Math.max(50, 2530 - (Date.now() - trackChangedAtRef.current)));
        return () => clearTimeout(t);
        // nowId as well: a skip while the hold is running keeps lyricsPending true, so without it the timer fired once
        // for the first song of the chain and was never re-armed for the latest one (paused, skip-skip held the old
        // lines past 2.5 s until some other render happened to come along).
    }, [lyricsPending, nowId]);
    // Fade lengths for the lyrics (the cover's own fade is 150 out / 170 in): a song change that brings lyrics in, and
    // one set of lines replacing another. These were 130 / 60 ms, which read as a cut rather than a fade.
    const LYRICS_VIEW_FADE_MS = 240;
    const LYRICS_SWAP_IN_MS = 260;
    const LYRICS_SWAP_OUT_MS = 220;
    // The cover layer keeps drawing the PREVIOUS song's cover while a song with lyrics comes in (and while the lyrics are up):
    // the cover is fading out for them, and the new song's cover must not appear in that fade. It follows the song again
    // once the lyrics are off, and is brought up to date quietly (cover already invisible) shortly after the fade.
    // A song whose lyrics are not known yet is held for a moment too, so a lookup that lands a few frames after the
    // change does not show its cover first.
    // "Lyrics Over Cover" (sideways only): the cover stays behind the lyrics, dimmed like under the visualizer.
    const overCover = !!(lyricsOverCover && showPlayerCover);
    const [coverArt, setCoverArt] = useState(artwork);
    const lyricsUnknown = autoShowLyrics && lyricsMode !== 'off' && !!nowId && peekLyrics(nowId) === undefined;
    const holdCoverArt = !overCover && (lyricsLayerOn || lyricsUnknown);
    useEffect(() => {
        if (!holdCoverArt) { setCoverArt(artwork); return undefined; }
        const t = setTimeout(() => setCoverArt(artwork), lyricsLayerOn ? 500 : 250);
        return () => clearTimeout(t);
    }, [holdCoverArt, lyricsLayerOn, artwork]);
    // (nothing held yet, e.g. the cover was not known when the Player opened: show the current one rather than an empty box)
    const coverArtShown = holdCoverArt && coverArt ? coverArt : artwork;
    // When the lyrics have just left because the new song has none, the cover layer is still near invisible and is coming
    // up: its picture goes straight to the new song's (no second cross-fade from the old song's cover inside the first).
    const layerWasOnRef = useRef(lyricsLayerOn);
    const lyricsLeftAtRef = useRef(0);
    if (layerWasOnRef.current && !lyricsLayerOn) lyricsLeftAtRef.current = Date.now();
    layerWasOnRef.current = lyricsLayerOn;
    const coverArtInstant = holdCoverArt || Date.now() - lyricsLeftAtRef.current < 700;
    // For comparing a LiveContainer run with a plain install: the size the cover is drawn at.
    useEffect(() => { console.log(`[ENV] player cover ${COVER}px, shape ${coverShape}, rotated ${frameRotated}`); }, [COVER, coverShape, frameRotated]);
    const lyricsFade = useRef(new Animated.Value(lyricsLayerOn ? 1 : 0)).current; // lyrics layer
    // One resting state for the cover: opacity, dim and blur are worked out from the current view and the Cover
    // Behind setting, and the same values are used for the first render, the view animation, the 900 ms safety net
    // and wake. `under` is the same for lyrics over the cover and for the visualizer on the cover, so switching
    // between those two does not move the dim or blur at all.
    const coverViewOn = !showingDisc && (!lyricsLayerOn || overCover);
    // Item 8 (update 36): keep the Player's title, artist and bar on the previous song until the new cover has
    // loaded and starts its own 260 ms fade, then fade all of them in the same 260 ms. Without a visible cover
    // (lyrics, disc, cover off) they crossfade at the change; the wait is capped so a slow or missing cover never
    // holds them. The bar/playhead itself always follows currentTrack, so seeking and time stay correct.
    const infoArtRef = useRef(null);
    const infoCoverVisibleRef = useRef(false);
    infoArtRef.current = artwork;
    infoCoverVisibleRef.current = !!(showPlayerCover && coverViewOn && coverArtShown === artwork);
    const startInfoFade = useCallback(() => {
        const pending = infoPendingRef.current;
        if (!pending) return;
        if (pending.timer) clearTimeout(pending.timer);
        infoPendingRef.current = null;
        const anim = Animated.timing(infoSwap, {
            toValue: 1, duration: TRACK_SWAP_MS, easing: Easing.inOut(Easing.quad), useNativeDriver: true,
        });
        infoSwapAnimRef.current = anim;
        anim.start(({ finished }) => {
            if (infoSwapAnimRef.current !== anim) return;
            infoSwapAnimRef.current = null;
            if (finished) setInfoPrev(null);
        });
    }, [infoSwap]);
    const stopInfoFade = useCallback(() => {
        if (infoPendingRef.current?.timer) clearTimeout(infoPendingRef.current.timer);
        infoPendingRef.current = null;
        const anim = infoSwapAnimRef.current;
        infoSwapAnimRef.current = null;
        if (anim) anim.stop();
    }, []);
    // A layout effect: the old title, bar and times have to cover the new ones before the first frame is drawn.
    // Doing it later showed the bar jumping to the new song, back to the old one, then fading.
    useLayoutEffect(() => {
        const cur = infoDisplayRef.current;
        if (!slotKey || !cur.track) {
            stopInfoFade();
            const next = { key: slotKey, track: currentTrack, art: artwork };
            infoDisplayRef.current = next;
            setInfoDisplay(next);
            setInfoPrev(null);
            infoSwap.setValue(1);
            return;
        }
        if (cur.key === slotKey) {
            cur.art = artwork;
            const pending = infoPendingRef.current;
            if (pending && !pending.art) pending.art = artwork;
            if (cur.track !== currentTrack) {
                const next = { ...cur, track: currentTrack };
                infoDisplayRef.current = next;
                setInfoDisplay(next);
            }
            return;
        }
        // A second skip during the wait: the song still on screen stays the outgoing one.
        let held = infoPendingRef.current ? infoHeldRef.current : null;
        if (!held) {
            const snap = infoBarSnapRef.current?.key === cur.key ? infoBarSnapRef.current : null;
            held = { key: cur.key, track: cur.track, art: cur.art, pct: snap?.pct ?? 0, pos: snap?.pos ?? 0, dur: snap?.dur ?? 0 };
        }
        stopInfoFade();
        infoHeldRef.current = held;
        infoSwap.setValue(0);
        setInfoPrev(held);
        const next = { key: slotKey, track: currentTrack, art: artwork };
        infoDisplayRef.current = next;
        setInfoDisplay(next);
        infoPendingRef.current = { art: artwork, timer: null };
        if (infoCoverVisibleRef.current && (!artwork || artwork !== held.art)) {
            infoPendingRef.current.timer = setTimeout(startInfoFade, TRACK_COVER_WAIT_MS);
        } else {
            startInfoFade();
        }
    }, [slotKey, currentTrack, artwork, infoSwap, startInfoFade, stopInfoFade]);
    useLayoutEffect(() => {
        infoBarSnapRef.current = { key: slotKey, pct: playheadSnap.pct, pos: playheadSnap.position, dur: playheadSnap.duration };
    });
    useEffect(() => stopInfoFade, [stopInfoFade]);
    const onCoverShown = (uri) => {
        if (infoPendingRef.current && uri === infoPendingRef.current.art) startInfoFade();
    };
    const coverUnder = showPlayerCover && !showingDisc && (
        (overCover && lyricsLayerOn) || (playerVizCover && !lyricsLayerOn)
    );
    const coverDimOn = coverUnder && (coverUnderEffect === 'dim' || coverUnderEffect === 'both');
    const coverBlurOn = coverUnder && (coverUnderEffect === 'blur' || coverUnderEffect === 'both');
    const coverRestRef = useRef({ fade: coverViewOn ? 1 : 0, dim: coverDimOn ? 1 : 0, blur: coverBlurOn ? 1 : 0 });
    coverRestRef.current = { fade: coverViewOn ? 1 : 0, dim: coverDimOn ? 1 : 0, blur: coverBlurOn ? 1 : 0 };
    const coverFade = useRef(new Animated.Value(coverViewOn ? 1 : 0)).current; // cover layer
    const coverDim = useRef(new Animated.Value(coverDimOn ? 1 : 0)).current;   // the single 50% dim layer
    const coverBlur = useRef(new Animated.Value(coverBlurOn ? 1 : 0)).current; // blurred copy of the artwork
    // The visualizer's bars fade with the view instead of being cut off when the lyrics have come up.
    const vizFade = useRef(new Animated.Value(lyricsLayerOn ? 0 : 1)).current;
    // While the cover is leaving or gone, its dim and blur are left exactly as they were (changing them then showed
    // the bare cover for a moment). This is when it left; they are set to the new values just before it returns.
    const coverHiddenAtRef = useRef(coverViewOn ? 0 : 1);
    const coverViewName = showingDisc ? 'disc' : lyricsLayerOn ? 'lyrics' : 'cover';
    const logCover = (settled) => {
        const r = coverRestRef.current;
        console.log(`[COVER] view=${coverViewName} fade=${r.fade} dim=${r.dim} blur=${r.blur}${settled ? ' settled' : ''}`);
    };
    // Which view has finished settling. Once lyrics are up (and not meant to be over the cover), the cover layer is also
    // hidden outright, so no stuck or skipped fade can leave it showing behind them.
    const viewKey = `${lyricsLayerOn}|${showingDisc}|${overCover}`;
    const [viewSettled, setViewSettled] = useState(null);
    const prevOverRef = useRef(overCover);
    const coverMustHide = viewSettled === viewKey && lyricsLayerOn && !showingDisc && !overCover;
    // The lyrics layer itself fades with lyricsFade; the list inside it fades in separately with lyricsShown (so the
    // picture of the previous song's lines, which is NOT inside the list, can stay while the new set is placed). The
    // arrows sit next to the list and fade with both.
    // It used to be `lyricsPlaced ? lyricsFade : 0`, which attached and detached lyricsFade every
    // time the lyrics view was left or opened. A detached native-driven value keeps running (or
    // stops) out of sight and is out of step when it is attached again, so pressing the view
    // button repeatedly could bring the lyrics in at full strength on top of the fading cover.
    // lyricsShown is 0 only while the lyrics view is open but not yet put on its line.
    const lyricsShown = useRef(new Animated.Value(initialLyricsPreplaced ? 1 : 0)).current;
    // Set when the first open reveals the list directly at full strength after a real placement;
    // the opacity effect below then skips the delay fade that belongs to song changes.
    const lyricsDirectRevealRef = useRef(false);
    const lyricsOpacity = useRef(Animated.multiply(lyricsFade, lyricsShown)).current;
    // The offset the NATIVE list last reported (scrollLyrics sets lyricsOffsetRef at once, before the native list has moved).
    // A reveal waits until the list has really reached the offset it was sent to, so the lines can never be seen
    // before they sit on their line (that was the lyrics visibly scrolling down after the Player opened).
    const lyricsNativeYRef = useRef(initialLyricsPreplaced ? initialLyricsPlacement.target : 0);
    const lyricsRevealWaitRef = useRef(null);
    const cancelLyricsRevealWait = () => {
        const w = lyricsRevealWaitRef.current;
        if (w) { lyricsRevealWaitRef.current = null; clearTimeout(w.timer); }
    };
    const whenLyricsAtOffset = (run) => {
        cancelLyricsRevealWait();
        const sent = lyricsLastScrollRef.current ? lyricsLastScrollRef.current.to : lyricsOffsetRef.current;
        if (!(sent > 1) || Math.abs(lyricsNativeYRef.current - sent) < 2) { run(); return; }
        const w = { want: sent, timer: null };
        const go = (why) => {
            if (lyricsRevealWaitRef.current !== w) return;
            lyricsRevealWaitRef.current = null;
            clearTimeout(w.timer);
            if (why) console.log(`[LYRICS] reveal ${why}`);
            run();
        };
        w.go = go;
        w.timer = setTimeout(() => go('went ahead after 400 ms, the list had not reported its offset'), 400);
        lyricsRevealWaitRef.current = w;
    };    const viewMounted = useRef(false);
    const viewAnimRef = useRef(null);
    const viewSettleTimer = useRef(null);
    useEffect(() => {
        logCover(false);
        setViewSettled(null);
        if (!viewMounted.current) {
            viewMounted.current = true;
            viewSettleTimer.current = setTimeout(() => {
                viewSettleTimer.current = null;
                const r = coverRestRef.current;
                coverFade.setValue(r.fade);
                if (r.fade) { coverDim.setValue(r.dim); coverBlur.setValue(r.blur); }
                logCover(true);
                setViewSettled(viewKey);
            }, 900);
            return undefined;
        }
        // One cross-fade for every layer that changes. Tune VIEW_FADE_MS at the top of the file.
        const go = (v, on) => Animated.timing(v, { toValue: on ? 1 : 0, duration: VIEW_FADE_MS, easing: Easing.inOut(Easing.quad), useNativeDriver: true });
        const coverOn = coverViewOn;
        const dimOn = coverDimOn;
        const blurOn = coverBlurOn;
        // A change of mode (a rotation, under its veil) is applied at once: fading it left the cover showing
        // behind the lyrics for a moment in portrait.
        if (prevOverRef.current !== overCover) {
            prevOverRef.current = overCover;
            coverFade.setValue(coverOn ? 1 : 0);
            coverDim.setValue(dimOn ? 1 : 0);
            coverBlur.setValue(blurOn ? 1 : 0);
        }
        // A view change from a track change uses the song-change transition; a toggle pressed by hand right
        // after a skip must not borrow it just because it happened inside the time window.
        const manualSinceTrackChange = manualViewChangeAtRef.current >= trackChangedAtRef.current;
        const sinceTrackChange = Date.now() - trackChangedAtRef.current;
        // The lyrics coming on right after a song change: the cover shown for them is the NEW song's, which would flash
        // up for the fade. It is hidden at once and the lyrics come in without the usual wait.
        const withSongChange = !manualSinceTrackChange && lyricsLayerOn && !showingDisc && sinceTrackChange < 1500;
        // The previous change-over must be stopped first. Its delayed "fade in" step could still
        // be waiting (170 ms) when a newer change-over started (a song with lyrics flips the view
        // twice in a row), and then fired afterwards, overwriting the newer one: the disc ended up
        // invisible while it was the selected view.
        if (viewAnimRef.current) viewAnimRef.current.stop();
        // stopTogether:false is the fix for "disc invisible but still scratchable" and "cover
        // showing through the lyrics". Animated.parallel stops EVERY animation in the group as
        // soon as one of them is stopped, and one always was: the lyrics layer's opacity is bound
        // to lyricsFade only while lyricsPlaced is true, and React Native stops a native-driven
        // value the moment it loses its view binding. Leaving the lyrics view flips lyricsPlaced
        // to false, which stopped lyricsFade, which (with the default) stopped the disc's delayed
        // fade-in and the cover's fade as well, leaving them stuck at whatever they had reached.
        // After a song change the lyrics cross-fade with the cover right away: both start at once (no wait) and run for
        // about 130 ms. This used to be instant (cover hidden in one frame, lyrics there in the next), which read as sudden.
        const quick = (v, to) => Animated.timing(v, { toValue: to, duration: LYRICS_VIEW_FADE_MS, easing: Easing.inOut(Easing.quad), useNativeDriver: true });
        // The other way round: the lyrics leaving because the song that came in has none (the old lines were held until
        // that was known). They went out (190 ms) before the cover started to come in (after a 60 ms wait, over 230 ms),
        // which left the box empty for a moment, so the cover came up out of nothing. Both go at once over the same time.
        const lyricsLeavingForSong = !manualSinceTrackChange && !lyricsLayerOn && sinceTrackChange < 4000;
        const together = withSongChange || lyricsLeavingForSong;
        const lyricsIn = together ? quick(lyricsFade, lyricsLayerOn ? 1 : 0) : go(lyricsFade, lyricsLayerOn);
        const coverAnim = together ? quick(coverFade, coverOn ? 1 : 0) : go(coverFade, coverOn);
        const discAnim = together ? quick(discFade, showingDisc ? 1 : 0) : go(discFade, showingDisc);
        const vizAnim = together ? quick(vizFade, lyricsLayerOn ? 0 : 1) : go(vizFade, !lyricsLayerOn);
        const moves = [coverAnim, lyricsIn, discAnim, vizAnim];
        if (coverOn) {
            // A cover that had fully gone is given its new dim and blur while still invisible, so it comes in already
            // looking right. One that is on screen (or still fading) changes them smoothly.
            const gone = coverHiddenAtRef.current && Date.now() - coverHiddenAtRef.current >= VIEW_FADE_MS;
            coverHiddenAtRef.current = 0;
            if (gone) { coverDim.setValue(dimOn ? 1 : 0); coverBlur.setValue(blurOn ? 1 : 0); }
            else moves.push(go(coverDim, dimOn), go(coverBlur, blurOn));
        } else if (!coverHiddenAtRef.current) coverHiddenAtRef.current = Date.now();
        // Off screen, or just back on it, there is nothing to animate: everything goes straight to where it belongs.
        // A button pressed by hand right after returning still gets its fade.
        const instantly = AppState.currentState !== 'active' ||
            (lyricsWakeSnapRef.current && manualViewChangeAtRef.current < lyricsWakeAtRef.current);
        if (instantly) {
            coverFade.setValue(coverOn ? 1 : 0);
            if (coverOn) { coverDim.setValue(dimOn ? 1 : 0); coverBlur.setValue(blurOn ? 1 : 0); }
            lyricsFade.setValue(lyricsLayerOn ? 1 : 0);
            discFade.setValue(showingDisc ? 1 : 0);
            vizFade.setValue(lyricsLayerOn ? 0 : 1);
            if (!showingDisc) setDiscActive(false);
        } else {
            const anim = Animated.parallel(moves, { stopTogether: false });
            viewAnimRef.current = anim;
            anim.start(({ finished }) => {
                if (viewAnimRef.current === anim) viewAnimRef.current = null;
                if (finished && !showingDisc) setDiscActive(false);
            });
        }
        // Safety net: whatever happened to the animations above (stopped by a detach, replaced by
        // a quick second press, dropped while the app was busy), once they should have finished
        // every layer is put at exactly the value its view calls for. A layer that already
        // reached it does not visibly change.
        if (viewSettleTimer.current) clearTimeout(viewSettleTimer.current);
        viewSettleTimer.current = setTimeout(() => {
            viewSettleTimer.current = null;
            if (!coverOn && coverFade.__getValue() > 0.01) console.log(`[VIEW] cover was still ${coverFade.__getValue().toFixed(2)} visible under the lyrics (JS-side value, may be stale with native driver), rotated=${frameRotatedRef.current}`);
            coverFade.setValue(coverOn ? 1 : 0);
            if (coverOn) { coverDim.setValue(dimOn ? 1 : 0); coverBlur.setValue(blurOn ? 1 : 0); }
            vizFade.setValue(lyricsLayerOn ? 0 : 1);
            logCover(true);
            setViewSettled(viewKey);
            lyricsFade.setValue(lyricsLayerOn ? 1 : 0);
            discFade.setValue(showingDisc ? 1 : 0);
            if (!showingDisc) setDiscActive(false);
        }, 900);
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [lyricsLayerOn, showingDisc, overCover, coverViewOn, coverDimOn, coverBlurOn]);
    useEffect(() => () => { if (viewSettleTimer.current) clearTimeout(viewSettleTimer.current); }, []);

    const lyricsScrollRef = useRef(null);
    // The list's current offset, kept on the JS side as well as in the native
    // animated value below. A portrait<->rotated swap rebuilds the native
    // ScrollView (different parent tree), which used to start the new one at
    // the top and then animate down to the active line under the veil. This
    // is what the new view is mounted at (contentOffset), so the lyrics are
    // already in place before the veil fades. It is also what tells the
    // rotated dismiss gesture whether the lyrics are at their top.
    const lyricsOffsetRef = useRef(initialLyricsPreplaced ? initialLyricsPlacement.target : 0);
    const lyricsMountOffset = useMemo(() => ({ x: 0, y: lyricsOffsetRef.current }), [frameRotated]);
    // A preplaced mount also re-applies its offset once the native content height is known (see onContentSizeChange).
    const lyricsMountSyncRef = useRef(initialLyricsPreplaced ? initialLyricsPlacement.target : null);
    // Drives the per-line opacity fade (Spotify-style - replaces the old
    // box-edge gradient overlay entirely, see the lyrics map() below).
    const lyricsScrollY = useRef(new Animated.Value(initialLyricsPreplaced ? initialLyricsPlacement.target : 0)).current;
    // Every programmatic scroll also records the offset here, so a frame swap
    // (which remounts the native ScrollView) can mount the new one exactly
    // where the old one was without waiting for an onScroll event.
    // The last scroll that was asked for (where from, where to, when, and whether it glides), so a glide that the screen
    // being off swallowed can be played again when the app wakes.
    const lyricsLastScrollRef = useRef(null);
    const scrollLyrics = (y, animated) => {
        const target = Math.max(0, y);
        if (animated && Math.abs(target - lyricsOffsetRef.current) < 0.5) return;
        lyricsLastScrollRef.current = { from: lyricsOffsetRef.current, to: target, at: Date.now(), animated: !!animated, state: AppState.currentState, songId: nowTrackIdRef.current };
        lyricsOffsetRef.current = target;
        lyricsScrollRef.current?.scrollTo({ y: target, animated: !!animated });
    };
    const lyricsBgAtRef = useRef(0);         // when the app last went to the background
    const lyricsWakeSnapRef = useRef(false); // first placement after returning must not travel
    const lyricsWakeAtRef = useRef(0);       // when that return happened
    const lyricsWakeCycleRef = useRef(0);    // background timestamp already armed for wake
    const lyricsActiveAtRef = useRef(0);     // when the app last became active
    const instantNow = () => AppState.currentState === 'background' || lyricsWakeSnapRef.current;
    const lyricsSwapSnapRef = useRef(false); // set by a portrait/landscape swap: the next placing must not glide
    // One rule for how a line is moved to. "jump" = opening, a seek, a new song, a wake.
    const lyricsGlide = (target, skipAnimation, measured = true) => {
        const move = Math.abs(target - lyricsOffsetRef.current);
        const placed = lyricsPlacedRef.current;
        let reason = null;
        if (lyricsSwapSnapRef.current) reason = 'swap';
        else if (lyricsWakeSnapRef.current) reason = 'wake';
        else if (AppState.currentState === 'background') reason = 'background';
        else if (skipAnimation && !(placed && move <= LYR_LH * 3)) reason = placed ? 'far jump' : 'not placed';
        if (!reason) return true;
        console.log(`[LYRICS] snap reason=${reason} measured=${measured ? 'yes' : 'no'} move=${Math.round(move)}pt placed=${placed ? 'yes' : 'no'} app=${AppState.currentState}`);
        return false;
    };
    const lyricsRowYRef = useRef(null);
    const lyricsRowHRef = useRef(null);   // each row's height (a long line wraps to 2 or 3 lines)
    if (!lyricsRowYRef.current) {
        const yMap = new Map();
        const hMap = new Map();
        if (cachedLyricsLayout && lyricsData && cachedLyricsLayout.count === lyricsData.length) {
            for (let i = 0; i < cachedLyricsLayout.count; i++) {
                if (cachedLyricsLayout.ys[i] !== undefined) yMap.set(i, cachedLyricsLayout.ys[i]);
                if (cachedLyricsLayout.hs[i] !== undefined) hMap.set(i, cachedLyricsLayout.hs[i]);
            }
        }
        lyricsRowYRef.current = yMap;
        lyricsRowHRef.current = hMap;
    }
    // For a line that wraps onto several rows of text: the text of each visual row, from
    // onTextLayout. Each visual row then fades on its own at the top and bottom edge, so a long
    // line fades smoothly instead of as one flat block.
    // Lines known to fit on ONE row of text (from onTextLayout). Only those, and the rows of a
    // wrapped line, can be drawn as thin slices at the box edge (see the lyrics map() below).
    // The scroll offset in steps of half a row, so the few lines near the top and bottom edge
    // (the only ones drawn as slices) can be picked without re-rendering on every pixel.
    // Every new lyric set (a different song's lines) gets a new key, so its rows
    // remount and report their real positions through onLayout.
    const lyricsSetRef = useRef({ data: lyricsData, n: 1 });
    const prevSetDataRef = useRef(undefined);   // the set of lines that was on screen before the current one
    if (lyricsSetRef.current.data !== lyricsData) {
        prevSetDataRef.current = lyricsSetRef.current.data;
        lyricsSetRef.current = { data: lyricsData, n: lyricsSetRef.current.n + 1 };
        // The previous song's positions must not be readable for the new lines: the remount
        // below makes every row report a fresh one, and until then "not measured" is correct.
        lyricsRowYRef.current.clear();
        lyricsRowHRef.current.clear();
    }
    const lyricsSetKey = lyricsSetRef.current.n;
    // Every line's opacity is worked out from lyricsScrollY, the list's scroll offset, which is
    // only ever updated by scroll events. A new set of lines (a new song, or lyrics appearing where
    // there were none, which builds a fresh list) starts at offset 0 WITHOUT any scroll event, so
    // lyricsScrollY kept the previous song's offset (say 1500): every line then counted as far
    // outside the box and was fully faded out. The lyrics stayed invisible until the list happened
    // to scroll, which a first line does not do (it sits where the list already is): "lyrics don't
    // show up until the second line", sometimes for 30 s. The value is now put back to 0 together
    // with the list whenever the set of lines changes.
    // A layout effect, so the hide below lands before the new lines are first painted: as a normal effect the new song's
    // rows were drawn for one frame at the old song's scroll offset before lyricsShown went to 0.
    // Song to song with the lyrics open: the old lines are drawn once more as a still picture (where they were, as lit as
    // they were) and stay there until the new song's lines are actually on their line, then the two cross-fade. Fading
    // the picture on its own the moment the new set arrived (while the new lines were still hidden) is what left the
    // box empty for the placing wait.
    const [lyricsGhost, setLyricsGhost] = useState(null);
    const lyricsGhostOp = useRef(new Animated.Value(0)).current;
    const lyricsGhostRef = useRef(null);   // the ghost currently drawn (a state read inside the fade callback would be late)
    const lastLitRef = useRef({ data: undefined, line: -1 });   // the lit line of the last committed render
    const fadeGhostOut = () => {
        if (!lyricsGhostRef.current) return;
        if (instantNow()) { clearGhost(); return; }
        const anim = Animated.timing(lyricsGhostOp, { toValue: 0, duration: LYRICS_SWAP_OUT_MS, easing: Easing.inOut(Easing.quad), useNativeDriver: true });
        anim.start(({ finished }) => {
            if (!finished) return;
            lyricsGhostRef.current = null;
            setLyricsGhost(null);
        });
    };
    const clearGhost = () => {
        lyricsGhostOp.stopAnimation();
        lyricsGhostOp.setValue(0);
        if (lyricsGhostRef.current) { lyricsGhostRef.current = null; setLyricsGhost(null); }
    };
    // The next song has no lyrics (the answer came while the old lines were held): they fade out with the cover coming in.
    useEffect(() => {
        if (lyricsPending || showingLyrics) return;
        // The hold is over without lyrics: the cover is what is shown now, so the next unknown song must not hold anything.
        lyricsWasOnRef.current = false;
        if (lyricsGhostRef.current) fadeGhostOut();
    }, [lyricsPending]);
    const lyricsInitialSetSkipRef = useRef(initialLyricsPreplaced);
    useLayoutEffect(() => {
        if (lyricsInitialSetSkipRef.current) {
            lyricsInitialSetSkipRef.current = false;
            return;
        }
        const prevOffset = lyricsOffsetRef.current;
        const prevData = prevSetDataRef.current;
        lyricsDirectRevealRef.current = false;
        // Also when the new song's lines are not known yet (lyricsPending): the old ones are held as the picture until the answer.
        // During a hold they are held even if lyricsPlacedRef was reset since (the last song change showed them at once,
        // then the track-change effect cleared the flag: a fast skip from a cached-lyrics song to a song still unread).
        // Requiring the flag there left that path with no ghost at all, which is the empty box again.
        if ((showingLyrics || lyricsPending) && (lyricsPlacedRef.current || lyricsPending) && prevData && prevData.length && lastLitRef.current.data === prevData) {
            lyricsGhostOp.stopAnimation();
            lyricsGhostOp.setValue(1);
            const ghost = { data: prevData, offset: prevOffset, line: lastLitRef.current.line };
            lyricsGhostRef.current = ghost;
            setLyricsGhost(ghost);
        }
        lyricsScrollY.setValue(0);
        lyricsOffsetRef.current = 0;
        scrollLyrics(0, false);
        if (showingLyrics && lyricsPlacedRef.current) {
            if (lyricsShownAnimRef.current) { lyricsShownAnimRef.current.stop(); lyricsShownAnimRef.current = null; }
            lyricsShown.setValue(0);
            if (Date.now() - trackChangedAtRef.current < 4000 && lyricsData && lyricsData.length && lyricsStartAtTop(playheadDur, rawActiveLine) && !instantNow()) {
                // A new song: its lines are shown at once (a 60 ms fade) on the spot a song's first line rests on, which is
                // where every song starts; waiting for each row to be measured and for the first position reading kept
                // the box empty for a second or more. The first real positioning then snaps if the song is further on.
                lyricsJustJumpedRef.current = true;
                const anim = Animated.timing(lyricsShown, { toValue: 1, duration: LYRICS_SWAP_IN_MS, easing: Easing.inOut(Easing.quad), useNativeDriver: true });
                lyricsShownAnimRef.current = anim;
                anim.start(() => { if (lyricsShownAnimRef.current === anim) lyricsShownAnimRef.current = null; });
                fadeGhostOut();
                console.log(`[LYRICS] new lines shown ${Date.now() - trackChangedAtRef.current} ms after the song changed`);
                return;
            }
            // Back to "not placed yet" together with the hide, or a new set of lines for the same song (lines read late,
            // a Blank Line Gap change) would stay hidden: nothing else would put the flag back.
            lyricsPlacedRef.current = false;
            lyricsWaitSince.current = Date.now();
            setLyricsPlaced(false);
        }
    }, [lyricsSetKey]);
    // Bumped every time a row's real Y position lands via onLayout — the
    // scroll-to-line effect below depends on this so it re-runs once the
    // position it needs actually exists, instead of only reacting to
    // activeLine/showingLyrics changes. Without it: onLayout for a given
    // line can land a frame or two after lyrics are toggled on or a track
    // just started (React Native's onLayout is inherently async), the
    // effect finds nothing yet in the map for the current line, silently
    // gives up, and — since nothing else re-triggers it — the view just
    // sits wherever it was until activeLine naturally changes to a new
    // line and the effect runs again with the position now populated.
    // That's the reported "doesn't jump to the line until the next line
    // change" — not a timing/animation issue, a dropped retry.
    const [lyricsLayoutVersion, setLyricsLayoutVersion] = useState(0);
    // Every row reports its layout on its own; each report used to re-render this whole screen
    // (20+ times when a song's lyrics appeared, which also held up the first placing). The
    // reports of one moment are now folded into a single re-render.
    const layoutBumpPending = useRef(false);
    const bumpLyricsLayout = () => {
        if (layoutBumpPending.current) return;
        layoutBumpPending.current = true;
        requestAnimationFrame(() => { layoutBumpPending.current = false; setLyricsLayoutVersion(v => v + 1); });
    };
    // The lyrics box keeps the cover's exact size, but its native rows are
    // recreated when the portrait/landscape tree changes. The new ScrollView
    // is mounted at the offset it had before the swap (see contentOffset on
    // the ScrollView below), and this only re-checks the placement once the
    // new rows report their layout. Marking it as a jump keeps that re-check
    // an instant snap instead of a visible animated catch-up under the veil.
    // The rows' positions of the OLD layout (different width, so different wrapping) must not be used to place the line in
    // the new one: they are forgotten in the same commit that recreates the rows (before any new row reports), and the
    // placing waits for the fresh measurements and then snaps once.
    // The rows are remounted together with that clearing (the key below includes this counter): a row whose frame did not
    // change would not report its position again, and the placing would wait for a measurement that never comes.
    const lyricsFrameEpochRef = useRef(0);
    const lyricsFrameFirstRunRef = useRef(true);
    useLayoutEffect(() => {
        if (lyricsFrameFirstRunRef.current) lyricsFrameFirstRunRef.current = false;
        else {
            lyricsFrameEpochRef.current += 1;
            lyricsSwapSnapRef.current = true;
            lyricsRowYRef.current.clear();
            lyricsRowHRef.current.clear();
        }
        // The list is rebuilt, so a drag in progress is over: back to following the song (see onScrollBeginDrag).
        if (lyricsResyncTimer.current) { clearTimeout(lyricsResyncTimer.current); lyricsResyncTimer.current = null; }
        setLyricsManualScroll(false);
    }, [frameRotated, frameW, frameH, lyricsSize]);
    useEffect(() => {
        lyricsJustJumpedRef.current = true;
        setLyricsLayoutVersion(v => v + 1);
    }, [frameRotated, frameW, frameH, lyricsSize]);
    // Manual scroll support: dragging the lyrics view pauses auto-sync;
    // after `lyricsResyncSec` idle seconds (Settings → Lyrics), it resumes
    // and snaps back to the currently-playing line.
    const [lyricsManualScroll, setLyricsManualScroll] = useState(false);
    const lyricsResyncTimer = useRef(null);
    const armResyncTimer = () => {
        if (lyricsResyncTimer.current) clearTimeout(lyricsResyncTimer.current);
        lyricsResyncTimer.current = setTimeout(() => setLyricsManualScroll(false), lyricsResyncSec * 1000);
    };
    useEffect(() => () => { if (lyricsResyncTimer.current) clearTimeout(lyricsResyncTimer.current); }, []);
    // "Lyrics don't reset to the top on a new song" — lyricsRowYRef never
    // got cleared on a track change, so a new song's ScrollView could start
    // out using stale row-Y values left over from the *previous* song's
    // layout (same index, different line, different height) until its own
    // onLayout calls landed and overwrote them one by one. Also explicitly
    // snap the scroll position itself back to the top and drop manual-scroll
    // mode, so a song switch always starts from a clean, unscrolled view
    // instead of wherever the last song's lyrics happened to leave it.
    // Opening the Player straight onto lyrics: the first placement is revealed at full strength at once
    // (the slide-in is still covering the rows measuring), instead of fading in late after the open.
    const initialLyricsOpenRevealRef = useRef(initialLyricsPreplaced || !showingLyrics ? null : { id: nowIdRef.current });
    const lyricsTrackResetFirstRef = useRef(true);
    useEffect(() => {
        const firstRun = lyricsTrackResetFirstRef.current;
        lyricsTrackResetFirstRef.current = false;
        if (firstRun && initialLyricsPreplaced) return;
        // A later song change is not the first open, so it gets the normal song-change fade.
        if (!firstRun) initialLyricsOpenRevealRef.current = null;
        lyricsDirectRevealRef.current = false;
        // The row map is NOT cleared here any more. Clearing it, then relying on
        // onLayout to refill it, failed whenever a new song's line kept the same
        // index and height: onLayout does not fire again for an unchanged row, so
        // its Y stayed undefined and the scroll effect returned without scrolling.
        // Each new set of lines now remounts (lyricsSetKey below), which always
        // reports a fresh Y, so the stale entries are overwritten.
        setLyricsLayoutVersion(v => v + 1);
        setLyricsManualScroll(false);
        // A track change (skip, crossfade landing, natural advance) is a
        // jump too, same as a manual seek — see lyricsJustJumpedRef's
        // declaration.
        lyricsJustJumpedRef.current = true;
        lyricsOffsetRef.current = 0;
        scrollLyrics(0, false);
        // A new song hides the lyrics again until they are on the right line, so the top
        // of the list never shows for a moment and then jumps.
        lyricsPlacedRef.current = false;
        lyricsWaitSince.current = Date.now();
        setLyricsPlaced(false);
    }, [currentTrack?.id]);
    // "Lyrics should already be at the place in the song before needing to
    // move when the music player is opened" — this effect's scrollTo was
    // ALWAYS animated, including the very first positioning right after
    // showingLyrics flips true, so opening the lyrics view visibly
    // scrolled from the top into place instead of just appearing already
    // correct. Tracks whether showingLyrics was already true last render;
    // only that specific "just opened" transition snaps instantly — a
    // genuine active-line advance while already looking at the view still
    // animates normally.
    const wasShowingLyricsRef = useRef(showingLyrics);
    // The lyrics stay invisible until the view has been put on the right line once. Right after the
    // Player opens the real position (and the row measurements) can arrive a few frames late, and the
    // list used to show its top for that moment and then snap down. A short timer shows it anyway if
    // that placing never happens (a song with no timed line yet, a position that never arrives).
    const [lyricsPlaced, setLyricsPlaced] = useState(initialLyricsPreplaced);
    const lyricsPlacedRef = useRef(initialLyricsPreplaced);
    const lyricsWaitSince = useRef(Date.now());
    const markLyricsPlaced = (byPosition = true) => {
        if (!lyricsPlacedRef.current) {
            const openedNow = !!(initialLyricsOpenRevealRef.current && initialLyricsOpenRevealRef.current.id === nowIdRef.current);
            lyricsPlacedRef.current = true;
            setLyricsPlaced(true);
            if (initialLyricsOpenRevealRef.current && initialLyricsOpenRevealRef.current.id === nowIdRef.current) {
                initialLyricsOpenRevealRef.current = null;
                // A timeout fallback has no confirmed position: let the normal fade handle it rather than
                // showing the top at full strength before a late position arrives.
                if (byPosition) {
                    lyricsShown.setValue(1);
                    lyricsDirectRevealRef.current = true;
                }
            }
            // The new lines are in place: the picture of the previous song's lines can go as they fade in.
            fadeGhostOut();
            const waited = Date.now() - lyricsWaitSince.current;
            if (waited > 300 || openedNow) console.log(`[LYRICS] put on its line after ${waited} ms (open cache=${cachedLyricsLayout ? 'hit' : 'miss'} byPosition=${byPosition})`);
        }
    };
    // Hidden at once while a song's lyrics are being put on their line (the old text must never show on the new
    // song), then faded in as soon as they are ready: no pop, and the wait itself is short (see markLyricsPlaced).
    const lyricsShownAnimRef = useRef(null);
    // A cached first open already mounts the list visible on its line; skip the fade-in effect on that mount.
    const lyricsSkipFirstShownEffectRef = useRef(initialLyricsPreplaced);
    useEffect(() => {
        if (lyricsShownAnimRef.current) { lyricsShownAnimRef.current.stop(); lyricsShownAnimRef.current = null; }
        cancelLyricsRevealWait();
        if (lyricsSkipFirstShownEffectRef.current) {
            lyricsSkipFirstShownEffectRef.current = false;
            return;
        }
        // Closing: 1 again so the lyrics fade out with their layer, but only if they were showing (this runs before the
        // reset effect below, so the ref still holds the state they were left in). Closed before they were placed, the
        // layer was still near 0 and setting 1 here made it pop up to whatever it had reached.
        // (A ghost still up when the lyrics view closes is faded, not cut: the next song has no lyrics and the held lines go out with the cover coming in.)
        if (!showingLyrics) { initialLyricsOpenRevealRef.current = null; lyricsDirectRevealRef.current = false; if (lyricsPlacedRef.current) lyricsShown.setValue(1); if (lyricsGhostRef.current && !lyricsPending) fadeGhostOut(); return; }
        if (!lyricsPlaced) {
            lyricsDirectRevealRef.current = false;
            // Lines that arrive within moments of a song change (read late) are shown at once as well, at the top.
            // Not when the song is already further in (it changed while the app was away): that showed the first line, then
            // jumped. Those wait to be put on the right line and then fade in.
            if (Date.now() - trackChangedAtRef.current < 4000 && lyricsData && lyricsData.length && lyricsStartAtTop(playheadDur, rawActiveLine) && !instantNow()) {
                lyricsJustJumpedRef.current = true;
                // With the old lines still held as a picture the new ones fade in over them; without one the layer's own fade does it.
                if (lyricsGhostRef.current && !instantNow()) {
                    lyricsShown.setValue(0);
                    const anim = Animated.timing(lyricsShown, { toValue: 1, duration: LYRICS_SWAP_IN_MS, easing: Easing.inOut(Easing.quad), useNativeDriver: true });
                    lyricsShownAnimRef.current = anim;
                    anim.start(() => { if (lyricsShownAnimRef.current === anim) lyricsShownAnimRef.current = null; });
                } else lyricsShown.setValue(1);
                fadeGhostOut(); console.log(`[LYRICS] late lines shown at once, ${Date.now() - trackChangedAtRef.current} ms after the song changed`); }
            else lyricsShown.setValue(0);
            return;
        }
        if (lyricsDirectRevealRef.current) {
            lyricsDirectRevealRef.current = false;
            whenLyricsAtOffset(() => lyricsShown.setValue(1));
            return;
        }
        // The fade starts only once the list has really reached its offset (see whenLyricsAtOffset).
        const fadeMs = (Date.now() - trackChangedAtRef.current < 1500) ? LYRICS_SWAP_IN_MS : 220;
        whenLyricsAtOffset(() => {
            if (instantNow()) { lyricsShown.setValue(1); return; }
            const anim = Animated.timing(lyricsShown, { toValue: 1, duration: fadeMs, easing: Easing.out(Easing.cubic), useNativeDriver: true });
            lyricsShownAnimRef.current = anim;
            anim.start(() => { if (lyricsShownAnimRef.current === anim) lyricsShownAnimRef.current = null; });
        });
    }, [lyricsPlaced, showingLyrics, lyricsShown]);
    useEffect(() => { lastLitRef.current = { data: lyricsData, line: activeLine }; });
    // Waking the app (screen turned back on). 1) A "no lyrics" answer given while the app was in the background is not
    // trusted: the song is looked up again. 2) Fades that were started while no frames were being drawn may not have run,
    // so a lyrics view that is on screen is put at its rest values and re-placed on the current line.
    const showingLyricsRef = useRef(showingLyrics);
    showingLyricsRef.current = showingLyrics;
    const lyricsPendingRef = useRef(lyricsPending);
    lyricsPendingRef.current = lyricsPending;
    const viewRestRef = useRef(null);
    viewRestRef.current = { lyrics: lyricsLayerOn ? 1 : 0, disc: showingDisc ? 1 : 0, viz: lyricsLayerOn ? 0 : 1 };
    useEffect(() => {
        const sub = AppState.addEventListener('change', (st) => {
            const wakeStartedAt = Date.now();
            if (st === 'background') { lyricsBgAtRef.current = Date.now(); return; }
            // 'inactive' after a background is the app on its way back: everything is put right then, not only at
            // 'active'. Nothing is allowed to fade or travel: what was missed is simply there.
            const wasAway = lyricsBgAtRef.current > lyricsActiveAtRef.current;
            if (st !== 'active' && !(st === 'inactive' && wasAway)) return;
            if (st === 'active') lyricsActiveAtRef.current = Date.now();
            if (wasAway && lyricsWakeCycleRef.current !== lyricsBgAtRef.current) {
                lyricsWakeCycleRef.current = lyricsBgAtRef.current;
                lyricsWakeAtRef.current = Date.now();
                lyricsWakeSnapRef.current = true;
                setLyricsLayoutVersion(v => v + 1);
                // Only the first placement may skip its travel. With nothing to place (no lyrics), let go of it.
                const armedAt = lyricsWakeAtRef.current;
                setTimeout(() => { if (lyricsWakeAtRef.current === armedAt) lyricsWakeSnapRef.current = false; }, 1200);
            }
            // The view animations did not run while the app was asleep: every layer goes straight to the look its
            // current view and setting call for.
            viewAnimRef.current?.stop();
            const coverRest = coverRestRef.current;
            coverFade.setValue(coverRest.fade);
            if (coverRest.fade) { coverDim.setValue(coverRest.dim); coverBlur.setValue(coverRest.blur); }
            const rest = viewRestRef.current;
            lyricsFade.setValue(rest.lyrics);
            discFade.setValue(rest.disc);
            vizFade.setValue(rest.viz);
            const missed = forgetBackgroundMisses();
            if (missed.has(nowIdRef.current)) setLyricsRetryTick(t => t + 1);
            // The live line was not running while away: treat the first move of the lit line as a jump (a far one
            // snaps, a near one still glides, see the scroll effect).
            lyricsJustJumpedRef.current = true;
            // A cross-fade that was started as the screen went off never ran: the old lines held as a picture would still be up.
            if (lyricsGhostRef.current && !lyricsPendingRef.current) clearGhost();
            if (showingLyricsRef.current && lyricsPlacedRef.current) {
                lyricsShownAnimRef.current?.stop();
                lyricsShown.setValue(1);
            }
            logWake('lyrics wake', wakeStartedAt);
        });
        return () => sub.remove();
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, []);
    useEffect(() => {
        if (!showingLyrics || lyricsPlaced) return undefined;
        // Shown after 250 ms even without a position, but not while NO row has been measured yet (the list would then be
        // drawn at the top and jump): that gets up to 700 ms in total, and rows that are measured end the wait on their own.
        // A first open onto lyrics waits longer for a real position so it can be placed and revealed directly.
        // Last-resort timeout uses a normal fade (never a forced full-strength reveal) to avoid flashing the top.
        let id = null;
        const check = () => {
            const elapsed = Date.now() - lyricsWaitSince.current;
            const openRevealPending = !!(initialLyricsOpenRevealRef.current && initialLyricsOpenRevealRef.current.id === nowIdRef.current);
            const hasRows = lyricsRowYRef.current.size > 0;
            // Never put the lines on screen before they are measured and placed: that shows the top and then scrolls.
            // A busy first mount (the Player is still sliding in) can delay the measuring by a second or more, so
            // wait for it; the long cap only exists so a broken list can never stay hidden for good.
            if (openRevealPending && elapsed < 1200) { id = setTimeout(check, 100); return; }
            if (!hasRows && lyricsData?.length && elapsed < 3500) { id = setTimeout(check, 100); return; }
            console.log('[LYRICS] shown without a measured position (timeout)');
            markLyricsPlaced(false);
        };
        id = setTimeout(check, 250);
        return () => { if (id) clearTimeout(id); };
    }, [showingLyrics, lyricsPlaced]);
    // One placement from the current line target. A short time after returning, the first placement
    // does not travel (the lyrics were already there while the app was away); after that normal
    // gliding applies. If a line changed less than 300 ms before the return and the list has not been
    // moved to it yet, glide from where it is. The list is never scrolled BACK first: a placement made
    // in the background is already on screen, and replaying it showed as a one-frame flash.
    const placeLyrics = ({ target, skipAnimation, measured = true, mark = true, lineAgeAtWake = null }) => {
        const last = lyricsLastScrollRef.current;
        const trackId = nowTrackIdRef.current;
        if (lyricsWakeSnapRef.current && lyricsPlacedRef.current && !lyricsManualScroll
            && lineAgeAtWake !== null && lineAgeAtWake < 0.3) {
            const startTarget = (last && typeof last.to === 'number' && last.songId === trackId && Math.abs(last.to - target) > 0.5)
                ? last.to : null;
            if (startTarget !== null) {
                lyricsWakeSnapRef.current = false;
                lyricsSwapSnapRef.current = false;
                lyricsJustJumpedRef.current = false;
                scrollLyrics(startTarget, false);
                console.log(`[LYRICS] wake: line changed ${Math.round(lineAgeAtWake * 1000)} ms before return, placing on previous line then gliding`);
                requestAnimationFrame(() => {
                    if (!lyricsScrollRef.current || nowTrackIdRef.current !== trackId) return;
                    scrollLyrics(target, true);
                });
                if (mark) {
                    wasShowingLyricsRef.current = true;
                    markLyricsPlaced();
                }
                return;
            }
        }
        const move = Math.round(Math.abs(target - lyricsOffsetRef.current));
        const animated = lyricsGlide(target, skipAnimation, measured);
        const sinceWake = Date.now() - lyricsWakeAtRef.current;
        if (sinceWake < 5000) console.log(`[LYRICS] after return +${sinceWake}ms: ${move < 1 ? 'already there' : animated ? 'glide' : 'snap'} move=${move}pt`);
        scrollLyrics(target, animated);
        lyricsSwapSnapRef.current = false;
        lyricsWakeSnapRef.current = false;
        if (mark) {
            wasShowingLyricsRef.current = true;
            lyricsJustJumpedRef.current = false;
            markLyricsPlaced();
        }
    };
    useEffect(() => {
        if (!showingLyrics) {
            wasShowingLyricsRef.current = false;
            lyricsWakeSnapRef.current = false;
            // Every time the lyrics view is opened again it starts hidden until placed.
            if (lyricsPlacedRef.current) { lyricsPlacedRef.current = false; setLyricsPlaced(false); }
            lyricsWaitSince.current = Date.now();
            return;
        }
        const justOpened = !wasShowingLyricsRef.current;
        // Real gap found here: this used to mark "opened" true on the very
        // first run regardless of activeLine. But activeLine starts at -1
        // (progress hasn't polled yet, duration still 0 — see its own
        // computation above) for whatever brief window that takes, so the
        // FIRST positioning this effect does is necessarily a guess (top of
        // the list, the activeLine<0 branch below). Once real progress
        // lands a moment later and activeLine becomes the actual current
        // line, wasShowingLyricsRef was already true — so THAT correction
        // (top → the real position) no longer counted as "just opened" and
        // animated instead of snapping, which is exactly "opening the
        // player visibly scrolls the lyrics into place" rather than
        // already being there. Only mark "opened" once there's a genuine
        // line to have opened on, so that first real correction still
        // counts as part of opening.
        // Either kind of jump (view just opened, or a seek/track-change
        // just happened) should snap instead of animate — only a natural
        // one-line-at-a-time advance while already sitting on the view
        // should animate. Only actually consumed (both this and
        // wasShowingLyricsRef below) once a scrollTo genuinely happens —
        // see the y===undefined bail-out below for why: the target row not
        // being measured yet is a second, separate way this could still
        // end up animating a correction that should have snapped.
        const skipAnimation = justOpened || lyricsJustJumpedRef.current;
        // Before the song reaches its first timed line (activeLine === -1,
        // e.g. a [00:00]-style intro gap, or seeking back to the very
        // start), this used to just no-op and leave the view wherever it
        // last was — "should automatically go to the start if the song
        // hasn't started the lyrics yet." Scroll to top for that case too,
        // not just skip it, and release manual-scroll so a deliberate
        // scroll-up-to-the-top by the user doesn't immediately get
        // overridden by the very next tick before the position has
        // actually caught up.
        if (activeLine === -3) {
            if (lyricsManualScroll) return;
            const arr = lyricsData || [];
            let prev = rawActiveLine - 1; while (prev >= 0 && !arr[prev]?.text) prev--;
            let next = rawActiveLine + 1; while (next < arr.length && !arr[next]?.text) next++;
            const hasPrev = prev >= 0, hasNext = next < arr.length;
            const yPrev = hasPrev ? lyricsRowYRef.current.get(prev) : undefined;
            const yNext = hasNext ? lyricsRowYRef.current.get(next) : undefined;
            if ((hasPrev && yPrev === undefined) || (hasNext && yNext === undefined)) return;   // wait for the rows to be measured
            let target;
            // Halfway between the BOTTOM of the line before and the TOP of the line after (the line before can be 2 or 3
            // lines tall). The 17 is half of a one-line row: the spot an active line's middle rests on.
            if (hasPrev && hasNext) target = (yPrev + (lyricsRowHRef.current.get(prev) ?? LYR_LH) + yNext) / 2;
            else if (hasPrev) target = yPrev + LYR_HALF;
            else if (hasNext) target = yNext + LYR_HALF;
            else return;
            const gapY = Math.max(0, target - (COVER) * 0.5);
            placeLyrics({ target: gapY, skipAnimation, measured: true, mark: playheadDur > 0 });
            return;
        }
        if (activeLine < 0) {
            console.log(`[LYRICS] no line lit: raw=${rawActiveLine} position=${(playheadPos || 0).toFixed(1)}s of ${(playheadDur || 0).toFixed(1)}s, playing=${isPlaying}, first timed line at ${lyricsData?.[0]?.time ?? 'n/a'}s`);
            if (lyricsManualScroll) return;
            // Real gap in the fix above (the y===undefined guard's twin
            // case, missed on the first pass): activeLine is forced to -1
            // for TWO different reasons — genuinely before the song's
            // first timed line (duration>0, a real, stable state worth
            // consuming the flags for), or simply because
            // the playhead's duration isn't known yet right after
            // opening (progress hasn't polled). That second case looked
            // identical to the first here, so the very first run — before
            // real position data ever arrived — was scrolling to 0 (fine,
            // that's where it already was) AND immediately marking
            // "opened" + clearing the jump flag. The NEXT run, once
            // duration/position actually loaded and activeLine resolved to
            // the real current line, then found both flags already
            // consumed and animated the correction — which is exactly
            // "starts at the top, then scrolls down by itself." Only
            // consuming the flags once duration>0 confirms this -1 is the
            // real, stable answer (not a placeholder) closes that gap.
            // A song that has only just started (this Player was open when it changed) is at its start, where the list
            // already is (the first line sits on the middle at offset 0): it is shown at once instead of waiting for the
            // first position reading, which used to keep the lyrics hidden for the first second or more.
            const isRealPosition = playheadDur > 0 || playheadPos > 0 || (trackChangedAtRef.current > 0 && Date.now() - trackChangedAtRef.current < 3000);
            // Before the first line: sit exactly where the first line will sit once it is the
            // active one, so when it lights up nothing has to move. (Used to scroll to 0, which
            // is only the same spot when the first row happens to be near the top.) The first
            // row not being measured yet: wait for its layout rather than guess.
            const firstIdx = Math.max(0, (lyricsData || []).findIndex(l => l.text));   // an empty first timestamp has no row
            const firstY = lyricsRowYRef.current.get(firstIdx);
            if (firstY === undefined && lyricsData?.length) return;
            const preRollY = firstY === undefined ? 0 : Math.max(0, firstY + LYR_HALF - (COVER) * 0.5 - LYR_HALF_ROW);
            placeLyrics({ target: preRollY, skipAnimation, measured: firstY !== undefined, mark: isRealPosition });
            return;
        }
        if (lyricsManualScroll) {
            if (Date.now() - lyricsWakeAtRef.current < 5000) console.log('[LYRICS] after return: not moved, lyrics are being scrolled by hand');
            return;
        }
        const y = lyricsRowYRef.current.get(activeLine);
        // Real gap found here too: this used to bail out on an unmeasured
        // row WITHOUT the guard above — meaning by the time
        // lyricsLayoutVersion bumps (the row finally lays out) and this
        // effect re-runs, justOpened/lyricsJustJumpedRef had already been
        // consumed by THIS run even though it never actually positioned
        // anything. The real, only-successful positioning then landed on a
        // later run with skipAnimation already false — animating in
        // exactly the same way the activeLine<0 race above did. Returning
        // before consuming either flag means the eventual real positioning
        // still sees them intact.
        if (y === undefined) {
            console.log(`[LYRICS] active line ${activeLine} not measured yet, waiting for its layout`);
            return;
        }
        // Was 0.32 (a third of the way down) — with only a few short lines
        // around the active one (typical for this box's height), anchoring
        // near the top third left most of the box empty below it, since
        // there usually isn't enough surrounding lyric text to fill the
        // rest of the frame either way. The box is exactly the same size as
        // the cover art it swaps places with, so centering the active line
        // instead means the used/empty space splits evenly top and bottom —
        // matching how the cover fills that box symmetrically, which is the
        // actual ask ("symmetrical around the song cover").
        const lineY = Math.max(0, y + LYR_HALF - (COVER) * 0.5);
        const lineTime = lyricsData?.[activeLine]?.time;
        const rate = playbackRate > 0 ? playbackRate : 1;
        const lineAgeAtWake = (lyricsWakeSnapRef.current && Number.isFinite(lineTime))
            ? (playheadPos + lyricsOffsetSec - lineTime) / rate - Math.max(0, Date.now() - lyricsWakeAtRef.current) / 1000
            : null;
        // A jump snaps because the right line could be anywhere; see lyricsGlide for when it glides anyway.
        placeLyrics({ target: lineY, skipAnimation, measured: true, lineAgeAtWake });
    }, [activeLine, rawActiveLine, showingLyrics, lyricsManualScroll, lyricsLayoutVersion]);

    // Re-sync only when needed: on mount, on play/pause toggling, on a track
    // switch, or if the running animation has drifted noticeably from what
    // the real progress hook reports (e.g. after a system hiccup). Anything
    // else, the animation just keeps running uninterrupted at real-time speed
    // — no restart, no stutter.
    const lastSyncedTrackIdRef = useRef(slotKey);
    const discResyncTimer = useRef(null);
    const syncPausedUntil = useRef(0);
    // Disc scratch: the bar and the playhead follow the engine's real time position (readings
    // can move backwards while scratching) until the hand-over (handleScratchEnd) settles them.
    useEffect(() => {
        if (!discHeld) return undefined;
        discWatchActiveRef.current = true;
        bar.setHold(true);
        stopAnim();
        syncPausedUntil.current = Number.MAX_SAFE_INTEGER;
        let cancelled = false;
        const songId = currentTrack?.id;
        const qid = currentTrack?._qid;
        const follow = () => {
            if (cancelled || !scratchBarRef.current) return;
            AudioEngine.getProgress().then((p) => {
                if (cancelled || !scratchBarRef.current || !(p?.duration > 0)) return;
                if (!matchesSong({ id: songId, qid }, p)) return;
                const now = Date.now();
                bar.feed({ id: p.id, qid: p.qid ?? qid, position: p.position, duration: p.duration, at: now }, {
                    now, allowBack: true, source: 'disc',
                });
                const r = Math.max(0, Math.min(1, p.position / p.duration));
                bar.setStatic(r);
            }).catch(() => { });
        };
        follow();
        const id = setInterval(follow, 90);
        return () => {
            cancelled = true;
            clearInterval(id);
            discWatchActiveRef.current = false;
            clearTimeout(scratchWatchdogRef.current);
            scratchWatchdogRef.current = null;
            clearTimeout(discResyncTimer.current);
            if (scratchBarRef.current) {
                // The timer is only a fallback for a scratch that never reached native at all.
                syncPausedUntil.current = Number.MAX_SAFE_INTEGER;
                discResyncTimer.current = setTimeout(() => {
                    if (discHeldRef.current || !scratchBarRef.current) return;
                    scratchBarRef.current = false;
                    syncPausedUntil.current = Date.now() + 250;
                    bar.setHold(false);
                    reanchorBar(true);
                }, 1500);
            } else {
                // The scratch already handed over (settleTo owns the bar). Wait a moment for the
                // engine's progress to catch up before the main poll feeds the playhead again.
                syncPausedUntil.current = Date.now() + 250;
                bar.setHold(false);
            }
        };
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [discHeld]);

    // Polled readings keep the playhead and the bar in step and, while paused, settle the
    // frozen bar on the engine's exact position.
    useEffect(() => {
        if (discHeld || Date.now() < syncPausedUntil.current) return;
        lastSyncedTrackIdRef.current = slotKey;
        if (!isPlaying) {
            stopAnim();
            const trackAtPause = slotKey;
            const idAtPause = currentTrack?.id;
            const qidAtPause = currentTrack?._qid;
            let askedTimes = 0;
            let stopped = false;
            let retryTimer = null;
            const askExact = () => {
                if (stopped || lastSyncedTrackIdRef.current !== trackAtPause) return;
                const again = () => {
                    if (stopped || lastSyncedTrackIdRef.current !== trackAtPause) return;
                    if (++askedTimes < 12) retryTimer = setTimeout(askExact, 120);
                };
                AudioEngine.getProgress().then(p => {
                    if (stopped || lastSyncedTrackIdRef.current !== trackAtPause || !(p?.duration > 0)) { again(); return; }
                    if (!matchesSong({ id: idAtPause, qid: qidAtPause }, p)) { again(); return; }
                    const now = Date.now();
                    bar.feed({
                        id: p.id || idAtPause, qid: p.qid || qidAtPause,
                        position: p.position, duration: p.duration, at: now,
                    }, { now, allowBack: true, source: 'paused', reason: 'sync' });
                }).catch(again);
            };
            askExact();
            return () => { stopped = true; clearTimeout(retryTimer); };
        }
        bar.check({
            reading: {
                position: progress.position, duration: progress.duration, at: progress.at,
                id: progress.id, qid: progress.qid,
                stale: progress.stale, estimated: progress.estimated, held: progress.held, foreign: progress.foreign,
            },
            now: Date.now(),
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [progress.position, progress.duration, progress.at, progress.id, progress.qid, progress.stale, progress.estimated, progress.held, isPlaying, slotKey, playbackRate, discHeld]);

    // Safety net: a seek preview that nothing has cleared for 4 s is dropped,
    // so the time text and the bar can never stay frozen at a spot.
    useEffect(() => {
        if (dragRatio === null) return;
        const t = setTimeout(() => { pendingSeekRatioRef.current = null; setDragRatio(null); }, 4000);
        return () => clearTimeout(t);
    }, [dragRatio]);

    // A different song means any seek or drag overlay belonged to the old one.
    // Without this a seek to the very end that crossfades into the next song
    // left the bar parked at that spot (e.g. 1:39 of 1:40) on the new song.
    const overlayTrackRef = useRef(slotKey);
    useEffect(() => {
        if (overlayTrackRef.current === slotKey) return;
        overlayTrackRef.current = slotKey;
        pendingSeekRatioRef.current = null;
        clearTimeout(clearDragTimer.current);
        clearTimeout(stuckSafetyTimer.current);
        setDragRatio(null);
    }, [slotKey]);

    // Clears the post-seek drag overlay once the polled position actually
    // agrees with where we told native to seek to — see the commit branch
    // in onScrub above for why this replaced a fixed timer. Independent of
    // the drift-correction effect above (which stays disabled the whole
    // time dragRatio is non-null, so the two can't fight each other).
    useEffect(() => {
        if (pendingSeekRatioRef.current === null) return;
        if (Math.abs(pct - pendingSeekRatioRef.current) < 0.02) {
            pendingSeekRatioRef.current = null;
            clearTimeout(clearDragTimer.current);
            setDragRatio(null);
        }
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [Math.round(pct * 200)]);

    useEffect(() => {
        return () => { stopAnim(); clearTimeout(stuckSafetyTimer.current); clearTimeout(clearDragTimer.current); clearTimeout(discResyncTimer.current); clearTimeout(scratchWatchdogRef.current); };
    }, []);

    // Both move with transforms so they can run on the native side.
    const fillX = useMemo(() => animPct.interpolate({ inputRange: [0, 1], outputRange: [-barW, 0] }), [animPct, barW]);
    const thumbX = useMemo(() => animPct.interpolate({ inputRange: [0, 1], outputRange: [0, barW] }), [animPct, barW]);
    const skipIconColor = base.textDim; // fixed regardless of ACCENT (not base) — still needs to adapt light/dark

    // Shuffle/loop previously swapped color INSTANTLY on state change while
    // TouchableOpacity's own built-in press-dim (opacity 1 -> 0.2 -> 1) was
    // still running — the color jump landing mid-dim is what read as "goes
    // dark, goes darker, goes back up" (three visible stages) instead of one
    // smooth motion like the skip buttons (whose color never changes, only
    // opacity does). Animating the color itself in step with the same kind
    // of timing lets both properties move together as one transition.
    // Duration bumped from 120 -> 180ms per feedback ("slightly longer
    // fade"). Kept as one constant so the press-time trigger below and the
    // fallback useEffect can't drift apart from each other.
    // Just a quick fade between dark (off) and light (on). No press-dim, no
    // other motion. A tap within 250ms of the last one on the same button is
    // ignored, so a double tap counts once and the button never shows two
    // changes while only one registered.
    const SIDE_BTN_FADE_MS = 120;
    const SIDE_BTN_IGNORE_MS = 250;
    const shuffleAnim = useRef(new Animated.Value(shuffleOn ? 1 : 0)).current;
    const loopAnim = useRef(new Animated.Value(singleLoop ? 1 : 0)).current;
    const shuffleTargetRef = useRef(shuffleOn ? 1 : 0);
    const loopTargetRef = useRef(singleLoop ? 1 : 0);
    const animateSideBtn = (anim, targetRef, to) => {
        if (targetRef.current === to) return;
        targetRef.current = to;
        Animated.timing(anim, { toValue: to, duration: SIDE_BTN_FADE_MS, easing: Easing.out(Easing.quad), useNativeDriver: false }).start();
    };
    // Also follows changes that come from somewhere else (restoring a session).
    useEffect(() => { animateSideBtn(shuffleAnim, shuffleTargetRef, shuffleOn ? 1 : 0); }, [shuffleOn]);
    useEffect(() => { animateSideBtn(loopAnim, loopTargetRef, singleLoop ? 1 : 0); }, [singleLoop]);
    const shuffleColor = shuffleAnim.interpolate({ inputRange: [0, 1], outputRange: [offColor, theme.accent] });
    const loopColor = loopAnim.interpolate({ inputRange: [0, 1], outputRange: [offColor, theme.accent] });

    const lastTapRef = useRef({ shuffle: 0, loop: 0 });
    const onPressShuffle = () => {
        const now = Date.now();
        if (now - lastTapRef.current.shuffle < SIDE_BTN_IGNORE_MS) return;
        lastTapRef.current.shuffle = now;
        animateSideBtn(shuffleAnim, shuffleTargetRef, shuffleTargetRef.current ? 0 : 1);
        // The queue rebuild is heavy, so it starts once the quick fade is done.
        setTimeout(() => toggleShuffle(), SIDE_BTN_FADE_MS + 10);
    };
    const onPressLoop = () => {
        const now = Date.now();
        if (now - lastTapRef.current.loop < SIDE_BTN_IGNORE_MS) return;
        lastTapRef.current.loop = now;
        animateSideBtn(loopAnim, loopTargetRef, loopTargetRef.current ? 0 : 1);
        toggleSingleLoop();   // one cheap call: applied right at the tap
    };

    // The top edge is TOP_PAD, the same as the other screens' bars. It used the phone's status bar height + 6, which sat a few points lower on some phones.
    // The lyric rows. They only change with the lines, the lit line, the colours or the gap setting, but this screen
    // re-renders about twice a second (the progress reading) and every render rebuilt ~100 Text elements with fresh
    // style arrays for the list to compare. Built once per change instead.
    const lyricRows = useMemo(() => (lyricsData || []).map((line, i) => {
                                        const recordRowLayout = (e) => {
                                            const y = e.nativeEvent.layout.y;
                                            const h = e.nativeEvent.layout.height;
                                            lyricsRowYRef.current.set(i, y);
                                            lyricsRowHRef.current.set(i, h);
                                            saveLyricsRowLayout(lyricsLayoutCacheKey, lyricsData.length, i, y, h);
                                            bumpLyricsLayout();
                                        };
                                        if (!line.text) {
                                            if (!isGapLine(i)) return null;   // an empty timestamp: nothing is drawn (no "...")
                                            return <View key={i} onLayout={recordRowLayout} style={{ height: LYR_LH, marginVertical: LYR_MARGIN }} />;
                                        }
                                        // Plain text, one Text per line, never swapped for another structure, so nothing can
                                        // shift. The top/bottom fade is the MaskedView around this list, not a change to the text.
                                        const textColor = i === activeLine ? lyricActiveColor : lyricIdleColor;
                                        const shadow = { textShadowColor: base.bg, textShadowOffset: { width: 0, height: 0 }, textShadowRadius: 4 };
                                        return (
                                            <Text
                                                key={i}
                                                allowFontScaling={false}
                                                onLayout={recordRowLayout}
                                                style={[s.lyricLine, { fontSize: LYR_FS, lineHeight: LYR_LH }, shadow, { color: textColor }, i === activeLine && s.lyricLineActive]}
                                            >
                                                {line.text}
                                            </Text>
                                        );
    }), [lyricsData, activeLine, lyricActiveColor, lyricIdleColor, base.bg, lyricsGapSec, lyricsSetKey, lyricsFrameEpochRef.current, lyricsLayoutCacheKey]);
    const topBarNode = (
            <View style={[s.topBar, frameRotated ? { height: 40, zIndex: 20, paddingHorizontal: 0, marginBottom: 0 } : null]}>
                {/* no empty slot when the arrow is off, so the title centers between the left edge and the icons.
                    (Keep comments on their own line: text after a } on the same line becomes a stray string in the View and crashes.) */}
                {playerBtns.back
                    ? <TouchableOpacity {...HOLD} onPress={() => navigation.goBack()} hitSlop={HIT} style={s.topBtn}>
                        <Text style={[s.topIcon, { color: theme.accent }]}>↓</Text>
                    </TouchableOpacity>
                    : null}
                {playerBtns.label
                    ? <Text style={[s.topLabel, { color: theme.accent }]} numberOfLines={1}>{(queueSource && currentTrack?.id === queueSource.id ? queueSource.name : null) ?? (currentPlaylist?.name && (!currentPlaylist.songs || currentPlaylist.songs.some(x => x.id === currentTrack?.id)) ? currentPlaylist.name : null) ?? homePlaylistName ?? 'Now Playing'}</Text>
                    : <View style={{ flex: 1 }} />}
                <View style={{ flexDirection: 'row', marginRight: -3 }}>
                    {/* EQ used to be hidden here with a comment saying
                        react-native-track-player didn't support real audio
                        EQ — true when that comment was written, but the
                        engine was replaced with the custom AudioEngine
                        (which DOES support EQ) several rounds ago and this
                        was never un-hidden. */}
                    {playerBtns.sleep && <TouchableOpacity {...HOLD} onPress={() => setShowSleepTimer(true)} hitSlop={CELL_HIT} style={s.topCell}>
                        <MoonIcon size={19} color={(sleepTimerEndAt || sleepAtTrackEnd) ? theme.accent : offColor} />
                    </TouchableOpacity>}
                    {playerBtns.speed && <TouchableOpacity {...HOLD} onPress={() => setShowSpeed(true)} hitSlop={CELL_HIT} style={s.topCell}>
                        <Text style={[s.eqTag, { color: Math.abs(playbackRate - 1) > 0.001 ? theme.accent : offColor }]}>{formatSpeed(playbackRate)}</Text>
                    </TouchableOpacity>}
                    {playerBtns.pip && pipSupported() && <TouchableOpacity {...HOLD} onPress={togglePip} hitSlop={CELL_HIT} style={s.topCell} accessibilityLabel="Picture in Picture">
                        <PipIcon size={22} color={pipOn ? theme.accent : offColor} />
                    </TouchableOpacity>}
                    {playerBtns.eq && <TouchableOpacity {...HOLD} onPress={() => setShowEQ(true)} hitSlop={CELL_HIT} style={s.topCell}>
                        <Text style={[s.eqTag, { color: theme.accent }]}>EQ</Text>
                    </TouchableOpacity>}
                    {playerBtns.queue && <TouchableOpacity {...HOLD} onPress={() => setShowQueue(true)} hitSlop={CELL_HIT} style={s.topCell}>
                        <MenuBarsIcon size={20} color={theme.accent} />
                    </TouchableOpacity>}
                </View>
            </View>
    );
    const coverNode = (
                <View style={[s.artWrap, frameRotated ? { position: 'absolute', left: fInset.left, top: landscapeCoverTop, width: COVER, height: COVER } : { paddingTop: 20 }]} onLayout={(e) => { vizLay.current.artBottom = e.nativeEvent.layout.y + e.nativeEvent.layout.height; recomputeVizTop(); }}>
                    <View style={{ width: COVER, height: COVER }}>
                        {/* Cover layer. Its opacity is coverFade alone: the lyrics layer below shares this wrapper, so nothing here may hide the wrapper. */}
                        <View style={[StyleSheet.absoluteFill, coverMustHide && { opacity: 0 }]} pointerEvents="box-none">
                        <Animated.View style={[StyleSheet.absoluteFill, { opacity: coverFade }]} pointerEvents={showingDisc || lyricsLayerOn ? 'none' : 'auto'}>
                        <View style={{ flex: 1 }}>
                        {showPlayerCover && (
                            // The whole box (background/shadow/rounded corners) now
                            // fades with lyricsFade too, not just the artwork inside
                            // it — previously only the inner content faded, so the
                            // box's own dark background + shadow stayed visible as a
                            // flat square sitting behind the lyrics text. Fully
                            // transparent (and non-interactive) once lyrics are showing.
                            //
                            // New "Cover Shadow" setting: s.art itself has
                            // overflow:'hidden' (needed to clip the artwork/rounded
                            // corners), which also clips any shadow applied directly
                            // to it — a shadow property sitting right there in s.art's
                            // own style was actually dead/invisible for that reason.
                            // When the setting's on, wrap in a second Animated.View
                            // that carries ONLY the shadow (no overflow:hidden) at the
                            // same squircle radius as the cover itself, so it works
                            // identically for rounded or square cover_shape and simply
                            // isn't rendered at all — not just invisible, actually
                            // absent — whenever showPlayerCover is off, same as the
                            // cover art it surrounds.
                            // Real bug found here: this override always set the
                            // wrapper's shadow to the theme's ACCENT color, so
                            // "shadow" was actually a colored glow (purple, etc.)
                            // instead of a real dark drop shadow — coverShadowWrap's
                            // own base style already has the correct shadowColor
                            // ('#000'), same idea as the lyrics text using a dark
                            // shadow for legibility, not an accent-colored one.
                            <Animated.View style={coverShadow ? [s.coverShadowWrap, { width: COVER, height: COVER, borderRadius: squircle(COVER, coverShape) }, ] : null}>
                                {/* Card-style outline, like the playlist cards: a band of card color
                                    behind the cover, same thickness all the way round. */}
                                {playerOutline && (
                                    <View pointerEvents="none" style={[{ position: 'absolute', top: -3, left: -3, right: -3, bottom: -3, backgroundColor: base.surface, borderRadius: cardRadius(COVER, 3, coverShape) }]} />
                                )}
                                <Animated.View
                                    style={[s.art, { width: COVER, height: COVER, backgroundColor: base.surface, shadowColor: theme.accent, borderRadius: squircle(COVER, coverShape) }, ]}
                                    pointerEvents={showingLyrics ? 'none' : 'auto'}
                                >
                                    {coverArtShown
                                        ? <StableArt uri={coverArtShown} instant={coverArtInstant} style={s.artImg} resizeMode="cover" onShow={onCoverShown} />
                                        : null
                                    }
                                    {coverArtShown && (coverUnderEffect === 'blur' || coverUnderEffect === 'both')
                                        ? <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: coverBlur }]}>
                                            <StableArt uri={coverArtShown} blurRadius={24} instant={coverArtInstant} style={StyleSheet.absoluteFill} />
                                        </Animated.View>
                                        : null}
                                    {/* Dim and blur touch the picture only; the bars sit above them. */}
                                    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: 'rgba(0,0,0,0.5)', opacity: coverDim }]} />
                                    <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { opacity: vizFade }]}>
                                        {playerVizCover && !(vizHold && lyricsLayerOn) ? <SongVisualizer color={theme.accent} mode="cover" backing={false} size={COVER} radius={squircle(COVER, coverShape)} /> : null}
                                    </Animated.View>
                                </Animated.View>
                            </Animated.View>
                        )}
                        </View>
                        </Animated.View>
                        </View>
                        <Animated.View ref={discAreaRef} onLayout={measureDiscArea} style={[StyleSheet.absoluteFill, { opacity: discFade }]} pointerEvents={showingDisc ? 'auto' : 'none'}>
                            {djDisc && (
                                <DJDisc
                                    size={COVER}
                                    artwork={coverArtShown}
                                    accent={theme.accent}
                                    shadow={coverShadow}
                                    outline={playerOutline}
                                    outlineColor={base.surface}
                                    spinDegPerSec={discRpmValue * 6 * (playbackRate || 1)}
                                    scratchDegPerSec={discRpmValue * 6}
                                    discType={djDiscType}
                                    placeholderColor={base.surface}
                                    assist={djDiscAssist}
                                    fadeBusy={fadeBusy}
                                    spinOn={discSpinOn}
                                    touchOn={djDiscTouch}
                                    isPlaying={isPlaying}
                                    visible={showingDisc}
                                    trackKey={currentTrack?._qid ?? currentTrack?.id}
                                    active={discActive}
                                    position={playheadPos}
                                    duration={playheadDur || progress.duration || knownDur}
                                    endGuard={scratchEndGuard}
                                    startGuard={scratchStartGuard}
                                    onTouching={setDiscTouching}
                                    onScratchStart={handleScratchStart}
                                    onScratchProgress={handleScratchProgress}
                                    onScratchRelease={handleScratchRelease}
                                    onScratchEnd={handleScratchEnd}
                                />
                            )}
                        </Animated.View>
                        {(lyricsData || lyricsGhost) && (
                            <Animated.View
                                // Real bug found here: top/bottom -60 made this
                                // taller than (and offset 60px above) the cover art
                                // box it's meant to replace visually — the cover is a
                                // plain (width-56) square in normal flow, this was
                                // absolutely positioned to start 60px above THAT and
                                // extend 60px past its bottom. That's exactly "lyrics
                                // aren't where they're supposed to be, shouldn't be
                                // further up" and "should be the same size as the
                                // cover" — matching the art's own footprint exactly
                                // (top: 0, height: width-56) instead of guessing at a
                                // taller offset box fixes both at once.
                                style={[{ position: 'absolute', top: 0, height: COVER, left: 0, right: 0 }, { opacity: lyricsFade, overflow: 'hidden' }]}
                                pointerEvents={showingLyrics ? 'auto' : 'none'}
                            >
                                <MaskedView
                                    style={{ flex: 1 }}
                                    maskElement={<LyricsFadeMask height={COVER} />}
                                >
                                <Animated.ScrollView
                                    ref={lyricsScrollRef}
                                    // A frame swap rebuilds this native view. Mount
                                    // it at the offset it already had instead of 0,
                                    // so the lyrics never animate into place while
                                    // the rotation veil is fading out.
                                    key={frameRotated ? 'lyrics-landscape' : 'lyrics-portrait'}
                                    // Only the offset it is MOUNTED at (a new object per render with a changing y made the list jump to
                                    // that y on every render, which cancelled the animated scroll half way: the lit line then sat
                                    // below the middle for seconds, out of step with the arrows).
                                    contentOffset={lyricsMountOffset}
                                    // The hide/fade-in of a new set of lines (lyricsShown) is on the list itself, not on the layer around
                                    // it: the layer also holds the fading picture of the previous song's lines, which must stay visible.
                                    style={{ flex: 1, opacity: lyricsShown }}
                                    // Half the box above the first line and below the last one (in points: a percent padding is
                                    // a share of the WIDTH, which was 40 percent here, so the first line sat above the middle and
                                    // the view could never put it, or the last line, where every other line sits). 7 is a row's margin.
                                    contentContainerStyle={[s.lyricsContent, { paddingTop: (COVER) * 0.5 - (LYR_HALF + LYR_MARGIN) + LYR_HALF_ROW, paddingBottom: (COVER) * 0.5, paddingHorizontal: lyricsPadH }]}
                                    showsVerticalScrollIndicator={false}
                                    scrollEnabled={showingLyrics && !lyricsScrollLocked}
                                    onScroll={Animated.event(
                                        [{ nativeEvent: { contentOffset: { y: lyricsScrollY } } }],
                                        {
                                            useNativeDriver: true,
                                            listener: (e) => {
                                                const y = e.nativeEvent.contentOffset.y;
                                                lyricsOffsetRef.current = y;
                                                lyricsNativeYRef.current = y;
                                                const w = lyricsRevealWaitRef.current;
                                                if (w && Math.abs(y - w.want) < 2 && w.go) w.go();
                                            },
                                        }
                                    )}
                                    scrollEventThrottle={16}
                                    onContentSizeChange={(_w, h) => {
                                        // A first open placed from the cached layout: once the content has its
                                        // real height, make sure the native list sits at that offset before any
                                        // other placement can run.
                                        if (h > 0 && lyricsMountSyncRef.current !== null) {
                                            const y = lyricsMountSyncRef.current;
                                            lyricsMountSyncRef.current = null;
                                            lyricsScrollRef.current?.scrollTo({ y, animated: false });
                                        }
                                        // Scrolling before the content has its height is clamped to the top:
                                        // while the lyrics are still hidden, place again once it is known.
                                        if (h > 0 && !lyricsPlacedRef.current) setLyricsLayoutVersion(v => v + 1);
                                    }}
                                    onScrollBeginDrag={() => {
                                        if (lyricsResyncTimer.current) clearTimeout(lyricsResyncTimer.current);
                                        setLyricsManualScroll(true);
                                        // Safety net: if the drag is taken over (the rotated close gesture, a remount) the end events
                                        // never come, and manual mode used to stay on for good: the lit line kept changing while the
                                        // list stopped following it (the lyrics looked out of sync until the next song). The normal
                                        // end events re-arm the real resync delay; this only covers the missing ones.
                                        lyricsResyncTimer.current = setTimeout(() => setLyricsManualScroll(false), (lyricsResyncSec + 8) * 1000);
                                    }}
                                    onScrollEndDrag={armResyncTimer}
                                    onMomentumScrollEnd={armResyncTimer}
                                >
                                    {/* scrollEnabled above now also respects the
                                        "Unscrollable Lyrics" setting — when it's on,
                                        this stays non-scrollable so the same swipe
                                        that closes the player elsewhere also works
                                        over the lyrics panel instead of scrolling
                                        through the text. Off by default: the
                                        swipe-to-dismiss gesture is limited (via
                                        gestureResponseDistance, set from the controls
                                        row below) to starting above the control row,
                                        and a RNGH-composed ScrollView generally yields
                                        to a surrounding pan gesture at its own scroll
                                        bounds anyway. */}
                                    <React.Fragment key={`${lyricsSetKey}-${lyricsFrameEpochRef.current}`}>{lyricRows}</React.Fragment>
                                </Animated.ScrollView>
                                {lyricsGhost ? (
                                    <Animated.View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, overflow: 'hidden', opacity: lyricsGhostOp }}>
                                        <View style={{ transform: [{ translateY: -lyricsGhost.offset }], paddingTop: (COVER) * 0.5 - (LYR_HALF + LYR_MARGIN) + LYR_HALF_ROW, paddingHorizontal: lyricsPadH }}>
                                            {lyricsGhost.data.map((line, i, arr) => {
                                                if (!line.text) {
                                                    const gap = lyricsGapSec > 0 && !!arr[i + 1] && (arr[i + 1].time - line.time) >= lyricsGapSec;
                                                    return gap ? <View key={i} style={{ height: LYR_LH, marginVertical: LYR_MARGIN }} /> : null;
                                                }
                                                return (
                                                    <Text key={i} allowFontScaling={false}
                                                        style={[s.lyricLine, { fontSize: LYR_FS, lineHeight: LYR_LH }, { textShadowColor: base.bg, textShadowOffset: { width: 0, height: 0 }, textShadowRadius: 4 }, { color: i === lyricsGhost.line ? lyricActiveColor : lyricIdleColor }]}>
                                                        {line.text}
                                                    </Text>
                                                );
                                            })}
                                        </View>
                                    </Animated.View>
                                ) : null}
                                </MaskedView>
                            </Animated.View>
                        )}
                        {lyricsArrows && (lyricsData || lyricsGhost) ? (
                            // Fixed arrows at the left and right edge of the SCREEN (the box is inset 28 on each side),
                            // at the height where the active line always sits. They do not move with the lyrics. Accent
                            // coloured while words are playing, dim while the line is blank or before the first line.
                            <Animated.View pointerEvents="none" style={{ position: 'absolute', top: 0, height: COVER, left: -28, right: -28, opacity: lyricsOpacity }}>
                                {(() => {
                                    const color = (activeLine >= 0 && lyricsData && lyricsData[activeLine]?.text) ? lyricActiveColor : lyricIdleColor;
                                    // Measured on a screenshot: with +4 the triangle's middle sat about 3 pt below the middle of the lit line (between the
                                    // middle of the lowercase letters and the middle of the capitals). +1 puts it on it.
                                    const top = (COVER) * 0.5 - LYR_ARROW_LH / 2 - 1;
                                    // The arrow layer is inset 28 pt beyond the
                                    // lyrics box, so in a rotated frame its own left
                                    // edge is 28 pt before the box (which starts at
                                    // fInset.left). 30 puts the arrow at
                                    // fInset.left + 2, clear of the notch/home area.
                                    const leftInset = frameRotated ? 30 : 2;
                                    return (
                                        <>
                                            <Text allowFontScaling={false} style={[s.lyricArrow, { left: leftInset, top, color, fontSize: LYR_ARROW_FS, lineHeight: LYR_ARROW_LH }]}>{'\u25B8'}</Text>
                                            <Text allowFontScaling={false} style={[s.lyricArrow, { right: frameRotated ? 30 : 2, top, color, fontSize: LYR_ARROW_FS, lineHeight: LYR_ARROW_LH }]}>{'\u25C2'}</Text>
                                        </>
                                    );
                                })()}
                            </Animated.View>
                        ) : null}
                    </View>
                </View>
    );
    const shownInfo = infoDisplay?.track ?? currentTrack;
    const infoTitle = titleOf(shownInfo);
    const infoArtist = artistOf(shownInfo);
    const prevTitle = infoPrev ? titleOf(infoPrev.track) : '';
    const prevArtist = infoPrev ? artistOf(infoPrev.track) : '';
    const prevPct = infoPrev ? Math.max(0, Math.min(1, infoPrev.pct || 0)) : 0;
    const infoNode = (
                <View style={frameRotated ? { width: '100%' } : null} onLayout={(e) => { vizLay.current.wrapY = e.nativeEvent.layout.y; recomputeVizTop(); }}>
                    {/* Real cause of the toggle looking untouched by the
                         earlier margin tweak: it was a SEPARATE sibling of
                         trackInfoGroup, both direct children of `middle`,
                         which uses justifyContent: 'space-evenly' — that
                         inserts its own (much bigger) flexible gap between
                         every top-level child regardless of any marginTop
                         set on either one. Moving the toggle to be the
                         first child INSIDE trackInfoGroup instead of a
                         sibling before it means it's now part of the same
                         single flex item as the title, so the only thing
                         controlling their distance is the marginBottom set
                         here directly — no more competing flex gap. */}
                    <View style={[s.trackInfoGroup, { marginTop: frameRotated ? 0 : 16 }]} onLayout={(e) => { vizLay.current.groupY = e.nativeEvent.layout.y; recomputeVizTop(); }}>
                    <View style={[s.lyricsToggleSlot, { marginBottom: 14 }, titleLines > 1 ? { transform: [{ translateY: -titleLineH }] } : null]}>
                        {(hasLyricsView || djDisc) && (
                            <TouchableOpacity {...HOLD} onPress={cycleView} style={s.lyricsToggleBtn}>
                                <Text style={[s.lyricsToggleText, { color: theme.accent }]}>
                                    {nextViewLabel}
                                </Text>
                            </TouchableOpacity>
                        )}
                    </View>
                    <View style={[s.info, frameRotated ? { maxWidth: '100%', paddingHorizontal: 0 } : null]} onLayout={(e) => { vizLay.current.infoY = e.nativeEvent.layout.y; recomputeVizTop(); }}>
                        <View style={{ flex: 1 }}>
                            {/* The slot is always ONE line tall (the invisible sizer
                                text), so the group's height never changes. The real
                                title sits on the slot's bottom edge and, when it
                                wraps, grows upward out of it. */}
                            <View style={{ marginBottom: 4 }}>
                                <Text style={[s.trackTitle, { marginBottom: 0, opacity: 0 }]} numberOfLines={1} accessible={false} importantForAccessibility="no-hide-descendants">{infoTitle}</Text>
                                {infoPrev && (
                                    <Animated.View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, opacity: infoExit }}>
                                        <Text style={[s.trackTitle, { color: base.text, marginBottom: 0 }]} numberOfLines={2}>{prevTitle}</Text>
                                    </Animated.View>
                                )}
                                <Animated.View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, bottom: 0, opacity: infoSwap }}>
                                    <Text
                                        style={[s.trackTitle, { color: base.text, marginBottom: 0 }]}
                                        numberOfLines={2}
                                        onTextLayout={(e) => {
                                            const ls = e.nativeEvent.lines;
                                            if (!ls || !ls.length) return;
                                            const n = ls.length > 1 ? 2 : 1;
                                            if (n !== titleLines) setTitleLines(n);
                                            const h = ls[0].height;
                                            if (h > 0 && Math.abs(h - titleLineH) > 0.5) setTitleLineH(h);
                                        }}
                                    >{infoTitle}</Text>
                                </Animated.View>
                            </View>
                            <View style={{ position: 'relative' }}>
                                {infoPrev && (
                                    <Animated.View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={[StyleSheet.absoluteFill, { opacity: infoExit }]}>
                                        <ArtistText artist={prevArtist} separators={artistSeparator} joinId={artistDisplayJoin} style={[s.trackArtist, { color: theme.accent }]} />
                                    </Animated.View>
                                )}
                                <Animated.View style={{ opacity: infoSwap }}>
                                    <ArtistText artist={infoArtist} separators={artistSeparator} joinId={artistDisplayJoin} style={[s.trackArtist, { color: theme.accent }]} />
                                </Animated.View>
                            </View>
                        </View>
                        {showPlayCount && (
                            <Text style={[s.playCount, { color: base.textFaint, opacity: shownCount > 0 ? 1 : 0 }]}>{shownCount}×</Text>
                        )}
                    </View>

                    <View style={[s.progressSection, frameRotated ? { maxWidth: '100%', paddingHorizontal: 0 } : null]}>
                        <TapGestureHandler ref={tapRef} onHandlerStateChange={onTapStateChange} maxDist={12} simultaneousHandlers={panRef}>
                            <PanGestureHandler
                                ref={panRef}
                                onGestureEvent={onProgressGestureEvent}
                                onHandlerStateChange={onProgressStateChange}
                                activeOffsetX={frameRotated ? undefined : [-6, 6]}
                                activeOffsetY={frameRotated ? [-6, 6] : undefined}
                                failOffsetX={frameRotated ? [-26, 26] : undefined}
                                failOffsetY={frameRotated ? undefined : [-26, 26]}
                                simultaneousHandlers={tapRef}
                            >
                                <View
                                    ref={progressRef}
                                    style={s.progressTouch}
                                    onLayout={(e) => { const w = e.nativeEvent.layout.width; if (w > 0 && Math.abs(w - barW) > 0.5) { setBarW(w); reanchorBar(true); } measureProgress(); }}
                                >
                                    {infoPrev && (
                                        <Animated.View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={[StyleSheet.absoluteFill, { opacity: infoExit, justifyContent: 'center' }]}>
                                            <View style={[s.progressTrack, { backgroundColor: base.border, overflow: 'hidden' }]}>
                                                <View style={[s.progressFill, { width: barW, backgroundColor: theme.accent, transform: [{ translateX: -barW * (1 - prevPct) }] }]} />
                                            </View>
                                            <View style={[s.progressThumb, { left: 0, marginLeft: -8.5, backgroundColor: theme.accent, transform: [{ translateX: barW * prevPct }] }]} />
                                        </Animated.View>
                                    )}
                                    <Animated.View style={[StyleSheet.absoluteFill, { opacity: infoSwap, justifyContent: 'center' }]}>
                                        <View style={[s.progressTrack, { backgroundColor: base.border, overflow: 'hidden' }]}>
                                            <Animated.View style={[s.progressFill, { width: barW, backgroundColor: theme.accent, transform: [{ translateX: fillX }] }]} />
                                        </View>
                                        <Animated.View style={[s.progressThumb, { left: 0, marginLeft: -8.5, backgroundColor: theme.accent, transform: [{ translateX: thumbX }] }]} />
                                    </Animated.View>
                                </View>
                            </PanGestureHandler>
                        </TapGestureHandler>
                        <View style={s.times}>
                            {infoPrev && (
                                <Animated.View pointerEvents="none" accessible={false} importantForAccessibility="no-hide-descendants" style={[StyleSheet.absoluteFill, { opacity: infoExit, flexDirection: 'row', justifyContent: 'space-between' }]}>
                                    <Text style={[s.time, { color: base.textFaint }]}>{fmt(infoPrev.pos)}</Text>
                                    <Text style={[s.time, { color: base.textFaint }]}>{fmt(infoPrev.dur)}</Text>
                                </Animated.View>
                            )}
                            <Animated.View style={{ opacity: infoSwap, flexDirection: 'row', justifyContent: 'space-between' }}>
                                {dragRatio !== null
                                    ? <Text style={[s.time, { color: base.textFaint }]}>{fmt(dragRatio * (playheadDur || progress.duration || knownDur))}</Text>
                                    : <LiveTime
                                        getPosition={bar.positionNow}
                                        playing={isPlaying} style={[s.time, { color: base.textFaint }]} />}
                                <Text style={[s.time, { color: base.textFaint }]}>{fmt(playheadDur || knownDur)}</Text>
                            </Animated.View>
                        </View>
                    </View>
                </View>
                </View>
    );
    const controlsNode = (
                <View
                    ref={controlsRef}
                    style={[s.controls, frameRotated
                        ? {
                            width: '100%',
                            maxWidth: '100%',
                            paddingLeft: 0, paddingRight: 0, paddingBottom: 0,
                        }
                        : { paddingBottom: insets.bottom + 10 }]}
                    onLayout={() => {
                        // Shrinks the swipe-to-dismiss zone (App.js sets
                        // gestureResponseDistance to the full screen height,
                        // so the sheet can be dismissed by swiping from
                        // anywhere) so it stops right above this row instead
                        // of covering it too. Without this, a tap on
                        // play/skip/shuffle/loop that carries even a little
                        // downward motion — normal with a real finger — could
                        // get stolen by the outer dismiss gesture instead of
                        // registering as a press, or trigger an unwanted
                        // dismiss outright. measureInWindow needs the view
                        // already laid out, which onLayout guarantees.
                        controlsRef.current?.measureInWindow((x, y) => {
                            if (y > 0) { controlsYRef.current = y; applyDismissZone(); }
                        });
                    }}
                >
                    {/* activeOpacity was 1 — meaning zero dimming feedback on
                        touch-down. That's a native, immediate response
                        (TouchableOpacity's own gesture responder, no JS round
                        trip) — without it, the color fade (however fast) was
                        the ONLY acknowledgment a tap had landed, and that's
                        gated behind JS work even at its quickest. This gives
                        an instant visual response the moment the finger
                        touches down, independent of everything else. */}
                    <TouchableOpacity {...HOLD} onPress={onPressShuffle} style={s.sideBtn} hitSlop={HIT} activeOpacity={1}>
                        <ShuffleIcon size={35} color={shuffleColor} />
                    </TouchableOpacity>
                    <TouchableOpacity {...HOLD} onPress={() => skipWithRamp('prev')} style={s.skipBtn} hitSlop={HIT}>
                        <SkipPrevIcon size={38} color={skipIconColor} />
                    </TouchableOpacity>
                    <TouchableOpacity {...HOLD}
                        onPress={() => {
                            if (discHeldRef.current) return;   // the disc is being scratched: not now
                            setFadeBusy(true);
                            if (fadeBusyTimer.current) clearTimeout(fadeBusyTimer.current);
                            const done = () => {
                                if (fadeBusyTimer.current) clearTimeout(fadeBusyTimer.current);
                                fadeBusyTimer.current = setTimeout(() => setFadeBusy(false), 200);
                            };
                            Promise.resolve(isPlaying ? pauseWithRamp() : playWithRamp()).then(done, done);
                        }}
                        style={[s.playBtn, { backgroundColor: theme.accent, shadowColor: theme.accent }]}
                    >
                        {isPlaying ? <PauseIcon size={33} color={theme.onAccent} /> : <PlayIcon size={33} color={theme.onAccent} />}
                    </TouchableOpacity>
                    <TouchableOpacity {...HOLD} onPress={() => skipWithRamp('next')} style={s.skipBtn} hitSlop={HIT}>
                        <SkipNextIcon size={38} color={skipIconColor} />
                    </TouchableOpacity>
                    <TouchableOpacity {...HOLD} onPress={onPressLoop} style={s.sideBtn} hitSlop={HIT} activeOpacity={1}>
                        <LoopIcon size={35} color={loopColor} single={singleLoop} />
                    </TouchableOpacity>
                </View>
    );

    // The top edge is TOP_PAD, the same as the other screens' bars. It used the phone's status bar height + 6, which sat a few points lower on some phones.
    return (
        <PlayerFrameContext.Provider value={frameValue}>
        <Animated.View style={{ flex: 1, transform: [{ translateX: landscapeDismiss }] }}>
        <ScreenBackground ownImage style={s.container} viewProps={{ onTouchEndCapture: releaseHoldOnLift, onTouchCancelCapture: releaseHoldOnLift }}>
            {/* The Player's own status-bar entry, so "Hide in Player" hides it
                only while this screen is mounted. The App-level entry handles
                "Hide everywhere"; safe-area insets stay exactly as they are. */}
            <StatusBar hidden={statusBar === 'all' || (statusBar !== 'show' && barPastHalf)} />
            {/* Everything the Player draws lives inside its own frame. Upright
                that is simply the whole window (with the usual top pad); held
                sideways with the rotation setting on Auto, it is a frame whose
                logical width/height are swapped, centred and rotated in place.
                Nothing outside this frame is moved, dimmed or resized. */}
            <View
                ref={frameRef}
                style={frameRotated
                    ? { position: 'absolute', width: frameW, height: frameH, left: (P_W - frameW) / 2, top: (P_H - frameH) / 2, transform: [{ rotate: frameDeg }] }
                    : { flex: 1, paddingTop: topPad }}
                {...(frameRotated ? rotatedDismissPan.panHandlers : {})}
            >
                {/* Sideways visualizer: behind everything, only over the
                    column right of the cover, from the cover's middle down.
                    Portrait keeps its own copy inside middle below. */}
                {frameRotated && playerVizBehind ? (
                    <View pointerEvents="none" style={{ position: 'absolute', left: rightColumnLeft, right: fInset.right, top: landscapeVizTop, bottom: 0 }}>
                        <SongVisualizer color={theme.accent} mode="pill" radius={0} />
                    </View>
                ) : null}
                <GradientCap color={theme.accent} height={68} style={{ borderBottomLeftRadius: 16, borderBottomRightRadius: 16, opacity: 0.5 }} />

                {frameRotated ? (
                    <>
                        {coverNode}
                        {/* One column for everything to the right of the cover:
                            top buttons, information + progress, controls. */}
                        <View style={{ position: 'absolute', left: rightColumnLeft, right: rightColumnRight, top: landscapeCoverTop, height: COVER, justifyContent: 'space-between' }}>
                            {topBarNode}
                            {infoNode}
                            {controlsNode}
                        </View>
                    </>
                ) : (
                    <>
                        {topBarNode}
                        {/* Art, then info+progress kept close together, then
                            controls — evenly spaced across whatever room is
                            left so nothing bunches up on a taller screen. */}
                        <View style={s.middle}>
                            {/* The visualizer behind the controls: from halfway
                                between the bottom of the cover and the top of
                                the title, across the whole screen, down to the
                                bottom. Drawn first, so everything else sits on it. */}
                            {playerVizBehind && vizTop != null ? (
                                <View pointerEvents="none" style={{ position: 'absolute', left: 0, right: 0, top: vizTop, bottom: 0 }}>
                                    <SongVisualizer color={theme.accent} mode="pill" radius={0} />
                                </View>
                            ) : null}
                            {coverNode}
                            {infoNode}
                            {controlsNode}
                        </View>
                    </>
                )}

                {/* Sheets and popups are inside the frame too, so a sideways
                    Player renders them inline and they rotate with it. */}
                <EQModal visible={showEQ} onClose={() => setShowEQ(false)} />
                <QueueModal visible={showQueue} onClose={() => setShowQueue(false)} />
                <SleepTimerSheet visible={showSleepTimer} onClose={() => setShowSleepTimer(false)} />
                <PlaybackSpeedSheet visible={showSpeed} onClose={() => setShowSpeed(false)} />
            </View>

            {/* Rotation veil, inside the Player only: fade in over the old
                arrangement, swap underneath, fade out. It never intercepts
                touches. */}
            <Animated.View pointerEvents="none" style={[StyleSheet.absoluteFill, { backgroundColor: base.bg, opacity: rotationVeil, zIndex: 200 }]} />
        </ScreenBackground>
        </Animated.View>
        </PlayerFrameContext.Provider>
    );
}

const HIT = { top: 20, bottom: 20, left: 20, right: 20 };
const CELL_HIT = { top: 12, bottom: 12, left: 0, right: 0 };   // sideways touch zones may not overlap the neighbour (see topCell)

const s = StyleSheet.create({
    container: { flex: 1 },
    // Was 12 — PlaylistDetailScreen's own topBar (the same row: back/down
    // arrow, title, shuffle, EQ, hamburger) uses 8. Same row, two different
    // edge insets depending on which screen you're looking at it from —
    // the back arrow and hamburger/EQ icons visibly shift a few pixels
    // left/right crossing between the two, which is what "buttons on the
    // music player vs outside it are not aligned" was pointing at.
    topBar: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 8, marginBottom: 4 },
    // Matches PlaylistDetailScreen/AllSongsScreen's topBtn — was 44 here,
    // 40 there, 36 on All Songs: three different tap-target sizes for the
    // same EQ/queue controls, which is part of what made them look
    // misaligned crossing between screens even after the paddingHorizontal
    // fix below (see topBar comment).
    topBtn: { width: 40, height: 40, justifyContent: 'center', alignItems: 'center' },
    // The right-hand buttons used to be 40 wide with a 6 gap and a 12-20 px hitSlop on every side, so the touch zones of
    // neighbours overlapped by 20-30 px and the later button stole the near half of the earlier one. Now the cells touch
    // edge to edge (46 = 40 + the old gap), so every point belongs to exactly one button. The group's marginRight -3
    // keeps every icon exactly where it was.
    topCell: { width: 46, height: 40, justifyContent: 'center', alignItems: 'center' },
    eqTag: { fontSize: 16, fontWeight: "700" },
    topIcon: { fontSize: 26 },
    topLabel: { fontSize: 15, fontWeight: '500', flex: 1, textAlign: 'center' },
    middle: { flex: 1, justifyContent: 'space-evenly' },
    artWrap: { alignItems: 'center' },
    art: { backgroundColor: '#0f0f0f', justifyContent: 'center', alignItems: 'center', overflow: 'hidden', shadowOffset: { width: 0, height: 4 }, shadowOpacity: 0.18, shadowRadius: 8 },
    // shadowOffset/Opacity/Radius above on `art` itself are dead weight —
    // `overflow:'hidden'` on that same view clips its own shadow on iOS, so
    // it was never actually visible. This is the real, visible one, one
    // step further out where nothing clips it. Deliberately a bit more
    // pronounced than art's old (invisible) values, since a shadow subtle
    // enough to match those wouldn't have been worth adding a setting for.
    // Was shadowRadius:16/offset:10/opacity:0.35 — a much heavier shadow
    // than anything else on this screen. Scaled down to roughly match the
    // lyrics' own textShadowRadius:4 glow instead of standing out as its
    // own much bigger effect.
    coverShadowWrap: { shadowColor: '#000', shadowOffset: { width: 0, height: 2 }, shadowOpacity: 0.38, shadowRadius: 3.5, elevation: 4 },
    artImg: { width: '100%', height: '100%' },
    artNote: { fontSize: 80 },
    // Small text button matching the sort-label style used elsewhere
    // (Playlist/All Songs sort buttons) — plain text, no background, no
    // arrow, same visual weight as those.
    // Condensed and pulled up per feedback — was reading as a prominent
    // standalone button (large tap padding, bold weight, full accent
    // color); now smaller, thinner, and lighter so it sits closer to the
    // title instead of announcing itself as separate control.
    lyricsToggleSlot: { height: 28, justifyContent: 'flex-end', alignItems: 'center' },
    lyricsToggleBtn: { alignSelf: 'center', paddingHorizontal: 10, paddingVertical: 4 },
    lyricsToggleText: { fontSize: 12, fontWeight: '500', opacity: 0.7 },
    lyricsContent: { paddingHorizontal: 6 },
    // Was 700 base / 800 active — a real weight change between the two,
    // which shifts glyph widths enough to reflow line-wrapping right as a
    // line becomes active (Eric: "the boldness makes the lyrics have a
    // different layout because of like wrapping"). Both now render at the
    // same 800 weight always; active vs inactive is still clearly
    // distinguished by color/opacity alone (see the color/opacity props
    // where this style gets applied), just without the reflow.
    lyricArrow: { position: 'absolute', top: 0, fontWeight: '700' },
    lyricLine: { fontSize: 24, lineHeight: 34, fontWeight: '800', textAlign: 'center', marginVertical: 7 },
    // Two fixes here per direct feedback:
    // 1. "too bolded, just a normal bold ideally, noticeable but not over
    //    the top" — was 900/26 (bigger jump, bigger size too). Dialed back
    //    to 800, same 24 size as idle lines.
    // 2. "bolding changes line wrap, words wrap differently than they were
    //    supposed to" — a heavier weight has wider glyphs, so switching a
    //    line's weight can genuinely shift where it wraps. Dropping the
    //    fontSize bump removes HALF of what was changing width (size and
    //    weight were compounding); keeping some weight difference from
    //    idle's 700 still risks a SMALLER version of the same reflow —
    //    700→800 is a much smaller jump than 700→900 was, but if lines
    //    still visibly reflow, the next step would be dropping the weight
    //    difference entirely and using color/glow alone for emphasis.
    lyricLineActive: { fontWeight: '800' },
    trackInfoGroup: {},
    info: { width: '100%', maxWidth: CONTENT_MAX, alignSelf: 'center', paddingHorizontal: 28, marginBottom: 10, flexDirection: 'row', alignItems: 'flex-start' },
    playCount: { color: '#444', fontSize: 13, fontWeight: '600', marginLeft: 10, marginTop: 2 },
    trackTitle: { color: '#f0f0f0', fontSize: 22, fontWeight: '700', marginBottom: 4, letterSpacing: -0.3 },
    trackArtist: { fontSize: 15, fontWeight: '500' },
    progressSection: { width: '100%', maxWidth: CONTENT_MAX, alignSelf: 'center', paddingHorizontal: 28 },
    progressTouch: { height: 44, justifyContent: 'center' },
    progressTrack: { height: 4, backgroundColor: '#1a1a1a', borderRadius: 2 },
    progressFill: { height: 4, borderRadius: 2 },
    progressThumb: { position: 'absolute', width: 17, height: 17, borderRadius: 8.5, top: 13.5 },
    times: { marginTop: 6 },
    time: { color: '#3a3a3a', fontSize: 12 },
    controls: { width: '100%', maxWidth: CONTENT_MAX, alignSelf: 'center', flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 12 },
    sideBtn: { width: 62, height: 62, alignItems: 'center', justifyContent: 'center' },
    skipBtn: { width: 70, height: 70, alignItems: 'center', justifyContent: 'center' },
    playBtn: { width: 84, height: 84, borderRadius: 42, justifyContent: 'center', alignItems: 'center', shadowOffset: { width: 0, height: 3 }, shadowOpacity: 0.3, shadowRadius: 8 },
});
