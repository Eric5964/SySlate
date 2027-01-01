import React, { useState, useEffect, useRef, useMemo, useContext, startTransition } from 'react';
import {
    View, Text, StyleSheet, ScrollView, Switch,
    TextInput,
    Share, Alert, KeyboardAvoidingView, Platform, Dimensions, Animated, Keyboard, TouchableWithoutFeedback,
} from 'react-native';
import * as FileSystem from 'expo-file-system';
import { useScrollToTop } from '@react-navigation/native';
import { useNavigation } from '@react-navigation/native';
import BottomSheet, { useSheetGuard } from '../components/BottomSheet';
import AudioEngine from '../native/AudioEngine';
import { useLibrary } from '../context/LibraryContext';
import { usePlayback } from '../context/PlaybackContext';
import { replaceImportedDuplicates } from '../utils/replaceImported';
import { clearLyricsCache } from '../utils/lyrics';
import { useTheme, THEMES, BASE_COLORS } from '../context/ThemeContext';
import { usePreferences } from '../context/PreferencesContext';
import { squircle } from '../utils/squircle';
import { useCorners } from '../utils/corners';
import { MODE_PARTS, modeId } from '../utils/shuffle';
import PureSlider from '../components/PureSlider';
import SyncSection from '../components/SyncSection';
import EQGraph from '../components/EQGraph';
import ScreenBackground from '../components/ScreenBackground';
import TopBarBack from '../components/TopBarFade';
import { noteScroll } from '../utils/scrollGuard';
import { TOP_PAD, TOP_FADE, OVERLAY_HEADER, useMeasuredHeight, useTopPad } from '../utils/layout';
import { BUILT_IN_PRESETS, BAND_COUNT, mergePresetsForDisplay, clampEQBand } from '../utils/eq';
import { applyEQPreset } from '../context/PlaybackContext';
import EQAdvancedRows, { AdvancedEQSheet } from '../components/CustomEQ';
import { PRE_MIN, PRE_MAX, clampPre } from '../utils/customEQ';
import { APP_ICONS } from '../utils/appIcons';

// 'none' turns off multi-artist splitting entirely (see getArtistSeparator
// in storage.js for the default-';' reasoning).
const ARTIST_SEPARATORS = [
    { id: ';', label: ';' },
    { id: ',', label: ',' },
    { id: '/', label: '/' },
    // Two literal backslashes, not one — that's what Mp3tag and MusicBee
    // actually write for multi-artist tags ("Artist A\\Artist B"), a
    // single '\' isn't a real-world convention either of those uses.
    // The label now shows both, to match what is actually split on (artists.js
    // still also accepts a single one, so nothing that split before stops splitting).
    { id: '\\\\', label: '\\\\' },
    { id: '&', label: '&' },
    { id: 'none', label: 'None' },
];

// Real record speeds for the DJ disc ('33' is 33 1/3 rpm). Off is the first
// choice in the same row now; it stops the idle turn but keeps the scratch
// maths on the 33 1/3 reference.
const DISC_RPM_OPTIONS = [
    { id: '0', label: 'Off' },
    { id: '33', label: '33\u2153 RPM' },
    { id: '45', label: '45 RPM' },
    { id: '78', label: '78 RPM' },
];
// See getPrevButtonMode in storage.js — 'previous_track' is the simple,
// always-the-same behavior; 'restart_or_previous' is the conventional
// streaming-app behavior (restart if you're into the song, go back if
// you're near the start of it), with its own threshold slider shown below
// only when it's selected.
const PREV_BUTTON_MODES = [
    { id: 'previous_track', label: 'Always Previous Track' },
    { id: 'restart_or_previous', label: 'Restart, Then Previous' },
];
import {
    getEndOfTrackRamp, setEndOfTrackRamp,
    getSkipRamp, setSkipRamp,
    getShowPremadeInSettings, setShowPremadeInSettings,
    getAudioRamp, setAudioRamp,
    getRampOnPause, setRampOnPause,
    getCustomPresets, setCustomPresets,
    getHiddenPresets, setHiddenPresets, getPresetOrder, setPresetOrder,
    getEQOverrides, setEQOverrides,
    getBuiltinPreAmps, setBuiltinPreAmps,
    getShuffleMode,
    getKeepPriorityOnPlaylistSwitch, setKeepPriorityOnPlaylistSwitch, getEQLayering, setEQLayering, subscribeEQLayering, resetPlayCounts, getPlayCountUndoInfo, restorePlayCounts,
    getPrevButtonMode, setPrevButtonMode,
    getRestartThresholdUnit, setRestartThresholdUnit, getRestartThresholdPct, setRestartThresholdPct,
    getRestartThresholdSec, setRestartThresholdSec,
    getAlbumFromFolder, setAlbumFromFolder,
    exportAllSettings, importAllSettings,
    exportPicturesFile, importPicturesFile, getHiddenGroups, setHiddenGroups,
    getSettingsMode, setSettingsMode, autoBackupNow, listAutoBackups, restoreAutoBackup, getBackgroundImageUri, getBackgroundImageEnabled,
    persistCoverImage,
    deleteStoredImage,
    resetPlaylistScreen,
    SIRI_DEFAULTS,
} from '../utils/storage';
import { importSongs } from '../utils/importMusic';
import { planMirror, applyMirror } from '../utils/mirrorSync';
import * as ImagePicker from 'expo-image-picker';
import { pickImage } from '../utils/pickImage';
import { TouchableOpacity } from '../components/Touchable';
import { haptic } from '../utils/haptics';

// Numeric frequencies for the basic editor's graph, index-matched to BAND_HZ.
// The stored preset format stays a plain 10-value gain array; this is only the
// shape EQGraph draws.
const BAND_FREQS = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000];

const SCREEN_W = Dimensions.get('window').width;
const SWATCH_GAP = 12;
// Fills the row edge-to-edge (space-between) instead of a smaller centered
// cluster with empty margin on the sides — matches the EQ preset grid's
// full-width feel.
// Capped so a tablet does not get 150 px swatches; the row still spreads edge to edge (space-between).
const SWATCH_SIZE = Math.min(72, Math.floor((SCREEN_W - 32 - SWATCH_GAP * 4) / 5));
const BASE_SWATCH_SIZE = SWATCH_SIZE;

// Most settings live in one shared context, so changing one re-renders every screen and list that
// reads any setting. That made chips and switches show their new state only after all of it (about
// a second or more). These two show the new state at once from their own small state, then apply
// the real change two frames later (after that has been painted) as a low-priority update.
const applyLater = (fn) => {
    requestAnimationFrame(() => requestAnimationFrame(() => { startTransition(() => { try { fn(); } catch (e) { console.error('settings apply:', e); } }); }));
};

function ChipGroup({ items, isOn, onPick, extraStyle, multi, s, theme }) {
    const [ov, setOv] = useState(null);   // what the chips should look like right now, until the real value catches up
    const sig = items.map(it => (isOn(it.id) ? 1 : 0)).join('');
    useEffect(() => {
        // A one-of-many group is fully replaced by the real value. In a group of independent chips only the
        // ones that have caught up are dropped, so a second chip pressed while the first is still being
        // applied keeps its own new look instead of flickering back.
        if (!multi) { setOv(null); return; }
        setOv(prev => {
            if (!prev) return null;
            const rest = {};
            for (const it of items) if (it.id in prev && isOn(it.id) !== prev[it.id]) rest[it.id] = prev[it.id];
            return Object.keys(rest).length ? rest : null;
        });
        // eslint-disable-next-line react-hooks/exhaustive-deps
    }, [sig]);
    useEffect(() => {
        if (!ov) return undefined;
        const id = setTimeout(() => setOv(null), 3000);   // the change was refused or never came: show the truth again
        return () => clearTimeout(id);
    }, [ov]);
    const on = (id) => (ov && id in ov ? ov[id] : isOn(id));
    const press = (id) => {
        if (multi && ov && id in ov) return;   // this one is still being applied
        const next = {};
        if (multi) next[id] = !on(id);
        else for (const it of items) next[it.id] = it.id === id;
        setOv(multi ? { ...(ov || {}), ...next } : next);
        applyLater(() => onPick(id));
    };
    return (
        <View style={[s.sortRow, extraStyle]}>
            {items.map(it => (
                <TouchableOpacity key={String(it.id)} style={[s.sortChip, on(it.id) && { backgroundColor: theme.accent }]} onPress={() => press(it.id)}>
                    <Text style={[s.sortChipText, on(it.id) && { color: theme.onAccent }]}>{it.label}</Text>
                </TouchableOpacity>
            ))}
        </View>
    );
}

function LiveSwitch({ value, onValueChange, ...rest }) {
    const [local, setLocal] = useState(value);
    useEffect(() => { setLocal(value); }, [value]);
    useEffect(() => {
        if (local === value) return undefined;
        const id = setTimeout(() => setLocal(value), 3000);
        return () => clearTimeout(id);
    }, [local, value]);
    return <Switch {...rest} value={local} onValueChange={(v) => { haptic.select(); setLocal(v); applyLater(() => onValueChange && onValueChange(v)); }} />;
}

const CHIP_H = 44;
const HOLD_MS = 300;
// The EQ preset chips: two columns, hold one and drag it to a new spot (like the playlists).
// Every chip sits at an absolute slot, so the others slide out of the way smoothly.
function EQChipGrid({ presets, onReorder, scrollRef, base, renderChip }) {
    const corner = useCorners();
    const [width, setWidth] = useState(0);
    const [dragId, setDragId] = useState(null);
    const [dragOrder, setDragOrder] = useState([]);
    const rootRef = useRef(null);
    const vals = useRef({});
    const d = useRef({ timer: null, startX: 0, startY: 0, originX: 0, originY: 0, id: null, slot0: null, ignoreUntil: 0 });
    // Off the screen the order is simply the presets' own order; only while one is held does the grid keep its own.
    const orderIds = dragId ? dragOrder : presets.map(p => p.id);
    const orderRef = useRef(orderIds);
    orderRef.current = orderIds;
    const prevKey = useRef('');
    const colW = width / 2;
    const slotOf = (i) => ({ x: (i % 2) * colW, y: Math.floor(i / 2) * CHIP_H });
    const rows = Math.ceil(orderIds.length / 2);

    // A new chip starts at its own slot (made during render so it shows at once).
    if (width) {
        orderIds.forEach((id, i) => { if (!vals.current[id]) vals.current[id] = new Animated.ValueXY(slotOf(i)); });
    }
    // Chips slide to their slots after a move. When chips appear or disappear (the Show premade switch) every
    // chip jumps straight to its slot instead, so none of them can overlap on the way.
    const idKey = orderIds.slice().sort().join('|');
    useEffect(() => {
        if (!width) return;
        const sameSet = prevKey.current === idKey;
        prevKey.current = idKey;
        orderIds.forEach((id, i) => {
            const v = vals.current[id];
            if (!v || id === dragId) return;
            if (sameSet) Animated.timing(v, { toValue: slotOf(i), duration: 170, useNativeDriver: true }).start();
            else { v.stopAnimation(); v.setValue(slotOf(i)); }
        });
    }, [orderIds.join('|'), idKey, width, dragId]);   // eslint-disable-line react-hooks/exhaustive-deps

    const setScroll = (on) => { try { scrollRef?.current?.setNativeProps({ scrollEnabled: on }); } catch { } };
    useEffect(() => () => { clearTimeout(d.current.timer); setScroll(true); }, []);   // eslint-disable-line react-hooks/exhaustive-deps

    const clearTimer = () => { clearTimeout(d.current.timer); d.current.timer = null; };
    const onStart = (e) => {
        const ne = e.nativeEvent;
        if (d.current.id || (ne.touches && ne.touches.length > 1)) return;
        d.current.startX = ne.pageX; d.current.startY = ne.pageY;
        rootRef.current?.measureInWindow((x, y) => { d.current.originX = x; d.current.originY = y; });
        clearTimer();
        d.current.timer = setTimeout(() => {
            d.current.timer = null;
            const col = Math.floor((d.current.startX - d.current.originX) / (colW || 1));
            const row = Math.floor((d.current.startY - d.current.originY) / CHIP_H);
            const idx = row * 2 + col;
            if (col < 0 || col > 1 || row < 0 || idx < 0 || idx >= orderRef.current.length) return;
            const id = orderRef.current[idx];
            haptic.hold();
            d.current.id = id;
            d.current.slot0 = slotOf(idx);
            vals.current[id]?.stopAnimation();
            setScroll(false);
            setDragOrder(orderRef.current.slice());
            setDragId(id);
        }, HOLD_MS);
    };
    const onMove = (e) => {
        const ne = e.nativeEvent;
        if (!d.current.id) {
            // Moved before the hold finished: it is a scroll, not a drag.
            if (d.current.timer && Math.hypot(ne.pageX - d.current.startX, ne.pageY - d.current.startY) > 8) clearTimer();
            return;
        }
        const v = vals.current[d.current.id];
        if (!v) return;
        const maxX = colW, maxY = (rows - 1) * CHIP_H;
        const x = Math.max(0, Math.min(maxX, d.current.slot0.x + ne.pageX - d.current.startX));
        const y = Math.max(0, Math.min(maxY, d.current.slot0.y + ne.pageY - d.current.startY));
        v.setValue({ x, y });
        const col = Math.max(0, Math.min(1, Math.floor((x + colW / 2) / colW)));
        const row = Math.max(0, Math.min(rows - 1, Math.floor((y + CHIP_H / 2) / CHIP_H)));
        const target = Math.min(orderRef.current.length - 1, row * 2 + col);
        const from = orderRef.current.indexOf(d.current.id);
        if (target !== from && target >= 0) {
            const next = orderRef.current.slice();
            next.splice(from, 1);
            next.splice(target, 0, d.current.id);
            setDragOrder(next);
        }
    };
    const onEnd = () => {
        clearTimer();
        if (!d.current.id) return;
        d.current.id = null;
        d.current.ignoreUntil = Date.now() + 400;   // the release must not also count as a tap on the chip
        setScroll(true);
        setDragId(null);
        haptic.tap();
        onReorder(orderRef.current);
    };
    const guard = (fn) => () => { if (Date.now() > d.current.ignoreUntil) fn(); };

    return (
        <View ref={rootRef} collapsable={false} style={{ marginHorizontal: 8, marginVertical: 8, height: rows * CHIP_H }}
            onLayout={(e) => setWidth(e.nativeEvent.layout.width)}
            onTouchStart={onStart} onTouchMove={onMove} onTouchEnd={onEnd} onTouchCancel={onEnd}>
            {width > 0 && presets.map(p => {
                const v = vals.current[p.id];
                if (!v) return null;
                const lifted = p.id === dragId;
                return (
                    <Animated.View key={p.id} style={[
                        { position: 'absolute', left: 0, top: 0, width: colW, height: CHIP_H, transform: [...v.getTranslateTransform(), { scale: lifted ? 1.04 : 1 }] },
                        lifted && { zIndex: 10, backgroundColor: base.border, borderRadius: corner('chip', 10), opacity: 0.95 },
                    ]}>
                        {renderChip(p, guard)}
                    </Animated.View>
                );
            })}
        </View>
    );
}

