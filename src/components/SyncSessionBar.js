import React, { useEffect, useMemo, useRef, useState } from 'react';
import { View, Text, StyleSheet, Pressable, Platform } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { useTheme } from '../context/ThemeContext';
import { useSync } from '../sync/SyncProvider';
import clock from '../sync/clock';
import { activeLyricIndex } from '../utils/lyrics';
import { TouchableOpacity } from './Touchable';

function formatTime(sec) {
    const s = Math.max(0, Math.floor(Number(sec) || 0));
    const m = Math.floor(s / 60);
    return `${m}:${String(s % 60).padStart(2, '0')}`;
}

function RemotePanel({ sync, session, base, theme, s }) {
    const snapshot = session.snapshot;
    const duration = Number(snapshot?.durationSec) || 0;
    const [position, setPosition] = useState(0);
    const [showLyrics, setShowLyrics] = useState(false);
    const [showQueue, setShowQueue] = useState(false);
    const [barWidth, setBarWidth] = useState(0);
    const rafRef = useRef(0);

    const trackHash = snapshot?.trackHash || '';
    const lyricsEntry = trackHash ? sync.lyricsByHash?.[trackHash] : null;
    const entries = lyricsEntry?.entries || null;

    useEffect(() => {
        if (!snapshot) return undefined;
        const tick = () => {
            const hostNow = sync.localUptimeSec() + (Number(session.offsetSec) || 0);
            const pos = clock.interpolatePosition(snapshot, hostNow, duration);
            setPosition(pos);
            rafRef.current = requestAnimationFrame(tick);
        };
        rafRef.current = requestAnimationFrame(tick);
        return () => cancelAnimationFrame(rafRef.current);
    }, [snapshot, session.offsetSec, duration, sync]);

    useEffect(() => {
        if (!trackHash) return;
        sync.openRemoteLyrics(trackHash);
    }, [trackHash]);

    const send = sync.sendRemoteControl;
    const playing = !!snapshot?.isPlaying;
    const activeIdx = entries ? activeLyricIndex(entries, position) : -1;
    const currentLyric = entries && activeIdx >= 0 ? entries[activeIdx] : null;
    const nextLyric = entries && activeIdx + 1 < entries.length ? entries[activeIdx + 1] : null;

    const seekTo = (sec) => {
        if (!duration) return;
        const clamped = Math.max(0, Math.min(duration, sec));
        send('seek', { positionSeconds: clamped });
        setPosition(clamped);
    };

    const queue = snapshot?.activeQueue || [];
    let currentQueueIdx = -1;
    if (snapshot?.trackHash) currentQueueIdx = queue.findIndex((q) => q.trackHash === snapshot.trackHash);
    if (currentQueueIdx < 0 && snapshot?.currentTrackTitle) {
        currentQueueIdx = queue.findIndex((q) => q.title === snapshot.currentTrackTitle && q.artist === snapshot.currentTrackArtist);
    }
    const upcoming = queue.map((q, i) => ({ ...q, index: i })).filter((q) => q.index > currentQueueIdx).slice(0, 20);

    const moveItem = (index, dir) => {
        const to = index + dir;
        if (to < 0 || to >= queue.length) return;
        send('moveQueueItem', { fromIndex: index, toIndex: to });
    };

    return (
        <>
            <View style={s.remoteHeader}>
                <View style={{ flex: 1 }}>
                    <Text style={s.smallLabel}>REMOTE · {String(session.peerName || 'Device').toUpperCase()}</Text>
                    <Text style={s.trackTitle} numberOfLines={1}>
                        {snapshot?.currentTrackTitle || (snapshot ? 'Nothing playing' : 'Connecting…')}
                    </Text>
                    {!!snapshot?.currentTrackArtist && (
                        <Text style={s.trackArtist} numberOfLines={1}>{snapshot.currentTrackArtist}</Text>
                    )}
                </View>
                <TouchableOpacity style={[s.pillBtn, { borderColor: base.border }]} onPress={() => send('requestSnapshot')}>
                    <Text style={[s.pillText, { color: base.textDim }]}>Refresh</Text>
                </TouchableOpacity>
            </View>

            {!!snapshot && (
                <>
                    <Pressable
                        style={s.progressHit}
                        onLayout={(e) => setBarWidth(e.nativeEvent.layout.width)}
                        onPress={(e) => {
                            if (!barWidth || !duration) return;
                            const x = Math.max(0, Math.min(barWidth, Number(e.nativeEvent.locationX) || 0));
                            seekTo((x / barWidth) * duration);
                        }}
                    >
                        <View style={[s.progressTrack, { backgroundColor: base.border }]}>
                            <View
                                style={[
                                    s.progressFill,
                                    { backgroundColor: theme.accent, width: duration > 0 ? `${Math.min(100, (position / duration) * 100)}%` : '0%' },
                                ]}
                            />
                        </View>
                    </Pressable>
                    <View style={s.timeRow}>
                        <Text style={s.timeText}>{formatTime(position)}</Text>
                        <Text style={s.timeText}>{duration ? formatTime(duration) : '--:--'}</Text>
                    </View>
                    <View style={s.controlsRow}>
                        <TouchableOpacity style={s.ctrlBtn} onPress={() => seekTo(position - 10)}>
                            <Text style={[s.ctrlText, { color: base.text }]}>−10s</Text>
                        </TouchableOpacity>
                        <TouchableOpacity style={s.ctrlBtn} onPress={() => send('skipPrevious')}>
                            <Text style={[s.ctrlText, { color: base.text }]}>Prev</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                            style={[s.playBtn, { backgroundColor: theme.accent }]}
                            onPress={() => send(playing ? 'pause' : 'resume')}
                        >
                            <Text style={[s.playBtnText, { color: theme.onAccent || '#fff' }]}>{playing ? 'Pause' : 'Play'}</Text>
                        </TouchableOpacity>
                        <TouchableOpacity style={s.ctrlBtn} onPress={() => send('skipNext')}>
                            <Text style={[s.ctrlText, { color: base.text }]}>Next</Text>
                        </TouchableOpacity>
                        <TouchableOpacity style={s.ctrlBtn} onPress={() => seekTo(position + 10)}>
                            <Text style={[s.ctrlText, { color: base.text }]}>+10s</Text>
                        </TouchableOpacity>
                    </View>

                    {showLyrics && (
                        <View style={[s.lyricsBox, { borderColor: base.border, backgroundColor: base.bg }]}>
                            {entries && entries.length ? (
                                <>
                                    <Text style={[s.lyricLine, { color: base.text }]} numberOfLines={2}>
                                        {currentLyric ? currentLyric.text : '♪'}
                                    </Text>
                                    {!!nextLyric && (
                                        <Text style={[s.lyricNext, { color: base.textFaint }]} numberOfLines={1}>{nextLyric.text}</Text>
                                    )}
                                </>
                            ) : (
                                <Text style={[s.lyricNext, { color: base.textFaint }]}>
                                    {lyricsEntry ? 'No timed lyrics for this track.' : 'Loading lyrics…'}
                                </Text>
                            )}
                        </View>
                    )}

                    {showQueue && (
                        <View style={[s.queueBox, { borderColor: base.border, backgroundColor: base.bg }]}>
                            <Text style={[s.queueTitle, { color: base.textDim }]}>UP NEXT ({upcoming.length})</Text>
                            {upcoming.length === 0 ? (
                                <Text style={[s.timeText, { paddingVertical: 6 }]}>Nothing else in the host queue.</Text>
                            ) : upcoming.slice(0, 6).map((q) => (
                                <View key={q.queueItemId} style={s.queueRow}>
                                    <TouchableOpacity
                                        style={{ flex: 1 }}
                                        onPress={() => {
                                            if (!q.trackHash) return;
                                            const ctx = queue.slice(q.index).map((x) => x.trackHash).filter((h) => typeof h === 'string' && h);
                                            send('playTrack', { trackHash: q.trackHash, queueContext: ctx });
                                        }}
                                        disabled={!q.trackHash}
                                    >
                                        <Text style={[s.queueItemTitle, { color: base.text }]} numberOfLines={1}>
                                            {q.title || 'Unknown track'}
                                        </Text>
                                        {!!q.artist && <Text style={[s.queueItemSub, { color: base.textFaint }]} numberOfLines={1}>{q.artist}</Text>}
                                    </TouchableOpacity>
                                    <TouchableOpacity style={s.qBtn} onPress={() => moveItem(q.index, -1)}>
                                        <Text style={[s.qBtnText, { color: base.textDim }]}>↑</Text>
                                    </TouchableOpacity>
                                    <TouchableOpacity style={s.qBtn} onPress={() => moveItem(q.index, 1)}>
                                        <Text style={[s.qBtnText, { color: base.textDim }]}>↓</Text>
                                    </TouchableOpacity>
                                    <TouchableOpacity style={s.qBtn} onPress={() => send('removeQueueItem', { queueItemId: q.queueItemId })}>
                                        <Text style={[s.qBtnText, { color: '#ef4444' }]}>✕</Text>
                                    </TouchableOpacity>
                                </View>
                            ))}
                        </View>
                    )}

                    <View style={s.footerRow}>
                        <TouchableOpacity
                            style={[s.pillBtn, { borderColor: showLyrics ? theme.accent : base.border, flex: 1, marginRight: 6 }]}
                            onPress={() => { setShowLyrics((v) => !v); setShowQueue(false); }}
                        >
                            <Text style={[s.pillText, { color: showLyrics ? theme.accent : base.textDim }]}>Lyrics</Text>
                        </TouchableOpacity>
                        <TouchableOpacity
                            style={[s.pillBtn, { borderColor: showQueue ? theme.accent : base.border, flex: 1, marginRight: 6 }]}
                            onPress={() => { setShowQueue((v) => !v); setShowLyrics(false); }}
                        >
                            <Text style={[s.pillText, { color: showQueue ? theme.accent : base.textDim }]}>Queue</Text>
                        </TouchableOpacity>
                        <TouchableOpacity style={[s.pillBtn, { borderColor: base.border }]} onPress={() => sync.endSession()}>
                            <Text style={[s.pillText, { color: base.textDim }]}>End</Text>
                        </TouchableOpacity>
                    </View>
                </>
            )}
            {!snapshot && (
                <View style={s.footerRow}>
                    <Text style={[s.timeText, { flex: 1 }]}>Waiting for the host snapshot…</Text>
                    <TouchableOpacity style={[s.pillBtn, { borderColor: base.border }]} onPress={() => sync.endSession()}>
                        <Text style={[s.pillText, { color: base.textDim }]}>End</Text>
                    </TouchableOpacity>
                </View>
            )}
        </>
    );
}

