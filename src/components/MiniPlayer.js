import React, { useState, useEffect, useRef, useMemo } from 'react';
import { View, Text, TouchableOpacity, Pressable, StyleSheet, Animated, Easing, AppState } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { markMiniPlayerPainted } from '../utils/launchSignals';
import { getLyrics, peekLyrics } from '../utils/lyrics';
import { listArtUri } from '../utils/embeddedArt';
import StableArt from './StableArt';
import AudioEngine, { usePlaybackState, State, useProgress, matchProgress, peekLastProgress, peekDisplayFlip, noteSongShown } from '../native/AudioEngine';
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
import { logWake } from '../utils/wakeWindow';
import { getDeviceOrientation, isLandscapeOrientation } from '../native/deviceOrientation';
import { useCorners } from '../utils/corners';

const TAB_BAR_HEIGHT = 49;
const ART_SIZE = PILL_COVER;   // same cover size as the song pills
const SKIP_ICON_COLOR = '#bbb'; // fixed regardless of accent, including white

export default function MiniPlayer({ withTabBar = true }) {
    const navigation = useNavigation();
    const { currentTrack, playbackRate } = usePlayback();
    const { theme, base } = useTheme();
    const { coverShape, showSongCovers, artistSeparator, artistDisplayJoin, miniPlayerShadow, vizMode, crossfadeEnabled, crossfadeDuration, crossfadeDurationEndOfTrack, playerRotation } = usePreferences();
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
    // Only readings that belong to the song being shown count (a late reading
    // from before a skip used to make the bar jump to the old song's spot).
    const progress = useMemo(
        () => matchProgress(rawProgress, currentTrack?._qid, currentTrack?.duration, currentTrack?.id),
        [rawProgress, currentTrack?._qid, currentTrack?.duration, currentTrack?.id]
    );
    const insets = useSafeAreaInsets();

    // Loads the playing song's lyrics once it has played 8 seconds (songs that are skipped through cost nothing), so the
    // Player can open on them already in memory. One lookup per song, only with Auto Show Lyrics on and the app active.
    const { autoShowLyrics: prefetchAutoLyrics, lyricsMode: prefetchLyricsMode } = usePreferences();
    const playedEnough = (progress?.position || 0) >= 8;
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

    // Replaces the old Animated.timing-based smoothing, which only
    // restarted its animation when the freshly-polled pct had "drifted"
    // more than 2% from wherever the animation currently was — meant to
    // avoid visibly resetting/re-easing on every 500ms poll. The bug: right
    // after a skip, the first render(s) still carry the PREVIOUS track's
    // stale position/duration pair (useProgress hasn't repolled yet, but
    // currentTrack.id already changed) — and that stale pct is usually
    // close to wherever the old animation already was, so drift stays
    // under the threshold and nothing restarts. The animation just kept
    // gliding along the OLD track's timeline under the NEW track's title.
    // It would eventually self-correct once a real poll landed with a big
    // enough jump to cross the drift threshold — but repeated skips faster
    // than that (exactly what the reported "seems to be when I'm skipping"
    // looks like) meant it could stay wrong indefinitely, or its width
    // could land on/near 0% and read as "the bar just isn't there."
    //
    // This basis+elapsed-time approach can't get stuck the same way: every
    // currentTrack.id change unconditionally resets the basis to whatever
    // useProgress currently holds (stale or not, exactly like before), but
    // there's no drift comparison gating whether that reset actually takes
    // effect — it always does. A short ticker just extrapolates forward in
    // plain JS between real polls instead of running an Animated.timing
    // that has its own start/stop state to get out of sync.
    const basisSourceRef = useRef('none');
    const basisRef = useRef((() => {
        // A restored paused song already knows where it is before the first
        // reading arrives: draw the bar from that on the very first frame
        // instead of at 0:00. The seed is cleared by useProgress itself once
        // the engine reports a real position for it.
        const seed = getProgressSeed();
        if (seed && seed.id === currentTrack?.id && seed.duration > 0 && (!seed.qid || !currentTrack?._qid || seed.qid === currentTrack._qid)) {
            basisSourceRef.current = 'seed';
            return { position: seed.position, duration: seed.duration, at: Date.now() };
        }
        basisSourceRef.current = progress.duration > 0 ? 'engine' : 'none';
        return { position: progress.position, duration: progress.duration, at: Date.now() };
    })());
    const [, forceTick] = useState(0);
    const lastTrackIdRef = useRef(slotKey);
    // Seed the bar before the first paint of a restored song, not one frame
    // later (the effect below runs after paint).
    if (lastTrackIdRef.current !== slotKey) {
        const seed = getProgressSeed();
        if (seed && seed.id === currentTrack?.id && seed.duration > 0 && (!seed.qid || !currentTrack?._qid || seed.qid === currentTrack._qid)) {
            basisSourceRef.current = 'seed';
            basisRef.current = { position: seed.position, duration: seed.duration, at: Date.now() };
        }
    }

    useEffect(() => {
        const trackChanged = lastTrackIdRef.current !== slotKey;
        // Held = the last real position carried across a native 0:00 hiccup; treat it like an estimate, not a foreign reading.
        if (progress.stale && !progress.estimated && !progress.held && !trackChanged) return;   // a reading for the other song: ignore it (an estimate still counts)
        lastTrackIdRef.current = slotKey;
        if (trackChanged) {
            // Mirrors PlayerScreen's song-change handling step for step, so the two bars always agree: restored seed,
            // then the engine's newest pushed reading (used synchronously, no round trip), then an estimate, then a
            // repeated ask for the real spot. Every answer must describe THIS song (id check), paused or playing.
            const trackAtChange = slotKey;
            const idAtChange = currentTrack?.id;
            const seed = getProgressSeed();
            if (seed && seed.id === idAtChange && seed.duration > 0 && (!seed.qid || !currentTrack?._qid || seed.qid === currentTrack._qid)) {
                basisSourceRef.current = 'seed';
                basisRef.current = { position: seed.position, duration: seed.duration, at: Date.now() };
                forceTick(t => t + 1);
                return;
            }
            const lp = peekLastProgress();
            if (lp && lp.duration > 0 && idAtChange && lp.id === idAtChange && Date.now() - lp.at < 1200 && lp.position <= 40) {
                const adv = isPlaying ? ((Date.now() - lp.at) / 1000) * (playbackRate || 1) : 0;
                basisSourceRef.current = 'engine';
                basisRef.current = { position: Math.min(lp.duration, lp.position + adv), duration: lp.duration, at: Date.now() };
                forceTick(t => t + 1);
                return;
            }
            const settledRef = { current: false };
            const wasNearEnd = basisRef.current.duration > 0 && basisRef.current.position / basisRef.current.duration > 0.9;
            const flip = peekDisplayFlip(idAtChange);
            const estDur = currentTrack?.duration || 0;
            // Same rule as the main bar: a song shown at the start of its transition counts from then; a crossfade's own
            // halfway guess is only used if the engine has not answered within 90 ms (a wrong guess flashed 0:01).
            const estSec = flip ? (isPlaying ? Math.min(3, Math.max(0, (Date.now() - flip.at) / 1000 - 0.08)) : 0) : 0;
            basisSourceRef.current = 'none';
            basisRef.current = { position: estDur > 0 ? Math.min(estSec, estDur) : 0, duration: estDur, at: Date.now() };
            if (!flip && crossfadeEnabled && isPlaying && estDur > 0) {
                const guessSec = Math.min(estDur, ((wasNearEnd ? crossfadeDurationEndOfTrack : crossfadeDuration) || 0) / 2);
                setTimeout(() => {
                    if (settledRef.current || lastTrackIdRef.current !== trackAtChange) return;
                    basisSourceRef.current = 'none';
                    basisRef.current = { position: guessSec, duration: estDur, at: Date.now() };
                    forceTick(t => t + 1);
                }, 90);
            }
            let attempts = 0;
            const trySeed = () => {
                if (settledRef.current || lastTrackIdRef.current !== trackAtChange) return;
                const retry = () => { if (++attempts < 12) setTimeout(trySeed, 120); };
                AudioEngine.getProgress().then(p => {
                    if (settledRef.current || lastTrackIdRef.current !== trackAtChange) return;
                    const usable = p?.duration > 0 && !(idAtChange && p.id && p.id !== idAtChange) && p.position <= p.duration && p.position <= 40;
                    if (!usable) { retry(); return; }
                    settledRef.current = true;
                    basisSourceRef.current = 'engine';
                    basisRef.current = { position: p.position, duration: p.duration, at: Date.now() };
                    forceTick(t => t + 1);
                }).catch(retry);
            };
            trySeed();
        } else {
            basisSourceRef.current = progress.duration > 0 ? 'engine' : 'none';
            basisRef.current = { position: progress.position, duration: progress.duration, at: Date.now() };
        }
        forceTick(t => t + 1);
        // Depends on the whole `progress` object (a new one arrives on every
        // poll) and on isPlaying. Before, a poll that returned the SAME
        // position (always the case while paused) never re-stamped the
        // basis time, so on Play the bar computed "time since the last
        // change" (the whole pause) and leapt toward the end until the
        // next poll moved. Now the basis is re-stamped on every poll and
        // on every play/pause toggle.
    }, [progress, isPlaying, slotKey, playbackRate]);

    // On wake the bar restarts from the engine's own answer (asked a few times while native settles), not from the last
    // poll, which can be a second old: that age was the lag the bar showed after opening the app.
    const curIdRef = useRef(null);
    curIdRef.current = currentTrack?.id;
    useEffect(() => {
        let timers = [];
        const fix = () => AudioEngine.getProgress().then(p => {
            if (!(p?.duration > 0) || p.position > p.duration) return;
            if (curIdRef.current && p.id && p.id !== curIdRef.current) return;
            basisSourceRef.current = 'engine';
            basisRef.current = { position: p.position, duration: p.duration, at: Date.now() };
            forceTick(t => t + 1);
        }).catch(() => { });
        const sub = AppState.addEventListener('change', (st) => {
            if (st !== 'active') return;
            const wakeStartedAt = Date.now();
            timers.forEach(clearTimeout);
            Promise.resolve(fix()).then(() => logWake('mini bar wake', wakeStartedAt));
            timers = [150, 450, 1200].map(ms => setTimeout(fix, ms));
        });
        return () => { sub.remove(); timers.forEach(clearTimeout); };
    }, []);

    // On every play/pause change, read the true position right now instead
    // of trusting a poll that can be up to 500ms old (a pause from the lock
    // screen or Control Center otherwise left the bar a beat behind/ahead).
    useEffect(() => {
        let cancelled = false;
        const trackAtStart = lastTrackIdRef.current;
        const idAtStart = currentTrack?.id;
        AudioEngine.getProgress().then(p => {
            if (cancelled || lastTrackIdRef.current !== trackAtStart || !(p?.duration > 0)) return;
            if (idAtStart && p.id && p.id !== idAtStart) return;
            basisSourceRef.current = 'engine';
            basisRef.current = { position: p.position, duration: p.duration, at: Date.now() };
            forceTick(t => t + 1);
        }).catch(() => { });
        return () => { cancelled = true; };
    }, [isPlaying]);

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
    const artwork = listArtUri(currentTrack.artwork);
    const shownBasis = basisRef.current || { position: 0, duration: 0 };
    if (!firstPaintRef.current) {
        firstPaintRef.current = true;
        console.log(`[BAR] first paint: source=${basisSourceRef.current} pos=${(shownBasis.position || 0).toFixed(2)} dur=${(shownBasis.duration || 0).toFixed(2)}`);
    }
    {
        const prevShown = lastShownRef.current;
        const loaded = isPlaying || playbackState.state === State.Ready || playbackState.state === State.Paused;
        if (loaded && prevShown.key === slotKey && prevShown.position > 0.5 && (shownBasis.position || 0) <= 0.05) {
            const why = `source=${basisSourceRef.current} was=${prevShown.position.toFixed(2)}/${prevShown.duration.toFixed(2)} now=${(shownBasis.position || 0).toFixed(2)}/${(shownBasis.duration || 0).toFixed(2)} playing=${isPlaying} state=${playbackState.state} poll=${Number(progress.position || 0).toFixed(2)}/${Number(progress.duration || 0).toFixed(2)} stale=${!!progress.stale} estimated=${!!progress.estimated} held=${!!progress.held} seed=${getProgressSeed() ? 'yes' : 'no'}`;
            console.log(`[BAR] bar went to 0 (${why}, track=${title})`);
        }
        lastShownRef.current = { key: slotKey, position: shownBasis.position || 0, duration: shownBasis.duration || 0 };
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
            onPress={openPlayer}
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
                <MiniProgressFill basis={basisRef.current} isPlaying={isPlaying} playbackRate={playbackRate} trackKey={currentTrack?._qid ?? currentTrack?.id} color={theme.accent} />
            </View>
            {/* "Show Song Covers In Lists" previously only applied to All
                Songs/Playlist rows and the Queue sheet — the mini player
                always showed art regardless, unlike everywhere else covers
                appear. */}
            {showSongCovers && (
                <View style={[styles.art, { backgroundColor: base.surface, overflow: 'hidden', borderRadius: squircle(ART_SIZE, coverShape) }]}>
                    {artwork
                        ? <StableArt uri={artwork} style={{ width: '100%', height: '100%' }} resizeMode="cover" />
                        : null
                    }
                    {showViz && vizMode === 'cover' ? <SongVisualizer color={theme.accent} mode="cover" radius={squircle(ART_SIZE, coverShape)} /> : null}
                </View>
            )}
            <View style={styles.info}>
                <Text style={[styles.title, { color: base.text }]} numberOfLines={1}>{title}</Text>
                <ArtistText artist={currentTrack.ourArtist ?? currentTrack.artist ?? ''} separators={artistSeparator} joinId={artistDisplayJoin} style={[styles.artist, { color: base.textFaint }]} />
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

// The moving progress fill. Like the main progress bar it runs ONE continuous
// animation at the song's real-time rate (on the native side, so it is
// perfectly smooth and costs the JS thread nothing) and only restarts it when
// the real position has drifted, the song or speed changed, or play/pause
// flipped. It used to redraw the whole mini player four times a second.
function MiniProgressFill({ basis, isPlaying, playbackRate, trackKey, color }) {
    const [w, setW] = useState(0);
    const pctVal = useRef(new Animated.Value(0)).current;
    const run = useRef(null);   // { anim, from, at, rate, duration, trackKey }
    // While the screen is off the native animation stops moving, but the clock the check below uses keeps
    // going, so on waking it found the bar "on track" and left a stale fill on screen for a long time. On
    // every wake the running animation is dropped and started again from the real position (once at once,
    // once more a moment later when the fresh reading has arrived).
    const [wake, setWake] = useState(0);
    const wakeRef = useRef(false);
    const wakeAtRef = useRef(0);
    useEffect(() => {
        // Same as the main bar: an animation started while the app is in the background only begins at the first frame
        // after waking, so the fill is parked at the clock's spot once a second while in the background.
        let bgTimer = null;
        const stopBg = () => { if (bgTimer) { clearInterval(bgTimer); bgTimer = null; } };
        const park = () => {
            const r = run.current;
            if (r && r.playing && r.duration > 0) pctVal.setValue(Math.min(1, r.from + ((Date.now() - r.at) / 1000) * r.rate / r.duration));
        };
        const sub = AppState.addEventListener('change', (st) => {
            if (st === 'background') { park(); stopBg(); bgTimer = setInterval(park, 1000); return; }
            stopBg();
            if (st !== 'active') return;
            // Restart from the newest basis (the main component below fetches a fresh engine reading on wake), without
            // the "just started" grace: that grace tolerated a bar up to 1.5 s behind for 2.5 s after every wake.
            run.current?.anim?.stop();
            run.current = null;
            wakeRef.current = true;
            wakeAtRef.current = Date.now();
            setWake(x => x + 1);
        });
        return () => { sub.remove(); stopBg(); };
    }, []);
    useEffect(() => {
        if (w <= 0) return;
        const duration = basis.duration;
        const pct = duration > 0 ? Math.min(1, Math.max(0, basis.position / duration)) : 0;
        const rate = playbackRate || 1;
        const r = run.current;
        if (r && isPlaying && r.playing && r.trackKey === trackKey && r.rate === rate && r.duration === duration) {
            const expected = r.from + ((Date.now() - r.at) / 1000) * rate / duration;
            // + = the bar is ahead of the sound. Right after a start the audio
            // position is still settling, and a bar that is a little ahead is
            // left alone (a backward jump is the visible glitch).
            const aheadSec = (expected - pct) * duration;
            const settling = Date.now() - (r.startedAt || 0) < 2500;
            const nearWake = Date.now() - wakeAtRef.current < 2500;   // just after waking, any real gap is corrected
            const tol = nearWake ? 0.15 : (settling ? 1.5 : (aheadSec > 0 ? 1.2 : 0.4));   // otherwise the main player's limits
            if (Math.abs(aheadSec) < tol) return;   // still on track, leave it running
        }
        const fresh = !(r && r.playing && r.trackKey === trackKey);
        const afterWake = wakeRef.current; wakeRef.current = false;
        if (r?.anim) r.anim.stop();
        pctVal.setValue(pct);
        if (!isPlaying || duration <= 0 || pct >= 1) { run.current = { anim: null, playing: false, trackKey, rate, duration }; return; }
        const anim = Animated.timing(pctVal, { toValue: 1, duration: ((1 - pct) * duration * 1000) / rate, easing: Easing.linear, useNativeDriver: true });
        run.current = { anim, playing: true, from: pct, at: Date.now(), rate, duration, trackKey, startedAt: afterWake ? 0 : (fresh ? Date.now() : (r.startedAt || Date.now())) };
        anim.start();
    }, [basis.at, basis.position, basis.duration, isPlaying, playbackRate, trackKey, w, pctVal, wake]);
    useEffect(() => () => { run.current?.anim?.stop(); }, []);
    return (
        <View style={{ height: 6, overflow: 'hidden' }} onLayout={(e) => setW(e.nativeEvent.layout.width)}>
            {w > 0 && (
                <Animated.View style={{ height: 6, width: w, backgroundColor: color, transform: [{ translateX: pctVal.interpolate({ inputRange: [0, 1], outputRange: [-w, 0] }) }] }} />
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
