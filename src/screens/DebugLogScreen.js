import React, { useEffect, useMemo, useState, useRef, useCallback } from 'react';
import { View, Text, StyleSheet, FlatList, TouchableOpacity, Share, ScrollView, Alert } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../context/ThemeContext';
import ScreenBackground from '../components/ScreenBackground';
import { getDebugLogLines, clearDebugLog, subscribeDebugLog, getPreviousSession } from '../utils/debugLog';
import { compactEntries, entryText, fmtClock } from '../utils/debugLogFormat';
import { useCorners } from '../utils/corners';
import AudioEngine from '../native/AudioEngine';

// Only the newest entries are mounted (the whole buffer is still shared).
const MAX_RENDER = 400;
const BIG_HIT = { top: 14, bottom: 14, left: 14, right: 14 };
// Tags worth a colour; everything else stays plain.
const TAG_COLORS = { ERR: '#ff6b6b', XFADE: '#7fd1ff', BAR: '#ffd36b', QUEUE: '#9be39b', TRIM: '#d6a8ff', SEEK: '#ffa86b', APP: '#9aa0a6', MEM: '#ff6b6b' };
const TAG_ORDER = ['ERR', 'XFADE', 'TRIM', 'BAR', 'QUEUE', 'SEEK', 'RAMP', 'NP', 'VIZ', 'LYRICS', 'APP'];