function SessionBarInner({ sync }) {
    const { base, theme } = useTheme();
    const insets = useSafeAreaInsets();
    const s = useMemo(() => makeStyles(base, theme), [base, theme]);
    const [dismissed, setDismissed] = useState({});
    const session = sync.session;
    const takeover = sync.takeover;
    const connected = Object.values(sync.peers || {}).filter((p) => p.connected && p.status === 'Connected');

    if (session.active) {
        return (
            <View pointerEvents="box-none" style={[s.wrap, { bottom: Math.max(84, insets.bottom + 76) }]}>
                <View style={[s.card, { backgroundColor: base.surface, borderColor: base.border }]}>
                    {!takeover && session.role === 'host' && (
                        <View style={s.hostRow}>
                            <View style={{ flex: 1 }}>
                                <Text style={s.smallLabel}>HOST · {String(session.peerName || 'Device').toUpperCase()}</Text>
                                <Text style={[s.trackArtist, { color: base.textDim }]}>is controlling playback on this device</Text>
                            </View>
                            <TouchableOpacity style={[s.pillBtn, { borderColor: base.border }]} onPress={() => sync.endSession()}>
                                <Text style={[s.pillText, { color: base.textDim }]}>End</Text>
                            </TouchableOpacity>
                        </View>
                    )}
                    {!takeover && session.role === 'remote' && (
                        <RemotePanel sync={sync} session={session} base={base} theme={theme} s={s} />
                    )}
                    {!!takeover && (
                        <TakeoverBanner takeover={takeover} sync={sync} base={base} theme={theme} s={s} />
                    )}
                </View>
            </View>
        );
    }

    const visiblePeers = connected.filter((p) => !dismissed[p.peerId || p.deviceId]);
    const hasTakeover = !!takeover;
    if (!visiblePeers.length && !hasTakeover) return null;

    return (
        <View pointerEvents="box-none" style={[s.wrap, { bottom: Math.max(84, insets.bottom + 76) }]}>
            <View style={[s.card, { backgroundColor: base.surface, borderColor: base.border }]}>
                {hasTakeover && (
                    <TakeoverBanner takeover={takeover} sync={sync} base={base} theme={theme} s={s} />
                )}
                {visiblePeers.map((p) => {
                    const key = p.peerId || p.deviceId;
                    return (
                        <View key={key} style={s.inviteRow}>
                            <Text style={[s.smallLabel, { marginBottom: 6 }]} numberOfLines={1}>
                                {String(p.name || 'Device').toUpperCase()} CONNECTED
                            </Text>
                            {sync.liveControl ? (
                                <View style={s.inviteButtons}>
                                    <TouchableOpacity
                                        style={[s.pillBtn, { borderColor: base.border, flex: 1, marginRight: 6 }]}
                                        onPress={() => setDismissed((d) => ({ ...d, [key]: true }))}
                                    >
                                        <Text style={[s.pillText, { color: base.textDim }]}>Keep Separate</Text>
                                    </TouchableOpacity>
                                    <TouchableOpacity
                                        style={[s.pillBtn, { borderColor: theme.accent, flex: 1, marginRight: 6 }]}
                                        onPress={() => sync.requestRemoteControl(p.deviceId).catch(() => { })}
                                    >
                                        <Text style={[s.pillText, { color: theme.accent }]} numberOfLines={1}>
                                            Control {String(p.name || 'Device')}
                                        </Text>
                                    </TouchableOpacity>
                                    <TouchableOpacity
                                        style={[s.pillBtn, { borderColor: base.border }]}
                                        onPress={() => { sync.requestTakeOver(p.deviceId, p.name).catch(() => { }); }}
                                    >
                                        <Text style={[s.pillText, { color: base.textDim }]} numberOfLines={1}>Play Here</Text>
                                    </TouchableOpacity>
                                </View>
                            ) : (
                                <View style={s.inviteButtons}>
                                    <Text style={[s.timeText, { flex: 1 }]}>Live Remote Control & Lyrics is off.</Text>
                                    <TouchableOpacity
                                        style={[s.pillBtn, { borderColor: base.border }]}
                                        onPress={() => setDismissed((d) => ({ ...d, [key]: true }))}
                                    >
                                        <Text style={[s.pillText, { color: base.textDim }]}>Keep Separate</Text>
                                    </TouchableOpacity>
                                </View>
                            )}
                        </View>
                    );
                })}
            </View>
        </View>
    );
}