export default function SettingsScreen() {
    const navigation = useNavigation();
    const { changeShuffleMode, eqPresetId, changeEQPreset, holdPlaybackForReplace, releasePlaybackHold, replaceSongsInPlayback, dropSongsFromPlayback } = usePlayback();
    const { reload, scanPath, scanError, withBusy } = useLibrary();
    const { themeId, setTheme, theme, baseId, setBase, base, isLight, toggleLightMode } = useTheme();
    const corner = useCorners();
    const s = useMemo(() => makeStyles(base, corner), [base, corner]);
    const scrollRef = useRef(null);    useScrollToTop(scrollRef);

    const [eotRamp, setEotRampState] = useState(3.0);
    const [skipRamp, setSkipRampState] = useState(0.5);
    const [ramp, setRamp] = useState(2);
    const [rampPause, setRampPause] = useState(false);
    const [customPresets, setCP] = useState([]);
    const [hiddenPresets, setHP] = useState([]);
    const [eqOverrides, setEO] = useState({});
    const [presetOrder, setPresetOrderState] = useState([]);
    // Real UX confusion found here (direct feedback: "eq presets are a bit
    // confusing... it should be 'manage presets' so you can enable/disable
    // the presets, not touching your personal shit"): this single grid
    // did enable/disable AND rename/edit-bands AND delete all at once, and
    // unchecking a preset made it vanish from THIS view immediately unless
    // you separately toggled "Manage Disabled" back on — a jarring
    // disappear-on-tap that's exactly what "without them disappearing"
    // was asking to stop. This main grid always shows every preset
    // (built-in + custom, nothing hidden from it) and still handles
    // edit/delete for your own custom ones; each chip's own checkbox is
    // still the fine-grained per-preset hide/show. The separate "Manage
    // Presets" sheet that used to sit below this — a plain duplicate of
    // that same per-chip checkbox, just as a list instead of a grid — is
    // gone now, replaced by the "Show Premade Presets" switch next to
    // "+ Add Custom Preset": a bulk on/off for every built-in at once
    // (Flat excluded, always shown), which the per-chip checkbox alone
    // couldn't do without tapping through all of them one at a time.

    const [showNewEQ, setShowNewEQ] = useState(false);
    // null editingId = creating a brand new custom preset. Non-null +
    // editingIsBuiltIn = editing/overwriting a built-in (via eqOverrides).
    // Non-null + !editingIsBuiltIn = editing an existing custom preset in place.
    const [editingId, setEditingId] = useState(null);
    const [editingIsBuiltIn, setEditingIsBuiltIn] = useState(false);
    const [newName, setNewName] = useState('');
    const [newBands, setNewBands] = useState(new Array(BAND_COUNT).fill(0));
    const newBandsRef = useRef(newBands);
    newBandsRef.current = newBands;
    // The graph is another way into the same 10-value gain array: fixed BAND_FREQS,
    // peak/one-octave bands, dots move vertically only. Saving still writes the array.
    const basicGraphBands = useMemo(
        () => BAND_FREQS.map((f, i) => ({ f, g: newBands[i] ?? 0, q: 1.41, t: 'peak' })),
        [newBands]
    );
    // This EQ's own pre-amp in the editor below, and the premade presets' saved pre-amps.
    const [newPre, setNewPre] = useState(0);
    const [builtinPre, setBuiltinPre] = useState({});
    // Always the full set now, regardless of hidden state — see the
    // comment above for why (this grid is the editor, not the picker;
    // EQModal.js's picker is what actually respects hiddenPresets).
    // The four EQ buttons: same height, rounded corners like the song cards (not a pill).
    const eqPill = { flex: 1, height: 50, borderRadius: corner('button', 14), borderWidth: 1.5, alignItems: 'center', justifyContent: 'center', paddingHorizontal: 10, marginHorizontal: 7, marginVertical: 7 };
    const displayPresets = useMemo(() => mergePresetsForDisplay(customPresets, eqOverrides, presetOrder), [customPresets, eqOverrides, presetOrder]);
    const [showImport, setShowImport] = useState(false);
    // Covers & Background import: a file, or pasted text. The pasted text can be several MB, so it is kept in a ref and the
    // text box is not controlled (a controlled box would hand the whole text back to the native field on every key).
    const [showPicImport, setShowPicImport] = useState(false);
    const [picHasText, setPicHasText] = useState(false);
    const picTextRef = useRef('');
    const [importText, setImportText] = useState('');
    const eqSheet = useSheetGuard();       // swipe-to-close from the empty parts of the sheets
    const importSheet = useSheetGuard();
    const [importFile, setImportFile] = useState(null);   // { name, text } of a settings file picked from Files
    const pickSettingsFile = async () => {
        try {
            let DocumentPicker;
            try { DocumentPicker = require('expo-document-picker'); } catch { }
            if (!DocumentPicker?.getDocumentAsync) { Alert.alert('Not available', 'File picking is not part of this build.'); return; }
            const res = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
            if (res.canceled || !res.assets?.[0]?.uri) return;
            const a = res.assets[0];
            const text = await FileSystem.readAsStringAsync(a.uri);
            FileSystem.deleteAsync(a.uri, { idempotent: true }).catch(() => { });
            if (!text.trim().startsWith('{') && !text.trim().startsWith('[')) { Alert.alert('Not a settings file', 'That file does not look like an exported SySlate settings file.'); return; }
            setImportFile({ name: a.name || 'settings file', text });
        } catch (e) { Alert.alert('Could not read the file', String(e?.message ?? e)); }
    };
    const { showPlayCount, setShowPlayCount, showSongCovers, setShowSongCovers, artistSeparator, setArtistSeparator, lyricsOn, setLyricsOn, djDisc, setDjDisc, autoShow, setAutoShow, playerRotation, setPlayerRotation, vizMode, setVizMode, playerVizCover, setPlayerVizCover, playerVizBehind, setPlayerVizBehind, djDiscTouch, setDjDiscTouch, setMiniPlayerShadow, useVolumeTags, setUseVolumeTags, shadowsRaw, djDiscRpm, setDjDiscRpm, djDiscType, setDjDiscType, djDiscAssist, setDjDiscAssist, playerOutline, setPlayerOutline, detailOutline, setDetailOutline, setSongPillShadow, playerBtns, setPlayerBtnShown, pipContent, setPipContent, lyricsResyncSec, setLyricsResyncSec, lyricsOffsetSec, setLyricsOffsetSec, lyricsGapSec, setLyricsGapSec, lyricsSize, setLyricsSize, lyricsArrows, setLyricsArrows, lyricsOverCover, setLyricsOverCover, coverUnderEffect, setCoverUnderEffect, keepScreenAwake, setKeepScreenAwake, hapticsEnabled, setHapticsEnabled, siri, setSiri, statusBar, setStatusBar, corners, setCorners, showPlayerCover, setShowPlayerCover, setCoverShadow, backgroundImageEnabled, setBackgroundImageEnabled, backgroundImageUri, setBackgroundImageUri, crossfadeEnabled, setCrossfadeEnabled, crossfadeDuration, setCrossfadeDuration, crossfadeDurationEndOfTrack, setCrossfadeDurationEndOfTrack, withinTrackNorm, setWithinTrackNorm, betweenTrackNorm, setBetweenTrackNorm, silenceTrim, setSilenceTrim, preAmp, spatialWidth, setSpatialWidth, spatialBalance, setSpatialBalance, monoAudio, setMonoAudio, showPlaylistTrackCount, setShowPlaylistTrackCount, showPlaylistTitles, setShowPlaylistTitles, lyricsScrollLocked, setLyricsScrollLocked, artistDisplayJoin, setArtistDisplayJoin, topBarColor, setTopBarColor, bottomBarColor, setBottomBarColor, setPlaylistCoverShadow, playlistCards, setPlaylistCards, playlistArrow, setPlaylistArrow, ui, setUiShown } = usePreferences();
    const topPad = useTopPad();
    const [hdrH, onHdrLayout] = useMeasuredHeight(topPad + 48 + TOP_FADE);

    const [loaded, setLoaded] = useState(false);
    // Separate from `shuffleMode` (from usePlayback) on purpose — that one
    // reflects LIVE playback state and is legitimately 'off' whenever
    // nothing's actively shuffling, which doesn't match any of the 3 radio
    // options below and left the whole section showing nothing selected.
    // This tracks the persisted TYPE preference instead, which stays one of
    // the 3 real types regardless of whether shuffle happens to be on right
    // now — shuffle_mode in storage is only ever written as one of those,
    // never 'off' (only the live state uses 'off').
    const [shuffleTypePref, setShuffleTypePref] = useState('full_cycle');
    const [keepPriority, setKeepPriority] = useState(true);
    const [pcUndo, setPcUndo] = useState(null);
    useEffect(() => { getPlayCountUndoInfo().then(setPcUndo); }, []);
    const askResetPlayCounts = () => Alert.alert(
        'Reset all play counts?',
        'Every song goes back to 0 plays and Listening Stats start over. Your music and settings are not touched.',
        [
            { text: 'Cancel', style: 'cancel' },
            {
                text: 'Continue', style: 'destructive', onPress: () => Alert.alert(
                    'Are you sure?',
                    'A copy of the counts is kept on this phone, and you can bring them back with Restore Play Counts here. A settings file you exported earlier (Backup & Restore) also still has them and restores them through Import Settings.',
                    [
                        { text: 'Cancel', style: 'cancel' },
                        {
                            text: 'Reset Play Counts', style: 'destructive', onPress: async () => {
                                const n = await resetPlayCounts();
                                setPcUndo(await getPlayCountUndoInfo());
                                Alert.alert(n ? 'Play counts reset' : 'Nothing to reset', n ? 'You can undo this with Restore Play Counts.' : 'There were no play counts.');
                            },
                        },
                    ]
                ),
            },
        ]
    );
    const askRestorePlayCounts = () => Alert.alert(
        'Restore play counts?',
        `Brings back the counts from ${pcUndo?.at ? new Date(pcUndo.at).toLocaleDateString() : 'before the reset'}. Plays since then are kept.`,
        [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Restore', onPress: async () => { const n = await restorePlayCounts(); setPcUndo(await getPlayCountUndoInfo()); Alert.alert(n ? 'Play counts restored' : 'Nothing to restore', n ? 'Your counts are back.' : 'The counts are already there.'); } },
        ]
    );
    const [eqLayerOn, setEqLayerOn] = useState(false);
    useEffect(() => { getEQLayering().then(setEqLayerOn); return subscribeEQLayering(setEqLayerOn); }, []);
    const [albumFromFolder, setAlbumFromFolderState] = useState(false);
    // Simple or Advanced view (kept saved) and the search box.
    const [mode, setModeState] = useState('simple');
    useEffect(() => { getSettingsMode().then(setModeState); }, []);
    const [query, setQuery] = useState('');
    const q = query.trim().toLowerCase();
    // Main groups the user has hidden (kept saved).
    // When something closes, the page would get shorter than where it is scrolled to and iOS would pull it up. The
    // content is held at least as tall as what is on screen, so it stays put; the spare room goes as you scroll up.
    const [floorH, setFloorH] = useState(0);
    const pageY = useRef(0);
    const pageH = useRef(0);
    const contentH = useRef(0);   // real height of the settings content (without the held floor)
    const lastFloorLogRef = useRef('');
    // automaticallyAdjustKeyboardInsets adds the keyboard overlap as native contentInset; the held-height floor is content
    // height, so it must leave that overlap out or holding a setting while typing would add a keyboard-sized blank tail.
    const keyboardInsetRef = useRef(0);
    const keyboardSeqRef = useRef(0);
    const bottomInView = () => (pageY.current > 0 ? Math.max(0, pageY.current + pageH.current - keyboardInsetRef.current) : 0);
    const holdPlace = () => setFloorH(bottomInView());
    const held = (fn) => (v) => { holdPlace(); fn(v); };   // for switches that are not built by the shared row
    const relaxFloor = () => setFloorH(f => (f ? Math.min(f, bottomInView()) : 0));
    const logHugeFloor = (f, content = contentH.current) => {
        if (!(f > 0) || !(content > 0) || !(pageH.current > 0) || f <= content + pageH.current) return;
        const tag = `${Math.round(f)}:${Math.round(content)}:${Math.round(pageH.current)}`;
        if (lastFloorLogRef.current === tag) return;
        lastFloorLogRef.current = tag;
        console.log(`[SETTINGS] floorH ${Math.round(f)} is ${Math.round(f - content)}pt over real content ${Math.round(content)} (page ${Math.round(pageH.current)}pt), more than one screen`);
    };
    const changeMode = (m) => { setFloorH(0); setModeState(m); setSettingsMode(m); };
    useEffect(() => {
        const unsub = navigation.addListener('blur', () => {
            // Leaving the tab: no held height or keyboard bookkeeping carries over to the next visit.
            setFloorH(0);
            keyboardInsetRef.current = 0;
            keyboardSeqRef.current++;
        });
        return unsub;
    }, [navigation]);
    useEffect(() => { logHugeFloor(floorH); }, [floorH]);
    useEffect(() => {
        if (Platform.OS !== 'ios') return undefined;
        let alive = true;
        const measureInset = (e) => {
            const screenY = e?.endCoordinates?.screenY;
            if (typeof screenY !== 'number') return;
            const seq = ++keyboardSeqRef.current;
            const apply = (bottom) => {
                if (!alive || seq !== keyboardSeqRef.current) return;
                keyboardInsetRef.current = Math.max(0, bottom - screenY);
            };
            const node = scrollRef.current;
            if (node && typeof node.measureInWindow === 'function') {
                node.measureInWindow((x, y, w, h) => apply(y + h));
            } else {
                apply(pageH.current);
            }
        };
        const hide = () => {
            keyboardSeqRef.current++;
            keyboardInsetRef.current = 0;
            // Held room grows back to the full page here: without it, a setting changed while typing
            // makes the page jump down when the keyboard closes.
            setFloorH(f => (f ? Math.max(f, pageY.current > 0 ? pageY.current + pageH.current : 0) : 0));
        };
        const subs = [
            Keyboard.addListener('keyboardWillChangeFrame', measureInset),
            Keyboard.addListener('keyboardWillShow', measureInset),
            Keyboard.addListener('keyboardWillHide', hide),
        ];
        return () => { alive = false; subs.forEach(sub => sub.remove()); };
    }, []);
    const [hiddenGroups, setHiddenGroupsState] = useState([]);
    useEffect(() => { getHiddenGroups().then(setHiddenGroupsState); }, []);
    useEffect(() => { setFloorH(0); }, [q]);
    const isHidden = (k) => !q && mode === 'advanced' && hiddenGroups.includes(k);
    const toggleGroupHidden = (k) => {
        holdPlace();
        const next = hiddenGroups.includes(k) ? hiddenGroups.filter(x => x !== k) : [...hiddenGroups, k];
        setHiddenGroupsState(next); setHiddenGroups(next);
    };
    const [prevButtonMode, setPrevButtonModeState] = useState('previous_track');
    const [restartThreshold, setRestartThresholdState] = useState(3);
    const [restartUnit, setRestartUnitState] = useState('sec');
    const [restartPct, setRestartPctState] = useState(5);
    // Local mirrors for live drag feedback — lyricsResyncSec/lyricsOffsetSec
    // themselves live in PreferencesContext (PlayerScreen needs them too),
    // but PureSlider needs onValueChange to update something on every drag
    // tick, not just onSlidingComplete on release. Using the context setter
    // directly for onValueChange would work visually but fire an
    // AsyncStorage write on every pixel of drag movement instead of once on
    // release — mirroring locally and only persisting via onSlidingComplete
    // avoids that. Resynced from context whenever it changes, so this still
    // picks up the real value once PreferencesContext's own async load
    // resolves, not just whatever it was at this component's mount.
    const [lyricsResyncLocal, setLyricsResyncLocal] = useState(lyricsResyncSec);
    useEffect(() => { setLyricsResyncLocal(lyricsResyncSec); }, [lyricsResyncSec]);
    const [lyricsOffsetLocal, setLyricsOffsetLocal] = useState(lyricsOffsetSec);
    useEffect(() => { setLyricsOffsetLocal(lyricsOffsetSec); }, [lyricsOffsetSec]);
    const [lyricsGapLocal, setLyricsGapLocal] = useState(lyricsGapSec);
    useEffect(() => { setLyricsGapLocal(lyricsGapSec); }, [lyricsGapSec]);
    const [lyricsSizeLocal, setLyricsSizeLocal] = useState(lyricsSize);
    useEffect(() => { setLyricsSizeLocal(lyricsSize); }, [lyricsSize]);
    // Crossfade Duration was the one slider in this screen calling the real
    // (persisting + native-bridge) setter directly from onValueChange,
    // instead of mirroring locally like every other slider here and only
    // committing on release — meaning every tick of the drag wrote to
    // AsyncStorage and crossed the native bridge, not just the one value on
    // release. Same local-mirror pattern as lyricsResyncLocal/lyricsOffsetLocal above.
    const [crossfadeDurationLocal, setCrossfadeDurationLocal] = useState(crossfadeDuration);
    // Same idea for the Spatial sliders: the value shown follows the slider live, and is only saved when it is let go.
    const [widthLocal, setWidthLocal] = useState(spatialWidth);
    const [balanceLocal, setBalanceLocal] = useState(spatialBalance);
    useEffect(() => { setWidthLocal(spatialWidth); }, [spatialWidth]);
    useEffect(() => { setBalanceLocal(spatialBalance); }, [spatialBalance]);
    useEffect(() => { setCrossfadeDurationLocal(crossfadeDuration); }, [crossfadeDuration]);
    // Same local-mirror pattern, now for the split-out End of Track
    // crossfade duration (was one shared "Crossfade Duration" slider —
    // split to match the Audio Ramp section's On Skip / End of Track
    // granularity just below it).
    const [showPremadeInSettings, setShowPremadeInSettingsState] = useState(true);
    const [crossfadeDurationEotLocal, setCrossfadeDurationEotLocal] = useState(crossfadeDurationEndOfTrack);
    useEffect(() => { setCrossfadeDurationEotLocal(crossfadeDurationEndOfTrack); }, [crossfadeDurationEndOfTrack]);

    useEffect(() => {
        (async () => {
            setEotRampState(await getEndOfTrackRamp());
            setSkipRampState(await getSkipRamp());
            setShowPremadeInSettingsState(await getShowPremadeInSettings());
            setRamp(await getAudioRamp());
            setRampPause(await getRampOnPause());
            setCP(await getCustomPresets());
            setBuiltinPre(await getBuiltinPreAmps());
            setHP(await getHiddenPresets());
            setEO(await getEQOverrides());
            setPresetOrderState(await getPresetOrder());
            setShuffleTypePref(await getShuffleMode());
            setKeepPriority(await getKeepPriorityOnPlaylistSwitch());
            setAlbumFromFolderState(await getAlbumFromFolder());
            setPrevButtonModeState(await getPrevButtonMode());
            setRestartUnitState(await getRestartThresholdUnit());
            setRestartPctState(await getRestartThresholdPct());
            setRestartThresholdState(await getRestartThresholdSec());
            setLoaded(true);
        })();
    }, []);

    const togglePresetVisible = async (id) => {
        const wasHidden = hiddenPresets.includes(id);
        const next = wasHidden
            ? hiddenPresets.filter(x => x !== id)
            : [...hiddenPresets, id];
        setHP(next); await setHiddenPresets(next);
        // Re-enabling a built-in that had been customized resets it back to
        // its original bundled bands — "if disabled and reenabled, they are
        // reset to their original settings." Disabling doesn't touch the
        // override (nothing to reset yet, and toggling off and back on
        // without ever actually re-enabling shouldn't lose anything).
        if (wasHidden && eqOverrides[id]) {
            const nextOverrides = { ...eqOverrides };
            delete nextOverrides[id];
            setEO(nextOverrides); await setEQOverrides(nextOverrides);
            if (eqPresetId === id) applyEQPreset(id);
        }
    };

    // Replaces the old "Manage Presets" sheet, which was a plain duplicate
    // of the checkbox already on every preset chip in the grid below. This
    // is a Settings-screen-only declutter switch (per direct correction:
    // "I wanted 'show premade presets' to be showing them in the settings,
    // not just enabling them") — it hides built-in preset chips from THIS
    // grid entirely, separate from hiddenPresets (which still independently
    // governs the EQModal picker via each chip's own checkbox, unaffected
    // by this switch). Flat is deliberately excluded from builtInIds so it
    // can never be hidden by this switch — it's the one preset always
    // guaranteed to be there, in the grid or the picker either way.
    const togglePremadeInSettings = (v) => {
        setShowPremadeInSettingsState(v);
        setShowPremadeInSettings(v);
    };
    const visiblePresets = useMemo(
        () => showPremadeInSettings ? displayPresets : displayPresets.filter(p => p.isBuiltIn ? p.id === 'flat' : true),
        [displayPresets, showPremadeInSettings]
    );

    // A new arrangement of the chips on screen. Presets that are not on screen (premade ones hidden by
    // the switch) keep their own places in the saved order.
    const reorderPresets = (visibleIds) => {
        const all = displayPresets.map(p => p.id);
        const shown = new Set(visibleIds);
        let k = 0;
        const next = all.map(id => shown.has(id) ? visibleIds[k++] : id);
        setPresetOrderState(next);
        setPresetOrder(next);
    };

    // Built-ins can only be hidden (above), never actually removed from the
    // list — they're baked into BUILT_IN_PRESETS. This is for custom
    // (user-created) presets only.
    const deleteCustomPreset = async (id) => {
        const next = customPresets.filter(p => p.id !== id);
        setCP(next); await setCustomPresets(next);
        // Deleting the preset that is currently selected must not leave the
        // app pointing at an id that no longer exists: fall back to Flat and
        // re-apply so the audio follows the selection instead of keeping the
        // deleted preset's bands.
        if (eqPresetId === id) await changeEQPreset('flat');
    };

    const confirmDeleteCustomPreset = (preset) => {
        Alert.alert(
            'Delete EQ Preset',
            `Delete "${preset.name}"? This can't be undone.`,
            [
                { text: 'Cancel', style: 'cancel' },
                { text: 'Delete', style: 'destructive', onPress: () => deleteCustomPreset(preset.id) },
            ]
        );
    };

    // The editor's contents (title, name, sliders) used to be wiped the
    // instant Close was pressed, so during the ~200ms slide-down the sheet
    // visibly turned into a blank "New EQ Preset" with flat sliders. Now the
    // sheet hides first and the contents are only cleared once it has fully
    // left the screen. A timer ref lets a quick reopen cancel the pending
    // clear so it can never wipe a sheet that just opened.
    const eqClearTimerRef = useRef(null);
    const closeEQSheet = () => {
        setShowNewEQ(false);
        if (editingId && eqPresetId === editingId) applyEQPreset(eqPresetId);   // drops any pre-amp preview
        if (eqClearTimerRef.current) clearTimeout(eqClearTimerRef.current);
        eqClearTimerRef.current = setTimeout(() => {
            eqClearTimerRef.current = null;
            setEditingId(null);
            setEditingIsBuiltIn(false);
            setNewName('');
            setNewBands(new Array(BAND_COUNT).fill(0));
        }, 380);
    };
    useEffect(() => () => { if (eqClearTimerRef.current) clearTimeout(eqClearTimerRef.current); }, []);

    const openNewPresetSheet = () => {
        if (eqClearTimerRef.current) { clearTimeout(eqClearTimerRef.current); eqClearTimerRef.current = null; }
        setEditingId(null);
        setEditingIsBuiltIn(false);
        setNewName('');
        setNewBands(new Array(BAND_COUNT).fill(0));
        setNewPre(0);
        setShowNewEQ(true);
    };

    // Tapping any preset row (built-in or custom) opens the same
    // band-by-band editor, pre-filled with that preset's current bands
    // (its override, if it has one).
    const [advEQ, setAdvEQ] = useState({ open: false, preset: null });
    // Cover and Behind used to be switchable together: it is one or the other now. If both were on, keep the cover.
    useEffect(() => { if (playerVizCover && playerVizBehind) setPlayerVizBehind(false); }, [playerVizCover, playerVizBehind]);
    const openEditPresetSheet = (preset) => {
        if (preset.param) { setAdvEQ({ open: true, preset }); return; }   // an Advanced EQ preset has its own editor
        if (eqClearTimerRef.current) { clearTimeout(eqClearTimerRef.current); eqClearTimerRef.current = null; }
        setEditingId(preset.id);
        setEditingIsBuiltIn(!!preset.isBuiltIn);
        setNewName(preset.name);
        setNewBands([...preset.bands]);
        // Its own value, else (an EQ saved before pre-amps were per EQ) the old global one.
        const own = preset.isBuiltIn ? builtinPre[preset.id] : preset.pre;
        setNewPre(clampPre(Number.isFinite(Number(own)) ? own : preAmp));
        setShowNewEQ(true);
    };

    // Live preview while dragging a dot, but only when the preset being edited is
    // the one actually playing (same rule the pre-amp slider uses). A preset that is
    // not selected is not sent to the engine until it is saved and picked.
    const previewBasicBands = (next) => {
        if (!(editingId && eqPresetId === editingId)) return;
        AudioEngine.setEQBands(next.map(b => clampEQBand(b.g))).catch(() => { });
    };
    const commitBasicGain = (i, g) => {
        const next = [...newBandsRef.current];
        next[i] = g;
        newBandsRef.current = next;
        setNewBands(next);
        if (editingId && eqPresetId === editingId) AudioEngine.setEQBands(next.map(clampEQBand)).catch(() => { });
    };

    // Editing a built-in overwrites it in place via eqOverrides (see
    // eq.js/storage.js) rather than spinning off a separate custom preset —
    // per request. Editing an existing custom preset updates it in place.
    // No existing editingId at all means a genuinely new custom preset,
    // same as before.
    const savePreset = async () => {
        if (editingIsBuiltIn && editingId) {
            // Only a real change to the bands makes it an edited premade preset; the pre-amp is kept on its own.
            const cur = displayPresets.find(p => p.id === editingId);
            if (!cur || cur.bands.some((v, i) => v !== newBands[i])) {
                const nextOverrides = { ...eqOverrides, [editingId]: [...newBands] };
                setEO(nextOverrides); await setEQOverrides(nextOverrides);
            }
            const nextPre = { ...builtinPre, [editingId]: newPre };
            setBuiltinPre(nextPre); await setBuiltinPreAmps(nextPre);
        } else if (editingId) {
            const next = customPresets.map(p => p.id === editingId ? { ...p, name: newName.trim() || p.name, bands: [...newBands], pre: newPre } : p);
            setCP(next); await setCustomPresets(next);
        } else {
            if (!newName.trim()) return;
            const id = 'custom_' + Date.now();
            const next = [...customPresets, { id, name: newName.trim(), bands: [...newBands], pre: newPre }];
            setCP(next); await setCustomPresets(next);
        }
        // If the preset just edited is the one actually playing right now,
        // refresh the live EQ immediately instead of the change only
        // taking effect the next time a preset gets picked.
        if (editingId && eqPresetId === editingId) applyEQPreset(eqPresetId);
        closeEQSheet();
    };

    // "reset EQ to normal" for an overwritten built-in — restores its
    // original BUILT_IN_PRESETS bands. The preset itself stays right where
    // it was in the list (not deleted), just no longer overridden.
    const resetEditingPresetToDefault = async () => {
        if (!editingIsBuiltIn || !editingId) return;
        const builtIn = BUILT_IN_PRESETS.find(p => p.id === editingId);
        if (!builtIn) return;
        const nextOverrides = { ...eqOverrides };
        delete nextOverrides[editingId];
        setEO(nextOverrides); await setEQOverrides(nextOverrides);
        setNewBands([...builtIn.bands]);
        setNewPre(0);
        const nextPre = { ...builtinPre, [editingId]: 0 };
        setBuiltinPre(nextPre); await setBuiltinPreAmps(nextPre);
        if (eqPresetId === editingId) applyEQPreset(eqPresetId);
    };

    // Best-effort detection of which sideload tool is running this build.
    // Copies songs picked in the Files app into the app's own Documents folder (see utils/importMusic.js).
    // After an import: newer copies of songs that were already in the same playlist (same title +
    // artist) replace the older ones. Runs in the background after the "Import finished" message.
    // Runs inside the loading card now (files are deleted and swapped here, so nothing may be tapped).
    // Returns the sentence for the final message, or '' when nothing was replaced.
    const replaceOlderCopies = async (added) => {
        try {
            clearLyricsCache();
            if (!added?.length) return '';
            const res = await replaceImportedDuplicates(added, { hold: holdPlaybackForReplace, release: releasePlaybackHold, swap: replaceSongsInPlayback });
            if (res.replaced > 0) {
                await reload();
                return ` ${res.replaced} older cop${res.replaced === 1 ? 'y' : 'ies'} of songs you already had (same title and artist, same playlist) ${res.replaced === 1 ? 'was' : 'were'} replaced by the new one.`;
            }
        } catch (e) { console.error('replaceOlderCopies:', e); }
        return '';
    };
    const importSongsFlow = () => {
        const run = async (folder) => {
            try {
                // The loading card covers the copy and the list rebuild, so nothing is tapped while the lists are half-built.
                const r = await withBusy('Importing songs', async (begin) => {
                    const got = await importSongs(folder, begin);
                    if (!got) return null;
                    await reload();
                    got.replacedNote = await replaceOlderCopies(got.added);
                    return got;
                });
                if (!r) return;
                Alert.alert('Import finished', `${r.copied} song${r.copied === 1 ? '' : 's'} added${folder ? ` to "${folder}"` : ''}.${r.skipped ? ` ${r.skipped} skipped (already there, or not a song).` : ''}${r.failed ? ` ${r.failed} could not be copied.` : ''}${r.replacedNote || ''}`);
            } catch (e) { Alert.alert('Import failed', String(e?.message ?? e)); }
        };
        Alert.prompt('Import Songs', 'Playlist folder to put them in. Leave empty to add them to All Songs only.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Choose Files', onPress: (name) => run((name || '').trim()) },
        ], 'plain-text', 'Imported');
    };
    // Copies a whole folder of playlists in from anywhere (Files, iCloud, other apps).
    const importFolderFlow = () => {
        const run = async () => {
            try {
                const r = await withBusy('Importing folder', async (begin) => {
                    // The card only appears once the picker is closed, then covers the copy and the rebuild.
                    if (!(await AudioEngine.pickImportFolder())) return null;
                    begin();
                    const got = await AudioEngine.copyPickedFolder();
                    if (!got) return null;
                    await reload();
                    got.replacedNote = await replaceOlderCopies(got.added);
                    return got;
                });
                if (!r) return;
                if (r.inside) { Alert.alert('Already in the app', 'That folder is inside the app\'s own storage, so it is already your library. Choose the folder that holds the music you want to bring in.'); return; }
                const names = (r.playlists || []);
                Alert.alert('Import finished', `${r.copied} song${r.copied === 1 ? '' : 's'} added to ${names.length} playlist${names.length === 1 ? '' : 's'}${names.length ? `: ${names.slice(0, 6).join(', ')}${names.length > 6 ? ', ...' : ''}` : ''}.${r.skipped ? ` ${r.skipped} skipped (already there, or not audio).` : ''}${r.failed ? ` ${r.failed} could not be copied.` : ''}${r.replacedNote || ''}`);
            } catch (e) { Alert.alert('Import failed', String(e?.message ?? e)); }
        };
        Alert.alert(
            'Import Folder',
            'Choose the folder that contains all the playlists you want to add.\n\nInside it, every folder is one playlist and the songs go inside that:\n\nChosen folder / Playlist name / Song.flac\n\nPlaylists with the same name as one you already have are combined, and a song with the same title and artist as one already in that playlist replaces the older copy (the old file is deleted). Lyrics (.lrc) and cover pictures next to the songs come along. Songs are copied into the app, so this takes a while for big libraries.',
            [{ text: 'Cancel', style: 'cancel' }, { text: 'Choose Folder', onPress: run }],
        );
    };
    // Sync Folder: copies the chosen folder in (a song whose file changed is replaced, not added twice), then offers to remove
    // the songs that are in the app but not in that folder. Play counts, covers and order of removed songs/playlists are kept.
    const syncFolderFlow = () => {
        const removeStep = async (plan, got) => {
            try {
                const res = await withBusy('Removing songs', async () => {
                    const r = await applyMirror(plan, { dropFromPlayback: dropSongsFromPlayback });
                    await reload();
                    return r;
                });
                Alert.alert('Sync finished', `${got.copied} song${got.copied === 1 ? '' : 's'} added or updated, ${res.removed} removed.${res.waiting ? ` The song that is playing stays until it is done (${res.waiting}).` : ''}`);
            } catch (e) { Alert.alert('Sync failed', String(e?.message ?? e)); }
        };
        const run = async () => {
            try {
                const got = await withBusy('Syncing folder', async (begin) => {
                    if (!(await AudioEngine.pickImportFolder())) return null;
                    begin();
                    await AudioEngine.setImportMirror(true);
                    const g = await AudioEngine.copyPickedFolder();
                    if (!g) return null;
                    clearLyricsCache();
                    await reload();
                    return g;
                });
                if (!got) return;
                if (got.inside) { Alert.alert('Already in the app', 'That folder is inside the app\'s own storage, so it is already your library. Choose the folder that holds the music you want to bring in.'); return; }
                const head = `${got.copied} song${got.copied === 1 ? '' : 's'} added or updated${got.failed ? `, ${got.failed} could not be copied` : ''}.`;
                // If part of the source folder could not be read, `kept` is incomplete and songs that really are still in the folder
                // would look missing. The copy part is safe to keep, but the removal offer must not run from that scan.
                if (got.incomplete) {
                    Alert.alert('Folder could not be fully read', `${head}\n\nPart of that folder could not be read, so nothing was removed. Make sure the folder is fully available (for iCloud, every file downloaded), then run Sync Folder again.`);
                    return;
                }
                if (!(got.kept?.length)) { Alert.alert('Nothing to sync', 'No songs were found in that folder, so nothing was removed.'); return; }
                const plan = await planMirror(got.kept);
                const n = plan.toRemove.length;
                if (!n) { Alert.alert('Sync finished', `${head} Nothing needed removing.`); return; }
                const most = plan.librarySongs > 0 && n / plan.librarySongs >= 0.5;
                const where = plan.playlistsRemoved.length
                    ? `${plan.playlistsRemoved.length} whole playlist${plan.playlistsRemoved.length === 1 ? '' : 's'}${plan.playlistsTrimmed ? ` and songs from ${plan.playlistsTrimmed} more` : ''}`
                    : `songs from ${plan.playlistsTrimmed} playlist${plan.playlistsTrimmed === 1 ? '' : 's'}`;
                const names = plan.playlistsRemovedNames || [];
                const namesLine = names.length
                    ? `\n\nWhole playlist${names.length === 1 ? '' : 's'}: ${names.slice(0, 4).join(', ')}${names.length > 4 ? ', ...' : ''}.`
                    : '';
                const sample = plan.sampleRemoved || [];
                const sampleLine = sample.length
                    ? `\n\nExamples: ${sample.join(', ')}${n > sample.length ? ', ...' : ''}.`
                    : '';
                Alert.alert(
                    'Remove songs that are not in the folder?',
                    `${head}\n\n${n} song${n === 1 ? ' is' : 's are'} in the app but not in the folder you chose (${where}).${namesLine}${sampleLine}${most ? '\n\nThat is most of your library. Make sure this is the right folder.' : ''}\n\nTheir play counts, covers and playlist order are kept, and come back if the song or folder comes back. The song playing now finishes first.`,
                    [
                        { text: 'Keep them', style: 'cancel' },
                        { text: `Remove ${n}`, style: 'destructive', onPress: () => removeStep(plan, got) },
                    ],
                );
            } catch (e) { Alert.alert('Sync failed', String(e?.message ?? e)); }
        };
        Alert.alert(
            'Sync Folder',
            'Choose the folder that holds your playlists (Folder / Playlist / Song).\n\nEverything in it is copied in. Songs you changed are replaced, and afterwards you can remove the songs that are in the app but no longer in that folder.\n\nThe picker opens where you last chose.',
            [{ text: 'Cancel', style: 'cancel' }, { text: 'Choose Folder', onPress: run }],
        );
    };
    const pathLower = (scanPath ?? '').toLowerCase();
    // Under LiveContainer the app's own Documents folder sits INSIDE LiveContainer's Documents, as
    // .../Documents/Data/Application/<app's folder>/Documents, and the path never says "livecontainer", so it is recognised
    // by that nesting (the folder name — usually a UUID, but not guaranteed — is then shown in the steps below). Any other
    // path is a normal install.
    const lcMatch = (scanPath ?? '').match(/\/Documents\/Data\/Application\/([^/]+)\/Documents(?:\/|$)/i);
    const lcId = lcMatch ? lcMatch[1] : null;
    const isLiveContainer = !!lcMatch || pathLower.includes('livecontainer');
    const showBoth = !scanPath;                       // path not known yet: show both
    const showNormal = showBoth || (!!scanPath && !isLiveContainer);

    const themeEntries = Object.entries(THEMES);
    const swatchRows = [themeEntries.slice(0, 5), themeEntries.slice(5, 10)];
    // 'light' has its own dedicated toggle below rather than sitting in this
    // grid alongside the ten dark bases — one clear way to reach it, not two.
    // Was `id !== 'light'` — that excluded the old single generic light
    // theme from this grid (this picks the DARK base only; light mode is a
    // separate toggle elsewhere). Now that light mode has one pastel
    // variant per hue (light_pink, light_purple, etc.) instead of one
    // generic entry, all ten needed excluding the same way or they'd leak
    // into this grid as 10 extra, redundant-looking swatches.
    const baseEntries = Object.entries(BASE_COLORS).filter(([id]) => !id.startsWith('light_'));

    const renderSwatch = ([id, t]) => (
        <TouchableOpacity key={id} onPress={() => setTheme(id)}
            style={[s.swatch, {
                width: SWATCH_SIZE, height: SWATCH_SIZE, borderRadius: corner('swatch', squircle(SWATCH_SIZE)),
                backgroundColor: t.accent,
            }, themeId === id && s.swatchActive,
            ]}>
            {themeId === id && <Text style={{ color: t.onAccent, fontWeight: '700', fontSize: 13 }}>✓</Text>}
        </TouchableOpacity>
    );

    const renderBaseSwatch = ([id, b]) => {
        // Real bug found here: this always called setBase(id) with the
        // DARK id shown in the grid, no matter what. While in Light Mode,
        // tapping any swatch to change the accent hue set baseId to a
        // dark_X id directly — which makes isLight recompute to false, so
        // the whole app silently dropped back to dark mode on every tap.
        // That's exactly "light mode has no selectable base colors": there
        // was no way to change hue and STAY in light mode. It also meant
        // no swatch ever showed the checkmark while in light mode at all
        // (baseId was always some light_X, which never equals the dark_X
        // id being compared here) — so even before tapping anything, the
        // grid looked like nothing was selected. Fixed by mapping to the
        // matching light_X id (same hue-derivation toggleLightMode itself
        // uses) whenever Light Mode is currently on, both for what tapping
        // actually sets and for which swatch shows as active/previewed.
        const targetId = isLight ? (BASE_COLORS[`light_${id.replace(/^dark_/, '')}`] ? `light_${id.replace(/^dark_/, '')}` : 'light_black') : id;
        const swatchColors = BASE_COLORS[targetId] ?? b;
        return (
            <TouchableOpacity key={id} onPress={() => setBase(targetId)}
                style={[s.swatch, {
                    width: BASE_SWATCH_SIZE, height: BASE_SWATCH_SIZE, borderRadius: corner('swatch', squircle(BASE_SWATCH_SIZE)),
                    backgroundColor: swatchColors.bg, borderWidth: 1, borderColor: swatchColors.border,
                }, baseId === targetId && s.swatchActive]}>
                {baseId === targetId && <Text style={{ color: theme.accent, fontWeight: '700', fontSize: 13 }}>✓</Text>}
            </TouchableOpacity>
        );
    };

    const [appIcon, setAppIconState] = useState('');
    useEffect(() => { AudioEngine.getAppIcon().then(n => setAppIconState(n || '')).catch(() => { }); }, []);
    const pickAppIcon = async (name) => {
        if (name === appIcon) return;
        try { await AudioEngine.setAppIcon(name); setAppIconState(name); }
        catch (e) { Alert.alert('Icon not changed', e?.message || 'This install cannot change its icon.'); }
    };

    const finishPicturesImport = async (uri) => {
        const r = await importPicturesFile(uri);
        // Pull the new background into the running app.
        if (r.background) {
            setBackgroundImageUri(await getBackgroundImageUri());
            setBackgroundImageEnabled(await getBackgroundImageEnabled());
        }
        reload();
        Alert.alert('Done', `${r.covers} playlist cover${r.covers === 1 ? '' : 's'} imported${r.background ? ' and the background' : ''}.`);
    };
    const importPicturesFromFile = async () => {
        try {
            let DocumentPicker;
            try { DocumentPicker = require('expo-document-picker'); } catch { }
            if (!DocumentPicker?.getDocumentAsync) { Alert.alert('Not available', 'File picking is not part of this build.'); return; }
            const res = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
            if (res.canceled || !res.assets?.[0]?.uri) return;
            await finishPicturesImport(res.assets[0].uri);
            setShowPicImport(false);
        } catch (e) { Alert.alert('Import failed', 'That is not a SySlate pictures file.'); }
    };
    const importPicturesFromText = async () => {
        Keyboard.dismiss();
        const text = (picTextRef.current || '').trim();
        if (!text) return;
        const tmp = FileSystem.cacheDirectory + 'SySlate-Pictures-pasted.json';
        try {
            await FileSystem.writeAsStringAsync(tmp, text);
            await finishPicturesImport(tmp);
            picTextRef.current = '';
            setPicHasText(false);
            setShowPicImport(false);
        } catch (e) { Alert.alert('Import failed', 'That is not a SySlate pictures file.'); }
        finally { FileSystem.deleteAsync(tmp, { idempotent: true }).catch(() => { }); }
    };
    const pickBackgroundImage = async () => {
        // Real bug found here: allowsEditing was explicitly off, so picking
        // a background image never showed iOS's own crop/position step at
        // all — whatever photo you picked got used exactly as the library
        // returned it, uncropped, regardless of its aspect ratio vs the
        // screen's. Flipping this on brings back the native crop UI (drag
        // to reposition/zoom before confirming), same one Playlist covers
        // already use elsewhere in this screen.
        const result = await pickImage('Allow Photos access in Settings to set a background image.', {
            mediaTypes: ImagePicker.MediaTypeOptions.Images,
            // iOS's crop step is always a square (it ignores any aspect
            // setting), which is why backgrounds came out square. Off now:
            // the image is drawn to fill the whole screen instead.
            allowsEditing: false,
            quality: 0.8,
        });
        if (result.canceled || !result.assets?.[0]?.uri) return;
        let permanentUri = await persistCoverImage(result.assets[0].uri);
        // A screen-sized copy: a full-resolution photo has to be decoded again
        // each time a screen shows it, which is the black flash on opening
        // screens. This one decodes far faster and looks identical.
        try {
            const small = permanentUri.replace(/\.[^./]+$/, '') + '_screen.jpg';
            if (await AudioEngine.makeThumbnail(permanentUri, small, 1800)) {
                // Keep only the screen-sized copy; the picked original is
                // never read again, so it is deleted right away.
                await deleteStoredImage(permanentUri);
                permanentUri = small;
                // Tiny copy shown instantly while the full one decodes
                // (see ScreenBackground), so opening a screen never shows
                // a black flash.
                await AudioEngine.makeThumbnail(small, small.replace(/_screen\.jpg$/, '_lo.jpg'), 240).catch(() => { });
            }
        } catch { }
        // Replacing the background: the previous picture is deleted.
        if (backgroundImageUri && backgroundImageUri !== permanentUri) deleteStoredImage(backgroundImageUri);
        setBackgroundImageUri(permanentUri);
        setBackgroundImageEnabled(true);
    };

    // One on/off row. `first` rows have no divider above them.
    const toggle = (label, sub, value, onChange, first) => (
        // s.toggleRow already draws the top divider, so `first` has to switch
        // it OFF: the old `!first && {...}` could only ever re-add a border
        // that was already there, so the first row of every group kept a
        // stray line above it.
        <View style={[s.toggleRow, first && { borderTopWidth: 0 }]}>
            <View style={{ flex: 1 }}>
                <Text style={s.toggleLabel}>{label}</Text>
                {!!sub && <Text style={s.toggleSub}>{sub}</Text>}
            </View>
            <LiveSwitch value={value} onValueChange={(v) => { holdPlace(); onChange(v); }}
                trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
        </View>
    );
    const uiOn = (id) => ui[id] !== false;
    const uiPick = (id) => setUiShown(id, ui[id] === false);

    // ---- Reset to default (per section, and everything) -------------------
    // Each one uses the same setters the switches and sliders use, so the
    // audio engine and the other screens follow along immediately.
    const resetters = {
        volume: () => { setWithinTrackNorm(false); setBetweenTrackNorm(false); },
        spatial: () => { setSpatialWidth(100); setSpatialBalance(0); setMonoAudio(false); },
        shuffle: () => { setShuffleTypePref('full_cycle'); changeShuffleMode('full_cycle'); },
        crossfade: () => {
            setCrossfadeEnabled(true);
            setCrossfadeDurationEotLocal(4); setCrossfadeDurationEndOfTrack(4);
            setCrossfadeDurationLocal(2); setCrossfadeDuration(2);
            setEotRampState(3); setEndOfTrackRamp(3);
            setSkipRampState(0.5); setSkipRamp(0.5);
            setRamp(2); setAudioRamp(2);
            setRampPause(false); setRampOnPause(false);
            setSilenceTrim(false);
        },
        queue: () => { setKeepPriority(true); setKeepPriorityOnPlaylistSwitch(true); },
        eqLayering: () => { setEqLayerOn(false); setEQLayering(false); },
        prev: () => { setPrevButtonModeState('previous_track'); setPrevButtonMode('previous_track'); setRestartThresholdState(3); setRestartThresholdSec(3); setRestartUnitState('sec'); setRestartThresholdUnit('sec'); setRestartPctState(5); setRestartThresholdPct(5); },
        lists: () => { setVizMode('off'); setShowSongCovers(true); setShowPlayCount(true); setShowPlaylistTrackCount(true); setShowPlaylistTitles(true); setPlaylistCards(true); setPlaylistArrow(true); setSongPillShadow(false); setMiniPlayerShadow(true); },
        playlistsScreen: () => ['pl_layout', 'pl_reload'].forEach(n => setUiShown(n, true)),
        allSongsScreen: () => ['as_eq', 'as_queue'].forEach(n => setUiShown(n, true)),
        playlistScreen: () => { ['pd_back', 'pd_search', 'pd_eq', 'pd_queue', 'pd_cover', 'pd_play', 'pd_shuffle', 'pd_hours'].forEach(n => setUiShown(n, true)); setDetailOutline(false); },
        playerButtons: () => { ['sleep', 'speed', 'eq', 'queue', 'back', 'label'].forEach(n => setPlayerBtnShown(n, true)); setPlayerBtnShown('pip', false); setPipContent('lyrics'); },
        playerCover: () => {
            setShowPlayerCover(true); setCoverShadow(true); setPlayerOutline(false);
            setPlayerVizCover(false); setPlayerVizBehind(false);
            setAutoShow('cover'); setLyricsOn(true); setDjDisc(false); setDjDiscTouch(true); setDjDiscRpm('33'); setDjDiscType('vinyl'); setDjDiscAssist(true);
            setLyricsResyncLocal(2); setLyricsResyncSec(2);
            setLyricsOffsetLocal(0); setLyricsOffsetSec(0);
            setLyricsSizeLocal(24); setLyricsSize(24);
            setLyricsGapLocal(0); setLyricsGapSec(0); setLyricsArrows(false); setLyricsOverCover(false); setCoverUnderEffect('dim');
            setLyricsScrollLocked(false);
        },
        screen: () => { setTopBarColor(true); setBottomBarColor(true); setKeepScreenAwake(false); setHapticsEnabled(true); setStatusBar('show'); },
        covers: () => { setCorners('default'); setPlaylistCoverShadow(true); },
        artists: () => { setArtistSeparator([';']); setArtistDisplayJoin('comma'); },
        album: () => { setAlbumFromFolderState(false); setAlbumFromFolder(false); },
        siri: () => Object.keys(SIRI_DEFAULTS).forEach(k => setSiri(k, SIRI_DEFAULTS[k])),
    };
    // Reset buttons are per group (Playback, Screens, ...), not per section.
    const groupResetters = {
        eq: () => ['spatial', 'eqLayering'].forEach(k => resetters[k]()),
        playback: () => ['volume', 'shuffle', 'crossfade', 'queue', 'prev'].forEach(k => resetters[k]()),
        screens: () => ['lists', 'playlistsScreen', 'allSongsScreen', 'playlistScreen'].forEach(k => resetters[k]()),
        player: () => ['playerButtons', 'playerCover'].forEach(k => resetters[k]()),
        appearance: () => ['covers', 'screen'].forEach(k => resetters[k]()),
        library: () => ['artists', 'album'].forEach(k => resetters[k]()),
        siri: () => resetters.siri(),
    };
    const GROUP_RESET_NOTE = {
        siri: 'Siri goes back to off.',
        eq: 'Balance, width and the Specialized EQs switch go back to their defaults. EQ presets and the EQs you assigned are not touched.',
        playback: 'Volume leveling, shuffle, crossfade and fades, queue and the Previous button go back to their defaults.',
        screens: 'Every switch and option for the Song Lists, Playlists, All Songs and Playlist screens goes back to its default.',
        player: 'Every switch and option for the Player screen goes back to its default.',
        appearance: 'Shape, style, colored top and bottom bars, keep-screen-awake and haptics go back to their defaults. Accent color, base color and the custom background are not touched.',
        library: 'Artist separators, how artists are shown and Album From Folder Name go back to their defaults. Your music and its location are not touched.',
    };
    const askGroupReset = (key, title) => Alert.alert(
        `Reset ${title}?`,
        `${GROUP_RESET_NOTE[key]} Nothing outside ${title} changes.`,
        [{ text: 'Cancel', style: 'cancel' }, { text: 'Reset', style: 'destructive', onPress: held(() => groupResetters[key]()) }]
    );
    // One button for all of the above. Asks twice, because it is a lot to undo.
    const resetEverything = () => {
        Alert.alert(
            'Reset all settings?',
            'Every setting in EQ, Playback, Screens, Player, Appearance (look only) and Library goes back to its default.',
            [
                { text: 'Cancel', style: 'cancel' },
                {
                    text: 'Continue', style: 'destructive', onPress: () => Alert.alert(
                        'Are you sure?',
                        'Your music, playlists, cover pictures, EQ presets, colors, background and play counts are not touched. This cannot be undone.',
                        [
                            { text: 'Cancel', style: 'cancel' },
                            { text: 'Yes, reset all', style: 'destructive', onPress: held(() => Object.values(resetters).forEach(fn => fn())) },
                        ]
                    ),
                },
            ]
        );
    };

    // ---- Simple settings helpers -------------------------------------------
    // One crossfade length in Simple sets every related Advanced setting:
    // the end-of-song crossfade, the skip crossfade, and the fade when you
    // play or pause. Every one of them has the same 0 to 6 s range here and in
    // Advanced.
    const SIMPLE_XF = [0, 1, 2, 3, 4, 5, 6];
    const simpleXfSelected = !crossfadeEnabled ? 0 : (SIMPLE_XF.includes(Math.round(crossfadeDurationEndOfTrack)) ? Math.round(crossfadeDurationEndOfTrack) : -1);
    const applySimpleCrossfade = (sec) => {
        if (sec === 0) { setCrossfadeEnabled(false); return; }
        setCrossfadeEnabled(true);
        setCrossfadeDuration(sec); setCrossfadeDurationLocal(sec);
        setCrossfadeDurationEndOfTrack(sec);
        setRamp(sec); setAudioRamp(sec);
        setRampPause(true); setRampOnPause(true);
    };
    const chipRow = (items, isOn, onPick, extraStyle, multi) => (
        <ChipGroup items={items} isOn={isOn} onPick={(id) => { holdPlace(); onPick(id); }} extraStyle={extraStyle} multi={multi} s={s} theme={theme} />
    );
    // Looks: shadows and outlines in one pick. This is the ONLY shadow/outline
    // control in Settings — there are no per-item toggles.
    const LOOKS = {
        minimal: { cs: false, pcs: false, sps: false, mps: false, po: false, dout: false },
        soft: { cs: true, pcs: true, sps: true, mps: true, po: false, dout: false },
        bold: { cs: true, pcs: true, sps: true, mps: true, po: true, dout: true },
        sharp: { cs: false, pcs: false, sps: false, mps: false, po: true, dout: true },
    };
    const currentLook = () => ({ cs: shadowsRaw.coverShadow, pcs: shadowsRaw.playlistCoverShadow, sps: shadowsRaw.songPillShadow, mps: shadowsRaw.miniPlayerShadow, po: playerOutline, dout: detailOutline });
    const sameLook = (a, b) => !!a && !!b && ['cs', 'pcs', 'sps', 'mps', 'po', 'dout'].every(k => !!a[k] === !!b[k]);
    const applyLook = (L) => {
        setCoverShadow(L.cs); setPlaylistCoverShadow(L.pcs); setSongPillShadow(L.sps); setMiniPlayerShadow(L.mps);
        setPlayerOutline(L.po); setDetailOutline(L.dout);
    };
    const LOOK_CHIPS = [{ id: 'minimal', label: 'Minimal' }, { id: 'soft', label: 'Soft' }, { id: 'sharp', label: 'Outlined' }, { id: 'bold', label: 'Bold' }];
    const CORNER_CHIPS = [{ id: 'sharp', label: 'Sharp' }, { id: 'default', label: 'Default' }, { id: 'round', label: 'Round' }];
    const lookOn = (id) => sameLook(currentLook(), LOOKS[id]);
    const looksUi = (
        <>
            {chipRow(LOOK_CHIPS, lookOn, (id) => applyLook(LOOKS[id]))}
            <Text style={s.chipNote}>Minimal: no shadows nor outlines.{'\n'}Soft: shadows only.{'\n'}Outlined: outlines only.{'\n'}Bold: shadows and outlines.</Text>
            <View style={[s.settingHeader, { borderTopWidth: 1, borderTopColor: base.border }]}>
                <Text style={s.toggleLabel}>Shape</Text>
                <Text style={s.toggleSub}>Corner shape everywhere</Text>
            </View>
            {chipRow(CORNER_CHIPS, (id) => corners === id, setCorners, { paddingTop: 0 })}
            {(mode !== 'simple' || !!q) && (<>
            <View style={[s.settingHeader, { borderTopWidth: 1, borderTopColor: base.border }]}>
                <Text style={s.toggleLabel}>Status Bar</Text>
                <Text style={s.toggleSub}>Where the iOS status bar shows</Text>
            </View>
            {chipRow(
                [{ id: 'show', label: 'Show' }, { id: 'player', label: 'Hide in Player' }, { id: 'all', label: 'Hide everywhere' }],
                (id) => statusBar === id,
                setStatusBar,
                { paddingTop: 0 }
            )}
            </>)}
        </>
    );
    const volumeTagToggle = toggle('Use Volume Tags', 'Match Volume uses the song’s ReplayGain tag if it has one', useVolumeTags, setUseVolumeTags);
    // One chip row replaces the three separate volume switches. Match songs is
    // between-track, Even out is within-track, Both is both, Off is neither.
    const volumeMode = betweenTrackNorm && withinTrackNorm ? 'both' : betweenTrackNorm ? 'match' : withinTrackNorm ? 'even' : 'off';
    const VOLUME_MODES = [{ id: 'off', label: 'Off' }, { id: 'match', label: 'Match songs' }, { id: 'even', label: 'Even out' }, { id: 'both', label: 'Both' }];
    const volumeModeNote = {
        off: 'No leveling.',
        match: 'Similar loudness between songs.',
        even: 'Evens loud and quiet parts.',
        both: 'Both of the above.',
    }[volumeMode];
    const applyVolumeMode = (id) => {
        const match = id === 'match' || id === 'both';
        const even = id === 'even' || id === 'both';
        if (betweenTrackNorm !== match) setBetweenTrackNorm(match);
        if (withinTrackNorm !== even) setWithinTrackNorm(even);
    };
    const askRestoreBackup = async () => {
        const list = await listAutoBackups();
        if (!list.length) { Alert.alert('No backups yet', 'A copy is made about once a day when the app opens, or tap Back Up Now.'); return; }
        Alert.alert('Restore a backup', 'Restores all settings from the copy you pick. Close and reopen the app afterwards.', [
            ...list.map(b => ({ text: b.time ? new Date(b.time).toLocaleString() : `Copy ${b.n}`, onPress: async () => { try { await restoreAutoBackup(b.n); Alert.alert('Restored', 'Close and reopen SySlate to apply.'); } catch { Alert.alert('Could not restore', 'That backup could not be read.'); } } })),
            { text: 'Cancel', style: 'cancel' },
        ]);
    };
    // Shuffle = how songs are weighted (Normal / Smart / Dumb) and how they
    // are ordered (Shuffle = each song once per round, Random = any song any
    // time, repeats possible). Saved as one id, see utils/shuffle.js.
    const shuffleParts = MODE_PARTS[shuffleTypePref] || MODE_PARTS.full_cycle;
    const pickShuffle = (weight, order) => { const id = modeId(weight, order); setShuffleTypePref(id); changeShuffleMode(id); };
    const WEIGHTS = [{ id: 'normal', label: 'Normal', sub: 'All songs equal' }, { id: 'smart', label: 'Smart', sub: 'Favors less played' }, { id: 'dumb', label: 'Dumb', sub: 'Favors most played' }];
    const ORDERS = [{ id: 'cycle', label: 'Shuffle', sub: 'No repeats within a round' }, { id: 'random', label: 'Random', sub: 'Pure random' }];
    const shuffleUi = (
        <>
            {chipRow(WEIGHTS, (id) => shuffleParts.weight === id, (id) => pickShuffle(id, shuffleParts.order), { paddingBottom: 0 })}
            {chipRow(ORDERS, (id) => shuffleParts.order === id, (id) => pickShuffle(shuffleParts.weight, id), { paddingTop: 8, paddingBottom: 12 })}
            <Text style={[s.toggleSub, { paddingHorizontal: 24, paddingBottom: 16 }]}>
                {WEIGHTS.find(w => w.id === shuffleParts.weight)?.sub}. {ORDERS.find(o => o.id === shuffleParts.order)?.sub}.
            </Text>
        </>
    );
    // Multi-select chips: each one is a switch. Lit = on.
    const chipsFor = (map) => chipRow(map, (id) => map.find(m => m.id === id).on, (id) => map.find(m => m.id === id).set(), undefined, true);
    const uiChip = (id, label) => ({ id, label, on: uiOn(id), set: () => uiPick(id) });
    const noMatch = !!q && !SECTION_TITLES.some(t => sectionMatches(t, q));

    return (
        <TouchableWithoutFeedback onPress={Keyboard.dismiss} accessible={false}>
        <ScreenBackground style={s.container}>
            {/* Same bar as Playlists and All Songs: same height, same title
                spot, and the same soft fade at the bottom. */}
            <View style={[s.header, !topBarColor && OVERLAY_HEADER, { paddingTop: topPad }]} pointerEvents={topBarColor ? 'auto' : 'box-none'} onLayout={onHdrLayout}>
                {topBarColor && <TopBarBack color={base.surface} />}
                <View style={s.titleBox}><Text style={s.title}>Settings</Text></View>
            </View>
            {!loaded ? null : (
                <>
            <ScrollView
                ref={scrollRef}
                // Lets sliders know when the page is moving, so they do not
                // grab the finger while it scrolls.
                onScroll={(e) => {
                    pageY.current = e.nativeEvent.contentOffset.y; noteScroll(pageY.current);
                    // Back at the top (also by tapping the tab, which ends no drag): the held height is not needed.
                    if (pageY.current <= 0) setFloorH(0);
                }}
                scrollEventThrottle={16}
                onLayout={(e) => { pageH.current = e.nativeEvent.layout.height; }}
                onScrollEndDrag={relaxFloor}
                onMomentumScrollEnd={relaxFloor}
                onScrollBeginDrag={Keyboard.dismiss}
                // iOS waits ~150ms before passing a touch on to what is inside a
                // ScrollView; that was the sluggish feel of the chips and switches.
                delaysContentTouches={false}
                // The list runs up under the bar's fade (so rows fade out
                // instead of being cut off) and starts lower by the same
                // amount, so nothing sits higher than before.
                // Colored bar: the list runs up under the bar's fade. Transparent
                // bar: the list fills the whole screen and passes behind the
                // floating bar, starting the bar's height lower so that at the
                // top it sits exactly where it does with the colored bar.
                style={topBarColor ? { marginTop: -TOP_FADE } : null}
                contentContainerStyle={{ paddingTop: topBarColor ? TOP_FADE : hdrH, paddingBottom: 160, minHeight: floorH || undefined }}
                scrollIndicatorInsets={topBarColor ? undefined : { top: hdrH }}
                automaticallyAdjustKeyboardInsets
                keyboardShouldPersistTaps="handled"
            >
                <View onLayout={(e) => { contentH.current = e.nativeEvent.layout.height; logHugeFloor(floorH); }}>
                <SettingsViewCtx.Provider value={{ mode, q }}>
                <View style={s.modeBar}>
                    {[{ id: 'simple', label: 'Simple' }, { id: 'advanced', label: 'Advanced' }].map(m => (
                        <TouchableOpacity key={m.id} style={[s.modeBtn, mode === m.id && { backgroundColor: theme.accent }]} onPress={() => changeMode(m.id)} activeOpacity={0.8}>
                            <Text style={[s.modeBtnText, mode === m.id && { color: theme.onAccent }]}>{m.label}</Text>
                        </TouchableOpacity>
                    ))}
                </View>
                <View style={s.searchBox}>
                    <TextInput value={query} onChangeText={setQuery} placeholder="Search settings" placeholderTextColor={base.textFaint}
                        style={s.searchInput} autoCorrect={false} autoCapitalize="none" returnKeyType="search" />
                    {query.length > 0 && (
                        <TouchableOpacity style={s.clearBtn} onPress={() => { setQuery(''); Keyboard.dismiss(); }} hitSlop={{ top: 0, bottom: 0, left: 10, right: 6 }}>
                            <Text style={[s.clearBtnText, { color: base.textFaint }]}>{'\u2715'}</Text>
                        </TouchableOpacity>
                    )}
                </View>
                {noMatch && <Text style={s.noMatch}>No settings match "{query}"</Text>}

                {/* ---- Simple view: a few everyday settings. Each one sets
                     several Advanced settings at once. ---- */}
                <Section title="Music" only="simple">
                    <TouchableOpacity style={[s.row, { borderTopWidth: 0 }]} onPress={importFolderFlow}>
                        <Text style={s.rowLabel}>Import Folder</Text>
                        <Text style={s.rowSub}>Each folder inside becomes a playlist</Text>
                    </TouchableOpacity>
                </Section>
                <Section title="Sound" only="simple">
                    <View style={s.settingHeader}>
                        <Text style={s.toggleLabel}>Crossfade & Fades</Text>
                        <Text style={s.toggleSub}>Song changes, play and pause</Text>
                    </View>
                    {chipRow(SIMPLE_XF.map(v => ({ id: v, label: v === 0 ? 'Off' : `${v}s` })), (id) => simpleXfSelected === id, applySimpleCrossfade)}
                    <View style={[s.settingHeader, { borderTopWidth: 1, borderTopColor: base.border }]}>
                        <Text style={s.toggleLabel}>Shuffle</Text>
                        <Text style={s.toggleSub}>How shuffle picks songs</Text>
                    </View>
                    {shuffleUi}
                    {toggle('Match Volume', 'Similar volume across songs', betweenTrackNorm, setBetweenTrackNorm)}
                </Section>
                <Section title="Player" only="simple">
                    <View style={s.settingHeader}>
                        <Text style={s.toggleLabel}>Opens On</Text>
                        <Text style={s.toggleSub}>Shown first in the Player</Text>
                    </View>
                    {chipRow([{ id: 'cover', label: 'Cover' }, { id: 'lyrics', label: 'Lyrics' }, { id: 'disc', label: 'DJ Disc' }], (id) => autoShow === id, setAutoShow)}
                </Section>
                <Section title="Looks" only="simple">
                    <View style={s.settingHeader}>
                        <Text style={s.toggleLabel}>Style</Text>
                        <Text style={s.toggleSub}>Shadows and outlines</Text>
                    </View>
                    {looksUi}
                </Section>
                {/* EQ now runs for real through AudioEngine's AVAudioUnitEQ —
                    this whole section was left commented out from the old
                    react-native-track-player era (which had no real EQ) and
                    never un-hidden. Un-hidden now, kept at the top of
                    Settings. Checking a preset here hides it from the
                    picker in EQModal; it doesn't change what's currently
                    playing. "+ Add Custom Preset" opens the band-by-band
                    builder below (a dot per BAND_HZ on the same EQGraph the
                    Advanced EQ uses), already wired to
                    getCustomPresets/setCustomPresets. */}

                <GroupHeader title="EQ" onReset={() => askGroupReset('eq', 'EQ')} hidden={isHidden('eq')} onToggleHidden={() => toggleGroupHidden('eq')} />
                {!isHidden('eq') && (<>

                <Section title="EQ Presets">
                    {/* Built-ins and custom presets now share one 2-column
                        grid instead of built-ins living in a grid above a
                        separate full-width list of customs — tapping a
                        preset's name (not its checkbox, not its ✕) opens
                        the same band editor for either kind. Each row is a
                        plain View with three independently-tappable
                        children (checkbox / name / delete) instead of one
                        big TouchableOpacity, since a name tap now needs to
                        mean something different from a checkbox tap. */}
                    <EQChipGrid presets={visiblePresets} onReorder={reorderPresets} scrollRef={scrollRef} base={base}
                        renderChip={(p, guard) => (
                            <View style={[s.eqChip, { width: '100%', height: CHIP_H, paddingVertical: 0 }]}>
                                <TouchableOpacity onPress={guard(() => togglePresetVisible(p.id))} hitSlop={HIT} style={s.checkWrapGrid}>
                                    <View style={[s.checkbox, { borderColor: theme.accent }, !hiddenPresets.includes(p.id) && { backgroundColor: theme.accent }]}>
                                        {!hiddenPresets.includes(p.id) && <Text style={{ color: theme.onAccent, fontSize: 11, fontWeight: '700' }}>✓</Text>}
                                    </View>
                                </TouchableOpacity>
                                <TouchableOpacity style={s.eqChipNameWrap} onPress={guard(() => openEditPresetSheet(p))}>
                                    <Text style={s.eqChipName} numberOfLines={1}>
                                        {p.name}{p.isOverridden ? ' •' : ''}
                                    </Text>
                                </TouchableOpacity>
                                {!p.isBuiltIn && (
                                    <TouchableOpacity onPress={guard(() => confirmDeleteCustomPreset(p))} hitSlop={HIT} style={s.eqDelWrap}>
                                        <Text style={s.eqDel}>✕</Text>
                                    </TouchableOpacity>
                                )}
                            </View>
                        )} />
                    {/* Row 1: custom and advanced share three quarters, the premade switch has the last quarter.
                        Row 2 (inside EQAdvancedRows): import and export across the full width. */}
                    <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 7, paddingTop: 10 }}>
                        <TouchableOpacity style={[eqPill, { flex: 3, borderColor: theme.accent }]} onPress={openNewPresetSheet}>
                            <Text style={[s.addBtnText, { color: theme.accent, fontSize: 14 }]} numberOfLines={1} adjustsFontSizeToFit>+ Custom Preset</Text>
                        </TouchableOpacity>
                        <TouchableOpacity style={[eqPill, { flex: 3, borderColor: theme.accent }]} onPress={() => setAdvEQ({ open: true, preset: null })}>
                            <Text style={[s.addBtnText, { color: theme.accent, fontSize: 14 }]} numberOfLines={1} adjustsFontSizeToFit>+ Advanced EQ</Text>
                        </TouchableOpacity>
                        <View style={{ flex: 2, alignItems: 'center', justifyContent: 'center', marginHorizontal: 7 }}>
                            <View style={{ width: 64, height: 31 }}>
                                <LiveSwitch value={showPremadeInSettings} onValueChange={held(togglePremadeInSettings)}
                                    trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                            </View>
                            <Text style={{ color: base.textFaint, fontSize: 11, marginTop: 5, textAlign: 'center', alignSelf: 'stretch' }} numberOfLines={1} adjustsFontSizeToFit>Show premade</Text>
                        </View>
                    </View>

                    {/* Each EQ has its own pre-amp, inside its editor. */}
                    <EQAdvancedRows s={s} pillStyle={eqPill}
                        onPresetsChanged={async () => { setCP(await getCustomPresets()); setEO(await getEQOverrides()); setBuiltinPre(await getBuiltinPreAmps()); }} />
                </Section>

                <AdvancedEQSheet visible={advEQ.open} preset={advEQ.preset} s={s}
                    onClose={() => setAdvEQ(a => ({ ...a, open: false }))}
                    onSaved={async () => { setCP(await getCustomPresets()); applyEQPreset(eqPresetId); }} />

                <Section title="Spatial">
                    {toggle('Mono Audio', 'Same sound in both ears', monoAudio, setMonoAudio)}
                    <Text style={[s.sliderSub, { paddingTop: 8 }]}>Width</Text>
                    <Text style={s.sliderNote}>Stereo width. 100% is normal</Text>
                    <Text style={[s.sliderVal, { color: theme.accent }]}>{Math.round(widthLocal)}%</Text>
                    <PureSlider guardScroll style={s.slider} minimumValue={0} maximumValue={200} step={5} value={widthLocal}
                        onValueChange={setWidthLocal} onSlidingComplete={v => { setWidthLocal(v); setSpatialWidth(v); }}
                        minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                    <View style={s.sliderEnds}><Text style={s.sliderEnd}>0% (mono)</Text><Text style={s.sliderEnd}>200%</Text></View>

                    <Text style={[s.sliderSub, { paddingTop: 22 }]}>Balance</Text>
                    <Text style={s.sliderNote}>Left / right</Text>
                    <Text style={[s.sliderVal, { color: theme.accent }]}>{Math.round(balanceLocal) === 0 ? 'Center' : (balanceLocal < 0 ? 'Left ' : 'Right ') + Math.abs(Math.round(balanceLocal)) + '%'}</Text>
                    <PureSlider guardScroll style={s.slider} minimumValue={-100} maximumValue={100} step={5} value={balanceLocal}
                        onValueChange={setBalanceLocal} onSlidingComplete={v => { setBalanceLocal(v); setSpatialBalance(v); }}
                        minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                    <View style={s.sliderEnds}><Text style={s.sliderEnd}>Left</Text><Text style={s.sliderEnd}>Right</Text></View>
                </Section>

                <Section title="Specialized EQs">
                    <View style={s.toggleRow}>
                        <View style={{ flex: 1 }}>
                            <Text style={s.toggleLabel}>Specialized EQs</Text>
                            <Text style={s.toggleSub}>Own EQ per song or playlist. Song beats playlist. Off keeps them, unused.</Text>
                        </View>
                        <LiveSwitch value={eqLayerOn} onValueChange={held(v => { setEqLayerOn(v); setEQLayering(v); })}
                            trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                    </View>
                </Section>

                </>)}

                <GroupHeader title="Playback" onReset={() => askGroupReset('playback', 'Playback')} hidden={isHidden('playback')} onToggleHidden={() => toggleGroupHidden('playback')} />
                {!isHidden('playback') && (<>

                <Section title="Volume Leveling">
                    {chipRow(VOLUME_MODES, (id) => volumeMode === id, applyVolumeMode)}
                    <Text style={s.chipNote}>{volumeModeNote}</Text>
                    {(volumeMode === 'match' || volumeMode === 'both') ? volumeTagToggle : null}
                </Section>

                {/* 3. Shuffle */}
                {/* 2. Audio — fade/ramp settings, crossfade, and normalization,
                     all together under one heading. */}
                <Section title="Crossfade & Fades">
                    {/* Moved Crossfade to the top of the section, and now
                        actually REPLACES the End of Track / On Skip ramp
                        controls when it's on, instead of just graying them
                        out in place — those two ramps do the same job as
                        Crossfade (smoothing a track transition) so showing
                        both at once was clutter once one was chosen. Ramp
                        on Pause / Ramp on Play are a different thing (they
                        respond to play/pause, not track transitions) and
                        stay fully independent, further down. */}
                    <View style={s.toggleRow}>
                        <View style={{ flex: 1 }}>
                            <Text style={s.toggleLabel}>Crossfade</Text>
                            <Text style={s.toggleSub}>Overlap one song into the next</Text>
                        </View>
                        <LiveSwitch value={crossfadeEnabled} onValueChange={held(setCrossfadeEnabled)}
                            trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                    </View>
                    {crossfadeEnabled ? (
                        <>
                            {/* Split from one shared "Crossfade Duration" slider
                                into On Skip / End of Track, mirroring the Audio
                                Ramp section right below (same two triggers, same
                                reasoning for why they're worth separate values —
                                a natural track-ending transition and a manual
                                skip are different enough moments). There's no
                                Crossfade equivalent of "On Play" — crossfade only
                                ever runs on a forward track change (see
                                AudioEngine.swift's advance()), so there's nothing
                                for a fresh play to overlap FROM. */}
                            <Text style={[s.sliderSub, { paddingTop: 20 }]}>Crossfade at End of Track</Text>
                            <Text style={s.sliderNote}>At song end or loop</Text>
                            <Text style={[s.sliderVal, { color: theme.accent }]}>{crossfadeDurationEotLocal.toFixed(1)}s</Text>
                            {/* Max lowered 10→6 to match Ramp's End of Track
                                cap right below — direct ask ("crossfade
                                settings should be 6,3,3 just like audio
                                ramping"). A 10s crossfade was also just
                                genuinely too long to use in practice — most
                                of what read as "doesn't switch song, just
                                cover" / "lasts too long" was a real 10-second
                                overlap, not only the mid-crossfade
                                announcement being late. */}
                            {/* minimumValue was 1 — inconsistent with Ramp's
                                sliders (which all start at 0) and with what
                                the underlying value actually supports: 0 is a
                                valid, meaningful "off" here, same as Ramp's 0
                                (native/storage already floor at 0, not 1 —
                                this was purely a UI-imposed floor). */}
                            <PureSlider guardScroll style={s.slider} minimumValue={0} maximumValue={6} step={0.5} value={crossfadeDurationEotLocal}
                                onValueChange={setCrossfadeDurationEotLocal}
                                onSlidingComplete={v => { setCrossfadeDurationEotLocal(v); setCrossfadeDurationEndOfTrack(v); }}
                                minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                            <View style={s.sliderEnds}><Text style={s.sliderEnd}>0s</Text><Text style={s.sliderEnd}>6s</Text></View>

                            <Text style={[s.sliderSub, { paddingTop: 20 }]}>Crossfade on Skip</Text>
                            <Text style={s.sliderNote}>When skipping</Text>
                            <Text style={[s.sliderVal, { color: theme.accent }]}>{crossfadeDurationLocal.toFixed(1)}s</Text>
                            {/* Max lowered 10→3, matching Ramp's On Skip cap.
                                minimumValue same fix as above — 0 instead of 1. */}
                            <PureSlider guardScroll style={s.slider} minimumValue={0} maximumValue={6} step={0.5} value={crossfadeDurationLocal}
                                onValueChange={setCrossfadeDurationLocal}
                                onSlidingComplete={v => { setCrossfadeDurationLocal(v); setCrossfadeDuration(v); }}
                                minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                            <View style={s.sliderEnds}><Text style={s.sliderEnd}>0s</Text><Text style={s.sliderEnd}>6s</Text></View>
                        </>
                    ) : (
                        <>
                            <Text style={[s.sliderSub, { paddingTop: 20 }]}>Ramp at End of Track</Text>
                            <Text style={s.sliderNote}>Fade out and back in the next</Text>
                            <Text style={[s.sliderVal, { color: theme.accent }]}>{eotRamp.toFixed(1)}s</Text>
                            <PureSlider guardScroll style={s.slider} minimumValue={0} maximumValue={6} step={0.5} value={eotRamp}
                                onValueChange={setEotRampState} onSlidingComplete={v => { setEotRampState(v); setEndOfTrackRamp(v); }}
                                minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                            <View style={s.sliderEnds}><Text style={s.sliderEnd}>0s</Text><Text style={s.sliderEnd}>6s</Text></View>

                            <Text style={[s.sliderSub, { paddingTop: 20 }]}>Ramp on Skip</Text>
                            <Text style={s.sliderNote}>Fade out and back in during a skip</Text>
                            <Text style={[s.sliderVal, { color: theme.accent }]}>{skipRamp.toFixed(1)}s</Text>
                            <PureSlider guardScroll style={s.slider} minimumValue={0} maximumValue={6} step={0.5} value={skipRamp}
                                onValueChange={setSkipRampState} onSlidingComplete={v => { setSkipRampState(v); setSkipRamp(v); }}
                                minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                            <View style={s.sliderEnds}><Text style={s.sliderEnd}>0s</Text><Text style={s.sliderEnd}>6s</Text></View>
                        </>
                    )}

                    <Text style={[s.sliderSub, { paddingTop: 20 }]}>Ramp on Play</Text>
                    <Text style={s.sliderNote}>Fade in on start</Text>
                    <Text style={[s.sliderVal, { color: theme.accent }]}>{ramp.toFixed(1)}s</Text>
                    <PureSlider guardScroll style={s.slider} minimumValue={0} maximumValue={6} step={0.5} value={ramp}
                        onValueChange={setRamp} onSlidingComplete={v => { setRamp(v); setAudioRamp(v); }}
                        minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                    <View style={s.sliderEnds}><Text style={s.sliderEnd}>Off</Text><Text style={s.sliderEnd}>6s</Text></View>

                    <View style={s.toggleRow}>
                        <View style={{ flex: 1 }}>
                            <Text style={s.toggleLabel}>Ramp on Pause</Text>
                            <Text style={s.toggleSub}>Fade out on pause</Text>
                        </View>
                        <LiveSwitch value={rampPause} onValueChange={held(v => { setRampPause(v); setRampOnPause(v); })}
                            trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                    </View>
                    <View style={[s.toggleRow, { borderTopWidth: 1, borderTopColor: base.border }]}>
                        <View style={{ flex: 1 }}>
                            <Text style={s.toggleLabel}>Trim Silence</Text>
                            <Text style={s.toggleSub}>Skip silent starts and ends</Text>
                        </View>
                        <LiveSwitch value={silenceTrim} onValueChange={held(setSilenceTrim)}
                            trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                    </View>
                </Section>

                <Section title="Shuffle">
                    <SubGroup title="Shuffle" first>
                    <View>{shuffleUi}</View>
                    </SubGroup>
                </Section>

                <Section title="Queue">
                    <SubGroup title="Queue">
                    <View style={s.toggleRow}>
                        <View style={{ flex: 1 }}>
                            <Text style={s.toggleLabel}>Keep Priority Queue When Switching Playlists</Text>
                            <Text style={s.toggleSub}>Keep the queue when switching playlists</Text>
                        </View>
                        <LiveSwitch value={keepPriority} onValueChange={held(v => { setKeepPriority(v); setKeepPriorityOnPlaylistSwitch(v); })}
                            trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                    </View>
                    </SubGroup>
                </Section>

                <Section title="Previous Button">
                    <SubGroup title="Previous Button">
                    <View style={s.settingHeader}>
                        <Text style={s.toggleLabel}>Previous Button Behavior</Text>
                        <Text style={s.toggleSub}>
                            Go back, or restart past the threshold
                        </Text>
                    </View>
                    <View style={s.sortRow}>
                        {PREV_BUTTON_MODES.map(opt => (
                            <TouchableOpacity
                                key={opt.id}
                                style={[s.sortChip, prevButtonMode === opt.id && { backgroundColor: theme.accent }]}
                                onPress={() => { setPrevButtonModeState(opt.id); setPrevButtonMode(opt.id); }}
                            >
                                <Text style={[s.sortChipText, prevButtonMode === opt.id && { color: theme.onAccent }]}>
                                    {opt.label}
                                </Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                    {prevButtonMode === 'restart_or_previous' && (
                        <>
                            <View style={[s.settingHeader, { borderTopWidth: 1, borderTopColor: base.border }]}>
                                <Text style={s.toggleLabel}>Previous-Track Window</Text>
                                <Text style={s.toggleSub}>
                                    Within this, go back. After it, restart
                                </Text>
                            </View>
                            <View style={s.sortRow}>
                                {[{ id: 'sec', label: 'Seconds' }, { id: 'pct', label: 'Percent of song' }].map(opt => (
                                    <TouchableOpacity
                                        key={opt.id}
                                        style={[s.sortChip, restartUnit === opt.id && { backgroundColor: theme.accent }]}
                                        onPress={() => { setRestartUnitState(opt.id); setRestartThresholdUnit(opt.id); }}
                                    >
                                        <Text style={[s.sortChipText, restartUnit === opt.id && { color: theme.onAccent }]}>{opt.label}</Text>
                                    </TouchableOpacity>
                                ))}
                            </View>
                            {restartUnit === 'pct' ? (
                                <>
                                    <Text style={[s.sliderVal, { color: theme.accent, marginTop: 0 }]}>{restartPct.toFixed(0)}%</Text>
                                    <PureSlider guardScroll style={s.slider} minimumValue={0} maximumValue={50} step={1} value={restartPct}
                                        onValueChange={setRestartPctState}
                                        onSlidingComplete={v => { setRestartPctState(v); setRestartThresholdPct(v); }}
                                        minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                                    <View style={s.sliderEnds}><Text style={s.sliderEnd}>0%</Text><Text style={s.sliderEnd}>50%</Text></View>
                                </>
                            ) : (
                                <>
                                    <Text style={[s.sliderVal, { color: theme.accent, marginTop: 0 }]}>{restartThreshold.toFixed(0)}s</Text>
                                    <PureSlider guardScroll style={s.slider} minimumValue={0} maximumValue={24} step={1} value={restartThreshold}
                                        onValueChange={setRestartThresholdState}
                                        onSlidingComplete={v => { setRestartThresholdState(v); setRestartThresholdSec(v); }}
                                        minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                                    <View style={s.sliderEnds}><Text style={s.sliderEnd}>0s</Text><Text style={s.sliderEnd}>24s</Text></View>
                                </>
                            )}
                        </>
                    )}
                    </SubGroup>
                </Section>

                {/* Explains itself precisely rather than leaning on "unskip" /
                     "rewind" — the button's real behavior is either "always go
                     to the previous track" or "restart this one, except right
                     near its start" — describing it in those terms up front
                     avoids needing the label to also do the explaining. */}
                </>)}

                <GroupHeader title="Screens" onReset={() => askGroupReset('screens', 'Screens')} hidden={isHidden('screens')} onToggleHidden={() => toggleGroupHidden('screens')} />
                {!isHidden('screens') && (<>

                <Section title="Song Lists">
                    {chipsFor([
                        { id: 'covers', label: 'Covers', on: !!showSongCovers, set: () => setShowSongCovers(!showSongCovers) },
                        { id: 'playcount', label: 'Play count', on: !!showPlayCount, set: () => setShowPlayCount(!showPlayCount) },
                    ])}
                    <Text style={s.chipNote}>Covers and play count show in every song list.</Text>
                    <View style={[s.settingHeader, { borderTopWidth: 1, borderTopColor: base.border }]}>
                        <Text style={s.toggleLabel}>Visualizer</Text>
                        <Text style={s.toggleSub}>Animation on the playing song</Text>
                    </View>
                    {chipRow([{ id: 'off', label: 'Off' }, { id: 'cover', label: 'Cover' }, { id: 'pill', label: 'Whole row' }], (id) => vizMode === id, setVizMode)}
                    <Text style={s.chipNote}>Shows in song lists and the mini player.</Text>
                </Section>

                <Section title="All Songs Screen">
                    {chipsFor([uiChip('as_eq', 'EQ'), uiChip('as_queue', 'Queue')])}
                    <Text style={s.chipNote}>Top bar buttons.</Text>
                </Section>

                <Section title="Playlists Screen">
                    {chipsFor([
                        uiChip('pl_layout', 'Layout'), uiChip('pl_reload', 'Reload'),
                        { id: 'count', label: 'Track count', on: !!showPlaylistTrackCount, set: () => setShowPlaylistTrackCount(!showPlaylistTrackCount) },
                        { id: 'titles', label: 'Titles', on: !!showPlaylistTitles, set: () => setShowPlaylistTitles(!showPlaylistTitles) },
                        { id: 'cards', label: 'Cards', on: !!playlistCards, set: () => setPlaylistCards(!playlistCards) },
                        { id: 'arrow', label: 'Arrow', on: !!playlistArrow, set: () => setPlaylistArrow(!playlistArrow) },
                    ])}
                    <Text style={s.chipNote}>Layout, Reload: top bar. Arrow: list layouts only.</Text>
                </Section>

                <Section title="Playlist Screen">
                    {chipsFor([uiChip('pd_back', 'Back'), uiChip('pd_search', 'Search'), uiChip('pd_eq', 'EQ'), uiChip('pd_queue', 'Queue'), uiChip('pd_cover', 'Cover'), uiChip('pd_play', 'Play'), uiChip('pd_shuffle', 'Shuffle'), uiChip('pd_hours', 'Total time')])}
                    <Text style={s.chipNote}>Top bar and header buttons.</Text>
                </Section>

                </>)}

                <GroupHeader title="Player" onReset={() => askGroupReset('player', 'Player')} hidden={isHidden('player')} onToggleHidden={() => toggleGroupHidden('player')} />
                {!isHidden('player') && (<>

                <Section title="Player">
                    {chipsFor([
                        { id: 'sleep', label: 'Sleep', on: !!playerBtns.sleep, set: () => setPlayerBtnShown('sleep', !playerBtns.sleep) },
                        { id: 'speed', label: 'Speed', on: !!playerBtns.speed, set: () => setPlayerBtnShown('speed', !playerBtns.speed) },
                        { id: 'pip', label: 'PiP', on: !!playerBtns.pip, set: () => { holdPlace(); setPlayerBtnShown('pip', !playerBtns.pip); } },
                        { id: 'eq', label: 'EQ', on: !!playerBtns.eq, set: () => setPlayerBtnShown('eq', !playerBtns.eq) },
                        { id: 'queue', label: 'Queue', on: !!playerBtns.queue, set: () => setPlayerBtnShown('queue', !playerBtns.queue) },
                        { id: 'back', label: 'Down arrow', on: !!playerBtns.back, set: () => setPlayerBtnShown('back', !playerBtns.back) },
                        { id: 'label', label: 'Playlist name', on: !!playerBtns.label, set: () => setPlayerBtnShown('label', !playerBtns.label) },
                    ])}
                    <Text style={s.chipNote}>Buttons at the top of the Player.</Text>
                    {playerBtns.pip && (<>
                    <View style={s.settingHeader}>
                        <Text style={s.toggleLabel}>PiP shows</Text>
                        <Text style={s.toggleSub}>The floating window opened by the PiP button. Simple is a small strip with just the current and next line</Text>
                    </View>
                    {chipRow([{ id: 'lyrics', label: 'Lyrics' }, { id: 'cover', label: 'Cover' }, { id: 'simple', label: 'Simple' }], (id) => pipContent === id, setPipContent)}
                    </>)}
                    <SubGroup title="Views">
                    <View style={s.settingHeader}>
                        <Text style={s.toggleLabel}>Opens On</Text>
                        <Text style={s.toggleSub}>Shown first in the Player</Text>
                    </View>
                    {chipRow([{ id: 'cover', label: 'Cover' }, { id: 'lyrics', label: 'Lyrics' }, { id: 'disc', label: 'DJ Disc' }], (id) => autoShow === id, setAutoShow)}
                    <View style={[s.settingHeader, { borderTopWidth: 1, borderTopColor: base.border }]}>
                        <Text style={s.toggleLabel}>Player rotation</Text>
                        <Text style={s.toggleSub}>Auto follows how you hold the phone</Text>
                    </View>
                    {chipRow([{ id: 'auto', label: 'Auto' }, { id: 'portrait', label: 'Portrait only' }, { id: 'landscape', label: 'Landscape only' }], (id) => playerRotation === id, setPlayerRotation)}
                    {toggle('Cover', 'Album art in the Player', showPlayerCover, setShowPlayerCover, true)}
                    {toggle('Lyrics', 'Synced lyrics when available', lyricsOn, setLyricsOn)}
                    {lyricsOn && (<>
                    <Text style={[s.sliderSub, { paddingTop: 6 }]}>Lyric Size</Text>
                    <Text style={s.sliderNote}>
                        Text size of lyrics in the Player
                    </Text>
                    <Text style={[s.sliderVal, { color: theme.accent }]}>{lyricsSizeLocal} pt</Text>
                    <PureSlider guardScroll style={s.slider} minimumValue={16} maximumValue={32} step={4} value={lyricsSizeLocal}
                        onValueChange={setLyricsSizeLocal}
                        onSlidingComplete={v => { setLyricsSizeLocal(v); setLyricsSize(v); }}
                        minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                    <View style={s.sliderEnds}><Text style={s.sliderEnd}>16</Text><Text style={s.sliderEnd}>32</Text></View>
                    <Text style={[s.sliderSub, { paddingTop: 14 }]}>Sync Offset</Text>
                    <Text style={s.sliderNote}>
                        Positive shows lines sooner
                    </Text>
                    <Text style={[s.sliderVal, { color: theme.accent }]}>
                        {lyricsOffsetLocal > 0 ? '+' : ''}{lyricsOffsetLocal.toFixed(2)}s
                    </Text>
                    <PureSlider guardScroll style={s.slider} minimumValue={-2} maximumValue={2} step={0.25} value={lyricsOffsetLocal}
                        onValueChange={setLyricsOffsetLocal}
                        onSlidingComplete={v => { setLyricsOffsetLocal(v); setLyricsOffsetSec(v); }}
                        minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                    <View style={s.sliderEnds}><Text style={s.sliderEnd}>-2s</Text><Text style={s.sliderEnd}>+2s</Text></View>
                    <Text style={[s.sliderSub, { paddingTop: 14 }]}>Blank Line Gap</Text>
                    <Text style={s.sliderNote}>
                        Blank lyric gaps this long get their own line
                    </Text>
                    <Text style={[s.sliderVal, { color: theme.accent }]}>{lyricsGapLocal <= 0 ? 'Off' : `${lyricsGapLocal}s`}</Text>
                    <PureSlider guardScroll style={s.slider} minimumValue={0} maximumValue={30} step={1} value={lyricsGapLocal}
                        onValueChange={setLyricsGapLocal}
                        onSlidingComplete={v => { setLyricsGapLocal(v); setLyricsGapSec(v); }}
                        minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                    <View style={s.sliderEnds}><Text style={s.sliderEnd}>Off</Text><Text style={s.sliderEnd}>30s</Text></View>
                    {toggle('Unscrollable Lyrics', 'No swipe scrolling', lyricsScrollLocked, setLyricsScrollLocked)}
                    {/* Only meaningful while the lyrics can be scrolled by hand: it is how long they stay where you left them. */}
                    {!lyricsScrollLocked && (<>
                    <Text style={[s.sliderSub, { paddingTop: 6 }]}>Resync Delay</Text>
                    <Text style={s.sliderNote}>
                        Wait before following the song again
                    </Text>
                    <Text style={[s.sliderVal, { color: theme.accent }]}>{lyricsResyncLocal.toFixed(1)}s</Text>
                    <PureSlider guardScroll style={s.slider} minimumValue={0} maximumValue={6} step={0.5} value={lyricsResyncLocal}
                        onValueChange={setLyricsResyncLocal}
                        onSlidingComplete={v => { setLyricsResyncLocal(v); setLyricsResyncSec(v); }}
                        minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                    <View style={s.sliderEnds}><Text style={s.sliderEnd}>0s</Text><Text style={s.sliderEnd}>6s</Text></View>
                    </>)}
                    {toggle('Line Arrows', 'Edge arrows marking the lyrics', lyricsArrows, setLyricsArrows)}
                    {toggle('Lyrics Over Cover', 'Cover stays behind the lyrics', lyricsOverCover, setLyricsOverCover)}
                    </>)}
                    <View style={[s.settingHeader, { borderTopWidth: 1, borderTopColor: base.border }]}>
                        <Text style={s.toggleLabel}>Visualizer</Text>
                        <Text style={s.toggleSub}>Animation on the playing song</Text>
                    </View>
                    {chipRow([{ id: 'off', label: 'Off' }, { id: 'cover', label: 'On the cover' }, { id: 'behind', label: 'Behind the controls' }],
                        (id) => (playerVizCover ? 'cover' : playerVizBehind ? 'behind' : 'off') === id,
                        (id) => { setPlayerVizCover(id === 'cover'); setPlayerVizBehind(id === 'behind'); })}
                    <Text style={s.chipNote}>Visualizer in the Player.</Text>
                    {showPlayerCover && ((lyricsOn && lyricsOverCover) || playerVizCover) && (<>
                    <View style={s.settingHeader}>
                        <Text style={s.toggleLabel}>Cover Effects</Text>
                        <Text style={s.toggleSub}>For when the cover is behind lyrics or the visualizer</Text>
                    </View>
                    <View style={s.sortRow}>
                        {[{ id: 'none', label: 'Off' }, { id: 'dim', label: 'Dim' }, { id: 'blur', label: 'Blur' }, { id: 'both', label: 'Both' }].map(opt => (
                            <TouchableOpacity
                                key={opt.id}
                                style={[s.sortChip, coverUnderEffect === opt.id && { backgroundColor: theme.accent }]}
                                onPress={() => setCoverUnderEffect(opt.id)}
                            >
                                <Text style={[s.sortChipText, coverUnderEffect === opt.id && { color: theme.onAccent }]}>{opt.label}</Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                    </>)}
                    {toggle('DJ Disc', 'Spinning, scratchable record', djDisc, setDjDisc)}
                    {djDisc && (<>
                    <View style={[s.settingHeader, { borderTopWidth: 1, borderTopColor: base.border }]}>
                        <Text style={s.toggleLabel}>DJ Disc Speed</Text>
                        <Text style={s.toggleSub}>Spin speed at 1x</Text>
                    </View>
                    <View style={s.sortRow}>
                        {DISC_RPM_OPTIONS.map(opt => (
                            <TouchableOpacity
                                key={opt.id}
                                style={[s.sortChip, djDiscRpm === opt.id && { backgroundColor: theme.accent }]}
                                onPress={() => setDjDiscRpm(opt.id)}
                            >
                                <Text style={[s.sortChipText, djDiscRpm === opt.id && { color: theme.onAccent }]}>
                                    {opt.label}
                                </Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                    <View style={[s.settingHeader, { borderTopWidth: 1, borderTopColor: base.border }]}>
                        <Text style={s.toggleLabel}>Disc Type</Text>
                        <Text style={s.toggleSub}>Style of the disc</Text>
                    </View>
                    <View style={s.sortRow}>
                        {[{ id: 'vinyl', label: 'Vinyl' }, { id: 'cd', label: 'CD' }].map(opt => (
                            <TouchableOpacity
                                key={opt.id}
                                style={[s.sortChip, djDiscType === opt.id && { backgroundColor: theme.accent }]}
                                onPress={() => setDjDiscType(opt.id)}
                            >
                                <Text style={[s.sortChipText, djDiscType === opt.id && { color: theme.onAccent }]}>{opt.label}</Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                    {toggle('Scratch Speed Assist', 'Snaps to 0.5x, 1x, 2x', djDiscAssist, setDjDiscAssist)}
                    {toggle('Touch & Scratch', 'Drag or scratch with a finger', djDiscTouch, setDjDiscTouch)}
                    </>)}
                    </SubGroup>
                </Section>

                </>)}

                <GroupHeader title="Appearance" onReset={() => askGroupReset('appearance', 'Appearance')} hidden={isHidden('appearance')} onToggleHidden={() => toggleGroupHidden('appearance')} />
                {!isHidden('appearance') && (<>

                {/* 4. Color — explicit 2 rows of 5, not flex-wrapped (a shrunk swatch
                     size let 6 fit per row instead of 5, leaving an uneven second row) */}
                <Section title="Look">
                    <SubGroup title="Style" first>
                    {looksUi}
                    </SubGroup>
                    <SubGroup title="Top Bars & Screen">
                    {toggle('Colored Top Bars', 'Uses base color', topBarColor, setTopBarColor, true)}
                    {toggle('Colored Bottom Bar', 'Uses base color', bottomBarColor, setBottomBarColor)}
                    <View style={[s.toggleRow, { borderTopWidth: 1, borderTopColor: base.border }]}>
                        <View style={{ flex: 1 }}>
                            <Text style={s.toggleLabel}>Keep Screen Awake</Text>
                            <Text style={s.toggleSub}>Screen stays on</Text>
                        </View>
                        <LiveSwitch value={keepScreenAwake} onValueChange={held(setKeepScreenAwake)}
                            trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                    </View>
                    </SubGroup>
                </Section>

                <Section title="Haptics" simple>
                    <View style={[s.toggleRow, { borderTopWidth: 0 }]}>
                        <View style={{ flex: 1 }}>
                            <Text style={s.toggleLabel}>Haptics</Text>
                            <Text style={s.toggleSub}>Small taps on touch</Text>
                        </View>
                        <LiveSwitch value={hapticsEnabled} onValueChange={held(setHapticsEnabled)}
                            trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                    </View>
                </Section>

                <Section title="Accent Color" simple>
                    <View style={{ paddingVertical: 16, paddingHorizontal: 16 }}>
                        {swatchRows.map((row, i) => (
                            <View key={i} style={[s.swatchRow, i > 0 && { marginTop: 14 }]}>
                                {row.map(renderSwatch)}
                            </View>
                        ))}
                    </View>
                </Section>

                <Section title="App Icon">
                    <View style={{ flexDirection: 'row', flexWrap: 'wrap', padding: 12 }}>
                        {APP_ICONS.map(({ name, label, swatch }) => (
                            <TouchableOpacity key={label} onPress={() => pickAppIcon(name)} accessibilityLabel={`${label} icon`}
                                style={[s.swatch, {
                                    width: 44, height: 44, margin: 5, borderRadius: corner('swatch', squircle(44)),
                                    backgroundColor: swatch, borderWidth: 1, borderColor: base.border,
                                }, appIcon === name && s.swatchActive]}>
                                <Text style={{ color: '#fff', fontSize: 18 }}>{appIcon === name ? '✓' : '★'}</Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                    <View style={{ paddingHorizontal: 16, paddingBottom: 14 }}>
                        <Text style={s.locNote}>Original is first. May not work in LiveContainer.</Text>
                    </View>
                </Section>

                <Section title="Base Color" simple>
                    <View style={s.toggleRow}>
                        <View style={{ flex: 1 }}>
                            <Text style={s.toggleLabel}>Light Mode</Text>
                            <Text style={s.toggleSub}>Light background</Text>
                        </View>
                        <LiveSwitch value={isLight} onValueChange={held(toggleLightMode)}
                            trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                    </View>
                    {/* Real bug found here: this whole grid used to be
                        dimmed AND pointerEvents="none" whenever isLight was
                        true — meaning renderBaseSwatch's careful dark→light
                        id mapping above was completely unreachable while in
                        Light Mode. The only way to change hue was to flip
                        back to dark, pick a swatch, then flip light mode
                        back on — exactly "light mode is locked, can only
                        change by picking a dark color then switching."
                        Nothing else needed to change; the mapping logic was
                        already correct, this container was just blocking
                        all touches from ever reaching it. */}
                    <View style={{ paddingTop: 0, paddingBottom: 16, paddingHorizontal: 16 }}>
                        <View style={s.swatchRow}>
                            {baseEntries.map(renderBaseSwatch)}
                        </View>
                    </View>
                </Section>

                <Section title="Custom Background" simple>
                    <View style={s.toggleRow}>
                        <View style={{ flex: 1 }}>
                            <Text style={s.toggleLabel}>Use Background Image</Text>
                            <Text style={s.toggleSub}>Use an image</Text>
                        </View>
                        <LiveSwitch value={backgroundImageEnabled} onValueChange={held(v => {
                            if (v && !backgroundImageUri) { pickBackgroundImage(); return; }
                            setBackgroundImageEnabled(v);
                        })}
                            trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                    </View>
                    <View style={{ flexDirection: 'row', paddingHorizontal: 24, paddingTop: 0, paddingBottom: 16, gap: 10 }}>
                        <TouchableOpacity onPress={pickBackgroundImage} style={[s.sortChip, { backgroundColor: theme.accent }]}>
                            <Text style={[s.sortChipText, { color: theme.onAccent }]}>
                                {backgroundImageUri ? 'Change Image' : 'Choose Image'}
                            </Text>
                        </TouchableOpacity>
                        {!!backgroundImageUri && (
                            <TouchableOpacity onPress={() => { setBackgroundImageEnabled(false); deleteStoredImage(backgroundImageUri); setBackgroundImageUri(null); }} style={s.sortChip}>
                                <Text style={s.sortChipText}>Remove</Text>
                            </TouchableOpacity>
                        )}
                    </View>
                </Section>

                </>)}

                <GroupHeader title="Siri" onReset={() => askGroupReset('siri', 'Siri')} hidden={isHidden('siri')} onToggleHidden={() => toggleGroupHidden('siri')} />
                {!isHidden('siri') && (<>

                {/* Settings for the Siri / Shortcuts commands (App Intents). Saved in the app and mirrored to the native
                     side (utils/siri.js), because a command can run while the app itself is not open. Off by default. */}
                <Section title="Siri">
                    {toggle('Siri', 'Control SySlate by voice or Shortcuts. Shares song, artist and playlist names with Siri', siri.enabled, (v) => setSiri('enabled', v), true)}
                    <View pointerEvents={siri.enabled ? 'auto' : 'none'} style={{ opacity: siri.enabled ? 1 : 0.4 }}>
                        {toggle('Allow on Lock Screen', 'Play and queue by name while locked', siri.locked, (v) => setSiri('locked', v))}
                    </View>
                    <View style={{ paddingHorizontal: 16, paddingBottom: 14 }}>
                        <Text style={s.locNote}>Needs iOS 16 and a SideStore install. Does not work in LiveContainer.</Text>
                        <Text style={s.locNote}>Try "Play a song in SySlate", "Queue a playlist in SySlate" or "What's playing in SySlate".</Text>
                    </View>
                </Section>

                </>)}

                <GroupHeader title="Syncing" hidden={isHidden('sync')} onToggleHidden={() => toggleGroupHidden('sync')} />
                {!isHidden('sync') && (<>
                <Section title="Syncing">
                    <SyncSection />
                </Section>
                </>)}

                <GroupHeader title="Library" onReset={() => askGroupReset('library', 'Library')} hidden={isHidden('library')} onToggleHidden={() => toggleGroupHidden('library')} />
                {!isHidden('library') && (<>

                {/* Splits a tag's artist field into individual artists on this
                     character before display/search, so "Artist A; Artist B"
                     shows and searches as two artists instead of one long
                     string. 'None' turns splitting off entirely — the tag
                     displays exactly as stored, same as before this setting
                     existed. Defaults to ';' (see getArtistSeparator's own
                     comment for why that's the safe default) — songs with no
                     separator character in their tag are never affected by
                     this setting either way. */}
                <Section title="Artists & Albums">
                    <SubGroup title="Multiple Artists" first>
                    <View style={s.settingHeader}>
                        <Text style={s.toggleLabel}>Artist Separator</Text>
                        <Text style={s.toggleSub}>Select every separator your files use</Text>
                    </View>
                    <View style={s.sortRow}>
                        {ARTIST_SEPARATORS.map(opt => {
                            // Multi-select now (a library can genuinely mix
                            // more than one separator convention) — 'None'
                            // is the one mutually-exclusive option, since it
                            // means "don't split at all" and picking it
                            // alongside a real separator wouldn't make
                            // sense. Selecting 'None' clears everything
                            // else; selecting any real separator while
                            // 'None' is active drops 'None'.
                            const selected = opt.id === 'none'
                                ? artistSeparator.includes('none') || artistSeparator.length === 0
                                : artistSeparator.includes(opt.id);
                            return (
                                <TouchableOpacity
                                    key={opt.id}
                                    style={[s.sortChip, selected && { backgroundColor: theme.accent }]}
                                    onPress={() => {
                                        if (opt.id === 'none') {
                                            setArtistSeparator(['none']);
                                            return;
                                        }
                                        const withoutNone = artistSeparator.filter(sep => sep !== 'none');
                                        setArtistSeparator(
                                            withoutNone.includes(opt.id)
                                                ? withoutNone.filter(sep => sep !== opt.id)
                                                : [...withoutNone, opt.id]
                                        );
                                    }}
                                >
                                    <Text style={[s.sortChipText, selected && { color: theme.onAccent }]}>
                                        {opt.label}
                                    </Text>
                                </TouchableOpacity>
                            );
                        })}
                    </View>

                    {/* Separate from the separator picker above — that
                         controls what counts as a split point in the raw
                         tag; this controls how the split artists get
                         re-joined for display. Applies in-app everywhere
                         formatArtists is used (Player, queue, playlist and
                         All Songs rows) and to the lock-screen/Bluetooth/
                         CarPlay "Now Playing" artist (pushed from
                         PlaybackContext). Only the first two artists are
                         shown, then "...", so a long credit list never gets
                         cut off halfway through a name. */}
                    <View style={[s.settingHeader, { marginTop: 14 }]}>
                        <Text style={s.toggleLabel}>Artist Display Format</Text>
                        <Text style={s.toggleSub}>How multiple artists display</Text>
                    </View>
                    <View style={s.sortRow}>
                        {[
                            { id: 'comma', label: 'A, B' },
                            { id: 'ampersand', label: 'A & B' },
                            { id: 'slash', label: 'A / B' },
                        ].map(opt => (
                            <TouchableOpacity
                                key={opt.id}
                                style={[s.sortChip, artistDisplayJoin === opt.id && { backgroundColor: theme.accent }]}
                                onPress={() => setArtistDisplayJoin(opt.id)}
                            >
                                <Text style={[s.sortChipText, artistDisplayJoin === opt.id && { color: theme.onAccent }]}>
                                    {opt.label}
                                </Text>
                            </TouchableOpacity>
                        ))}
                    </View>
                    </SubGroup>
                    <SubGroup title="Album From Folder Name">
                    <View style={s.toggleRow}>
                        <View style={{ flex: 1 }}>
                            <Text style={s.toggleLabel}>Use Folder Name for Album</Text>
                            <Text style={s.toggleSub}>Instead of the Album tag</Text>
                        </View>
                        <LiveSwitch value={albumFromFolder} onValueChange={held(v => { setAlbumFromFolderState(v); setAlbumFromFolder(v); })}
                            trackColor={{ false: '#222', true: theme.accent }} thumbColor="#fff" />
                    </View>
                    </SubGroup>
                </Section>

                {/* Off by default: a real ALBUM tag (when tags.js finds one)
                     is normally more accurate than a folder name, so it wins
                     by default now that tags are actually read. Flip this on
                     to go back to how it worked before — folder name always
                     wins, real tag ignored for this field specifically —
                     for anyone whose library is organized by folder more
                     meaningfully than its actual tags are filled in. */}
                {/* 5. Music location */}
                {/* 6. Rescan */}
                <Section title="Music & Library">
                    <SubGroup title="Library" first>
                    <TouchableOpacity style={s.row} onPress={importSongsFlow}>
                        <Text style={s.rowLabel}>Import Songs</Text>
                        <Text style={s.rowSub}>Pick files if Documents is unreachable</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.row} onPress={importFolderFlow}>
                        <Text style={s.rowLabel}>Import Folder</Text>
                        <Text style={s.rowSub}>Folder / Playlist / Song. Each folder becomes a playlist</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.row} onPress={syncFolderFlow}>
                        <Text style={s.rowLabel}>Sync Folder</Text>
                        <Text style={s.rowSub}>Import, plus update changed and remove missing songs</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.row} onPress={reload}>
                        <Text style={s.rowLabel}>Rescan Music</Text>
                        <Text style={s.rowSub}>Re-reads all folders</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.row} onPress={() => Alert.alert(
                        'Reset Playlist Screen?',
                        'This removes every playlist cover picture, puts the playlists back in alphabetical order and resets the layout to the default list. Your music is not touched.',
                        [
                            { text: 'Cancel', style: 'cancel' },
                            { text: 'Reset', style: 'destructive', onPress: async () => { await resetPlaylistScreen(); reload(); } },
                        ],
                    )}>
                        <Text style={s.rowLabel}>Reset Playlist Screen</Text>
                        <Text style={s.rowSub}>Remove covers, sort A to Z, default layout</Text>
                    </TouchableOpacity>
                    </SubGroup>
                    <SubGroup title="Music Location">
                    <View style={s.locBlock}>
                        <Text style={s.locHeading}>Works on any install</Text>
                        <Text style={s.locBody}>
                            Library → Sync Folder (or Import Folder) copies music in from Files, iCloud or anywhere, so you never have to open the Documents folder below.
                        </Text>
                    </View>
                    {(showBoth || isLiveContainer) && (
                        <View style={s.locBlock}>
                            <Text style={s.locHeading}>If using LiveContainer</Text>
                            <Text style={s.locBody}>
                                Files → On My iPhone → LiveContainer → Data → Application → {lcId || "(a folder with a long ID: SySlate's)"} → Documents
                            </Text>
                            <Text style={[s.locNote, { marginTop: 6 }]}>
                                Start at On My iPhone in the Files app (a file manager like Filza is not needed). If LiveContainer shows
                                under another name there, open that one. If SySlate was moved to LiveContainer's shared storage, its
                                folder is not shown in Files; Sync Folder / Import Songs still work.
                            </Text>
                        </View>
                    )}
                    {showNormal && (
                        <View style={s.locBlock}>
                            <Text style={s.locHeading}>If installed normally (AltStore, SideStore, a signed IPA)</Text>
                            <Text style={s.locBody}>
                                Files → On My iPhone → SySlate
                            </Text>
                        </View>
                    )}
                    <View style={[s.locBlock, { borderBottomWidth: 0 }]}>
                        <Text style={s.locHeading}>This install's actual path</Text>
                        <Text style={[s.locPath, { color: theme.accent }]} selectable>
                            {(scanPath ?? '').replace('file://', '')}
                        </Text>
                        <Text style={s.locNote}>Folders become playlists. Files in the root appear in All Songs.</Text>
                        {!!scanError && (
                            <Text style={[s.locNote, { color: '#dc6262', marginTop: 10 }]} selectable>
                                Scan diagnostic: {scanError}
                            </Text>
                        )}
                    </View>
                    </SubGroup>
                </Section>

                </>)}

                <GroupHeader title="Data" hidden={isHidden('data')} onToggleHidden={() => toggleGroupHidden('data')} />
                {!isHidden('data') && (<>

                <Section title="Listening Stats" simple>
                    <TouchableOpacity style={s.row} onPress={() => navigation.navigate('Stats')}>
                        <Text style={s.rowLabel}>View Listening Stats</Text>
                        <Text style={s.rowSub}>Plays, hours, top songs and artists</Text>
                    </TouchableOpacity>
                    {(mode !== 'simple' || !!q) && (<>
                    <TouchableOpacity style={s.row} onPress={askResetPlayCounts}>
                        <Text style={s.rowLabel}>Reset Play Counts</Text>
                        <Text style={s.rowSub}>Reset to 0. Can be undone</Text>
                    </TouchableOpacity>
                    {pcUndo ? (
                        <TouchableOpacity style={s.row} onPress={askRestorePlayCounts}>
                            <Text style={s.rowLabel}>Restore Play Counts</Text>
                            <Text style={s.rowSub}>Bring back the counts from before the last reset ({pcUndo.songs} songs)</Text>
                        </TouchableOpacity>
                    ) : null}
                    </>)}
                </Section>

                <Section title="Backup & Restore">
                    <TouchableOpacity style={s.row} onPress={async () => { try { await autoBackupNow(); Alert.alert('Done', 'Settings backed up. The last 3 copies are kept.'); } catch (e) { Alert.alert('Backup failed', String(e?.message)); } }}>
                        <Text style={s.rowLabel}>Back Up Now</Text>
                        <Text style={s.rowSub}>Also runs about daily</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={[s.row, { borderTopWidth: 1, borderTopColor: base.border }]} onPress={askRestoreBackup}>
                        <Text style={s.rowLabel}>Restore a Backup</Text>
                        <Text style={s.rowSub}>Last 3 copies</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.row} onPress={async () => {
                        try { const json = await exportAllSettings(); await Share.share({ message: json, title: 'SySlate Settings' }); }
                        catch (e) { Alert.alert('Export failed', String(e?.message)); }
                    }}>
                        <Text style={s.rowLabel}>Export Settings</Text>
                        <Text style={s.rowSub}>Share settings as text</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.row} onPress={() => { setImportText(''); setImportFile(null); setShowImport(true); }}>
                        <Text style={s.rowLabel}>Import Settings</Text>
                        <Text style={s.rowSub}>Paste to restore</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.row} onPress={async () => {
                        try {
                            const r = await exportPicturesFile();
                            await Share.share({ url: r.uri, title: 'SySlate Pictures' });
                        } catch (e) { Alert.alert('Export failed', String(e?.message)); }
                    }}>
                        <Text style={s.rowLabel}>Export Covers & Background</Text>
                        <Text style={s.rowSub}>Share as a file</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={s.row} onPress={() => { picTextRef.current = ''; setPicHasText(false); setShowPicImport(true); }}>
                        <Text style={s.rowLabel}>Import Covers & Background</Text>
                        <Text style={s.rowSub}>From a file or pasted text</Text>
                    </TouchableOpacity>
                </Section>

                {/* No Xcode on a GH-Actions/sideloaded build means every
                    [RAMP-DEBUG]/[SEEK-DEBUG] console line so far has been
                    invisible — this is the way in to actually see them. */}
                <Section title="Reset">
                    <TouchableOpacity style={[s.resetRow, { borderTopWidth: 0 }]} onPress={resetEverything} activeOpacity={0.6}>
                        <Text style={[s.resetText, { color: theme.accent }]}>Reset All Settings to Default</Text>
                    </TouchableOpacity>
                </Section>

                <Section title="Debug">
                    <TouchableOpacity style={s.row} onPress={() => navigation.navigate('DebugLog')}>
                        <Text style={s.rowLabel}>Debug Log</Text>
                        <Text style={s.rowSub}>Console output from this session</Text>
                    </TouchableOpacity>
                </Section>

                </>
                )}

            </SettingsViewCtx.Provider>
                </View>
            </ScrollView>
                </>
            )}

            {/* This was still commented out even after the EQ Presets *list*
                section above got un-hidden — "+ Add Custom Preset" flipped
                showNewEQ to true, but the sheet it's supposed to open was
                dead code, so nothing ever appeared. That's the actual
                "adding a custom preset doesn't work" bug. */}
            <BottomSheet visible={showNewEQ} onClose={closeEQSheet} expandable guard={eqSheet.guard} header={<Text style={[s.sheetTitle, { paddingHorizontal: 24 }]}>{editingId ? 'Edit EQ Preset' : 'New EQ Preset'}</Text>}
                footer={(
                    <View>
                        {editingIsBuiltIn && !!eqOverrides[editingId] && (
                            <TouchableOpacity style={[s.resetBtn, { borderColor: base.border, marginTop: 0 }]} onPress={resetEditingPresetToDefault}>
                                <Text style={[s.resetBtnText, { color: base.textFaint }]}>Reset to Default</Text>
                            </TouchableOpacity>
                        )}
                        <TouchableOpacity style={[s.saveBtn, { backgroundColor: theme.accent, marginTop: 0 }]} onPress={savePreset}>
                            <Text style={[s.saveBtnText, { color: theme.onAccent }]}>{editingId ? 'Save Changes' : 'Save Preset'}</Text>
                        </TouchableOpacity>
                    </View>
                )}>
                <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={{ flex: 1, paddingHorizontal: 20 }}>
                    {editingIsBuiltIn ? (
                        // Built-in presets keep their fixed name — editing
                        // overwrites its bands, not its identity — so this
                        // is a plain label, not an editable field.
                        <View style={[s.nameInput, { borderColor: base.border }]}>
                            <Text style={{ color: base.textFaint, fontSize: 15 }}>{newName}</Text>
                        </View>
                    ) : (
                        <TextInput
                            style={[s.nameInput, { borderColor: theme.accent }]}
                            value={newName} onChangeText={setNewName}
                            placeholder="Preset name..." placeholderTextColor="#444"
                        />
                    )}
                    <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} scrollEventThrottle={16} scrollEnabled={!eqSheet.contentDragging}
                        onScroll={(e) => { eqSheet.guard.current.atTop = e.nativeEvent.contentOffset.y <= 2; }}>
                        {/* Per direct feedback: premade preset bands should
                            not be draggable at all — bands are only ever
                            editable for a genuine custom preset now.
                            (Built-ins previously wrote a per-id override on
                            drag via eqOverrides; that mechanism still exists
                            for now — see resetEditingPresetToDefault below —
                            but nothing can create a NEW override anymore.) */}
                        {/* Same graphical editor as Advanced EQ, on the fixed
                            10 basic bands: drag a dot vertically to set that
                            band's gain (±6 dB, 0.1 dB snap). The stored preset
                            is still the same 10-value `bands` array. Premade
                            presets show their dots but stay fixed. */}
                        <View style={{ marginBottom: 8 }}>
                            <EQGraph
                                bands={basicGraphBands}
                                base={base}
                                accent={theme.accent}
                                disabled={editingIsBuiltIn}
                                onPreview={previewBasicBands}
                                onCommit={commitBasicGain}
                            />
                        </View>
                        <View style={s.bandRow}>
                            <Text style={[s.bandHz, { color: theme.accent, fontWeight: '700' }]}>Pre</Text>
                            <PureSlider
                                style={{ flex: 1, marginHorizontal: 8 }}
                                minimumValue={PRE_MIN} maximumValue={PRE_MAX} step={0.1} value={newPre}
                                onValueChange={v => setNewPre(clampPre(v))}
                                onSlidingComplete={v => { const c = clampPre(v); setNewPre(c); if (editingId && eqPresetId === editingId) AudioEngine.setPreAmp(c).catch(() => { }); }}
                                minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent}
                            />
                            <Text style={s.bandVal}>{newPre > 0 ? '+' : ''}{newPre.toFixed(1)}</Text>
                        </View>
                    </ScrollView>
                </KeyboardAvoidingView>
            </BottomSheet>

            <BottomSheet visible={showPicImport} onClose={() => { Keyboard.dismiss(); setShowPicImport(false); }}
                footer={(
                    <TouchableOpacity disabled={!picHasText} style={[s.saveBtn, { backgroundColor: theme.accent, marginTop: 0, opacity: picHasText ? 1 : 0.4 }]} onPress={importPicturesFromText}>
                        <Text style={[s.saveBtnText, { color: theme.onAccent }]}>Import Pasted Pictures</Text>
                    </TouchableOpacity>
                )}>
                <View style={{ flex: 1, paddingHorizontal: 20 }} onTouchEnd={() => Keyboard.dismiss()}>
                    <Text style={s.sheetTitle}>Import Covers & Background</Text>
                    <Text style={{ color: base.textFaint, fontSize: 13, marginBottom: 14 }}>Choose the exported file.</Text>
                    <TouchableOpacity onPress={() => { Keyboard.dismiss(); importPicturesFromFile(); }} style={{ borderWidth: 1, borderColor: theme.accent, borderRadius: corner('button', 14), paddingVertical: 14, alignItems: 'center' }}>
                        <Text style={{ color: theme.accent, fontSize: 15, fontWeight: '700' }}>Choose File</Text>
                    </TouchableOpacity>
                    <Text style={{ color: base.textFaint, fontSize: 12, textAlign: 'center', marginVertical: 12 }}>or paste</Text>
                    <View onTouchEnd={(e) => e.stopPropagation()}>
                        <TextInput
                            style={[s.nameInput, { height: 110, textAlignVertical: 'top' }]}
                            onChangeText={(t) => { picTextRef.current = t; const has = t.trim().length > 0; if (has !== picHasText) setPicHasText(has); }}
                            placeholder="Paste the copied pictures here" placeholderTextColor={base.textFaint}
                            multiline autoCorrect={false} autoCapitalize="none"
                        />
                    </View>
                </View>
            </BottomSheet>

            <BottomSheet visible={showImport} guard={importSheet.guard} onClose={() => { Keyboard.dismiss(); setShowImport(false); }}
                footer={(
                    <TouchableOpacity disabled={!importFile && !importText.trim()} style={[s.saveBtn, { backgroundColor: theme.accent, marginTop: 0, opacity: (importFile || importText.trim()) ? 1 : 0.4 }]} onPress={async () => {
                        Keyboard.dismiss();
                        try {
                            await importAllSettings(importFile ? importFile.text : importText);
                            setShowImport(false);
                            Alert.alert('Done', 'Settings imported. Restart to see all changes.');
                        } catch { Alert.alert('Import failed', 'That is not a valid settings export.'); }
                    }}>
                        <Text style={[s.saveBtnText, { color: theme.onAccent }]}>Apply Settings</Text>
                    </TouchableOpacity>
                )}>
                {/* Tapping anywhere outside the text box closes the keyboard (it used to stay up and cover the Apply button). */}
                {/* A plain view that only listens (never takes the touch), so a drag still reaches the sheet's swipe-to-close,
                    and it is tall enough that the empty space below the contents counts too. A touch that ends anywhere but
                    on the text box closes the keyboard. */}
                <View
                    style={{ flex: 1, paddingHorizontal: 20 }}
                    onTouchEnd={() => Keyboard.dismiss()}
                >
                        <Text style={s.sheetTitle}>Import Settings</Text>
                        <Text style={{ color: base.textFaint, fontSize: 13, marginBottom: 14 }}>Choose an exported settings file, or paste its contents.</Text>
                        {importFile ? (
                            <View style={{ borderWidth: 1, borderColor: theme.accent, borderRadius: corner('button', 14), padding: 14, flexDirection: 'row', alignItems: 'center' }}>
                                <View style={{ flex: 1 }}>
                                    <Text style={{ color: base.text, fontSize: 15, fontWeight: '600' }} numberOfLines={1}>{importFile.name}</Text>
                                    <Text style={{ color: base.textFaint, fontSize: 12, marginTop: 2 }}>Ready to apply</Text>
                                </View>
                                <TouchableOpacity onPress={() => setImportFile(null)} hitSlop={{ top: 10, bottom: 10, left: 10, right: 10 }}>
                                    <Text style={{ color: theme.accent, fontSize: 14, fontWeight: '600' }}>Remove</Text>
                                </TouchableOpacity>
                            </View>
                        ) : (
                            <>
                                <TouchableOpacity onPress={() => { Keyboard.dismiss(); pickSettingsFile(); }} style={{ borderWidth: 1, borderColor: theme.accent, borderRadius: corner('button', 14), paddingVertical: 14, alignItems: 'center' }}>
                                    <Text style={{ color: theme.accent, fontSize: 15, fontWeight: '700' }}>Choose File</Text>
                                </TouchableOpacity>
                                <Text style={{ color: base.textFaint, fontSize: 12, textAlign: 'center', marginVertical: 12 }}>or paste</Text>
                                {/* a touch on the text box itself stays there: it must not close the keyboard it is opening */}
                                <View onTouchEnd={(e) => e.stopPropagation()}>
                                <TextInput
                                    style={[s.nameInput, { height: 110, textAlignVertical: 'top' }]}
                                    value={importText} onChangeText={setImportText}
                                    placeholder="Paste the exported text here" placeholderTextColor={base.textFaint}
                                    multiline autoCorrect={false} autoCapitalize="none"
                                />
                                </View>
                            </>
                        )}
                </View>
            </BottomSheet>
        </ScreenBackground>
        </TouchableWithoutFeedback>
    );
}

function GroupHeader({ title, onReset, hidden, onToggleHidden }) {
    const view = useContext(SettingsViewCtx);
    const { base, theme } = useTheme();
    const corner = useCorners();
    if (view.q || view.mode === 'simple') return null;
    return (
        <View style={{ marginTop: 26, marginBottom: 12, marginHorizontal: 20, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
            {/* Tap the name to fold the whole group up or open it again. */}
            <TouchableOpacity onPress={onToggleHidden} activeOpacity={0.6} hitSlop={{ top: 10, bottom: 10, left: 6, right: 20 }}
                style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: corner('button', 12), backgroundColor: base.surface, opacity: hidden ? 0.6 : 1 }}>
                <Text style={{ color: base.text, fontSize: 22, fontWeight: '700' }}>{title}</Text>
            </TouchableOpacity>
            {onReset && (
                <TouchableOpacity onPress={onReset} activeOpacity={0.6} hitSlop={{ top: 10, bottom: 10, left: 6, right: 6 }}
                    style={{ paddingHorizontal: 12, paddingVertical: 8, borderRadius: corner('button', 12), backgroundColor: base.surface }}>
                    <Text style={{ color: theme.accent, fontSize: 13, fontWeight: '700' }}>Reset</Text>
                </TouchableOpacity>
            )}
        </View>
    );
}

// Words each Section answers to in the search box (besides its title).

const SECTION_KW = {
    'EQ Presets': 'equalizer eq bass treble sound tone advanced custom parametric graphic q factor frequency band import export autoeq apo preset share pre-amp preamp gain',
    'Specialized EQs': 'eq equalizer playlist song assign override different layer specialized',
    'Volume Leveling': 'volume normalize normalization loudness match songs even out both off replaygain tag pre-amp preamp gain',
    'Crossfade & Fades': 'crossfade fade ramp pause play skip transition silence trim end of song',
    'Shuffle': 'shuffle random smart dumb cycle order playback',
    'Queue': 'queue up next priority playback keep switching playlists',
    'Song Lists': 'songs covers play count rounded list queue player artwork visualizer visualiser bars animation equalizer',
    'All Songs Screen': 'all songs eq queue buttons top bar',
    'Playlists Screen': 'playlists layout reload track count titles cards arrow grid list buttons',
    'Playlist Screen': 'playlist back search eq queue cover play shuffle buttons header',
    'Player': 'player buttons speed sleep timer eq queue shuffle loop cover lyrics disc vinyl cd dj scratch rpm auto show opens spin touch',
    'Previous Button': 'previous back restart threshold window rewind',
    'Spatial': 'spatial width wide stereo mono balance left right pan skew',
    'Look': 'shadow outline border looks style cover pill mini player minimal soft outlined bold shape corners sharp default round status bar pictures screen awake top bar bottom bar tab color transparent',
    'Haptics': 'haptics vibration vibrate feedback buzz taps',
    'Accent Color': 'accent color theme',
    'Base Color': 'base color dark light theme',
    'App Icon': 'app icon home screen',
    'Custom Background': 'background image picture wallpaper',
    'Artists & Albums': 'artists separator split join format album folder name',
    'Music & Library': 'music location folder path files library rescan refresh scan iphone slow lag fast battery',
    'Listening Stats': 'stats listening plays most played hours top counts reset restore undo',
    'Backup & Restore': 'backup restore export import settings covers pictures auto transfer',
    'Syncing': 'sync syncing device devices pair pairing remote control live lyrics offline transfer musicsync qr code',
    'Reset': 'reset defaults all settings',
    'Debug': 'debug log',
};
const SECTION_TITLES = Object.keys(SECTION_KW);
const sectionMatches = (title, q) => {
    const hay = (title + ' ' + (SECTION_KW[title] || '')).toLowerCase();
    return q.split(/\s+/).filter(Boolean).every(w => hay.includes(w));
};
const SettingsViewCtx = React.createContext({ mode: 'advanced', q: '' });

// Kept so the blocks inside a Section stay grouped in the code; it shows no
// heading of its own (a part that needs a heading is its own Section).
function SubGroup({ children }) {
    return <>{children}</>;
}

// `simple`: also shown in the Simple view. `only="simple"`: shown only there.
function Section({ title, children, simple, only }) {
    const { base } = useTheme();
    const { mode, q } = useContext(SettingsViewCtx);
    const corner = useCorners();
    const s = useMemo(() => makeStyles(base, corner), [base, corner]);
    if (q) { if (only === 'simple' || !sectionMatches(title, q)) return null; }
    else if (only === 'simple') { if (mode !== 'simple') return null; }
    else if (mode === 'simple' && !simple) return null;
    return (
        <View style={s.section}>
            {/* Small backing chip behind the label, same fill as the section
                body below it — otherwise the label is bare text straight over
                whatever's behind the screen (including a custom background
                image, where it was reported as barely readable). */}
            <View style={[s.sectionLabelWrap, { backgroundColor: base.surface }]}>
                <Text style={s.sectionLabel}>{title}</Text>
            </View>
            <View style={[s.sectionBody, { backgroundColor: base.surface, borderColor: base.border }]}>
                {children}
            </View>
        </View>
    );
}

const HIT = { top: 12, bottom: 12, left: 12, right: 12 };

const makeStyles = (base, corner = (_kind, fallback) => fallback) => StyleSheet.create({
    container: { flex: 1 },
    modeBar: { flexDirection: 'row', marginHorizontal: 20, marginTop: 14, marginBottom: 10, padding: 4, borderRadius: corner('group', 14), backgroundColor: base.surface },
    modeBtn: { flex: 1, alignItems: 'center', paddingVertical: 9, borderRadius: corner('button', 11) },
    modeBtnText: { color: base.text, fontSize: 14, fontWeight: '700' },
    searchBox: { marginHorizontal: 20, marginBottom: 16, borderRadius: corner('search', 12), backgroundColor: base.surface, paddingHorizontal: 14 },
    searchInput: { color: base.text, fontSize: 15, paddingVertical: 11, paddingRight: 32 },
    clearBtn: { position: 'absolute', right: 8, top: 0, bottom: 0, width: 24, justifyContent: 'center', alignItems: 'center' },
    clearBtnText: { fontSize: 14, fontWeight: '700' },
    noMatch: { color: base.textFaint, textAlign: 'center', marginTop: 20, fontSize: 14 },
    resetRow: { borderTopWidth: 1, paddingVertical: 14, paddingHorizontal: 16, alignItems: 'center' },
    resetText: { color: base.textFaint, fontSize: 14, fontWeight: '600' },
    // Same numbers as the Playlists and All Songs top bars (title row 40 tall,
    // 8 in from the sides plus 16 for the title, bar bottom at the same spot).
    header: { paddingTop: TOP_PAD, paddingHorizontal: 8, paddingBottom: 8 + TOP_FADE, zIndex: 5 },
    titleBox: { height: 40, marginLeft: 16, justifyContent: 'center' },
    title: { color: base.text, fontSize: 28, fontWeight: '700' },
    section: { marginBottom: 24 },
    sectionLabelWrap: { alignSelf: 'flex-start', marginLeft: 24, marginBottom: 6, paddingHorizontal: 10, paddingVertical: 3, borderRadius: corner('chip', 6) },
    sectionLabel: { color: base.textDim, fontSize: 11, fontWeight: '600', letterSpacing: 1, textTransform: 'uppercase' },
    sectionBody: { backgroundColor: base.surface, borderTopWidth: 1, borderBottomWidth: 1, borderColor: base.border, borderRadius: corner('group', 0), ...(corner('group', 0) > 0 ? { overflow: 'hidden' } : {}) },
    row: { paddingVertical: 16, paddingHorizontal: 24, borderBottomWidth: 1, borderBottomColor: base.border },
    rowLabel: { color: base.text, fontSize: 15, fontWeight: '500' },
    rowSub: { color: base.textFaint, fontSize: 12, marginTop: 3 },
    modeRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 16, paddingHorizontal: 24, borderBottomWidth: 1, borderBottomColor: base.border },
    modeLabel: { color: base.text, fontSize: 15, fontWeight: '500' },
    modeSub: { color: base.textFaint, fontSize: 12, marginTop: 2 },
    radio: { width: 22, height: 22, borderRadius: 11, borderWidth: 2, borderColor: base.border },
    sliderSub: { color: base.textDim, fontSize: 13, fontWeight: '700', paddingHorizontal: 24, paddingTop: 14 },
    sliderNote: { color: base.textFaint, fontSize: 12, paddingHorizontal: 24, marginTop: 2 },
    sliderVal: { fontSize: 22, fontWeight: '700', textAlign: 'center', marginTop: 6 },
    // Matches sliderSub/sliderNote/sliderEnds' paddingHorizontal (24) — was
    // 16, meaning the slider extended 8px further out on each side than the
    // text above and below it, instead of lining up with the same margin.
    slider: { marginHorizontal: 24, marginTop: 2 },
    sliderEnds: { flexDirection: 'row', justifyContent: 'space-between', paddingHorizontal: 24, paddingBottom: 12 },
    sliderEnd: { color: base.textFaint, fontSize: 11 },
    toggleRow: { flexDirection: 'row', alignItems: 'center', padding: 18, paddingHorizontal: 24, borderTopWidth: 1, borderTopColor: base.border },
    toggleLabel: { color: base.text, fontSize: 15, fontWeight: '500' },
    toggleSub: { color: base.textFaint, fontSize: 12, marginTop: 3 },
    // Header block for a multi-option setting (chips/slider below, so it
    // can't collapse into a single toggleRow) — same label/sub typography
    // and left inset as toggleRow, just without the switch on the right.
    settingHeader: { paddingHorizontal: 24, paddingTop: 16, paddingBottom: 6 },
    swatchRow: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between', rowGap: SWATCH_GAP },
    // Matches the sort-chip pattern used in All Songs / Playlist Detail —
    // same shape, same interaction, for the same kind of "pick one of a
    // few options" control.
    sortRow: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 24, paddingTop: 14, paddingBottom: 16, gap: 8 },
    chipNote: { color: base.textFaint, fontSize: 12, paddingHorizontal: 24, marginTop: -6, paddingBottom: 14, lineHeight: 17 },
    sortChip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: corner('chip', 20), backgroundColor: base.border },
    sortChipText: { color: base.textDim, fontSize: 13, fontWeight: '600' },
    swatch: { justifyContent: 'center', alignItems: 'center' },
    swatchActive: { borderWidth: 3, borderColor: base.text },
    // Explicit fixed widths for the checkbox/delete-✕ instead of letting
    // them size from content — with a delete icon now potentially sharing
    // the same half-width chip as a checkbox + name (customs didn't
    // previously need to fit all three in 50% width, only checkbox+name
    // did), an unconstrained icon width was the main way this could start
    // wrapping/overlapping onto two lines depending on name length. The
    // name itself gets flex:1 on its own wrapping TouchableOpacity so it's
    // the only element that ever shrinks/truncates (numberOfLines={1}),
    // never the checkbox or delete icon.
    eqGrid: { flexDirection: 'row', flexWrap: 'wrap', paddingVertical: 8, paddingHorizontal: 8 },
    eqChip: { width: '50%', flexDirection: 'row', alignItems: 'center', paddingVertical: 10, paddingHorizontal: 12, minHeight: 40 },
    checkWrapGrid: { width: 22, marginRight: 10 },
    eqChipNameWrap: { flex: 1, paddingRight: 4 },
    eqChipName: { color: base.text, fontSize: 14 },
    checkbox: { width: 22, height: 22, borderRadius: 6, borderWidth: 2, justifyContent: 'center', alignItems: 'center' },
    eqDelWrap: { width: 22, alignItems: 'center' },
    eqDel: { color: base.textFaint, fontSize: 15 },
    addBtn: { margin: 14, padding: 16, borderRadius: corner('button', 12), borderWidth: 1.5, alignItems: 'center' },
    addBtnText: { fontSize: 15, fontWeight: '600' },
    eqButtonRow: { flexDirection: 'row' },
    eqButtonHalf: { flex: 1, margin: 7 },
    locBlock: { padding: 16, paddingHorizontal: 20, borderBottomWidth: 1, borderBottomColor: base.border },
    locHeading: { color: base.textDim, fontSize: 12, fontWeight: '700', marginBottom: 4 },
    locBody: { color: base.textFaint, fontSize: 13, lineHeight: 20 },
    locPath: { fontSize: 11, marginTop: 4, lineHeight: 16 },
    locNote: { color: base.textFaint, fontSize: 11, marginTop: 8, lineHeight: 16 },
    sheetTitle: { color: base.text, fontSize: 16, fontWeight: '700', marginBottom: 4 },
    nameInput: { backgroundColor: base.border, borderRadius: corner('input', 10), padding: 14, color: base.text, fontSize: 15, borderWidth: 1, marginBottom: 12 },
    bandRow: { flexDirection: 'row', alignItems: 'center', marginVertical: 2 },
    bandHz: { color: base.textFaint, fontSize: 11, width: 36, textAlign: 'right', marginRight: 4 },
    bandVal: { color: base.textDim, fontSize: 11, width: 40, textAlign: 'right' },
    saveBtn: { borderRadius: corner('button', 14), padding: 16, alignItems: 'center', marginTop: 14 },
    saveBtnText: { fontSize: 16, fontWeight: '700' },
    resetBtn: { borderRadius: corner('button', 14), padding: 14, alignItems: 'center', marginTop: 10, borderWidth: 1 },
    resetBtnText: { fontSize: 14, fontWeight: '600' },
});
