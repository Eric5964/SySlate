import React, { useEffect, useRef, useState } from 'react';
import { View, Text, ScrollView, TextInput, Alert, Share, KeyboardAvoidingView, Platform, StyleSheet } from 'react-native';
import BottomSheet from './BottomSheet';
import EQGraph from './EQGraph';
import PureSlider from './PureSlider';
import AudioEngine from '../native/AudioEngine';
import { useTheme } from '../context/ThemeContext';
import { usePlayback, applyEQPreset } from '../context/PlaybackContext';
import { usePreferences } from '../context/PreferencesContext';
import { getCustomEQ, clearCustomEQ, getCustomPresets, setCustomPresets, getEQOverrides, setEQOverrides, getBuiltinPreAmps, setBuiltinPreAmps } from '../utils/storage';
import { getPresetById } from '../utils/eq';
import { useCorners } from '../utils/corners';
import {
    defaultCustomEQ, sanitizeCustomEQ, bandsFromPreset, makeParamPreset, presetParamBands, toNativeArrays,
    FILTER_TYPES, FILTER_LABELS, GAIN_MIN, GAIN_MAX, freqToPos, posToFreq, qToPos, posToQ, formatFreq,
    snapFreq, snapQ, snapGain, parseFreqInput, parseGainInput, parseQInput,
    exportGraphicEQ, exportParametricEQ, exportResponseCSV, exportTenBandGains, exportSySlateEQ, parseEQText, PRE_MIN, PRE_MAX, clampPre,
} from '../utils/customEQ';
import { TouchableOpacity } from './Touchable';

// Advanced EQ: a preset with 10 bands that each have their own frequency, gain, Q and filter type.
// It is saved into the same preset list as every other preset (so it shows up in the EQ picker, can be
// chosen per playlist, hidden, deleted, exported); it just carries extra data (`param`).

const uniqueName = (base, existing) => {
    const names = new Set(existing.map(p => p.name));
    if (!names.has(base)) return base;
    let i = 2;
    while (names.has(`${base} ${i}`)) i++;
    return `${base} ${i}`;
};

