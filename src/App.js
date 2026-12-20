import 'react-native-gesture-handler';
import React, { useEffect, useState, useCallback, useMemo, useRef } from 'react';
import * as FileSystem from 'expo-file-system';
import { View, Text, Dimensions, Image, AppState, Animated, Easing, Alert, TouchableOpacity, useWindowDimensions, StatusBar, PixelRatio, Platform } from 'react-native';
import AsyncStorage from '@react-native-async-storage/async-storage';
import { autoBackupIfDue, listAutoBackups, restoreAutoBackup } from './utils/storage';
import { GestureHandlerRootView } from 'react-native-gesture-handler';
import { NavigationContainer, DarkTheme } from '@react-navigation/native';
import { createStackNavigator, TransitionPresets } from '@react-navigation/stack';
import { createBottomTabNavigator } from '@react-navigation/bottom-tabs';
import { SafeAreaProvider } from 'react-native-safe-area-context';
import { enableScreens } from 'react-native-screens';
import AudioEngine, { Capability, usePlaybackState, State, Event } from './native/AudioEngine';
import { liteMotion } from './utils/liteMotion';
import { startDebugLogCapture } from './utils/debugLog';
import { onMiniPlayerPainted } from './utils/launchSignals';

// Started here, at true app entry, before anything else has a chance to
// log — see debugLog.js's own comment for why this exists at all (no
// Xcode/console on a sideloaded GH-Actions build).
startDebugLogCapture();

const BOOT_T0 = Date.now();
const BOOT_SEEN = new Set();
const bootLog = (label) => { console.log(`[BOOT] t+${Date.now() - BOOT_T0}ms ${label}`); };
const bootLogOnce = (key, label) => { if (BOOT_SEEN.has(key)) return; BOOT_SEEN.add(key); bootLog(label); };

// Real cause of the background image (and, before it, any custom base
// color) never actually showing through: NavigationContainer was never
// given a `theme` prop, so it silently used React Navigation's own default
// LIGHT theme — whose background color (rgb(242,242,242), a light gray) the
// tab and stack navigators paint as an opaque layer of their own, completely
// independent of ScreenBackground.js or anything else this app controls.
// `cardStyle: { backgroundColor: 'transparent' }` on the Stack Navigator's
// screenOptions only ever addressed the STACK's own card layer — this
// deeper default was always still there underneath it, on every screen,
// tab or stack alike. Built from DarkTheme rather than a bare object so
// every other theme field (fonts, etc., which NavigationContainer's types
// require) stays sane — only background/card need overriding to transparent
// for this app's own per-screen backgrounds and PersistentBackgroundImage to
// ever be visible instead.
const NAV_THEME = { ...DarkTheme, colors: { ...DarkTheme.colors, background: 'transparent', card: 'transparent' } };

import { PlaybackProvider } from './context/PlaybackContext';
import { SyncProvider } from './sync/SyncProvider';
import SyncSessionBar from './components/SyncSessionBar';
import SiriBridge from './components/SiriBridge';
import { ThemeProvider, useTheme } from './context/ThemeContext';
import { PreferencesProvider, usePreferences } from './context/PreferencesContext';
import { LibraryContext } from './context/LibraryContext';
import { useBackgroundLibraryLoader } from './hooks/useBackgroundLibraryLoader';
import { useScreenAwake } from './hooks/useScreenAwake';
import ErrorBoundary from './ErrorBoundary';
import AllSongsScreen from './screens/AllSongsScreen';
import PlaylistsScreen from './screens/PlaylistsScreen';
import PlaylistDetailScreen from './screens/PlaylistDetailScreen';
import SettingsScreen from './screens/SettingsScreen';
import PlayerScreen from './screens/PlayerScreen';
import { pruneLyricsCache } from './utils/lyrics';
import { pruneListArt } from './hooks/useListArt';
import DebugLogScreen from './screens/DebugLogScreen';
import StatsScreen from './screens/StatsScreen';
import MiniPlayer from './components/MiniPlayer';
import { PersistentBackgroundImage } from './components/ScreenBackground';
import { preloadArtCache } from './utils/embeddedArt';
import { holdBackground, backgroundHeld } from './utils/memoryPressure';
import { scanLibrary } from './utils/files';
import { warmTags, listUnreadSongs } from './utils/warmLibrary';
import { getPlaylistCovers } from './utils/storage';
import { subscribeLibraryDirty } from './utils/mirrorSync';
import { fillSongDurations } from './utils/durations';
import { BACK_GESTURE_VELOCITY_IMPACT } from './utils/layout';
import { inWakeWindow } from './utils/wakeWindow';

// Real cause of "background is a mixture of all screens" (torn/overlapping
// content from two different tabs painting at once, e.g. Playlists' grid
// showing through Settings' Export/Import rows with both titles stacked on
// top of each other): enableScreens(false) below meant react-native-screens
// was never actually doing anything — every tab AND stack screen this app
// has ever navigated to stays fully mounted in the view hierarchy forever,
// just repositioned, instead of being properly detached natively. That's
// normally "just" a performance cost (very likely also behind "transitions
// go slow after being out of the app a while" — more mounted screens
// accumulating the longer a session runs), but under some navigation
// timing (fast tab switches, this report's likely trigger) it's also what
// let two screens' content actually render simultaneously in the same
// space instead of one being cleanly hidden behind the other.
// No comment/history explained why this was ever disabled — package.json
// confirms react-native-screens is a real, installed dependency (3.31.0),
// so there's no reason it shouldn't be doing its job. Enabling it.
// Flagging the one real risk: if this was disabled in the first place to
// work around some specific crash (react-native-screens has historically
// had rough edges paired with react-native-gesture-handler, and this app
// leans heavily on custom gesture handlers — BottomSheet's handle,
// PlaylistDetail's swipe-back, the progress bar's own pan/tap handlers),
// turning it back on could resurface whatever that was. Test those
// gesture-heavy spots specifically after this build, not just the tearing
// itself.
enableScreens(true);

