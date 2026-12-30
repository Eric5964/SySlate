import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, ScrollView } from 'react-native';
import { usePlayback } from '../context/PlaybackContext';
import { useTheme } from '../context/ThemeContext';
import BottomSheet, { useSheetGuard } from './BottomSheet';
import PureSlider from './PureSlider';
import { useCorners } from '../utils/corners';
import { TouchableOpacity } from './Touchable';

const PRESETS = [0.5, 0.75, 1, 1.25, 1.5, 2];
const MIN_SPEED = 0.25;
const MAX_SPEED = 3;

// "1x", "1.25x", "0.5x" (no trailing zeros).
export function formatSpeed(rate) {
    const r = Math.round(rate * 100) / 100;
    return `${String(r)}×`;
}

// Playback speed keeps the pitch (the song gets faster or slower without
// sounding higher or lower). It is a per-session setting: it goes back to 1×
// when the app is reopened.
export default function PlaybackSpeedSheet({ visible, onClose }) {
    const { theme, base } = useTheme();
    const corner = useCorners();
    const { guard, contentDragging } = useSheetGuard();
    const { playbackRate, setPlaybackRate } = usePlayback();
    const [customOpen, setCustomOpen] = useState(false);
    const [custom, setCustom] = useState(playbackRate);
    useEffect(() => { if (!visible) setCustomOpen(false); }, [visible]);
    useEffect(() => { setCustom(playbackRate); }, [playbackRate, visible]);
    const isPreset = PRESETS.some(p => Math.abs(p - playbackRate) < 0.001);

    const cardR = corner('card', 14);
    const tint = (c, fb) => (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? `${c}26` : fb);

    return (
        <BottomSheet visible={visible} onClose={onClose} expandable guard={guard}
            header={(
                <View style={{ paddingHorizontal: 24 }}>
                    <Text style={[s.sheetTitle, { color: base.text }]}>Playback Speed</Text>
                    <Text style={[s.sheetSub, { color: base.textDim }]}>Now {formatSpeed(playbackRate)}, pitch stays the same</Text>
                </View>
            )}
            footer={customOpen ? (
                <TouchableOpacity style={[s.startBtn, { backgroundColor: theme.accent, borderRadius: corner('button', 12) }]} onPress={() => { setPlaybackRate(Math.round(custom * 100) / 100); onClose(); }}>
                    <Text style={[s.startText, { color: theme.onAccent }]}>Set {formatSpeed(custom)}</Text>
                </TouchableOpacity>
            ) : null}>
            <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled" scrollEventThrottle={16} scrollEnabled={!contentDragging}
                onScroll={(e) => { guard.current.atTop = e.nativeEvent.contentOffset.y <= 2; }}
                contentContainerStyle={{ paddingHorizontal: 24, paddingTop: 4, paddingBottom: 24 }}>
                <View style={s.grid}>
                    {PRESETS.map(p => {
                        const on = Math.abs(p - playbackRate) < 0.001;
                        return (
                            <TouchableOpacity key={p} activeOpacity={0.7}
                                style={[s.chip, { borderColor: on ? theme.accent : base.border, backgroundColor: on ? tint(theme.accent, 'transparent') : 'transparent', borderRadius: cardR }]}
                                onPress={() => { setPlaybackRate(p); onClose(); }}>
                                <Text maxFontSizeMultiplier={1.15} style={[s.chipNum, { color: on ? theme.accent : base.text }]}>{formatSpeed(p)}</Text>
                                {p === 1 ? <Text maxFontSizeMultiplier={1.15} style={[s.chipUnit, { color: on ? theme.accent : base.textDim }]}>normal</Text> : null}
                            </TouchableOpacity>
                        );
                    })}
                </View>
                <TouchableOpacity activeOpacity={0.7}
                    style={[s.customRow, { borderColor: customOpen || !isPreset ? theme.accent : base.border, borderRadius: cardR }]}
                    onPress={() => setCustomOpen(o => !o)}>
                    <Text style={[s.customTitle, { color: customOpen || !isPreset ? theme.accent : base.text }]}>
                        {!isPreset ? `Custom (${formatSpeed(playbackRate)})` : 'Custom speed'}
                    </Text>
                    <Text maxFontSizeMultiplier={1.15} style={[s.chipUnit, { color: base.textDim }]}>{MIN_SPEED}× to {MAX_SPEED}×</Text>
                </TouchableOpacity>
                {customOpen && (
                    <View style={[s.customBox, { borderColor: base.border, borderRadius: cardR }]}>
                        <Text style={[s.customVal, { color: theme.accent }]}>{formatSpeed(custom)}</Text>
                        <PureSlider style={{ width: '100%', height: 40 }} minimumValue={MIN_SPEED} maximumValue={MAX_SPEED} step={0.05} value={custom}
                            onValueChange={setCustom}
                            minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                        <View style={s.customEnds}><Text style={[s.customEnd, { color: base.textFaint }]}>{MIN_SPEED}×</Text><Text style={[s.customEnd, { color: base.textFaint }]}>{MAX_SPEED}×</Text></View>
                    </View>
                )}
            </ScrollView>
        </BottomSheet>
    );
}

const s = StyleSheet.create({
    sheetTitle: { fontSize: 18, fontWeight: '700' },
    sheetSub: { fontSize: 13, marginTop: 2, marginBottom: 6 },
    grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' },
    chip: { width: '31.5%', borderWidth: 1, paddingVertical: 16, alignItems: 'center', marginBottom: 10 },
    chipNum: { fontSize: 20, fontWeight: '700' },
    chipUnit: { fontSize: 12, marginTop: 2 },
    customRow: { borderWidth: 1, paddingVertical: 14, paddingHorizontal: 16, marginBottom: 10 },
    customTitle: { fontSize: 16, fontWeight: '600' },
    customBox: { borderWidth: 1, paddingVertical: 14, paddingHorizontal: 16, marginBottom: 10, alignItems: 'stretch' },
    customVal: { fontSize: 22, fontWeight: '700', textAlign: 'center', marginBottom: 4 },
    customEnds: { flexDirection: 'row', justifyContent: 'space-between' },
    customEnd: { fontSize: 12 },
    startBtn: { borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
    startText: { fontSize: 15, fontWeight: '700' },
});