// The editor sheet. `preset` is an existing Advanced EQ preset to edit, or null for a new one.
export function AdvancedEQSheet({ visible, preset, s, onClose, onSaved }) {
    const { theme, base } = useTheme();
    const { eqPresetId } = usePlayback();
    const corner = useCorners();
    const eqPresetIdRef = useRef(eqPresetId);
    eqPresetIdRef.current = eqPresetId;
    const [name, setName] = useState('');
    const [bands, setBands] = useState(defaultCustomEQ().bands);
    const bandsRef = useRef(bands);
    // This EQ's own pre-amp. A preset saved before pre-amps were per EQ starts from the old global value.
    const { preAmp: legacyPre } = usePreferences();
    const [pre, setPre] = useState(0);
    const preRef = useRef(0);
    preRef.current = pre;
    bandsRef.current = bands;
    const wasVisible = useRef(false);

    useEffect(() => {
        if (visible && !wasVisible.current) {
            const pb = presetParamBands(preset);
            setName(preset ? preset.name : '');
            setBands(pb || defaultCustomEQ().bands);
            setPre(preset ? clampPre(Number.isFinite(Number(preset.pre)) ? preset.pre : legacyPre) : 0);
        }
        if (!visible && wasVisible.current) applyEQPreset(eqPresetIdRef.current);   // stop previewing
        wasVisible.current = visible;
    }, [visible, preset]);

    // Hear it while editing.
    const preview = (next) => {
        const n = toNativeArrays({ bands: next });
        AudioEngine.setEQParametric(n.freqs, n.gains, n.bws, n.types).catch(() => { });
    };
    const setBand = (i, patch) => setBands(b => b.map((x, j) => (j === i ? { ...x, ...patch } : x)));
    const commitBand = (i, patch) => {
        const next = bandsRef.current.map((x, j) => (j === i ? { ...x, ...patch } : x));
        const clean = sanitizeCustomEQ({ bands: next })?.bands || next;
        setBands(clean);
        preview(clean);
    };

    // Hold a value (or its slider) to type an exact one. iOS only (Alert.prompt); elsewhere the sliders are all there is.
    const askValue = (title, hint, current, parse, apply) => {
        if (Platform.OS !== 'ios' || !Alert.prompt) return;
        Alert.prompt(title, hint, [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Set', onPress: (txt) => { const v = parse(txt); if (v === null) Alert.alert('Not a valid value', hint); else apply(v); } },
        ], 'plain-text', String(current), 'numbers-and-punctuation');
    };
    const askFreq = (i) => askValue(`Band ${i + 1} frequency`, 'In Hz, or with k for kHz (for example 440 or 2.5k). 20 Hz to 20 kHz.', bandsRef.current[i].f, parseFreqInput, v => commitBand(i, { f: v }));
    const askGain = (i) => askValue(`Band ${i + 1} gain`, 'In dB, from -6 to 6 (for example -3.5).', bandsRef.current[i].g, parseGainInput, v => commitBand(i, { g: v }));
    const askQ = (i) => askValue(`Band ${i + 1} Q`, 'From 0.2 to 10 (for example 0.71 or 2).', bandsRef.current[i].q, parseQInput, v => commitBand(i, { q: v }));

    const askPre = () => askValue('Pre-amp', 'In dB, from -6 to 6 (for example -1.5).', preRef.current, parseGainInput, v => { const c = clampPre(v); setPre(c); AudioEngine.setPreAmp(c).catch(() => { }); });

    const startFromCurrent = () => {
        Alert.alert('Start from the current preset?', 'This replaces all 10 bands in this editor with the preset you are using now. Nothing is saved until you press Save.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Replace', onPress: async () => {
                const [cp, ov] = await Promise.all([getCustomPresets(), getEQOverrides()]);
                const cur = getPresetById(eqPresetIdRef.current, cp, ov);
                const next = presetParamBands(cur) || bandsFromPreset(cur.bands);
                setBands(next); preview(next);
            } },
        ]);
    };
    const resetAll = () => {
        Alert.alert('Reset all bands?', 'Every band goes back to flat: 0 dB, Q 1.41, Peak, at the standard frequencies (32 Hz to 16 kHz). Your saved preset is not changed until you press Save.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Reset', style: 'destructive', onPress: () => { const next = defaultCustomEQ().bands; setBands(next); preview(next); } },
        ]);
    };

    const save = async () => {
        const trimmed = name.trim();
        if (!trimmed) { Alert.alert('Name needed', 'Give this preset a name first.'); return; }
        const list = await getCustomPresets();
        if (preset && list.some(p => p.id === preset.id)) {
            const made = makeParamPreset(preset.id, trimmed, bandsRef.current, preRef.current);
            await setCustomPresets(list.map(p => (p.id === preset.id ? { ...p, ...made } : p)));
        } else {
            await setCustomPresets([...list, makeParamPreset(`custom_${Date.now()}`, uniqueName(trimmed, list), bandsRef.current, preRef.current)]);
        }
        onSaved?.();
        onClose();
    };

    return (
        <BottomSheet visible={visible} onClose={onClose} expandable
            header={<Text style={[s.sheetTitle, { paddingHorizontal: 24 }]}>{preset ? 'Edit Advanced EQ' : 'New Advanced EQ'}</Text>}
            footer={(
                <TouchableOpacity style={[s.saveBtn, { backgroundColor: theme.accent, marginTop: 0 }]} onPress={save}>
                    <Text style={[s.saveBtnText, { color: theme.onAccent }]}>{preset ? 'Save Changes' : 'Save Preset'}</Text>
                </TouchableOpacity>
            )}>
            <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={{ flex: 1, paddingHorizontal: 16 }}>
                <TextInput style={[s.nameInput, { borderColor: theme.accent }]} value={name} onChangeText={setName}
                    placeholder="Preset name..." placeholderTextColor="#444" />
                <ScrollView style={{ flex: 1 }} showsVerticalScrollIndicator={false} keyboardShouldPersistTaps="handled">
                    {/* The graph is a second way into the same 10-band model: a dot drag writes
                        that band's gain (same snap and range as the Gain slider below), previews
                        the sound while held, and commits on release. Nothing new is stored. */}
                    <View style={[st.card, { borderColor: base.border, borderRadius: corner('card', 12) }]}>
                        <View style={st.cardHead}>
                            <Text style={{ color: base.text, fontWeight: '700', fontSize: 13 }}>Graphical EQ</Text>
                            <Text style={{ color: base.textFaint, fontSize: 11 }}>Drag a dot up or down</Text>
                        </View>
                        <EQGraph bands={bands} base={base} accent={theme.accent}
                            onPreview={next => preview(next)} onCommit={(i, g) => commitBand(i, { g })} />
                    </View>
                    <View style={[st.card, { borderColor: base.border, borderRadius: corner('card', 12) }]}>
                        <View style={st.cardHead}>
                            <Text style={{ color: base.text, fontWeight: '700', fontSize: 13 }}>Pre-amp</Text>
                            <Text style={{ color: base.textFaint, fontSize: 11 }}>Gain on top of this EQ</Text>
                        </View>
                        <SliderLine label="Gain" value={`${pre > 0 ? '+' : ''}${pre.toFixed(1)} dB`} base={base} onHold={askPre}>
                            <PureSlider style={{ flex: 1 }} minimumValue={PRE_MIN} maximumValue={PRE_MAX} step={0.1} value={pre} onLongPress={askPre}
                                onValueChange={v => setPre(clampPre(v))} onSlidingComplete={v => { const c = clampPre(v); setPre(c); AudioEngine.setPreAmp(c).catch(() => { }); }}
                                minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                        </SliderLine>
                    </View>
                    {bands.map((b, i) => (
                        <View key={i} style={[st.card, { borderColor: base.border, borderRadius: corner('card', 12) }]}>
                            <View style={st.cardHead}>
                                <Text style={{ color: base.text, fontWeight: '700', fontSize: 13 }}>Band {i + 1}</Text>
                                <View style={st.typeRow}>
                                    {FILTER_TYPES.map(t => (
                                        <TouchableOpacity key={t} onPress={() => { setBand(i, { t }); commitBand(i, { t }); }}
                                            style={[st.typeChip, { borderColor: b.t === t ? theme.accent : base.border, borderRadius: corner('chip', 8) }, b.t === t && { backgroundColor: theme.accent }]}>
                                            <Text style={{ color: b.t === t ? theme.onAccent : base.textFaint, fontSize: 11, fontWeight: '600' }}>{FILTER_LABELS[t]}</Text>
                                        </TouchableOpacity>
                                    ))}
                                </View>
                            </View>
                            <SliderLine label="Freq" value={formatFreq(b.f)} base={base} onHold={() => askFreq(i)}>
                                <PureSlider style={{ flex: 1 }} minimumValue={0} maximumValue={1} step={0.001} value={freqToPos(b.f)} onLongPress={() => askFreq(i)}
                                    onValueChange={p => setBand(i, { f: snapFreq(posToFreq(p)) })} onSlidingComplete={p => commitBand(i, { f: snapFreq(posToFreq(p)) })}
                                    minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                            </SliderLine>
                            <SliderLine label="Gain" value={`${b.g > 0 ? '+' : ''}${b.g.toFixed(1)} dB`} base={base} onHold={() => askGain(i)}>
                                <PureSlider style={{ flex: 1 }} minimumValue={GAIN_MIN} maximumValue={GAIN_MAX} step={0.1} value={b.g} onLongPress={() => askGain(i)}
                                    onValueChange={v => setBand(i, { g: snapGain(v) })} onSlidingComplete={v => commitBand(i, { g: snapGain(v) })}
                                    minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                            </SliderLine>
                            <SliderLine label="Q" value={b.q.toFixed(2)} base={base} dim={b.t !== 'peak'} onHold={() => askQ(i)}>
                                <PureSlider style={{ flex: 1 }} minimumValue={0} maximumValue={1} step={0.001} value={qToPos(b.q)} onLongPress={() => askQ(i)}
                                    onValueChange={p => setBand(i, { q: snapQ(posToQ(p)) })} onSlidingComplete={p => commitBand(i, { q: snapQ(posToQ(p)) })}
                                    minimumTrackTintColor={theme.accent} thumbTintColor={theme.accent} />
                            </SliderLine>
                        </View>
                    ))}
                    <TouchableOpacity style={[s.resetBtn, { borderColor: base.border }]} onPress={startFromCurrent}>
                        <Text style={[s.resetBtnText, { color: base.textFaint }]}>Start from the current preset</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={[s.resetBtn, { borderColor: base.border }]} onPress={resetAll}>
                        <Text style={[s.resetBtnText, { color: base.textFaint }]}>Reset all bands to flat</Text>
                    </TouchableOpacity>
                    <View style={{ height: 24 }} />
                </ScrollView>
            </KeyboardAvoidingView>
        </BottomSheet>
    );
}

