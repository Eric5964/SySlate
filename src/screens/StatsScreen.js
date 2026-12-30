import React, { useContext, useEffect, useMemo, useState } from 'react';
import ArtistText from '../components/ArtistText';
import { View, Text, StyleSheet, ScrollView, Image } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../context/ThemeContext';
import { LibraryContext } from '../context/LibraryContext';
import ScreenBackground from '../components/ScreenBackground';
import { getListeningStatsRange, getStatsRange, setStatsRange, STATS_RANGES } from '../utils/storage';
import { usePreferences } from '../context/PreferencesContext';
import { useListArt } from '../hooks/useListArt';
import { squircle } from '../utils/squircle';
import { useCorners } from '../utils/corners';
import { TouchableOpacity } from '../components/Touchable';

// Hoisted out of the screen body: a component defined inside a component is a
// brand new type on every render, so React tore this row down and remounted it
// instead of updating it (and it would have lost any state it kept). `s` is
// passed in instead of closed over.
const COVER = 40;
// Header buttons: no upward reach, and the bottom stops above the range chips.
const HEAD_HIT = { top: 10, bottom: 0, left: 12, right: 12 };
const Row = ({ s, i, left, sub, rawArtist, seps, joinId, right, cover, coverRadius }) => (
    <View style={s.row}>
        <Text style={s.rank}>{i}</Text>
        {cover !== undefined && (
            <View style={[s.thumb, { borderRadius: coverRadius }]}>
                {cover ? <Image source={{ uri: cover }} style={s.thumbImg} resizeMode="cover" /> : null}
            </View>
        )}
        <View style={{ flex: 1 }}>
            <Text style={s.rowTitle} numberOfLines={1}>{left}</Text>
            {!!sub && (rawArtist ? <ArtistText artist={rawArtist} separators={seps} joinId={joinId} style={s.rowSub} /> : <Text style={s.rowSub} numberOfLines={1}>{sub}</Text>)}
        </View>
        <Text style={s.rowRight}>{right}</Text>
    </View>
);

// The chosen time frame, kept for the session so the screen opens on it at once (the saved value is read once).
let rangeMemo = null;
// The last numbers worked out for each time frame, so reopening the screen shows them at once while fresh ones load.
const statsMemo = {};

export default function StatsScreen({ navigation }) {
    const { base, theme } = useTheme();
    const insets = useSafeAreaInsets();
    const corner = useCorners();
    const { allSongs } = useContext(LibraryContext);
    const { artistSeparator, artistDisplayJoin, showSongCovers, coverShape } = usePreferences();
    const [stats, setStats] = useState(() => (rangeMemo !== null ? (statsMemo[rangeMemo] ?? null) : null));
    const [range, setRange] = useState(rangeMemo);
    const [showRange, setShowRange] = useState(false);
    useEffect(() => { if (rangeMemo === null) getStatsRange().then(r => { rangeMemo = r; setRange(r); }).catch(() => setRange('all')); }, []);
    // The old numbers stay on screen while a new time frame loads (no blank flash); a stale answer is dropped.
    useEffect(() => {
        if (range === null) return;
        let alive = true;
        getListeningStatsRange(range, allSongs || [], artistSeparator, artistDisplayJoin)
            .then(r => { statsMemo[range] = r; if (alive) setStats(r); })
            .catch(() => { if (alive) setStats({ totalPlays: 0, hours: 0, played: 0, librarySize: 0, topSongs: [], topArtists: [], range, since: null }); });
        return () => { alive = false; };
    }, [range, allSongs, artistSeparator, artistDisplayJoin]);
    const pickRange = (id) => { rangeMemo = id; setRange(id); setStatsRange(id); setShowRange(false); };
    const rangeLabel = STATS_RANGES.find(r => r.id === range)?.label ?? 'All time';
    // The library songs behind the top rows, so their covers come from the same place (and the same
    // cache) as every other list.
    const topSongObjs = useMemo(() => {
        if (!stats?.topSongs?.length) return [];
        const byId = new Map((allSongs || []).map(x => [x.id, x]));
        return stats.topSongs.map(r => (r.songId ? byId.get(r.songId) : null)).filter(Boolean);
    }, [stats, allSongs]);
    const artMap = useListArt(topSongObjs, showSongCovers);
    const s = styles(base, theme);
    return (
        <ScreenBackground ownImage>
            <View style={[s.header, { paddingTop: insets.top + 8 }]}>
                <TouchableOpacity style={s.side} onPress={() => navigation.goBack()} hitSlop={HEAD_HIT}>
                    <Text style={[s.headerBtn, { color: theme.accent }]}>Back</Text>
                </TouchableOpacity>
                <Text style={s.title}>Listening Stats</Text>
                <TouchableOpacity style={[s.side, { alignItems: 'flex-end' }]} onPress={() => setShowRange(v => !v)} hitSlop={HEAD_HIT}>
                    <Text style={[s.rangeBtnText, { color: theme.accent }]}>{rangeLabel}</Text>
                </TouchableOpacity>
            </View>
            {showRange && (
                <View collapsable={false} style={s.rangeRow}>
                    {STATS_RANGES.map(opt => (
                        <TouchableOpacity key={opt.id} style={[s.rangeChip, { backgroundColor: base.border, borderRadius: corner('chip', 20) }, range === opt.id && { backgroundColor: theme.accent }]} onPress={() => pickRange(opt.id)}>
                            <Text style={[s.rangeChipText, { color: base.textDim }, range === opt.id && { color: theme.onAccent }]}>{opt.label}</Text>
                        </TouchableOpacity>
                    ))}
                </View>
            )}
            {/* The screen is always drawn, with dashes in the cards until the numbers are in (no empty screen while loading). */}
            {(() => { const loading = !stats; const stats_ = stats || { totalPlays: 0, hours: 0, played: 0, librarySize: 0, topSongs: [], topArtists: [], range: range || 'all', since: null }; return (
                <ScrollView contentContainerStyle={{ padding: 16, paddingBottom: insets.bottom + 40 }}>
                    <View style={s.cards}>
                        <View style={[s.card, { borderRadius: corner('card', 14) }]}><Text style={[s.big, { color: theme.accent }]}>{loading ? '–' : stats_.totalPlays}</Text><Text style={s.cardLabel}>plays</Text></View>
                        <View style={[s.card, { borderRadius: corner('card', 14) }]}><Text style={[s.big, { color: theme.accent }]}>{loading ? '–' : (stats_.hours < 10 ? stats_.hours.toFixed(1) : Math.round(stats_.hours))}</Text><Text style={s.cardLabel}>{stats_.range === 'all' ? 'hours (est.)' : 'hours'}</Text></View>
                        <View style={[s.card, { borderRadius: corner('card', 14) }]}><Text style={[s.big, { color: theme.accent }]}>{loading ? '–' : stats_.played}</Text><Text style={s.cardLabel}>{stats_.range === 'all' ? `of ${stats_.librarySize} songs played` : 'songs played'}</Text></View>
                    </View>
                    {stats_.range !== 'all' && stats_.since && stats_.windowStart < stats_.since ? (
                        <Text style={s.note}>Counted from {new Date(`${stats_.since}T00:00:00`).toLocaleDateString()}, when this started</Text>
                    ) : null}
                    {loading ? null : stats_.topSongs.length === 0 ? (
                        <Text style={s.empty}>{stats_.range === 'all' ? 'Nothing yet. Play some songs and they will show up here.' : 'Nothing played in this time frame yet.'}</Text>
                    ) : (
                        <>
                            <Text style={s.sectionLabel}>Most Played Songs</Text>
                            <View style={[s.body, { borderRadius: corner('card', 14) }]}>
                                {stats_.topSongs.map((r, i) => <Row key={i} s={s} i={i + 1} left={r.title} sub={r.artist} rawArtist={r.rawArtist} seps={artistSeparator} joinId={artistDisplayJoin} right={`${r.n}x`} cover={showSongCovers ? ((r.songId && artMap[r.songId]) || null) : undefined} coverRadius={squircle(COVER, coverShape)} />)}
                            </View>
                            <Text style={s.sectionLabel}>Top Artists</Text>
                            <View style={[s.body, { borderRadius: corner('card', 14) }]}>
                                {stats_.topArtists.map((r, i) => <Row key={i} s={s} i={i + 1} left={r.name} right={`${r.n}x`} />)}
                            </View>
                        </>
                    )}
                </ScrollView>
            ); })()}
        </ScreenBackground>
    );
}

