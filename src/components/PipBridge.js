// Hands the settings and theme Picture in Picture draws with to services/pip.js. Draws nothing.
import { useEffect } from 'react';
import { PixelRatio, useWindowDimensions } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { usePreferences } from '../context/PreferencesContext';
import { useTheme } from '../context/ThemeContext';
import { isNeutralColor } from '../utils/color';
import { lyricMetrics } from '../utils/lyricSize';
import { useTopPad } from '../utils/layout';
import { setPipOptions, stopPip } from '../services/pip';

export default function PipBridge() {
    const {
        pipContent, playerBtns, lyricsMode, lyricsGapSec, lyricsOffsetSec, artistSeparator, artistDisplayJoin,
        lyricsOverCover, coverUnderEffect, showPlayerCover, lyricsSize, coverShape,
        vizMode, playerVizCover, playerVizBehind,
    } = usePreferences();
    const { theme, base } = useTheme();
    const neutral = isNeutralColor(theme.accent);
    const lit = neutral ? base.text : theme.accent;
    const dim = neutral ? base.textFaint : base.textDim;
    const insets = useSafeAreaInsets();
    const topPad = useTopPad(true);
    const { width: winW, height: winH } = useWindowDimensions();
    const P_W = Math.min(winW, winH);
    const P_H = Math.max(winW, winH);
    // The same cover size the Player uses, so PiP lays its lyrics out in the Player's own points.
    const COVER = P_W >= 600
        ? Math.round(Math.min(P_W - 56, P_H * 0.42, 560))
        : Math.round(Math.min(P_W - 56, Math.max(190, P_H - topPad - insets.bottom - 375)));
    const m = lyricMetrics(lyricsSize, PixelRatio.getFontScale());

    useEffect(() => {
        setPipOptions({
            mode: pipContent === 'cover' || pipContent === 'simple' ? pipContent : (lyricsOverCover ? 'both' : 'lyrics'),
            // Any visualizer switched on in the app (Player or song list) shows in PiP too.
            viz: playerVizCover || playerVizBehind || vizMode !== 'off',
            bg: base.bg, surface: base.surface, lit, dim, coverUnderEffect,
            showCover: showPlayerCover, coverShape, cover: COVER, topPad,
            lyricsFs: m.fs, lyricsLh: m.lh, lyricsMargin: m.margin, lyricsPadH: 6,
            lyricsOn: lyricsMode !== 'off', gapSec: lyricsGapSec, offsetSec: lyricsOffsetSec,
            separator: artistSeparator, join: artistDisplayJoin,
        });
    }, [pipContent, base.bg, base.surface, lit, dim, lyricsOverCover, coverUnderEffect, showPlayerCover, coverShape, COVER, topPad,
        m.fs, m.lh, m.margin, lyricsMode, lyricsGapSec, lyricsOffsetSec, artistSeparator, artistDisplayJoin, vizMode, playerVizCover, playerVizBehind]);

    // Turning the button off disarms PiP and closes the window if it is open.
    useEffect(() => { if (!playerBtns.pip) stopPip(); }, [playerBtns.pip]);

    return null;
}
