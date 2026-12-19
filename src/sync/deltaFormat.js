'use strict';
// Pure .musicsync outer/envelope validation and summary helpers.
// CommonJS so node:test can exercise the file format without native modules;
// src/sync/deltaFile.js adds the native lzfse + Keychain HMAC steps on top.

const model = require('./model');

const MAGIC = 'SYSLATE_MUSICSYNC';
const MAX_FILE_TEXT_BYTES = 64 * 1024 * 1024;      // outer base64 JSON text
const MAX_ENVELOPE_BYTES = 32 * 1024 * 1024;       // decompressed envelope JSON

class DeltaFileError extends Error {
    constructor(code, message) {
        super(message || code);
        this.name = 'DeltaFileError';
        this.code = code;
    }
}

function buildOuterText(payload) {
    return JSON.stringify({
        magic: MAGIC,
        formatVersion: model.FORMAT_VERSION,
        compression: 'lzfse',
        payload,
    });
}

// Validates and parses the outer wrapper around the compressed payload.
function parseOuterText(text) {
    if (typeof text !== 'string' || !text) throw new DeltaFileError('EMPTY', 'The file is empty');
    if (text.length > MAX_FILE_TEXT_BYTES) throw new DeltaFileError('TOO_LARGE', 'The sync file is too large');
    let outer;
    try { outer = JSON.parse(text); } catch { throw new DeltaFileError('BAD_JSON', 'Not a SySlate sync file'); }
    if (!outer || outer.magic !== MAGIC) throw new DeltaFileError('BAD_MAGIC', 'Not a SySlate sync file');
    if (outer.formatVersion !== model.FORMAT_VERSION) throw new DeltaFileError('BAD_VERSION', `Unsupported sync file version ${String(outer.formatVersion)}`);
    if (outer.compression !== 'lzfse') throw new DeltaFileError('BAD_COMPRESSION', 'Unsupported compression');
    if (typeof outer.payload !== 'string' || outer.payload.length > MAX_FILE_TEXT_BYTES) {
        throw new DeltaFileError('BAD_PAYLOAD', 'Missing or oversized payload');
    }
    return outer;
}

// Validates and parses the decompressed JSON envelope (schema + events).
function parseEnvelopeText(envelopeText) {
    if (typeof envelopeText !== 'string' || envelopeText.length > MAX_ENVELOPE_BYTES) {
        throw new DeltaFileError('TOO_LARGE', 'The sync file expands beyond the size limit');
    }
    let envelope;
    try { envelope = JSON.parse(envelopeText); } catch { throw new DeltaFileError('BAD_JSON', 'Sync envelope is not valid JSON'); }
    const err = model.validateEnvelope(envelope);
    if (err) throw new DeltaFileError('BAD_ENVELOPE', err);
    return envelope;
}

// Canonical bytes covered by the optional paired-peer HMAC tag (envelope
// minus `hmac`, keys sorted recursively).
function canonicalHmacInput(envelope) {
    const unsigned = { ...envelope };
    delete unsigned.hmac;
    return model.canonicalJSON(unsigned);
}

/** Summary line for the post-import sheet. */
function summarizeApplied(result) {
    const byKind = result?.byKind || {};
    const plays = byKind.trackPlayed || 0;
    const lyrics = byKind.lyricsUpdated || 0;
    const playlistKinds = ['playlistCreated', 'playlistRenamed', 'playlistDeleted', 'playlistItemAdded', 'playlistItemRemoved', 'playlistItemMoved'];
    const playlists = playlistKinds.reduce((n, k) => n + (byKind[k] || 0), 0);
    const skipped = result?.skipped || 0;
    return `Applied ${plays} new play${plays === 1 ? '' : 's'}, ${lyrics} lyric update${lyrics === 1 ? '' : 's'}, ${playlists} playlist change${playlists === 1 ? '' : 's'}; skipped ${skipped} duplicate${skipped === 1 ? '' : 's'}.`;
}

module.exports = {
    MAGIC,
    MAX_FILE_TEXT_BYTES,
    MAX_ENVELOPE_BYTES,
    DeltaFileError,
    buildOuterText,
    parseOuterText,
    parseEnvelopeText,
    canonicalHmacInput,
    summarizeApplied,
};