const styles = (base, theme) => StyleSheet.create({
    header: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', paddingHorizontal: 16, paddingBottom: 10 },
    side: { width: 84, minHeight: 32, justifyContent: 'center' },
    headerBtn: { fontSize: 16, fontWeight: '600' },
    rangeBtnText: { fontSize: 13, fontWeight: '600' },
    rangeRow: { flexDirection: 'row', flexWrap: 'wrap', paddingHorizontal: 16, paddingBottom: 10, gap: 8 },
    rangeChip: { paddingHorizontal: 14, paddingVertical: 8, borderRadius: 20 },
    rangeChipText: { fontSize: 13, fontWeight: '600' },
    note: { color: base.textFaint, fontSize: 12, textAlign: 'center', marginTop: -8, marginBottom: 14 },
    title: { color: base.text, fontSize: 18, fontWeight: '700' },
    cards: { flexDirection: 'row', gap: 10, marginBottom: 18 },
    card: { flex: 1, backgroundColor: base.surface, borderRadius: 14, paddingVertical: 14, paddingHorizontal: 10, alignItems: 'center' },
    big: { fontSize: 26, fontWeight: '800' },
    cardLabel: { color: base.textFaint, fontSize: 11, marginTop: 2, textAlign: 'center' },
    sectionLabel: { color: base.textFaint, fontSize: 12, fontWeight: '700', textTransform: 'uppercase', letterSpacing: 0.6, marginBottom: 8, marginLeft: 4 },
    body: { backgroundColor: base.surface, borderRadius: 14, marginBottom: 18, overflow: 'hidden' },
    row: { flexDirection: 'row', alignItems: 'center', paddingVertical: 11, paddingHorizontal: 14 },
    rank: { color: base.textFaint, width: 24, fontSize: 13, fontWeight: '700' },
    thumb: { width: COVER, height: COVER, marginRight: 12, overflow: 'hidden', backgroundColor: base.bg },
    thumbImg: { width: '100%', height: '100%' },
    rowTitle: { color: base.text, fontSize: 15, fontWeight: '600' },
    rowSub: { color: base.textFaint, fontSize: 12, marginTop: 1 },
    rowRight: { color: base.textFaint, fontSize: 13, marginLeft: 10 },
    empty: { color: base.textFaint, textAlign: 'center', marginTop: 30, fontSize: 14 },
});