// Sampled directly from src/assets/app-icon.jpg's own background — an icon
// designed against one specific color looks off composited over a
// different one, even briefly.

const Tab = createBottomTabNavigator();
const Root = createStackNavigator();
const PlaylistsStack = createStackNavigator();
// How the playlist slides over (and the Playlists screen under it is shifted, roughly iOS's 30 percent
// parallax for the screen below) while a playlist is on top. Copied from @react-navigation/stack's own
// SlideFromRightIOS (forHorizontalIOS); every back swipe is the stack's own gesture.
//
// This interpolator MUST be used by the screen on top (PlaylistDetail), not just the screen below: a screen that
// has another screen stacked above it doesn't use its own cardStyleInterpolator at all — the navigator takes the
// transition config (including the interpolator) from the next screen's options.
const playlistBackSlide = ({ current, next, inverted, layouts: { screen } }) => {
    const translateFocused = Animated.multiply(
        current.progress.interpolate({ inputRange: [0, 1], outputRange: [screen.width, 0], extrapolate: 'clamp' }),
        inverted,
    );
    let translateUnfocused = 0;
    if (next) {
        const shift = next.progress.interpolate({ inputRange: [0, 1], outputRange: [0, screen.width * -0.3], extrapolate: 'clamp' });
        translateUnfocused = Animated.multiply(shift, inverted);
    }
    const overlayOpacity = current.progress.interpolate({ inputRange: [0, 1], outputRange: [0, 0.07], extrapolate: 'clamp' });
    const shadowOpacity = current.progress.interpolate({ inputRange: [0, 1], outputRange: [0, 0.3], extrapolate: 'clamp' });
    return {
        cardStyle: { transform: [{ translateX: translateFocused }, { translateX: translateUnfocused }] },
        overlayStyle: { opacity: overlayOpacity },
        shadowStyle: { shadowOpacity },
    };
};

// The same slide without the dimming and shadow layers, for Low Power Mode / Performance Mode (see utils/liteMotion.js).
const playlistBackSlideLite = ({ current, next, inverted, layouts: { screen } }) => {
    const translateFocused = Animated.multiply(
        current.progress.interpolate({ inputRange: [0, 1], outputRange: [screen.width, 0], extrapolate: 'clamp' }),
        inverted,
    );
    let translateUnfocused = 0;
    if (next) {
        const shift = next.progress.interpolate({ inputRange: [0, 1], outputRange: [0, screen.width * -0.3], extrapolate: 'clamp' });
        translateUnfocused = Animated.multiply(shift, inverted);
    }
    return { cardStyle: { transform: [{ translateX: translateFocused }, { translateX: translateUnfocused }] } };
};
// Player: a plain slide up from the bottom (the stock iOS modal slide also rounds the corners and scales the screen below).
const playerSlideLite = ({ current, inverted, layouts: { screen } }) => ({
    cardStyle: {
        transform: [{ translateY: Animated.multiply(current.progress.interpolate({ inputRange: [0, 1], outputRange: [screen.height, 0], extrapolate: 'clamp' }), inverted) }],
    },
});

// The Player opened while the phone is already sideways. The app itself stays
// portrait and the Player draws its content rotated in place, so the screen's
// logical bottom is a physical side edge: '90deg' enters and leaves from the
// physical LEFT, '-90deg' from the physical RIGHT. Same duration and easing as
// the portrait slide. No overlay or dimming of the screen underneath.
const playerLandscapeSlide = (deg) => ({ current, layouts: { screen } }) => {
    const from = deg === '-90deg' ? screen.width : -screen.width;
    return {
        cardStyle: {
            transform: [{ translateX: current.progress.interpolate({ inputRange: [0, 1], outputRange: [from, 0], extrapolate: 'clamp' }) }],
        },
    };
};
// The sideways slide only crosses the screen's short side, so with the portrait spring it read as much quicker than the other
// animations. A slower timing curve, both ways (the navigator's own gesture is off for this Player, so there is no hand-off to keep).
const playerLandscapeSpec = {
    open: { animation: 'timing', config: { duration: 520, easing: Easing.out(Easing.cubic) } },
    close: { animation: 'timing', config: { duration: 520, easing: Easing.inOut(Easing.cubic) } },
};