function TakeoverBanner({ takeover, sync, base, theme, s }) {
    const missing = Array.isArray(takeover.missing) ? takeover.missing : [];
    return (
        <View style={{ paddingVertical: 2 }}>
            <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                <Text style={[s.smallLabel, { flex: 1 }]}>
                    PLAYING HERE · PULLED FROM {String(takeover.peerName || 'HOST').toUpperCase()}
                </Text>
                <TouchableOpacity style={[s.pillBtn, { borderColor: base.border }]} onPress={sync.clearTakeover}>
                    <Text style={[s.pillText, { color: base.textDim }]}>Dismiss</Text>
                </TouchableOpacity>
            </View>
            <Text style={[s.timeText, { marginTop: 4 }]}>
                Queued {Number(takeover.played) || 0} local track{Number(takeover.played) === 1 ? '' : 's'}.
            </Text>
            {missing.length > 0 && (
                <View style={[s.missingBox, { borderColor: '#a16207', backgroundColor: '#2a1f05' }]}>
                    <Text style={{ color: '#fbbf24', fontSize: 12, fontWeight: '700' }}>
                        {missing.length} track{missing.length === 1 ? '' : 's'} missing on this device
                    </Text>
                    <Text style={{ color: '#fde68a', fontSize: 11, marginTop: 2 }} numberOfLines={2}>
                        {missing.slice(0, 3).map((m) => m.title || String(m.trackHash || '').slice(0, 8) || 'Unknown').join(', ')}
                        {missing.length > 3 ? ` +${missing.length - 3} more` : ''}
                    </Text>
                </View>
            )}
        </View>
    );
}

