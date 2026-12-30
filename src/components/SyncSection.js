import React, { useEffect, useMemo, useState } from 'react';
import {
    View, Text, StyleSheet, Switch, TextInput,
    Alert, Modal, Image, KeyboardAvoidingView, Platform, ActivityIndicator,
} from 'react-native';
import { useTheme } from '../context/ThemeContext';
import { useSync } from '../sync/SyncProvider';
import { TouchableOpacity } from './Touchable';
import { haptic } from '../utils/haptics';

function relativeTime(ms) {
    if (!ms) return 'Never';
    const diff = Math.max(0, Date.now() - ms);
    if (diff < 45000) return 'Just now';
    const min = Math.floor(diff / 60000);
    if (min < 60) return `${min}m ago`;
    const hr = Math.floor(min / 60);
    if (hr < 24) return `${hr}h ago`;
    const day = Math.floor(hr / 24);
    return `${day}d ago`;
}

function formatCode(code) {
    const s = String(code || '').replace(/\D/g, '').slice(0, 6);
    return s.length > 3 ? `${s.slice(0, 3)} ${s.slice(3)}` : s;
}

function useCountdown(untilMs) {
    const [now, setNow] = useState(Date.now());
    useEffect(() => {
        if (!untilMs) return undefined;
        const id = setInterval(() => setNow(Date.now()), 1000);
        return () => clearInterval(id);
    }, [untilMs]);
    if (!untilMs) return 0;
    return Math.max(0, Math.ceil((untilMs - now) / 1000));
}