export default function DebugLogScreen({ navigation }) {
    const { base, theme } = useTheme();
    const insets = useSafeAreaInsets();
    const corner = useCorners();
    const [curLines, setLines] = useState(getDebugLogLines());
    const [showPrev, setShowPrev] = useState(false);
    const [tag, setTag] = useState('ALL');
    const [showRoutine, setShowRoutine] = useState(false);
    const [atBottom, setAtBottom] = useState(true);
    const prev = getPreviousSession();
    const lines = showPrev && prev ? prev.lines : curLines;
    const listRef = useRef(null);
    const atBottomRef = useRef(true);

    useEffect(() => subscribeDebugLog(() => setLines(getDebugLogLines().slice())), []);

    const entries = useMemo(() => compactEntries(lines), [lines]);
    const routineCount = useMemo(() => entries.reduce((a, e) => a + (e.routine ? 1 : 0), 0), [entries]);
    const tagCounts = useMemo(() => {
        const m = new Map();
        for (const e of entries) if (showRoutine || !e.routine) m.set(e.tag, (m.get(e.tag) || 0) + 1);
        return m;
    }, [entries, showRoutine]);
    const chips = useMemo(() => {
        const known = TAG_ORDER.filter(t => tagCounts.has(t));
        const rest = [...tagCounts.keys()].filter(t => !TAG_ORDER.includes(t) && t !== 'OTHER').sort();
        return ['ALL', ...known, ...rest];
    }, [tagCounts]);
    // A filter whose lines are all gone (cleared log, other session) falls back to All.
    const activeTag = chips.includes(tag) ? tag : 'ALL';

    const visible = useMemo(
        () => entries.filter(e => (showRoutine || !e.routine) && (activeTag === 'ALL' || e.tag === activeTag)),
        [entries, showRoutine, activeTag]
    );
    // Inverted list: newest first, so index 0 is the bottom of the screen.
    const shown = useMemo(() => {
        const tail = visible.length > MAX_RENDER ? visible.slice(-MAX_RENDER) : visible;
        return tail.slice().reverse();
    }, [visible]);

    // Inverted: offset 0 is the newest line (bottom); scrollToEnd is the oldest (top).
    const scrollToNewest = useCallback(() => {
        atBottomRef.current = true;
        setAtBottom(true);
        listRef.current?.scrollToOffset({ offset: 0, animated: true });
    }, []);
    const scrollToOldest = useCallback(() => { listRef.current?.scrollToEnd({ animated: true }); }, []);

    // `lastMs` limits the share to the newest stretch (measured back from now, or from the last line when the previous
    // session is shown), for the quick "reproduce it, send the last two minutes" case.
    const share = (lastMs) => {
        const endT = showPrev && prev ? (lines[lines.length - 1]?.t ?? Date.now()) : Date.now();
        const out = lastMs ? visible.filter(e => e.t >= endT - lastMs) : visible;
        if (!out.length) { Alert.alert('Nothing to share', lastMs ? 'No lines in the last 2 minutes with this filter.' : 'The log is empty.'); return; }
        const head = `SySlate log, ${showPrev ? 'previous' : 'this'} session${lastMs ? ', last 2 min' : ''} | ${fmtClock(out[0].t)} to ${fmtClock(out[out.length - 1].t)} | ${out.length} lines`
            + `${activeTag !== 'ALL' ? ` | filter ${activeTag}` : ''}${!showRoutine && routineCount ? ` | routine lines hidden` : ''}`;
        Share.share({ message: `${head}\n${out.map(entryText).join('\n')}` });
    };
    const confirmClear = () => {
        if (!curLines.length) return;
        Alert.alert('Clear this session\'s log?', 'It cannot be brought back.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Clear', style: 'destructive', onPress: () => { clearDebugLog(); setShowPrev(false); } },
        ]);
    };

    const s = styles(base, theme);
    const renderItem = ({ item: e }) => {
        const color = TAG_COLORS[e.tag];
        const m = e.text.match(/^((?:ERROR |WARN )?\[[^\]]+\])(.*)$/);
        return (
            <Text style={s.line}>
                <Text style={s.lineTime}>{fmtClock(e.t)} </Text>
                {m ? <><Text style={[s.tagText, color && { color }]}>{m[1]}</Text>{m[2]}</> : e.text}
                {e.n > 1 ? <Text style={s.count}>{`  ×${e.n}`}</Text> : null}
            </Text>
        );
    };

    return (
        <ScreenBackground ownImage>
            <View style={[s.header, { paddingTop: insets.top + 6 }]}>
                <TouchableOpacity onPress={() => navigation.goBack()} hitSlop={BIG_HIT} style={s.backBtn} activeOpacity={0.6}>
                    <Text style={s.backChevron}>‹</Text>
                    <Text style={s.backText}>Back</Text>
                </TouchableOpacity>
                <Text style={s.title}>Debug Log</Text>
                <TouchableOpacity onPress={confirmClear} hitSlop={BIG_HIT} style={s.clearBtn} activeOpacity={0.6}>
                    <Text style={[s.clearText, { color: theme.accent, opacity: curLines.length ? 1 : 0.35 }]}>Clear</Text>
                </TouchableOpacity>
            </View>

            {prev ? (
                <View style={[s.segment, { borderRadius: corner('group', 12) }]}>
                    {[[false, 'This session', curLines.length], [true, 'Previous', prev.lines.length]].map(([val, label, n]) => (
                        <TouchableOpacity key={label} style={[s.segBtn, { borderRadius: corner('button', 10) }, showPrev === val && { backgroundColor: theme.accent }]} onPress={() => setShowPrev(val)} activeOpacity={0.7}>
                            <Text style={[s.segText, showPrev === val && { color: '#000' }]}>{label} · {n}</Text>
                        </TouchableOpacity>
                    ))}
                </View>
            ) : null}
            {showPrev && prev ? <Text style={s.subtitle}>Last saved {fmtClock(prev.savedAt)}, app was {prev.appState}</Text> : null}

            <View>
                <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={s.chipRow}>
                    {chips.map(c => (
                        <TouchableOpacity key={c} style={[s.chip, { borderRadius: corner('chip', 18) }, activeTag === c && { backgroundColor: theme.accent }]} onPress={() => setTag(c)} activeOpacity={0.7}>
                            <Text style={[s.chipText, activeTag === c && { color: '#000' }]}>{c === 'ALL' ? 'All' : c}{c !== 'ALL' ? ` ${tagCounts.get(c)}` : ''}</Text>
                        </TouchableOpacity>
                    ))}
                    {routineCount > 0 ? (
                        <TouchableOpacity style={[s.chip, s.chipOutline, { borderRadius: corner('chip', 18) }, showRoutine && { borderColor: theme.accent }]} onPress={() => setShowRoutine(v => !v)} activeOpacity={0.7}>
                            <Text style={[s.chipText, showRoutine && { color: theme.accent }]}>{showRoutine ? 'Routine shown' : `Routine hidden ${routineCount}`}</Text>
                        </TouchableOpacity>
                    ) : null}
                </ScrollView>
            </View>
            <Text style={s.subtitle}>{visible.length} lines{visible.length > MAX_RENDER ? `, newest ${MAX_RENDER} shown` : ''}. Reproduce the issue, then Share.</Text>

            <View style={{ flex: 1 }}>
                <FlatList
                    ref={listRef}
                    data={shown}
                    inverted
                    keyExtractor={(e) => String(e.id)}
                    renderItem={renderItem}
                    style={s.scroll}
                    contentContainerStyle={{ paddingTop: 24 }}
                    initialNumToRender={40}
                    windowSize={9}
                    maintainVisibleContentPosition={{ minIndexForVisible: 0, autoscrollToTopThreshold: 60 }}
                    ListEmptyComponent={<Text style={s.empty}>{lines.length ? 'Nothing matches this filter.' : 'Nothing logged yet this session.'}</Text>}
                    onScroll={(e) => {
                        const { contentOffset } = e.nativeEvent;
                        const at = contentOffset.y <= 60;
                        if (at !== atBottomRef.current) { atBottomRef.current = at; setAtBottom(at); }
                    }}
                    scrollEventThrottle={100}
                />
                <View style={s.floatCol} pointerEvents="box-none">
                    <TouchableOpacity style={[s.floatBtn, { borderRadius: corner('button', 22) }]} onPress={scrollToOldest} activeOpacity={0.7} hitSlop={BIG_HIT}><Text style={s.floatText}>↑</Text></TouchableOpacity>
                    {!atBottom ? <TouchableOpacity style={[s.floatBtn, { borderRadius: corner('button', 22), backgroundColor: theme.accent }]} onPress={scrollToNewest} activeOpacity={0.7} hitSlop={BIG_HIT}><Text style={[s.floatText, { color: '#000' }]}>↓</Text></TouchableOpacity> : null}
                </View>
            </View>

            {/* Temporary PiP proof of concept for update 35, step 2. Remove in step 9. */}
            <View style={[s.shareRow, { marginTop: 8 }]}>
                <TouchableOpacity style={[s.shareBtn, s.shareBtnOutline, { borderRadius: corner('button', 14), borderColor: theme.accent }]} onPress={() => { AudioEngine.pipStart().then(r => console.log('[PIP] start state', r)).catch(e => console.log('[PIP] start failed', e?.message || String(e))); }} activeOpacity={0.8}>
                    <Text style={[s.shareBtnText, { color: theme.accent }]}>Start PiP</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[s.shareBtn, s.shareBtnOutline, { borderRadius: corner('button', 14), borderColor: theme.accent }]} onPress={() => { AudioEngine.pipStop().then(r => console.log('[PIP] stop state', r)).catch(e => console.log('[PIP] stop failed', e?.message || String(e))); }} activeOpacity={0.8}>
                    <Text style={[s.shareBtnText, { color: theme.accent }]}>Stop PiP</Text>
                </TouchableOpacity>
            </View>
            <View style={[s.shareRow, { marginBottom: insets.bottom + 12 }]}>
                <TouchableOpacity style={[s.shareBtn, s.shareBtnOutline, { borderRadius: corner('button', 14), borderColor: theme.accent }]} onPress={() => share(120000)} activeOpacity={0.8}>
                    <Text style={[s.shareBtnText, { color: theme.accent }]}>Last 2 min</Text>
                </TouchableOpacity>
                <TouchableOpacity style={[s.shareBtn, { borderRadius: corner('button', 14), backgroundColor: theme.accent, flex: 1.2 }]} onPress={() => share(0)} activeOpacity={0.8}>
                    <Text style={s.shareBtnText}>Share Log</Text>
                </TouchableOpacity>
            </View>
        </ScreenBackground>
    );
}