// Nesting these two inside their own stack (instead of PlaylistDetail living
// at the top-level Root stack) keeps the tab bar visible while viewing a
// playlist, since the tab bar chrome lives outside this nested navigator.
function PlaylistsStackScreen() {
    return (
        <PlaylistsStack.Navigator screenOptions={{ headerShown: false, cardStyle: { backgroundColor: 'transparent' } }}>
            <PlaylistsStack.Screen
                name="PlaylistsList"
                component={PlaylistsScreen}
                // Same interpolator the detail screen declares: whatever is stacked on top of this screen doesn't
                // use the list's own cardStyleInterpolator at all (the navigator takes the transition config from the
                // detail's options, which carry playlistBackSlide), so this only matters for the moment nothing is
                // on top any more (next === undefined) — where it returns an empty card style either way.
                options={() => ({ cardStyleInterpolator: liteMotion.on ? playlistBackSlideLite : playlistBackSlide })}
            />
            <PlaylistsStack.Screen
                name="PlaylistDetail"
                component={PlaylistDetailScreen}
                options={() => ({
                    ...TransitionPresets.SlideFromRightIOS,
                    cardStyleInterpolator: liteMotion.on ? playlistBackSlideLite : playlistBackSlide,
                    gestureEnabled: true,
                    gestureDirection: 'horizontal',
                    // Keep the Playlists screen mounted and visible underneath, so the custom swipe-out (which moves the screen itself,
                    // not the stack) shows it instead of an empty background.
                    detachPreviousScreen: false,
                    // Higher than React Navigation's 0.3 default so a quick flick closes it from a short drag
                    // (the whole screen is swipeable, not just the edge).
                    gestureVelocityImpact: BACK_GESTURE_VELOCITY_IMPACT,
                    // The back swipe answers across the whole screen width (an edge-only strip made leaving a
                    // playlist feel unreliable). SwipeableRow still excludes a strip at the left edge
                    // (edgeExclude, see PlaylistDetailScreen) so a swipe that starts there is never taken as a
                    // queue-swipe. See EDGE_SWIPE_WIDTH in utils/layout.js.
                    gestureResponseDistance: Dimensions.get('window').width,
                })}
            />
        </PlaylistsStack.Navigator>
    );
}

function Tabs() {
    const { theme, base } = useTheme();
    const { bottomBarColor } = usePreferences();
    return (
        <Tab.Navigator
            initialRouteName="Playlists"
            screenOptions={{
                headerShown: false,
                // Colored: the bar uses the base color. Off: transparent like the top bars, with lists passing behind it.
                tabBarStyle: bottomBarColor
                    ? { backgroundColor: base.surface, borderTopColor: base.border, borderTopWidth: 1 }
                    : { position: 'absolute', backgroundColor: 'transparent', borderTopColor: 'transparent', borderTopWidth: 1, elevation: 0, shadowOpacity: 0 },
                tabBarActiveTintColor: theme.accent,
                tabBarInactiveTintColor: '#444',
                tabBarLabelStyle: { fontSize: 11, fontWeight: '600', marginBottom: 2 },
                // Real cause of "background image doesn't load/appear
                // anymore" after enableScreens(true): Tab.Navigator (from
                // @react-navigation/bottom-tabs) doesn't use cardStyle —
                // it's sceneContainerStyle. This was never set, so each
                // tab's content area had no explicit background at all.
                // Under enableScreens(false) that was harmless (a plain RN
                // View defaults to transparent, so PersistentBackgroundImage
                // behind the whole navigator showed through by accident).
                // Under enableScreens(true), each tab is now a native
                // screen container, which paints its own default —
                // opaque — background unless told otherwise, sitting
                // directly on top of PersistentBackgroundImage and hiding
                // it completely. This is exactly the same class of issue
                // as react-navigation/react-navigation#4759 (cardStyle
                // transparent doesn't survive native screens without being
                // explicit about it).
                sceneContainerStyle: { backgroundColor: 'transparent' },
                // @react-navigation/bottom-tabs is v7 here (package.json),
                // where sceneContainerStyle no longer exists — the v7 name
                // is sceneStyle, inside screenOptions. The line above is
                // silently ignored on v7; this is the one that counts.
                sceneStyle: { backgroundColor: 'transparent' },
                // The loading screen is meant to hide first-mount cost for
                // ALL THREE tabs, not just whichever one happens to be
                // initialRouteName — Tab.Navigator's default (lazy: true)
                // only mounts a tab the first time it's actually visited,
                // so All Songs and Settings were never actually part of
                // what the loading screen was covering; they'd still mount
                // (and pay their own first-render cost) the first time the
                // user tapped over to them, loading screen or not. lazy:
                // false mounts all three together, while AppInner's overlay
                // still fully covers this — see its own comment.
                lazy: false,
                // Tabs you are not looking at are frozen: they stop re-rendering until you go back
                // to them. Changing a visual setting in Settings used to re-render the song lists
                // and playlists behind it too, which is where the lag came from.
                freezeOnBlur: true,
            }}
        >
            <Tab.Screen
                name="All Songs"
                component={AllSongsScreen}
                // Not frozen: its list is rebuilt in the background (tags arriving, library rescans) and used to
                // show up as a visible re-sort the moment the tab was opened again.
                options={{ freezeOnBlur: false, tabBarIcon: ({ color }) => <Text style={{ color, fontSize: 22 }}>♪</Text> }}
            />
            <Tab.Screen
                name="Playlists"
                component={PlaylistsStackScreen}
                options={{ tabBarIcon: ({ color }) => <Text style={{ color, fontSize: 22 }}>▶</Text> }}
            />
            <Tab.Screen
                name="Settings"
                component={SettingsScreen}
                options={{ tabBarIcon: ({ color }) => <Text style={{ color, fontSize: 18, letterSpacing: 1 }}>···</Text> }}
            />
        </Tab.Navigator>
    );
}

function MainLayout() {
    const { base } = useTheme();
    const { backgroundImageEnabled, backgroundImageUri } = usePreferences();
    // Real cause of "custom background only shows on the Player, not on
    // Settings/Playlists/All Songs" (confirmed from a screen recording:
    // toggle ON, image visible on Player, plain black everywhere else):
    // this wrapper was ALWAYS solid base.bg, sitting directly on top of
    // PersistentBackgroundImage (rendered behind the whole navigator) and
    // hiding it for every tab. Player only looked fine because Main is
    // detached while Player covers it. Transparent when an image is
    // active, solid otherwise — same rule ScreenBackground already uses.
    const hasImage = !!(backgroundImageEnabled && backgroundImageUri);
    return (
        <View style={{ flex: 1, backgroundColor: hasImage ? 'transparent' : base.bg }}>
            <Tabs />
            <MiniPlayer />
        </View>
    );
}