function PairingModal() {
    const sync = useSync();
    const { base, theme } = useTheme();
    const modal = sync?.pairingModal;
    const [codeInput, setCodeInput] = useState('');
    const [busy, setBusy] = useState(false);
    const seconds = useCountdown(modal?.kind === 'host-code' ? modal.expiresAtMs : 0);

    useEffect(() => {
        if (!modal) { setCodeInput(''); setBusy(false); }
    }, [modal]);

    const s = useMemo(() => makeStyles(base, theme), [base, theme]);
    if (!modal) return null;

    const wrap = (children) => (
        <Modal transparent animationType="fade" visible onRequestClose={() => { if (!busy) sync.cancelPairing(); }}>
            <KeyboardAvoidingView behavior={Platform.OS === 'ios' ? 'padding' : undefined} style={s.modalBackdrop}>
                <View style={[s.modalCard, { backgroundColor: base.surface, borderColor: base.border }]}>
                    {children}
                </View>
            </KeyboardAvoidingView>
        </Modal>
    );

    if (modal.kind === 'host-code') {
        const expired = seconds <= 0;
        return wrap(
            <>
                <Text style={[s.modalTitle, { color: base.text }]}>Pair New Device</Text>
                <Text style={[s.modalSub, { color: base.textDim }]}>
                    On the other device choose Enter Code (or scan the QR code) and enter this 6-digit code within 2 minutes.
                </Text>
                <Text style={[s.bigCode, { color: theme.accent }]}>{formatCode(modal.code)}</Text>
                <Text style={[s.modalSub, { color: base.textFaint, textAlign: 'center' }]}>
                    {expired ? 'Code expired' : `Expires in ${Math.floor(seconds / 60)}:${String(seconds % 60).padStart(2, '0')}`}
                </Text>
                {!!modal.qrUri && (
                    <Image source={{ uri: modal.qrUri }} style={[s.qr, { borderColor: base.border }]} resizeMode="contain" />
                )}
                <Text style={[s.modalSub, { color: base.textFaint, textAlign: 'center', fontSize: 11 }]}>
                    QR contains only service name, device ID and pairing nonce. The code is never in the QR.
                </Text>
                <TouchableOpacity style={[s.modalBtn, { borderColor: base.border }]} onPress={() => sync.cancelPairing()}>
                    <Text style={[s.modalBtnText, { color: base.text }]}>Cancel</Text>
                </TouchableOpacity>
                <Text style={[s.modalSub, { color: base.textFaint, textAlign: 'center', marginTop: 8 }]}>
                    Waiting for the other device to connect…
                </Text>
            </>
        );
    }

    if (modal.kind === 'remote-code') {
        const digits = codeInput.replace(/\D/g, '').slice(0, 6);
        const submit = async () => {
            if (digits.length !== 6) {
                Alert.alert('Pairing', 'Enter the 6-digit code shown on the other device.');
                return;
            }
            setBusy(true);
            await sync.submitPairingCode(digits, {
                serviceName: modal.serviceName || '',
                hostDeviceId: modal.hostDeviceId || '',
                nonce: modal.nonce || '',
            });
            setBusy(false);
        };
        return wrap(
            <>
                <Text style={[s.modalTitle, { color: base.text }]}>Enter Pairing Code</Text>
                <Text style={[s.modalSub, { color: base.textDim }]}>
                    Enter the 6-digit code shown on the other device. Optionally scan its QR code first so both devices find each other directly.
                </Text>
                <TextInput
                    value={formatCode(codeInput)}
                    onChangeText={(t) => setCodeInput(t.replace(/\D/g, '').slice(0, 6))}
                    keyboardType="number-pad"
                    placeholder="000 000"
                    placeholderTextColor={base.textFaint}
                    style={[s.codeInput, { color: base.text, borderColor: base.border, backgroundColor: base.bg }]}
                    maxLength={7}
                    editable={!busy}
                    autoFocus
                />
                <TouchableOpacity
                    style={[s.modalBtn, { borderColor: theme.accent, marginBottom: 10 }]}
                    onPress={async () => {
                        const parsed = await sync.scanPairingQR();
                        if (!parsed) Alert.alert('Scan QR Code', 'The QR code could not be read or is not a SySlate pairing code.');
                    }}
                    disabled={busy}
                >
                    <Text style={[s.modalBtnText, { color: theme.accent }]}>Scan QR Code</Text>
                </TouchableOpacity>
                {!!modal.hostDeviceId && (
                    <Text style={[s.modalSub, { color: base.textFaint, textAlign: 'center' }]}>
                        QR target: {String(modal.hostDeviceId).slice(0, 8)}
                    </Text>
                )}
                <View style={s.modalRow}>
                    <TouchableOpacity style={[s.modalBtn, { borderColor: base.border, flex: 1, marginRight: 8 }]} onPress={() => sync.cancelPairing()} disabled={busy}>
                        <Text style={[s.modalBtnText, { color: base.text }]}>Cancel</Text>
                    </TouchableOpacity>
                    <TouchableOpacity style={[s.modalBtn, { borderColor: theme.accent, flex: 1, backgroundColor: theme.accent }]} onPress={submit} disabled={busy || digits.length !== 6}>
                        <Text style={[s.modalBtnText, { color: theme.onAccent || '#fff' }]}>{busy ? 'Connecting…' : 'Connect'}</Text>
                    </TouchableOpacity>
                </View>
            </>
        );
    }

    if (modal.kind === 'remote-waiting') {
        return wrap(
            <>
                <Text style={[s.modalTitle, { color: base.text }]}>Connecting…</Text>
                <ActivityIndicator color={theme.accent} style={{ marginVertical: 18 }} />
                <Text style={[s.modalSub, { color: base.textDim, textAlign: 'center' }]}>
                    Establishing an encrypted connection with the other device. Keep both devices nearby.
                </Text>
                <TouchableOpacity style={[s.modalBtn, { borderColor: base.border }]} onPress={() => sync.cancelPairing()}>
                    <Text style={[s.modalBtnText, { color: base.text }]}>Cancel</Text>
                </TouchableOpacity>
            </>
        );
    }

    if (modal.kind === 'pair-confirm') {
        const waiting = !!modal.localConfirmed;
        return wrap(
            <>
                <Text style={[s.modalTitle, { color: base.text }]}>Confirm Pairing</Text>
                <Text style={[s.modalSub, { color: base.textDim }]}>
                    {modal.role === 'host'
                        ? `“${modal.name || 'Device'}” wants to pair with this device.`
                        : `You are pairing with “${modal.name || 'Device'}”.`}
                    {' '}Check the device name and confirm on both devices. A fresh long-term key is saved only after both confirm.
                </Text>
                <Text style={[s.pairIdText, { color: base.textFaint }]}>Device ID: {String(modal.deviceId || '').slice(0, 8) || 'Pending'}</Text>
                <View style={s.modalRow}>
                    <TouchableOpacity style={[s.modalBtn, { borderColor: base.border, flex: 1, marginRight: 8 }]} onPress={() => sync.cancelPairing()}>
                        <Text style={[s.modalBtnText, { color: base.text }]}>Cancel</Text>
                    </TouchableOpacity>
                    <TouchableOpacity
                        style={[s.modalBtn, { borderColor: theme.accent, flex: 1, backgroundColor: waiting ? 'transparent' : theme.accent }]}
                        onPress={() => { sync.confirmPairing().catch(() => { }); }}
                        disabled={waiting}
                    >
                        <Text style={[s.modalBtnText, { color: waiting ? theme.accent : (theme.onAccent || '#fff') }]}>
                            {waiting ? 'Waiting…' : 'Confirm'}
                        </Text>
                    </TouchableOpacity>
                </View>
                {waiting && (
                    <Text style={[s.modalSub, { color: base.textFaint, textAlign: 'center', marginTop: 8 }]}>
                        Waiting for the other device to confirm…
                    </Text>
                )}
            </>
        );
    }

    return null;
}

