import React, { useEffect, useState } from 'react';
import { View, Text, StyleSheet, ScrollView } from 'react-native';
import PureSlider from './PureSlider';
import { usePlayback } from '../context/PlaybackContext';
import { useTheme } from '../context/ThemeContext';
import BottomSheet, { useSheetGuard } from './BottomSheet';
import { useCorners } from '../utils/corners';
import { TouchableOpacity } from './Touchable';

const DURATIONS = [15, 30, 45, 60, 90];

function formatCustom(min) {
    const h = Math.floor(min / 60);
    const m = min % 60;
    if (h === 0) return `${m} min`;
    return m === 0 ? `${h} h` : `${h} h ${m} min`;
}

function formatRemaining(ms) {
    const totalSec = Math.max(0, Math.ceil(ms / 1000));
    const mm = Math.floor(totalSec / 60);
    const ss = totalSec % 60;
    return `${mm}:${String(ss).padStart(2, '0')}`;
}

// A soft accent wash for the "active" card; falls back to the border colour if the accent is not a plain #rrggbb.
const tint = (c, fallback) => (typeof c === 'string' && /^#[0-9a-f]{6}$/i.test(c) ? `${c}26` : fallback);

export default function SleepTimerSheet({ visible, onClose }) {
    const { theme, base } = useTheme();
    const corner = useCorners();
    const { sleepTimerEndAt, sleepAtTrackEnd, setSleepTimer, setSleepTimerAtTrackEnd, cancelSleepTimer } = usePlayback();
    const { guard, contentDragging } = useSheetGuard();
    const [now, setNow] = useState(Date.now());
    const [customOpen, setCustomOpen] = useState(false);
    const [customMin, setCustomMin] = useState(20);
    useEffect(() => { if (!visible) setCustomOpen(false); }, [visible]);

    // Only ticks while a duration timer is actually active and this sheet is
    // open — no reason to run a 1s interval in the background otherwise.
    // Refreshes immediately on start rather than waiting for the first
    // setInterval tick (which doesn't fire until a full second has already
    // passed) — that gap was what made the countdown look frozen at the
    // starting value for up to a second after opening the sheet.
    useEffect(() => {
        if (!visible || !sleepTimerEndAt) return;
        setNow(Date.now());
        const id = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(id);
    }, [visible, sleepTimerEndAt]);

    const active = !!sleepTimerEndAt || sleepAtTrackEnd;
    const cardR = corner('card', 14);

    return (
        <BottomSheet visible={visible} onClose={onClose} expandable guard={guard}
            header={(
                <View style={{ paddingHorizontal: 24 }}>
                    <Text style={[s.sheetTitle, { color: base.text, marginBottom: 6 }]}>Sleep Timer</Text>
                </View>
            )}
            footer={customOpen ? (
                <TouchableOpacity style={[s.startBtn, { backgroundColor: theme.accent, borderRadius: corner('button', 12) }]} onPress={() => { setSleepTimer(customMin); onClose(); }}>
                    <Text style={[s.startText, { color: theme.onAccent }]}>Start {formatCustom(customMin)}</Text>
                </TouchableOpacity>
            ) : null}>
            <ScrollView showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled"
                scrollEventThrottle={16} scrollEnabled={!contentDragging}
                onScroll={(e) => { guard.current.atTop = e.nativeEvent.contentOffset.y <= 2; }}
                contentContainerStyle={{ paddingHorizontal: 24, paddingTop: 4, paddingBottom: 24 }}>
                {active && (
                    <View style={[s.activeCard, { backgroundColor: tint(theme.accent, base.border), borderColor: theme.accent, borderRadius: cardR }]}>
                        <View style={{ flex: 1 }}>
                            <Text style={[s.activeLabel, { color: base.textDim }]}>{sleepAtTrackEnd ? 'Pausing' : 'Pausing in'}</Text>
                            <Text maxFontSizeMultiplier={1.15} style={[s.activeBig, { color: theme.accent }]} numberOfLines={1}>
                                {sleepAtTrackEnd ? 'End of this track' : formatRemaining(sleepTimerEndAt - now)}
                            </Text>
                        </View>
                        <TouchableOpacity style={[s.cancelBtn, { borderColor: theme.accent, borderRadius: corner('button', 999) }]} onPress={() => { cancelSleepTimer(); onClose(); }}>
                            <Text style={[s.cancelText, { color: theme.accent }]}>Cancel</Text>
                        </TouchableOpacity>
                    </View>
                )}

                <View style={s.grid}>
                    {DURATIONS.map(min => (
                        <TouchableOpacity key={min} activeOpacity={0.7}
                            style={[s.chip, { borderColor: base.border, borderRadius: cardR }]}
                            onPress={() => { setSleepTimer(min); onClose(); }}>
                            <Text maxFontSizeMultiplier={1.15} style={[s.chipNum, { color: base.text }]}>{min}</Text>
                            <Text maxFontSizeMultiplier={1.15} style={[s.chipUnit, { color: base.textDim }]}>min</Text>
                        </TouchableOpacity>
                    ))}
                    <TouchableOpacity activeOpacity={0.7}
                        style={[s.chip, { borderColor: customOpen ? theme.accent : base.border, backgroundColor: customOpen ? tint(theme.accent, 'transparent') : 'transparent', borderRadius: cardR }]}
                        onPress={() => setCustomOpen(o => !o)}>
                        <Text maxFontSizeMultiplier={1.15} style={[s.chipNum, { color: customOpen ? theme.accent : base.text }]}>···</Text>
                        <Text maxFontSizeMultiplier={1.15} style={[s.chipUnit, { color: customOpen ? theme.accent : base.textDim }]}>custom</Text>
                    </TouchableOpacity>
                </View>

                {customOpen && (
                    <View style={[s.customBox, { borderColor: base.border, borderRadius: cardR }]}>
                        <Text style={[s.customVal, { color: theme.accent }]}>{formatCustom(customMin)}</Text>
                        <PureSlider style={{ width: '100%', height: 40 }} minimumValue={1} maximumValue={180} step={1} value={customMin}
                            onValueChange={setCustomMin}
                            minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                        <View style={s.customEnds}><Text style={[s.customEnd, { color: base.textFaint }]}>1 min</Text><Text style={[s.customEnd, { color: base.textFaint }]}>3 h</Text></View>
                    </View>
                )}

                <TouchableOpacity activeOpacity={0.7}
                    style={[s.endRow, { borderColor: sleepAtTrackEnd ? theme.accent : base.border, borderRadius: cardR }]}
                    onPress={() => { setSleepTimerAtTrackEnd(); onClose(); }}>
                    <Text style={[s.endTitle, { color: sleepAtTrackEnd ? theme.accent : base.text }]}>End of current track</Text>
                    <Text style={[s.endSub, { color: base.textDim }]}>Pauses when this song finishes</Text>
                </TouchableOpacity>
            </ScrollView>
        </BottomSheet>
    );
}

const s = StyleSheet.create({
    sheetTitle: { fontSize: 18, fontWeight: '700' },
    sheetSub: { fontSize: 13, marginTop: 2, marginBottom: 6 },
    activeCard: { flexDirection: 'row', alignItems: 'center', paddingVertical: 14, paddingHorizontal: 16, borderWidth: 1, marginBottom: 14 },
    activeLabel: { fontSize: 12, letterSpacing: 0.4 },
    activeBig: { fontSize: 28, fontWeight: '700', marginTop: 2 },
    cancelBtn: { borderWidth: 1, paddingVertical: 8, paddingHorizontal: 16 },
    cancelText: { fontSize: 14, fontWeight: '700' },
    grid: { flexDirection: 'row', flexWrap: 'wrap', justifyContent: 'space-between' },
    chip: { width: '31.5%', borderWidth: 1, paddingVertical: 16, alignItems: 'center', marginBottom: 10 },
    chipNum: { fontSize: 24, fontWeight: '700' },
    chipUnit: { fontSize: 12, marginTop: 2 },
    customBox: { borderWidth: 1, paddingVertical: 14, paddingHorizontal: 16, marginBottom: 10, alignItems: 'stretch' },
    customVal: { fontSize: 22, fontWeight: '700', textAlign: 'center', marginBottom: 4 },
    customEnds: { flexDirection: 'row', justifyContent: 'space-between' },
    customEnd: { fontSize: 12 },
    endRow: { borderWidth: 1, paddingVertical: 14, paddingHorizontal: 16 },
    endTitle: { fontSize: 16, fontWeight: '600' },
    endSub: { fontSize: 12, marginTop: 2 },
    startBtn: { borderRadius: 12, paddingVertical: 12, alignItems: 'center' },
    startText: { fontSize: 15, fontWeight: '700' },
});