// Full-screen loading card for the moments the lists are being prepared (first launch, an
// import, a rescan): it blocks touches so nothing is tapped while the lists are half-built.
function BusyOverlay({ info, onSkip }) {
    const { theme, base } = useTheme();
    // Fades in and out like the start screen does, instead of popping on and off.
    const opacity = useRef(new Animated.Value(0)).current;
    const [last, setLast] = useState(info);
    const [mounted, setMounted] = useState(!!info);
    const active = !!info;
    useEffect(() => { if (info) setLast(info); }, [info]);
    useEffect(() => {
        if (active) {
            setMounted(true);
            Animated.timing(opacity, { toValue: 1, duration: 150, useNativeDriver: true }).start();
        } else {
            Animated.timing(opacity, { toValue: 0, duration: 200, useNativeDriver: true }).start(({ finished }) => { if (finished) setMounted(false); });
        }
    }, [active, opacity]);
    const shown = info || last;
    if (!shown || (!mounted && !active)) return null;
    const total = shown.total || 0;
    const frac = total > 0 ? Math.min(1, (shown.done || 0) / total) : 0;
    return (
        <Animated.View pointerEvents={active ? 'auto' : 'none'} style={{ position: 'absolute', top: 0, left: 0, right: 0, bottom: 0, backgroundColor: base.bg, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 40, opacity }}>
            <Text style={{ color: base.text, fontSize: 18, fontWeight: '700', textAlign: 'center' }}>{shown.title}</Text>
            {total > 0 ? (
                <>
                    <View style={{ width: '100%', maxWidth: 280, height: 6, borderRadius: 3, backgroundColor: base.surface, marginTop: 18, overflow: 'hidden' }}>
                        <View style={{ width: `${Math.round(frac * 100)}%`, height: '100%', backgroundColor: theme.accent }} />
                    </View>
                    <Text style={{ color: base.textDim, fontSize: 13, marginTop: 10 }}>{shown.done} of {total}</Text>
                </>
            ) : null}
            {shown.sub ? <Text style={{ color: base.textDim, fontSize: 13, marginTop: 10, textAlign: 'center' }}>{shown.sub}</Text> : null}
            {onSkip && active ? (
                <TouchableOpacity onPress={onSkip} style={{ marginTop: 26, paddingVertical: 8, paddingHorizontal: 18 }}>
                    <Text style={{ color: base.textDim, fontSize: 13 }}>Skip, finish in the background</Text>
                </TouchableOpacity>
            ) : null}
        </Animated.View>
    );
}

