import * as FileSystem from 'expo-file-system';
import { Share } from 'react-native';
import model from './model';
import merge from './merge';
import deltaFormat from './deltaFormat';
import { SyncNative, isAvailable } from './native';

const {
    MAGIC,
    MAX_FILE_TEXT_BYTES,
    MAX_ENVELOPE_BYTES,
    DeltaFileError,
    buildOuterText,
    parseOuterText,
    parseEnvelopeText,
    canonicalHmacInput,
    summarizeApplied,
} = deltaFormat;

/**
 * Builds the compressed .musicsync file text.
 * If `hmacKeyBase64` is provided (exporting for a paired peer) the envelope
 * carries an HMAC-SHA256 tag over a canonical JSON encoding.
 */
export async function buildDeltaFileText({ events, senderDeviceId, senderDeviceName, fromBookmarkMap, hmacKeyBase64 }) {
    if (!isAvailable) throw new DeltaFileError('NATIVE_UNAVAILABLE', 'Sync native bridge is not available in this build');
    const envelope = {
        formatVersion: model.FORMAT_VERSION,
        senderDeviceId,
        senderDeviceName: senderDeviceName || '',
        generatedAtUnixMs: Date.now(),
        fromBookmarkMap: fromBookmarkMap || {},
        events: Array.isArray(events) ? events : [],
    };
    if (hmacKeyBase64) {
        const tag = await SyncNative.hmacSHA256Text(hmacKeyBase64, canonicalHmacInput(envelope));
        envelope.hmac = String(tag || '');
    }
    const payload = await SyncNative.compressText(JSON.stringify(envelope));
    return buildOuterText(payload);
}

export async function writeDeltaFile(text, nameHint = 'syslate-sync') {
    const dir = FileSystem.cacheDirectory || FileSystem.documentDirectory;
    if (!dir) throw new DeltaFileError('NO_DIRECTORY', 'No writable cache directory');
    const safe = String(nameHint).replace(/[^a-zA-Z0-9_-]+/g, '-').slice(0, 40) || 'syslate-sync';
    const uri = `${dir}${safe}-${Date.now()}.musicsync`;
    await FileSystem.writeAsStringAsync(uri, text, { encoding: FileSystem.EncodingType.UTF8 });
    return uri;
}

/**
 * Parses + validates a .musicsync file without applying anything.
 * `keyForSender(deviceId)` resolves to the paired base64 Keychain secret or null.
 * Paired senders MUST carry a valid HMAC tag.
 */
export async function parseDeltaFileText(text, keyForSender) {
    const outer = parseOuterText(text);
    let envelopeText;
    try {
        envelopeText = await SyncNative.decompressText(outer.payload, MAX_ENVELOPE_BYTES);
    } catch (e) {
        throw new DeltaFileError('DECOMPRESS', e?.message || 'Could not decompress the sync file');
    }
    const envelope = parseEnvelopeText(envelopeText);

    let verified = false;
    let key = null;
    if (typeof keyForSender === 'function') {
        try { key = await keyForSender(envelope.senderDeviceId); } catch { key = null; }
    }
    if (key) {
        if (typeof envelope.hmac !== 'string' || !envelope.hmac) {
            throw new DeltaFileError('MISSING_HMAC', 'This file came from a paired device but is not authenticated');
        }
        const expect = String(await SyncNative.hmacSHA256Text(key, canonicalHmacInput(envelope)) || '');
        if (expect.length !== envelope.hmac.length) throw new DeltaFileError('BAD_HMAC', 'Authentication failed');
        let diff = 0;
        for (let i = 0; i < expect.length; i++) diff |= expect.charCodeAt(i) ^ envelope.hmac.charCodeAt(i);
        if (diff !== 0) throw new DeltaFileError('BAD_HMAC', 'Authentication failed');
        verified = true;
    }
    return { envelope, verified };
}

export async function pickDeltaFile() {
    let DocumentPicker;
    try { DocumentPicker = require('expo-document-picker'); } catch { DocumentPicker = null; }
    if (!DocumentPicker?.getDocumentAsync) throw new DeltaFileError('NO_PICKER', 'File picking is not part of this build');
    const res = await DocumentPicker.getDocumentAsync({ type: '*/*', copyToCacheDirectory: true });
    if (res.canceled || !res.assets?.length) return null;
    const uri = res.assets[0].uri;
    let info = null;
    try { info = await FileSystem.getInfoAsync(uri, { size: true }); } catch { }
    if (info?.size && info.size > MAX_FILE_TEXT_BYTES) throw new DeltaFileError('TOO_LARGE', 'The sync file is too large');
    const text = await FileSystem.readAsStringAsync(uri, { encoding: FileSystem.EncodingType.UTF8 });
    try { await FileSystem.deleteAsync(uri, { idempotent: true }); } catch { }
    return text;
}

export async function shareDeltaFile(uri, title = 'SySlate Sync') {
    await Share.share({ url: uri, title });
}

export { merge, DeltaFileError, MAGIC, summarizeApplied };
