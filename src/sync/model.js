'use strict';
// Pure data model for the optional local-first sync layer.
// CommonJS on purpose: these modules are shared by React Native (Metro/Babel)
// and by the zero-dependency node:test suite in tests/.

const FORMAT_VERSION = 1;

const SYNC_EVENT_KINDS = Object.freeze({
    TRACK_PLAYED: 'trackPlayed',
    BASELINE: 'baseline',
    BASELINE_SNAPSHOT: 'baselineSnapshot',
    LYRICS_UPDATED: 'lyricsUpdated',
    METADATA_UPDATED: 'metadataUpdated',
    PLAYLIST_CREATED: 'playlistCreated',
    PLAYLIST_RENAMED: 'playlistRenamed',
    PLAYLIST_DELETED: 'playlistDeleted',
    PLAYLIST_ITEM_ADDED: 'playlistItemAdded',
    PLAYLIST_ITEM_REMOVED: 'playlistItemRemoved',
    PLAYLIST_ITEM_MOVED: 'playlistItemMoved',
});

const ALLOWED_KINDS = new Set(Object.values(SYNC_EVENT_KINDS));
const MAX_EVENTS_PER_ENVELOPE = 100000;
const MAX_PAYLOAD_CHARS = 2 * 1024 * 1024;

const isPlainObject = (v) => !!v && typeof v === 'object' && !Array.isArray(v);

function eventIdFor(deviceId, seq) {
    return `${deviceId}:${seq}`;
}

function makeEvent(deviceId, seq, kind, payload, createdAtUnixMs) {
    return {
        eventId: eventIdFor(deviceId, seq),
        deviceId,
        seq,
        createdAtUnixMs: Number.isFinite(createdAtUnixMs) ? Math.trunc(createdAtUnixMs) : Date.now(),
        kind,
        payload: payload || {},
    };
}

// Returns null when valid, otherwise a short error string.
function validateEvent(e) {
    if (!isPlainObject(e)) return 'event is not an object';
    if (typeof e.eventId !== 'string' || !e.eventId) return 'eventId missing';
    if (typeof e.deviceId !== 'string' || !e.deviceId) return 'deviceId missing';
    if (!Number.isInteger(e.seq) || e.seq < 1) return 'seq must be a positive integer';
    if (e.eventId !== eventIdFor(e.deviceId, e.seq)) return 'eventId does not match deviceId:seq';
    if (!Number.isFinite(e.createdAtUnixMs)) return 'createdAtUnixMs missing';
    if (!ALLOWED_KINDS.has(e.kind)) return `unknown kind ${String(e.kind)}`;
    if (!isPlainObject(e.payload)) return 'payload must be an object';
    try {
        if (JSON.stringify(e.payload).length > MAX_PAYLOAD_CHARS) return 'payload too large';
    } catch {
        return 'payload is not serializable';
    }
    return null;
}

// Validates the .musicsync envelope. Returns null when valid.
function validateEnvelope(env) {
    if (!isPlainObject(env)) return 'envelope is not an object';
    if (env.formatVersion !== FORMAT_VERSION) return `unsupported formatVersion ${String(env.formatVersion)}`;
    if (typeof env.senderDeviceId !== 'string' || !env.senderDeviceId) return 'senderDeviceId missing';
    if (env.senderDeviceName !== undefined && typeof env.senderDeviceName !== 'string') return 'senderDeviceName invalid';
    if (!Number.isFinite(env.generatedAtUnixMs)) return 'generatedAtUnixMs missing';
    if (env.fromBookmarkMap !== undefined && !isPlainObject(env.fromBookmarkMap)) return 'fromBookmarkMap invalid';
    if (!Array.isArray(env.events)) return 'events must be an array';
    if (env.events.length > MAX_EVENTS_PER_ENVELOPE) return 'too many events';
    for (let i = 0; i < env.events.length; i++) {
        const err = validateEvent(env.events[i]);
        if (err) return `event ${i}: ${err}`;
    }
    return null;
}

function canonicalize(value) {
    if (value === null || typeof value !== 'object') return value;
    if (Array.isArray(value)) return value.map(canonicalize);
    const out = {};
    for (const key of Object.keys(value).sort()) out[key] = canonicalize(value[key]);
    return out;
}

// Stable key ordering so HMAC tags survive JSON round-trips across devices.
function canonicalJSON(value) {
    return JSON.stringify(canonicalize(value));
}

module.exports = {
    FORMAT_VERSION,
    SYNC_EVENT_KINDS,
    MAX_EVENTS_PER_ENVELOPE,
    isPlainObject,
    eventIdFor,
    makeEvent,
    validateEvent,
    validateEnvelope,
    canonicalJSON,
};