export default function SyncSection() {
    const sync = useSync();
    const { base, theme } = useTheme();
    const s = useMemo(() => makeStyles(base, theme), [base, theme]);
    const [nameDraft, setNameDraft] = useState(sync?.deviceName || '');
    const [busyAction, setBusyAction] = useState('');
    const [repairing, setRepairing] = useState(false);

    useEffect(() => {
        setNameDraft(sync?.deviceName || '');
    }, [sync?.deviceName]);

    if (!sync) return null;

    const toggleRow = (label, sub, value, onChange, first) => (
        <View style={[s.toggleRow, first && { borderTopWidth: 0 }]}>
            <View style={{ flex: 1, paddingRight: 12 }}>
                <Text style={s.toggleLabel}>{label}</Text>
                {!!sub && <Text style={s.toggleSub}>{sub}</Text>}
            </View>
            <Switch
                value={!!value}
                onValueChange={(v) => { haptic.select(); onChange(v); }}
                trackColor={{ false: '#222', true: theme.accent }}
                thumbColor="#fff"
            />
        </View>
    );

    const commitName = async () => {
        const clean = String(nameDraft || '').trim().slice(0, 60);
        if (!clean) { setNameDraft(sync.deviceName || ''); return; }
        if (clean !== sync.deviceName) await sync.setDeviceName(clean);
    };

    const doExport = async (peerDeviceId) => {
        setBusyAction('export');
        try {
            const uri = await sync.exportDelta(peerDeviceId);
            if (!uri) Alert.alert('Export', 'Could not create the sync file.');
        } catch (e) {
            Alert.alert('Export failed', String(e?.message || e));
        } finally { setBusyAction(''); }
    };

    const askExport = () => {
        if (!sync.pairings.length) { doExport(); return; }
        const options = [
            ...sync.pairings.map((p) => ({ text: `Signed for ${p.name || 'Device'}`, onPress: () => doExport(p.deviceId) })),
            { text: 'All changes (unauthenticated)', onPress: () => doExport() },
            { text: 'Cancel', style: 'cancel' },
        ];
        Alert.alert('Export Sync File', 'Share a .musicsync file through AirDrop, Files, or any other app.', options);
    };

    const doImport = async () => {
        setBusyAction('import');
        try {
            const result = await sync.importDelta();
            if (!result) return;
            Alert.alert(
                'Sync File Imported',
                `${result.summary}${result.verified ? '\n\nSignature verified for paired device.' : '\n\nNo paired-device signature on this file.'}`
            );
        } catch (e) {
            Alert.alert('Import failed', String(e?.message || e));
        } finally { setBusyAction(''); }
    };

    const askRepair = () => {
        Alert.alert(
            'Repair play counts?',
            'Raises any play count that is lower than your sync history or the saved backup. It never lowers a count. It can only restore what the sync history or backup still holds.',
            [
                { text: 'Cancel', style: 'cancel' },
                {
                    text: 'Repair', onPress: async () => {
                        setRepairing(true);
                        try {
                            const r = await sync.repairCounts();
                            const n = Number(r?.raised) || 0;
                            Alert.alert('Repair finished', n ? `Raised ${n} song${n === 1 ? '' : 's'}.` : 'Nothing needed raising.');
                        } catch (e) { Alert.alert('Repair failed', String(e?.message || e)); }
                        setRepairing(false);
                    },
                },
            ]
        );
    };

    const askReset = () => {
        Alert.alert(
            'Reset Sync State?',
            'This clears sync bookmarks, the sync event log, sync baselines, pairings and saved peer keys. Your music, playlists, materialized play counts, device identity and every non-sync setting stay untouched.',
            [
                { text: 'Cancel', style: 'cancel' },
                {
                    text: 'Reset Sync State', style: 'destructive', onPress: async () => {
                        try { await sync.resetSyncState(); } catch (e) { Alert.alert('Reset failed', String(e?.message || e)); }
                    },
                },
            ]
        );
    };

    const confirmUnpair = (p) => {
        Alert.alert(`Unpair ${p.name || 'Device'}?`, 'Sync stops with this device and its saved key is removed. Your library and playlists are untouched.', [
            { text: 'Cancel', style: 'cancel' },
            { text: 'Unpair', style: 'destructive', onPress: () => { sync.unpair(p.deviceId).catch(() => { }); } },
        ]);
    };

    const peerList = Object.values(sync.peers || {});
    const statusColor = (status) => status === 'Offline' ? base.textFaint : theme.accent;

    return (
        <View>
            {!sync.nativeAvailable && (
                <View style={[s.banner, { borderColor: '#a16207', backgroundColor: '#2a1f05' }]}>
                    <Text style={s.bannerText}>Sync networking is not available in this build.</Text>
                </View>
            )}
            {!!sync.errorBanner && (
                <View style={[s.banner, { borderColor: theme.accent }]}>
                    <Text style={[s.bannerText, { flex: 1 }]}>{sync.errorBanner}</Text>
                    <TouchableOpacity onPress={sync.dismissError}><Text style={[s.bannerAction, { color: theme.accent }]}>Dismiss</Text></TouchableOpacity>
                </View>
            )}
            {toggleRow(
                'Enable Syncing',
                'Optional local-first sync between your own devices. Works offline; nothing is sent to a cloud service. Off keeps all sync networking, discovery and hooks disabled.',
                sync.enabled,
                sync.setEnabled,
                true
            )}

            {sync.enabled && (
                <>
                    {sync.localNetworkDenied && (
                        <View style={[s.banner, { borderColor: '#a16207', backgroundColor: '#2a1f05' }]}>
                            <Text style={[s.bannerText, { flex: 1 }]}>
                                Local Network access is off, so SySlate cannot find other devices. Enable Local Network for SySlate in iOS Settings.
                            </Text>
                            <TouchableOpacity onPress={sync.openAppSettings}>
                                <Text style={[s.bannerAction, { color: theme.accent }]}>Settings</Text>
                            </TouchableOpacity>
                        </View>
                    )}

                    <View style={s.row}>
                        <Text style={s.rowLabel}>Device Name</Text>
                        <TextInput
                            value={nameDraft}
                            onChangeText={setNameDraft}
                            onEndEditing={commitName}
                            onBlur={commitName}
                            style={[s.textInput, { color: base.text, borderColor: base.border, backgroundColor: base.bg }]}
                            maxLength={60}
                            autoCorrect={false}
                            placeholder="Device name"
                            placeholderTextColor={base.textFaint}
                            returnKeyType="done"
                            onSubmitEditing={commitName}
                        />
                        <Text style={s.rowSub}>Shown on your other paired devices.</Text>
                    </View>

                    <View style={s.row}>
                        <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}>
                            <Text style={s.rowLabel}>Device ID</Text>
                            {sync.hashing.running && (
                                <View style={{ flexDirection: 'row', alignItems: 'center' }}>
                                    <ActivityIndicator color={theme.accent} size="small" style={{ marginRight: 6 }} />
                                    <Text style={[s.mono, { color: base.textDim, marginTop: 0 }]} numberOfLines={1}>{sync.hashing.done}/{sync.hashing.total || '…'}</Text>
                                </View>
                            )}
                        </View>
                        <Text style={[s.mono, { color: base.textDim }]}>{sync.deviceIdShort || '…'}</Text>
                        <Text style={s.rowSub}>Read-only identity for this install.</Text>
                    </View>

                    <View style={[s.row, { borderBottomWidth: 0 }]}>
                        <Text style={s.rowLabel}>Pair New Device</Text>
                        <Text style={s.rowSub}>Pair once with a 6-digit code or QR, then reconnect automatically with a stored key.</Text>
                        <View style={s.pairBtnRow}>
                            <TouchableOpacity style={[s.actionBtn, { borderColor: theme.accent }]} onPress={() => sync.showPairingCode().catch(() => { })}>
                                <Text style={[s.actionBtnText, { color: theme.accent }]}>Show Pairing Code</Text>
                            </TouchableOpacity>
                            <TouchableOpacity style={[s.actionBtn, { borderColor: base.border }]} onPress={() => sync.openEnterPairingCode()}>
                                <Text style={[s.actionBtnText, { color: base.text }]}>Enter Code / Scan QR</Text>
                            </TouchableOpacity>
                        </View>
                    </View>

                    <View style={s.sectionDivider} />
                    <View style={s.subHeader}><Text style={s.subHeaderText}>Paired Devices</Text></View>
                    {peerList.length === 0 ? (
                        <View style={s.row}>
                            <Text style={[s.rowSub, { marginTop: 0 }]}>No paired devices yet.</Text>
                        </View>
                    ) : peerList.map((p, idx) => (
                        <View key={p.deviceId} style={[s.peerRow, idx === peerList.length - 1 && { borderBottomWidth: 0 }]}>
                            <View style={{ flex: 1, paddingRight: 10 }}>
                                <View style={{ flexDirection: 'row', alignItems: 'center', flexWrap: 'wrap' }}>
                                    <Text style={s.rowLabel}>{p.name || 'Device'}</Text>
                                    <View style={[s.statusBadge, { borderColor: statusColor(p.status) }]}>
                                        <Text style={[s.statusText, { color: statusColor(p.status) }]}>{p.status}</Text>
                                    </View>
                                </View>
                                <Text style={s.rowSub}>
                                    Last synced {relativeTime(p.lastSynced)} · {p.unsynced} unsynced change{p.unsynced === 1 ? '' : 's'}
                                </Text>
                                <Text style={[s.rowSub, { fontSize: 11 }]}>ID {String(p.deviceId).slice(0, 8)}</Text>
                            </View>
                            <TouchableOpacity style={[s.smallBtn, { borderColor: base.border }]} onPress={() => confirmUnpair(p)}>
                                <Text style={[s.smallBtnText, { color: base.textDim }]}>Unpair</Text>
                            </TouchableOpacity>
                        </View>
                    ))}

                    <View style={s.sectionDivider} />
                    {toggleRow(
                        'Auto-Sync When Connected',
                        'Exchange play counts, history and versioned metadata automatically whenever a paired device connects.',
                        sync.autoSync,
                        sync.setAutoSync,
                        true
                    )}
                    {toggleRow(
                        'Live Remote Control & Lyrics',
                        'Allow paired devices to control playback over the local network and mirror synced playback position with lyrics.',
                        sync.liveControl,
                        sync.setLiveControl,
                        false
                    )}
                    {toggleRow(
                        'Peer-to-Peer Wi-Fi (No Router)',
                        'Lets two nearby devices connect directly without a router. This can reduce Wi-Fi speed for this device and other apps while active, so it is only used during discovery, sync and live sessions.',
                        sync.p2pWifi,
                        sync.setP2pWifi,
                        false
                    )}

                    <View style={s.sectionDivider} />
                    <View style={s.subHeader}><Text style={s.subHeaderText}>Manual Sync File</Text></View>
                    <View style={s.row}>
                        <Text style={s.rowSub}>Export a compressed <Text style={s.monoInline}>.musicsync</Text> file and share it with AirDrop or Files, or import one received from another device.</Text>
                        <View style={s.pairBtnRow}>
                            <TouchableOpacity
                                style={[s.actionBtn, { borderColor: theme.accent, opacity: busyAction ? 0.5 : 1 }]}
                                onPress={askExport}
                                disabled={!!busyAction}
                            >
                                <Text style={[s.actionBtnText, { color: theme.accent }]}>{busyAction === 'export' ? 'Exporting…' : 'Export Sync File'}</Text>
                            </TouchableOpacity>
                            <TouchableOpacity
                                style={[s.actionBtn, { borderColor: base.border, opacity: busyAction ? 0.5 : 1 }]}
                                onPress={doImport}
                                disabled={!!busyAction}
                            >
                                <Text style={[s.actionBtnText, { color: base.text }]}>{busyAction === 'import' ? 'Importing…' : 'Import Sync File'}</Text>
                            </TouchableOpacity>
                        </View>
                    </View>

                    <View style={s.sectionDivider} />
                    <TouchableOpacity
                        style={s.dangerRow}
                        onPress={askRepair}
                        activeOpacity={0.7}
                        disabled={repairing || sync.hashing.running}
                    >
                        <Text style={[s.dangerText, { color: theme.accent, opacity: repairing || sync.hashing.running ? 0.5 : 1 }]}>{repairing ? 'Repairing…' : 'Repair Play Counts'}</Text>
                        <Text style={s.rowSub}>Raises counts that sync lowered, using the sync history and a backup taken before the first change. Wait for fingerprints to finish first.</Text>
                    </TouchableOpacity>
                    <View style={s.sectionDivider} />
                    <TouchableOpacity style={s.dangerRow} onPress={askReset} activeOpacity={0.7}>
                        <Text style={[s.dangerText, { color: '#ef4444' }]}>Reset Sync State</Text>
                        <Text style={s.rowSub}>Clears only sync bookmarks, event log, baselines, pairings and peer keys. Never touches local audio, playlists, materialized play counts or other settings.</Text>
                    </TouchableOpacity>
                </>
            )}
            <PairingModal />
        </View>
    );
}