const styles = (base, theme) => StyleSheet.create({
    header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 8, paddingBottom: 6 },
    backBtn: { flexDirection: 'row', alignItems: 'center', minWidth: 96, minHeight: 48, paddingHorizontal: 8 },
    backChevron: { color: theme.accent, fontSize: 38, lineHeight: 40, marginTop: -4, marginRight: 4 },
    backText: { color: theme.accent, fontSize: 19, fontWeight: '600' },
    title: { color: base.text, fontSize: 18, fontWeight: '700' },
    clearBtn: { minWidth: 96, minHeight: 48, paddingHorizontal: 8, alignItems: 'flex-end', justifyContent: 'center' },
    clearText: { fontSize: 18, fontWeight: '600' },
    segment: { flexDirection: 'row', marginHorizontal: 16, marginBottom: 8, backgroundColor: 'rgba(128,128,128,0.22)', borderRadius: 12, padding: 3 },
    segBtn: { flex: 1, minHeight: 38, borderRadius: 10, alignItems: 'center', justifyContent: 'center' },
    segText: { color: base.text, fontSize: 14, fontWeight: '700' },
    chipRow: { paddingHorizontal: 16, paddingBottom: 6, gap: 8 },
    chip: { minHeight: 36, paddingHorizontal: 14, borderRadius: 18, backgroundColor: 'rgba(128,128,128,0.22)', alignItems: 'center', justifyContent: 'center' },
    chipOutline: { backgroundColor: 'transparent', borderWidth: 1, borderColor: 'rgba(128,128,128,0.5)' },
    chipText: { color: base.text, fontSize: 13, fontWeight: '700' },
    subtitle: { color: base.textFaint, fontSize: 12, paddingHorizontal: 16, paddingBottom: 6, lineHeight: 16 },
    scroll: { flex: 1, paddingHorizontal: 12 },
    empty: { color: base.textFaint, fontSize: 13, textAlign: 'center', marginTop: 40 },
    line: { color: base.text, fontSize: 11.5, fontFamily: 'Menlo', marginBottom: 5, lineHeight: 15 },
    lineTime: { color: base.textDim },
    tagText: { fontWeight: '700' },
    count: { color: base.textDim },
    floatCol: { position: 'absolute', right: 12, bottom: 12, gap: 10 },
    floatBtn: { width: 44, height: 44, borderRadius: 22, backgroundColor: 'rgba(60,60,60,0.85)', alignItems: 'center', justifyContent: 'center' },
    floatText: { color: '#fff', fontSize: 20, fontWeight: '700', marginTop: -2 },
    shareRow: { flexDirection: 'row', gap: 10, marginHorizontal: 16, marginTop: 8 },
    shareBtn: { flex: 1, borderRadius: 14, paddingVertical: 15, alignItems: 'center' },
    shareBtnOutline: { borderWidth: 1.5 },
    shareBtnText: { color: '#000', fontSize: 16, fontWeight: '700' },
});