// The Export current EQ / Import EQ buttons under the EQ presets in Settings.
export default function EQAdvancedRows({ s, onPresetsChanged, pillStyle }) {
    const { theme, base } = useTheme();
    const { eqPresetId } = usePlayback();
    const { preAmp: legacyPre } = usePreferences();
    const [showImport, setShowImport] = useState(false);
    const [showExport, setShowExport] = useState(false);
    const [importText, setImportText] = useState('');
    const eqPresetIdRef = useRef(eqPresetId);
    eqPresetIdRef.current = eqPresetId;

    // The first Advanced EQ build kept ONE global custom EQ outside the preset list. If it holds real edits,
    // move it into the list as a preset so nothing is lost, then drop the old copy.
    useEffect(() => {
        (async () => {
            try {
                const old = await getCustomEQ();
                if (!old) return;
                if (old.bands.some(b => b.g !== 0)) {
                    const list = await getCustomPresets();
                    await setCustomPresets([...list, makeParamPreset(`custom_${Date.now()}`, uniqueName('Advanced EQ (earlier)', list), old.bands)]);
                    onPresetsChanged?.();
                }
                await clearCustomEQ();
            } catch { }
        })();
    }, []);

    const currentBands = async () => {
        const [cp, ov] = await Promise.all([getCustomPresets(), getEQOverrides()]);
        const cur = getPresetById(eqPresetIdRef.current, cp, ov);
        return presetParamBands(cur) || bandsFromPreset(cur.bands);
    };
    // The playing EQ's own pre-amp (same order as when it is applied).
    const currentPre = async () => {
        const [cp, bp] = await Promise.all([getCustomPresets(), getBuiltinPreAmps()]);
        const cur = getPresetById(eqPresetIdRef.current, cp, await getEQOverrides());
        const mine = cp.find(p => p.id === cur.id);
        return clampPre(Number.isFinite(Number(mine?.pre)) ? mine.pre : (Number.isFinite(Number(bp?.[cur.id])) ? bp[cur.id] : legacyPre));
    };
    const share = async (message, title) => {
        try { await Share.share({ message, title }); } catch (e) { Alert.alert('Export failed', String(e?.message)); }
    };
    // Only the preset that is playing, in SySlate's own format. A premade preset (or one with edits) is written as a
    // normal preset with its current bands, so importing it adds it as a new preset and never changes a premade one.
    const currentSySlate = async () => {
        const [cp, ov] = await Promise.all([getCustomPresets(), getEQOverrides()]);
        const cur = getPresetById(eqPresetIdRef.current, cp, ov);
        const mine = cp.find(p => p.id === cur.id);
        const pre = await currentPre();
        const entry = mine ? { ...mine, pre } : { id: cur.id, name: cur.name, bands: Array.from(cur.bands).slice(0, 10), pre };
        return exportSySlateEQ({ customPresets: [entry] });
    };
    // The two Equalizer APO formats also open in AutoEq, Peace and Wavelet. The last two are for tools that take a plain
    // table or ten gains.
    const exportOptions = [
        { label: 'SySlate (all presets)', run: async () => share(exportSySlateEQ({ customPresets: await getCustomPresets(), overrides: await getEQOverrides(), builtinPreAmps: await getBuiltinPreAmps() }), 'SySlate EQ (all presets)') },
        { label: 'SySlate (current preset)', run: async () => share(await currentSySlate(), 'SySlate EQ') },
        { label: 'GraphicEQ (current preset)', run: async () => share(exportGraphicEQ(await currentBands(), await currentPre()), 'SySlate GraphicEQ') },
        { label: 'Parametric (current preset)', run: async () => share(exportParametricEQ(await currentBands(), await currentPre()), 'SySlate Parametric EQ') },
        { label: 'Frequency response CSV (current preset)', run: async () => share(exportResponseCSV(await currentBands(), await currentPre()), 'SySlate EQ response') },
        { label: '10-band gains (current preset)', run: async () => share(exportTenBandGains(await currentBands(), await currentPre()), 'SySlate 10-band gains') },
    ];

    const applyImport = async () => {
        const r = parseEQText(importText);
        if (r.kind === 'error') { Alert.alert('Import failed', r.message); return; }
        try {
            const existing = await getCustomPresets();
            if (r.kind === 'syslate') {
                const key = (p) => `${p.name}|${p.bands.join(',')}|${JSON.stringify(p.param || null)}`;
                const have = new Set(existing.map(key));
                const added = [];
                r.customPresets.forEach((p, i) => {
                    if (have.has(key(p))) return;
                    // An export from before pre-amps were per EQ has one global value: it goes on every preset it brings.
                    added.push({ ...p, id: `custom_${Date.now()}_${i}`, ...(p.pre === undefined && r.preAmp !== null ? { pre: r.preAmp } : {}) });
                });
                if (r.custom && r.custom.bands.some(b => b.g !== 0)) added.push(makeParamPreset(`custom_${Date.now()}_c`, 'Advanced EQ (imported)', r.custom.bands, r.preAmp ?? 0));
                if (added.length) await setCustomPresets([...existing, ...added]);
                const ovN = Object.keys(r.overrides).length;
                if (ovN) await setEQOverrides({ ...(await getEQOverrides()), ...r.overrides });
                if (r.builtinPreAmps && Object.keys(r.builtinPreAmps).length) await setBuiltinPreAmps({ ...(await getBuiltinPreAmps()), ...r.builtinPreAmps });
                applyEQPreset(eqPresetIdRef.current);
                onPresetsChanged?.();
                setShowImport(false); setImportText('');
                Alert.alert('Done', `${added.length} preset${added.length === 1 ? '' : 's'} added${ovN ? `, ${ovN} premade preset edit${ovN === 1 ? '' : 's'} restored` : ''}.`);
                return;
            }
            // GraphicEQ, parametric filters, tables, ten gains: each becomes a new Advanced EQ preset.
            const name = uniqueName('Imported EQ', existing);
            await setCustomPresets([...existing, makeParamPreset(`custom_${Date.now()}`, name, r.bands, r.preAmp ?? 0)]);
            onPresetsChanged?.();
            setShowImport(false); setImportText('');
            const what = r.kind === 'graphic' ? `${r.points} points, resampled to 10 bands` : `${r.count} filter${r.count === 1 ? '' : 's'}`;
            Alert.alert('Done', `Added "${name}" (${what}${r.skipped ? `, ${r.skipped} unsupported or extra skipped` : ''}) to your presets. Pick it in the EQ list.`);
        } catch (e) { Alert.alert('Import failed', String(e?.message || e)); }
    };

    return (
        <>
            <View style={{ flexDirection: 'row', alignItems: 'center', paddingHorizontal: 7, paddingTop: 2, paddingBottom: 11 }}>
                <TouchableOpacity style={[pillStyle, { borderColor: theme.accent }]} onPress={() => { setImportText(''); setShowImport(true); }}>
                    <Text style={[s.addBtnText, { color: theme.accent, fontSize: 14 }]} numberOfLines={1} adjustsFontSizeToFit>Import EQ</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[pillStyle, { borderColor: theme.accent }]} onPress={() => setShowExport(true)}>
                    <Text style={[s.addBtnText, { color: theme.accent, fontSize: 14 }]} numberOfLines={1} adjustsFontSizeToFit>Export EQ</Text>
                </TouchableOpacity>
            </View>

            {/* A tap outside closes it (a plain Alert cannot). The share sheet opens once this has slid away. */}
            <BottomSheet visible={showExport} onClose={() => setShowExport(false)} expandable>
                <ScrollView style={{ flex: 1 }} contentContainerStyle={{ paddingHorizontal: 20, paddingBottom: 24 }} showsVerticalScrollIndicator={false}>
                    <Text style={s.sheetTitle}>Export EQ</Text>
                    <Text style={{ color: base.textFaint, fontSize: 13, marginBottom: 16 }}>Choose a format</Text>
                    {exportOptions.map(o => (
                        <TouchableOpacity key={o.label} style={[pillStyle, { flex: 0, marginHorizontal: 0, borderColor: theme.accent }]}
                            onPress={() => { setShowExport(false); setTimeout(o.run, 450); }}>
                            <Text style={[s.addBtnText, { color: theme.accent, fontSize: 14 }]}>{o.label}</Text>
                        </TouchableOpacity>
                    ))}
                </ScrollView>
            </BottomSheet>

            <BottomSheet visible={showImport} onClose={() => setShowImport(false)} expandable
                footer={(
                    <TouchableOpacity style={[s.saveBtn, { backgroundColor: theme.accent, marginTop: 0 }]} onPress={applyImport}>
                        <Text style={[s.saveBtnText, { color: theme.onAccent }]}>Import</Text>
                    </TouchableOpacity>
                )}>
                <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : 'height'} style={{ flex: 1, paddingHorizontal: 20 }}>
                    <Text style={s.sheetTitle}>Import EQ</Text>
                    <Text style={{ color: base.textFaint, fontSize: 13, marginBottom: 12 }}>
                        Paste a SySlate EQ export, a "GraphicEQ:" line, "Filter 1: ON PK Fc 100 Hz Gain -2 dB Q 1.0" lines (AutoEq, Equalizer APO, Peace), a table of "frequency gain" lines, or ten band gains. Imports are added as new presets and never replace one.
                    </Text>
                    <TextInput
                        style={[s.nameInput, { flex: 1, minHeight: 120, textAlignVertical: 'top', borderColor: theme.accent }]}
                        value={importText} onChangeText={setImportText}
                        placeholder="Paste here..." placeholderTextColor="#333"
                        multiline autoCorrect={false} autoCapitalize="none"
                    />
                </KeyboardAvoidingView>
            </BottomSheet>
        </>
    );
}

function SliderLine({ label, value, base, dim, onHold, children }) {
    return (
        <View style={[st.line, dim && { opacity: 0.45 }]}>
            <TouchableOpacity activeOpacity={0.6} delayLongPress={450} onLongPress={onHold} style={{ width: 34, paddingVertical: 8 }}>
                <Text style={{ color: base.textFaint, fontSize: 11 }}>{label}</Text>
            </TouchableOpacity>
            {children}
            <TouchableOpacity activeOpacity={0.6} delayLongPress={450} onLongPress={onHold} style={{ width: 74, paddingVertical: 8 }}>
                <Text style={{ color: base.textDim ?? base.textFaint, fontSize: 11, textAlign: 'right' }}>{value}</Text>
            </TouchableOpacity>
        </View>
    );
}

const st = StyleSheet.create({
    card: { borderWidth: 1, borderRadius: 12, padding: 10, marginBottom: 10 },
    cardHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginBottom: 4 },
    typeRow: { flexDirection: 'row', gap: 6 },
    typeChip: { borderWidth: 1, borderRadius: 8, paddingHorizontal: 8, paddingVertical: 4 },
    line: { flexDirection: 'row', alignItems: 'center', marginVertical: 2 },
});