const makeStyles = (base, theme) => StyleSheet.create({
    banner: {
        flexDirection: 'row', alignItems: 'center', marginHorizontal: 18, marginTop: 12,
        padding: 12, borderWidth: 1, borderRadius: 10,
    },
    bannerText: { color: base.text, fontSize: 13, lineHeight: 18, flex: 1 },
    bannerAction: { fontWeight: '700', fontSize: 13, marginLeft: 12 },
    toggleRow: { flexDirection: 'row', alignItems: 'center', padding: 18, paddingHorizontal: 24, borderTopWidth: 1, borderTopColor: base.border },
    toggleLabel: { color: base.text, fontSize: 15, fontWeight: '500' },
    toggleSub: { color: base.textFaint, fontSize: 12, marginTop: 3, lineHeight: 17 },
    row: { paddingVertical: 16, paddingHorizontal: 24, borderTopWidth: 1, borderTopColor: base.border },
    peerRow: { flexDirection: 'row', alignItems: 'center', paddingVertical: 14, paddingHorizontal: 24, borderBottomWidth: 1, borderBottomColor: base.border },
    rowLabel: { color: base.text, fontSize: 15, fontWeight: '500' },
    rowSub: { color: base.textFaint, fontSize: 12, marginTop: 4, lineHeight: 17 },
    textInput: { borderWidth: 1, borderRadius: 9, paddingHorizontal: 12, paddingVertical: 9, fontSize: 15, marginTop: 10 },
    mono: { fontSize: 15, marginTop: 8, fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }) },
    monoInline: { fontFamily: Platform.select({ ios: 'Menlo', default: 'monospace' }), fontSize: 12 },
    pairBtnRow: { flexDirection: 'row', flexWrap: 'wrap', marginTop: 12, gap: 10 },
    actionBtn: { borderWidth: 1, borderRadius: 10, paddingVertical: 10, paddingHorizontal: 14 },
    actionBtnText: { fontSize: 14, fontWeight: '600' },
    smallBtn: { borderWidth: 1, borderRadius: 8, paddingVertical: 7, paddingHorizontal: 11 },
    smallBtnText: { fontSize: 12, fontWeight: '600' },
    sectionDivider: { height: 1, backgroundColor: base.border },
    subHeader: { paddingHorizontal: 24, paddingTop: 14, paddingBottom: 6 },
    subHeaderText: { color: base.textDim, fontSize: 11, fontWeight: '700', letterSpacing: 1, textTransform: 'uppercase' },
    statusBadge: { borderWidth: 1, borderRadius: 7, paddingHorizontal: 6, paddingVertical: 1, marginLeft: 8 },
    statusText: { fontSize: 10, fontWeight: '700' },
    dangerRow: { paddingVertical: 16, paddingHorizontal: 24 },
    dangerText: { fontSize: 15, fontWeight: '600' },
    modalBackdrop: { flex: 1, backgroundColor: 'rgba(0,0,0,0.72)', justifyContent: 'center', paddingHorizontal: 24 },
    modalCard: { borderWidth: 1, borderRadius: 18, padding: 22, maxHeight: '88%' },
    modalTitle: { fontSize: 20, fontWeight: '700', marginBottom: 8 },
    modalSub: { fontSize: 13, lineHeight: 19, marginBottom: 10 },
    bigCode: { fontSize: 40, fontWeight: '800', letterSpacing: 4, textAlign: 'center', marginVertical: 10 },
    qr: { width: 210, height: 210, alignSelf: 'center', borderWidth: 1, borderRadius: 10, marginVertical: 8, backgroundColor: '#fff' },
    codeInput: { borderWidth: 1, borderRadius: 12, paddingVertical: 12, paddingHorizontal: 16, fontSize: 30, fontWeight: '700', textAlign: 'center', letterSpacing: 4, marginVertical: 8 },
    modalBtn: { borderWidth: 1, borderRadius: 10, paddingVertical: 12, alignItems: 'center', marginTop: 10 },
    modalBtnText: { fontSize: 15, fontWeight: '600' },
    modalRow: { flexDirection: 'row', marginTop: 6 },
    pairIdText: { fontSize: 12, textAlign: 'center', marginBottom: 10 },
});