function AppInner() {
    // One line about the screen and the storage path this copy runs with, so a debug log from a LiveContainer run and one
    // from a plain SideStore install can be compared (the app can look different under LiveContainer).
    useEffect(() => {
        try {
            const w = Dimensions.get('window');
            const sc = Dimensions.get('screen');
            console.log(`[ENV] window ${w.width}x${w.height} screen ${sc.width}x${sc.height} scale ${PixelRatio.get()} fontScale ${PixelRatio.getFontScale()} ios ${Platform.Version} docs ${FileSystem.documentDirectory}`);
        } catch { /* only a log line */ }
    }, []);
    const { height: winH } = useWindowDimensions();
    const [library, setLibrary] = useState({ playlists: [], allSongs: [], scanPath: '', scanError: null, covers: {} });
    const [playerReady, setPlayerReady] = useState(false);
    // Loading card: `warm` = reading song info after a scan (shown only if it takes a moment),
    // `busy` = a long job started from Settings (an import).
    const [warm, setWarm] = useState(null);
    const [busy, setBusy] = useState(null);
    const skipWarmRef = useRef(false);
    const lastAutoRescanRef = useRef(0);
    // Daily automatic copy of the settings. If the app's own storage was wiped
    // (it has never opened before, but a backup copy exists in Documents), ask
    // once whether to restore it.
    useEffect(() => {
        if (!playerReady) return;
        (async () => {
            try {
                const launched = await AsyncStorage.getItem('app_launched_before');
                await AsyncStorage.setItem('app_launched_before', '1');
                if (!launched) {
                    const list = await listAutoBackups();
                    if (list.length) {
                        const when = list[0].time ? new Date(list[0].time).toLocaleDateString() : 'earlier';
                        Alert.alert('Restore your settings?', `Your settings look like they were reset. A backup from ${when} is available.`, [
                            { text: 'Not now', style: 'cancel' },
                            { text: 'Restore', onPress: async () => { try { await restoreAutoBackup(list[0].n); Alert.alert('Restored', 'Close and reopen SySlate to apply.'); } catch { Alert.alert('Could not restore', 'That backup could not be read.'); } } },
                        ]);
                        return;
                    }
                }
                autoBackupIfDue();
            } catch { }
        })();
    }, [playerReady]);
    const { ready: themeReady, base } = useTheme();
    useEffect(() => { if (themeReady) bootLogOnce('themeReady', 'themeReady'); }, [themeReady]);
    const { showSongCovers, keepScreenAwake, backgroundImageEnabled, backgroundImageUri, statusBar } = usePreferences();
    // Plainer screen transitions while iOS Low Power Mode is on (see utils/liteMotion.js). The native
    // answer is asked again each time the app comes back to the front (Low Power Mode is usually switched in Control Center).
    const lowPowerRef = useRef(false);
    useEffect(() => {
        let alive = true;
        const refresh = () => AudioEngine.isLowPowerMode().then(v => { if (alive) { lowPowerRef.current = !!v; liteMotion.on = lowPowerRef.current; } });
        liteMotion.on = lowPowerRef.current;
        refresh();
        const sub = AppState.addEventListener('change', (st) => { if (st === 'active') refresh(); });
        return () => { alive = false; sub.remove(); };
    }, []);
    const playbackState = usePlaybackState();

    // Only while actively playing (not paused, not just "app is open") —
    // see useScreenAwake for why.
    useScreenAwake(playerReady && keepScreenAwake && playbackState.state === State.Playing);

    // One shared background worker instead of two competing ones — see
    // useBackgroundLibraryLoader for why that matters. Tags aren't gated on
    // showSongCovers like art is (title/artist/album feed sorting and
    // search everywhere, not just an optional visual), so the two run under
    // independent conditions even though they share one loop/budget.
    // Not while the up-front reading is running (it is doing the same job faster); when it
    // finishes work of its own, the lists are rebuilt so the artists/titles it read show up
    // (before, that only happened at the next launch).
    // Waits (instead of dropping the request) while it is too soon after the last rebuild, or while
    // a finger is on the disc / another rebuild is running.
    const retryRescanRef = useRef(null);
    const handleTagsRead = useCallback(() => {
        if (retryRescanRef.current) return;
        const attempt = () => {
            retryRescanRef.current = null;
            const now = Date.now();
            const wait = Math.max(60000 - (now - lastAutoRescanRef.current), backgroundHeld() ? 3000 : 0);
            if (wait > 0) { retryRescanRef.current = setTimeout(attempt, wait); return; }
            lastAutoRescanRef.current = now;
            reloadRef.current?.();
        };
        attempt();
    }, []);
    useEffect(() => () => { if (retryRescanRef.current) clearTimeout(retryRescanRef.current); }, []);
    useBackgroundLibraryLoader(library.allSongs, { art: playerReady && showSongCovers, tags: playerReady && !warm, onTagsRead: handleTagsRead });
    // Song lengths for playlist totals / listening hours: read once, in the background,
    // a few seconds after the library is ready (see utils/durations.js).
    useEffect(() => {
        if (!playerReady || !library.allSongs.length) return undefined;
        const t = setTimeout(() => { fillSongDurations(library.allSongs); }, 5000);
        return () => clearTimeout(t);
    }, [playerReady, library.allSongs]);

    // Real bug found here (contributes to overall app sluggishness): a
    // plain function, recreated every AppInner render — combined with the
    // Provider value below being a fresh object every render too, every
    // LibraryContext consumer (Playlists, All Songs, Playlist Detail,
    // Settings) re-rendered on every single AppInner render, not just when
    // playlists actually changed.
    const reorderPlaylists = useCallback((newPlaylists) => {
        setLibrary(prev => ({ ...prev, playlists: newPlaylists }));
    }, []);

    // Same reasoning as the playlist-cover prefetch in reload() below —
    // the background image previously had no prefetch at all, so its very
    // first paint each app launch always flashed in.
    useEffect(() => {
        if (backgroundImageEnabled && backgroundImageUri) {
            Image.prefetch(backgroundImageUri).catch(() => { });
        }
    }, [backgroundImageEnabled, backgroundImageUri]);

    // Extracted out of reload() so it can also run on its own on app
    // resume below — reload() does a full library rescan too, which isn't
    // needed (and isn't cheap) just to refresh an image cache. Same
    // reasoning as PreferencesContext's background-image resume prefetch:
    // "playlist covers... flash a color before loading" — the underlying
    // native image cache isn't necessarily still warm after the app's been
    // backgrounded a while, and this had previously only ever run once, at
    // whatever moment reload() happened to be called.
    //
    // Real remaining gap found here: this warmed the image BYTES into RN's
    // cache, but PlaylistsScreen's own `covers` state (the playlist→cover
    // URI map itself, not the image data) was always fetched completely
    // independently, from scratch, on that screen's own mount — with no
    // way to know this had already just resolved the exact same data a
    // moment earlier. So even on a cold launch where every cover image was
    // already decoded and cached by the time the screen painted, the grid
    // still didn't know WHICH uri to hand each row's Image until its own
    // fetch resolved a beat later — showing the colored placeholder in the
    // meantime regardless of the image cache being ready. Now returns the
    // map so it can be stored once, here, and handed to the screen as an
    // already-known starting value — same fix already applied for the
    // grid→detail navigation case (see openPlaylist's comment in
    // PlaylistsScreen.js), just extended to cover this direction too.
    const prefetchPlaylistCovers = useCallback(async () => {
        try {
            const covers = await getPlaylistCovers();
            // Warm what we can, but never hold the splash screen more than
            // ~0.4s for it (the library scan runs alongside, so this mostly overlaps with it). Anything not warm by then just loads as it shows.
            await Promise.race([
                Promise.all(Object.values(covers).filter(Boolean).map(uri => Image.prefetch(uri).catch(() => { }))),
                new Promise(r => setTimeout(r, 400)),
            ]);
            bootLogOnce('covers', 'cover prefetch done');
            return covers;
        } catch { return null; }
    }, []);

    useEffect(() => {
        const sub = AppState.addEventListener('change', (next) => {
            if (next === 'active') {
                prefetchPlaylistCovers().then(covers => {
                    if (covers) setLibrary(prev => ({ ...prev, covers }));
                });
                if (backgroundImageEnabled && backgroundImageUri) {
                    Image.prefetch(backgroundImageUri).catch(() => { });
                }
            }
        });
        return () => sub.remove();
    }, [backgroundImageEnabled, backgroundImageUri, prefetchPlaylistCovers]);

    const reloadSeq = useRef(0);
    const reloadRef = useRef(null);
    // A song removed by Sync Folder while it was playing is deleted later, from the Playback context: the lists refresh then.
    useEffect(() => subscribeLibraryDirty(() => { reloadRef.current?.(); }), []);
    const reload = useCallback(async () => {
        const seq = ++reloadSeq.current;
        // Background tag/cover work stays out of the way until the lists are rebuilt (it used to run
        // next to the up-front reading, which is the moment memory is tightest).
        const releaseHold = holdBackground(90000);
        try {
            // The library scan and the cover warm-up do not depend on each
            // other, so they run together (they used to run one after the
            // other, which added the cover time on top of the scan time to the
            // splash screen).
            // Actually WAIT for both instead of firing-and-forgetting —
            // the whole point is the UI doesn't render until images are
            // already in RN's cache, otherwise this preload step does
            // nothing to prevent the first-render flash it's meant to fix.
            const scan = scanLibrary().then((res) => { if (seq === reloadSeq.current) bootLogOnce('scan', 'library scan done'); return res; });
            const [firstLib, covers] = await Promise.all([scan, prefetchPlaylistCovers()]);
            if (seq !== reloadSeq.current) return;   // a newer scan was started: its result wins
            let lib = firstLib;
            // Songs whose tags were never read still carry the single artist guessed from the file
            // name. Read them all now (several at once, behind a loading card if it takes more
            // than a moment), then scan again so the lists are right the first time they show.
            const unread = await listUnreadSongs(lib.allSongs);
            if (seq !== reloadSeq.current) return;
            if (unread.length) {
                skipWarmRef.current = false;
                let shown = false;
                const showTimer = setTimeout(() => { shown = true; setWarm({ title: 'Reading song info', done: 0, total: unread.length, skippable: true }); }, 400);
                let res;
                try {
                    res = await warmTags(lib.allSongs, {
                        onProgress: (done, total) => { if (shown && seq === reloadSeq.current) setWarm(w => (w ? { ...w, done, total } : w)); },
                        isCancelled: () => seq !== reloadSeq.current || skipWarmRef.current,
                    });
                } finally { clearTimeout(showTimer); }
                if (seq !== reloadSeq.current) return;
                if (res && res.done > 0) {
                    lib = await scanLibrary();
                    if (seq !== reloadSeq.current) return;
                }
            }
            setLibrary({ playlists: lib.playlists, allSongs: lib.allSongs, scanPath: lib.scanPath ?? '', scanError: lib.scanError ?? null, covers: covers ?? {} });
        } catch (e) { console.error('reload:', e); }
        finally { releaseHold(); if (seq === reloadSeq.current) { bootLogOnce('warmFalse', 'warm false'); setWarm(null); } }
    }, [prefetchPlaylistCovers]);
    reloadRef.current = reload;

    // Runs a long job (an import) behind the loading card so nothing can be tapped half-way.
    // fn(begin): the card appears when fn calls begin() (after a file picker closes), not before.
    const withBusy = useCallback(async (title, fn) => {
        const releaseHold = holdBackground(10 * 60000);
        const begin = () => setBusy({ title, sub: 'This can take a little while.' });
        // A folder import reports how many files are done: the card shows it as a bar.
        let progressSub = null;
        try { progressSub = AudioEngine.addEventListener(Event.ImportProgress, (p) => setBusy(b => (b && p?.total > 0 ? { ...b, done: p.done, total: p.total, sub: 'Copying songs into the app' } : b))); } catch { }
        try { return await fn(begin); } finally { try { progressSub?.remove(); } catch { } releaseHold(); setBusy(null); }
    }, []);

    useEffect(() => {
        (async () => {
            // Library scan runs alongside player setup instead of after it.
            preloadArtCache().catch(() => { });
            const libraryLoad = reload();
            try {
                await AudioEngine.setupPlayer({ minBuffer: 5, maxBuffer: 50 });
                await AudioEngine.setVolume(1);
                // Not waited for: the lock screen buttons being set up does not need to hold the splash screen.
                AudioEngine.updateOptions({
                    capabilities: [Capability.Play, Capability.Pause, Capability.SkipToNext, Capability.SkipToPrevious, Capability.Stop],
                    compactCapabilities: [Capability.Play, Capability.Pause, Capability.SkipToNext],
                    // Was `progressUpdateEventThrottle: 150` — not a real
                    // react-native-track-player option (that name doesn't
                    // exist in its API), so it was silently ignored. The
                    // real option is progressUpdateEventInterval, in
                    // seconds, and without it set, Event.PlaybackProgressUpdated
                    // never fires at all — which is exactly what play-count
                    // crediting in PlaybackContext depends on entirely to
                    // know when a song crosses 50% played. The visible
                    // progress bar elsewhere never looked broken because it
                    // polls position on its own and was never affected by
                    // this — only the count, which had no other path to
                    // being incremented, silently never moved.
                    progressUpdateEventInterval: 1,
                }).catch(() => { });
            } catch { }
            await libraryLoad;
            // Deliberately gate rendering on this instead of restoring inside
            // PlaybackProvider's own mount effect — child effects fire BEFORE
            // parent effects on initial mount, so a restore effect living
            // inside PlaybackProvider (a child of AppInner) would have run
            // before AudioEngine.setupPlayer() above ever finished. That same
            // flag is now handed down to PlaybackProvider as engineReady, which
            // gates its restore effect on it rather than relying on render
            // order alone.
            setPlayerReady(true);
            bootLogOnce('playerReady', 'playerReady');
        })();
    }, []);

    // Real bug found here (contributes to overall app sluggishness,
    // possibly part of "settings feels slow" too): this was a fresh object
    // literal every single AppInner render (spreading `library` plus two
    // functions) — meaning every LibraryContext consumer (Playlists, All
    // Songs, Playlist Detail, Settings) re-rendered on every AppInner
    // render for ANY reason (the AppState listener firing, a preferences
    // change bubbling through, etc.), not just when the library itself
    // actually changed. reload/reorderPlaylists are stable now (useCallback
    // above), so this only actually produces a new object when `library`
    // itself changes.
    //
    // Must run before the playerReady/themeReady early return below —
    // every hook has to run on every render regardless of that branch, or
    // the hook count changes between the "not ready" render and the first
    // "ready" render (this was the "Rendered more hooks than during the
    // previous render" crash on launch).
    // Songs that were deleted (or moved out of the library) lose their remembered lyrics and covers. Everything that
    // still exists stays cached.
    useEffect(() => {
        const songs = library.allSongs;
        if (!songs || !songs.length) return;
        const ids = new Set(songs.map(x => x.id));
        try { pruneLyricsCache(ids); pruneListArt(ids); } catch { }
    }, [library.allSongs]);
    const libraryContextValue = useMemo(() => ({ ...library, reload, reorderPlaylists, withBusy }), [library, reload, reorderPlaylists, withBusy]);

    // Loading screen — icon + its own background color, hides launch-time
    // rough edges (the pop, lyrics not positioned yet, etc.) while
    // everything preloads.
    //
    // This used to be a plain early-return gate: nothing below it (the
    // whole NavigationContainer, all three tabs) even started mounting
    // until playerReady/themeReady flipped true, then everything mounted
    // for the first time AFTER the loading screen was already gone — so it
    // was never actually hiding any real mounting cost, just showing a
    // color for a bit beforehand. Restructured so the real app mounts
    // UNDERNEATH this overlay instead (see the return below): everything
    // (all three tabs now, too — see Tabs' lazy:false) mounts while this is
    // still fully covering it, then fades out once actually ready, so what
    // gets revealed is already warm rather than mounting live in front of
    // the user.
    const overlayOpacity = useRef(new Animated.Value(1)).current;
    const [showOverlay, setShowOverlay] = useState(true);
    // The mini player and its progress bar come from the restored session, which
    // finishes a little after the player is ready. The start screen now waits for
    // that too (with a cap, so a failed restore can never hold it), then gives the
    // screens a short moment to paint and decode their covers before it fades.
    const [sessionRestored, setSessionRestored] = useState(false);
    const [restoreDone, setRestoreDone] = useState(false);   // the real signal, without the loading screen's time cap
    const [expectMini, setExpectMini] = useState(false);   // a song was restored, so a mini player will appear
    const [miniPainted, setMiniPainted] = useState(false);
    const handleRestored = useCallback((hadSong) => { bootLogOnce('session', 'session restored'); setExpectMini(!!hadSong); setSessionRestored(true); setRestoreDone(true); }, []);
    useEffect(() => {
        if (!expectMini) return undefined;
        return onMiniPlayerPainted(() => { bootLogOnce('mini', 'mini player painted'); setMiniPainted(true); });
    }, [expectMini]);
    // Freeze detector for the debug log: says when the app's JavaScript was blocked while on screen.
    useEffect(() => {
        let last = Date.now();
        let lastActiveAt = AppState.currentState === 'active' ? last : 0;
        const id = setInterval(() => {
            const now = Date.now();
            const gap = now - last;
            // Only a gap measured entirely since the last active event counts; a tick that runs before the active handler
            // after background is ignored (lastActiveAt is 0 then), so a gap spanning background never logs a freeze.
            if (AppState.currentState === 'active' && lastActiveAt > 0 && last >= lastActiveAt) {
                if (inWakeWindow(3000, now)) {
                    if (gap > 250) console.log(`[PERF] wake window stall ${gap - 200} ms`);
                } else if (gap > 600) {
                    console.log(`[PERF] app froze for about ${gap - 200} ms`);
                }
            }
            last = now;
        }, 200);
        const sub = AppState.addEventListener('change', (st) => {
            const now = Date.now();
            if (st === 'active') lastActiveAt = now;
            else lastActiveAt = 0;
            last = now;
        });
        return () => { clearInterval(id); sub.remove(); };
    }, []);
    useEffect(() => { const t = setTimeout(() => { bootLogOnce('sessionCap', 'session restored (2.5s cap)'); setSessionRestored(true); }, 2500); return () => clearTimeout(t); }, []);
    const gatesMet = playerReady && themeReady && sessionRestored && !warm;
    // Never hold the start screen for the mini player more than 600 ms once everything else is ready.
    useEffect(() => {
        if (!gatesMet || !expectMini || miniPainted) return undefined;
        const t = setTimeout(() => { bootLogOnce('miniCap', 'mini player wait capped (600 ms)'); setMiniPainted(true); }, 600);
        return () => clearTimeout(t);
    }, [gatesMet, expectMini, miniPainted]);
    useEffect(() => {
        if (!playerReady || !themeReady || !sessionRestored || warm) return;
        if (expectMini && !miniPainted) return;
        const settle = setTimeout(() => {
            bootLogOnce('fadeStart', 'overlay fade start');
            Animated.timing(overlayOpacity, { toValue: 0, duration: 160, useNativeDriver: true }).start(() => {
                setShowOverlay(false);
                bootLogOnce('overlayGone', 'overlay gone');
            });
        }, 100);
        return () => clearTimeout(settle);
    }, [playerReady, themeReady, sessionRestored, warm, expectMini, miniPainted]);

    return (
        <View style={{ flex: 1 }}>
            {/* One app-wide status bar entry. The Player adds its own (hidden
                for "Hide in Player"); "Hide everywhere" hides this one for
                every screen. Safe-area insets are untouched either way.
                Screens no longer push their own entries, so this one stays
                authoritative. */}
            <StatusBar barStyle="light-content" hidden={statusBar === 'all'} />
            {/* Rendered once, here, for the life of the app session — see
                ScreenBackground.js's big comment for why this moved out of
                every individual screen (each of which still controls
                whether IT shows solid or transparent via ScreenBackground,
                so this shows through exactly where it used to). */}
            <PersistentBackgroundImage />
            <LibraryContext.Provider value={libraryContextValue}>
                <PlaybackProvider engineReady={playerReady} onRestored={handleRestored}>
                    <SyncProvider>
                    <SiriBridge ready={restoreDone} />
                    <NavigationContainer theme={NAV_THEME}>
                        {/* transparent, not base.bg — a stack screen's card
                            is an opaque layer by default, which would sit
                            on top of and completely hide the persistent
                            background Image now rendered once behind the
                            whole navigator (see PersistentBackgroundImage
                            above). Each screen's own ScreenBackground
                            already decides solid-vs-transparent per screen
                            (based on whether a background image is
                            actually active), so the card itself just needs
                            to get out of the way and let that show through;
                            same reasoning for PlaylistsStackScreen's
                            Navigator above. */}
                        <Root.Navigator screenOptions={{ headerShown: false, cardStyle: { backgroundColor: 'transparent' } }}>
                            <Root.Screen name="Main" component={MainLayout} />
                            {/* Plain default push/slide transition — this is a
                                utility screen, not part of the app's designed
                                navigation feel, so it deliberately doesn't get
                                any of the custom transition tuning below. */}
                            <Root.Screen name="DebugLog" component={DebugLogScreen} options={{ gestureEnabled: true, gestureResponseDistance: Dimensions.get('window').width, gestureVelocityImpact: BACK_GESTURE_VELOCITY_IMPACT }} />
                            <Root.Screen name="Stats" component={StatsScreen} options={{ gestureEnabled: true, gestureResponseDistance: Dimensions.get('window').width, gestureVelocityImpact: BACK_GESTURE_VELOCITY_IMPACT }} />
                            <Root.Screen
                                name="Player"
                                component={PlayerScreen}
                                options={({ route }) => (route.params?.openedLandscape ? {
                                    // Opened while the phone was sideways: slide in/out
                                    // along the Player's logical bottom, which is a
                                    // physical side edge (direction from the route
                                    // param, kept up to date as the frame flips).
                                    // The Player adds its own logical-down dismiss
                                    // gesture; the navigator's screen-axis gesture
                                    // is off.
                                    cardStyleInterpolator: playerLandscapeSlide(route.params?.landscapeDeg),
                                    transitionSpec: playerLandscapeSpec,
                                    gestureEnabled: false,
                                    gestureResponseDistance: winH,
                                } : {
                                    ...TransitionPresets.ModalSlideFromBottomIOS,
                                    ...(liteMotion.on ? { cardStyleInterpolator: playerSlideLite } : {}),
                                    gestureEnabled: true,
                                    gestureResponseDistance: winH,
                                    // A quick downward flick closes the Player from a short drag.
                                    gestureVelocityImpact: BACK_GESTURE_VELOCITY_IMPACT,
                                    // Round 47 added a custom `timing`-based
                                    // transitionSpec here to try to make the
                                    // down-arrow's close match the open
                                    // speed — wrong fix, reverted. A `timing`
                                    // animation computes its curve from a
                                    // fresh start every time; it doesn't know
                                    // or care where a gesture-driven dismiss
                                    // was released, so handing off from a
                                    // partial swipe to that timing curve
                                    // produced exactly the reported
                                    // "restarts the animation at the spot you
                                    // stopped swiping" glitch. ModalSlide-
                                    // FromBottomIOS's own default is `spring`
                                    // based (TransitionIOSSpec), which is
                                    // already symmetric between open/close
                                    // AND naturally continues from a gesture's
                                    // current position/velocity instead of
                                    // restarting — removing the override
                                    // fixes the gesture case. Whatever
                                    // actually caused the original "close
                                    // feels faster than open" report is still
                                    // unconfirmed — this was a guess that
                                    // turned out wrong, not a diagnosed fix.
                                })}
                            />
                        </Root.Navigator>
                    </NavigationContainer>
                    <SyncSessionBar />
                    </SyncProvider>
                </PlaybackProvider>
            </LibraryContext.Provider>
            {showOverlay && (
                // Per request: just the base color, same as what's already
                // showing underneath the instant it's ready — no icon, no
                // separate "designed" moment, just a fast bridge over the
                // real black frame before anything mounts. Fades out over
                // ~0.25s (see the effect above) instead of sitting on
                // screen first.
                <Animated.View
                    pointerEvents="none"
                    style={{
                        position: 'absolute', top: 0, left: 0, right: 0, bottom: 0,
                        backgroundColor: base.bg,
                        opacity: overlayOpacity,
                    }}
                />
            )}
            <BusyOverlay info={warm || busy} onSkip={warm?.skippable ? () => { skipWarmRef.current = true; } : null} />
        </View>
    );
}

export default function App() {
    return (
        <GestureHandlerRootView style={{ flex: 1 }}>
            <ErrorBoundary>
                <ThemeProvider>
                    <PreferencesProvider>
                        <SafeAreaProvider>
                            <AppInner />
                        </SafeAreaProvider>
                    </PreferencesProvider>
                </ThemeProvider>
            </ErrorBoundary>
        </GestureHandlerRootView>
    );
}