export default function SyncSessionBar() {
    const sync = useSync();
    if (!sync || !sync.enabled) return null;
    return <SessionBarInner sync={sync} />;
}

const makeStyles = (base, theme) => StyleSheet.create({
    wrap: {
        position: 'absolute', left: 10, right: 10, zIndex: 60, elevation: 12,
        alignItems: 'center',
    },
    card: {
        width: '100%', maxWidth: 620, borderWidth: 1, borderRadius: 16,
        paddingHorizontal: 14, paddingVertical: 12,
        shadowColor: '#000', shadowOpacity: 0.45, shadowRadius: 14, shadowOffset: { width: 0, height: 5 },
    },
    hostRow: { flexDirection: 'row', alignItems: 'center' },
    inviteRow: { paddingVertical: 4 },
    inviteButtons: { flexDirection: 'row', alignItems: 'center' },
    smallLabel: { color: base.textDim, fontSize: 10, fontWeight: '700', letterSpacing: 0.9 },
    remoteHeader: { flexDirection: 'row', alignItems: 'center', marginBottom: 8 },
    trackTitle: { color: base.text, fontSize: 15, fontWeight: '700', marginTop: 2 },
    trackArtist: { fontSize: 12, marginTop: 1 },
    progressHit: { paddingVertical: 8 },
    progressTrack: { height: 4, borderRadius: 2, overflow: 'hidden' },
    progressFill: { height: 4, borderRadius: 2 },
    timeRow: { flexDirection: 'row', justifyContent: 'space-between' },
    timeText: { color: base.textFaint, fontSize: 11, fontVariant: ['tabular-nums'] },
    controlsRow: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between', marginTop: 8 },
    ctrlBtn: { paddingVertical: 8, paddingHorizontal: 6, minWidth: 46, alignItems: 'center' },
    ctrlText: { fontSize: 12, fontWeight: '600' },
    playBtn: { paddingVertical: 10, paddingHorizontal: 18, borderRadius: 10, alignItems: 'center' },
    playBtnText: { fontSize: 14, fontWeight: '700' },
    footerRow: { flexDirection: 'row', alignItems: 'center', marginTop: 10 },
    pillBtn: { borderWidth: 1, borderRadius: 9, paddingVertical: 8, paddingHorizontal: 10, alignItems: 'center' },
    pillText: { fontSize: 12, fontWeight: '600' },
    lyricsBox: { borderWidth: 1, borderRadius: 10, marginTop: 8, padding: 12, minHeight: 58, justifyContent: 'center' },
    lyricLine: { fontSize: 16, fontWeight: '700', lineHeight: 21 },
    lyricNext: { fontSize: 12, marginTop: 4 },
    queueBox: { borderWidth: 1, borderRadius: 10, marginTop: 8, paddingHorizontal: 10, paddingVertical: 8 },
    queueTitle: { fontSize: 10, fontWeight: '700', letterSpacing: 0.8, marginBottom: 4 },
    queueRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 5 },
    queueItemTitle: { fontSize: 13, fontWeight: '600' },
    queueItemSub: { fontSize: 11 },
    qBtn: { paddingHorizontal: 7, paddingVertical: 5 },
    qBtnText: { fontSize: 14, fontWeight: '700' },
    missingBox: { borderWidth: 1, borderRadius: 9, padding: 8, marginTop: 6 },
});
