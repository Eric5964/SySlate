// Hands the settings and theme Picture in Picture draws with to services/pip.js. Draws nothing.
import { useEffect } from 'react';
import { usePreferences } from '../context/PreferencesContext';
import { useTheme } from '../context/ThemeContext';
import { isNeutralColor } from '../utils/color';
import { setPipOptions, stopPip } from '../services/pip';

export default function PipBridge() {
    const { pipContent, playerBtns, lyricsMode, lyricsGapSec, lyricsOffsetSec, artistSeparator, artistDisplayJoin, lyricsOverCover, coverUnderEffect } = usePreferences();
    const { theme, base } = useTheme();
    const neutral = isNeutralColor(theme.accent);
    const lit = neutral ? base.text : theme.accent;
    const dim = neutral ? base.textFaint : base.textDim;

    useEffect(() => {
        setPipOptions({
            mode: pipContent === 'cover' ? 'cover' : (lyricsOverCover ? 'both' : 'lyrics'),
            bg: base.bg, lit, dim, coverUnderEffect,
            lyricsOn: lyricsMode !== 'off', gapSec: lyricsGapSec, offsetSec: lyricsOffsetSec,
            separator: artistSeparator, join: artistDisplayJoin,
        });
    }, [pipContent, base.bg, lit, dim, lyricsOverCover, coverUnderEffect, lyricsMode, lyricsGapSec, lyricsOffsetSec, artistSeparator, artistDisplayJoin]);

    // Turning the button off closes the window: there would be no way left to close it from the app.
    useEffect(() => { if (!playerBtns.pip) stopPip(); }, [playerBtns.pip]);

    return null;
}
