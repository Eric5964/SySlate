'use strict';
// Namespaced AsyncStorage keys for the sync feature.
// None of these existed before. `sync_pending_deletes` (used by utils/mirrorSync.js)
// is deliberately NOT part of this list and is never touched.

const STORAGE_KEYS = Object.freeze({
    enabled: 'sync_enabled',
    deviceName: 'sync_device_name',
    deviceId: 'sync_device_id',
    autoSync: 'sync_auto_sync',
    liveControl: 'sync_live_control',
    p2pWifi: 'sync_p2p_wifi',
    state: 'sync_state_v1',
    log: 'sync_log_v1',
    pairings: 'sync_pairings_v1',
    peerBookmarks: 'sync_peer_bookmarks_v1',
    lastSync: 'sync_last_sync_v1',
    nextSeq: 'sync_next_seq_v1',
});

const DEFAULTS = Object.freeze({
    enabled: false,
    autoSync: true,
    liveControl: true,
    p2pWifi: false,
});

// Reset clears bookmarks, event log, baselines and pairings.
// It deliberately keeps the master toggle, device id, device name and option toggles.
const RESET_KEYS = Object.freeze([
    STORAGE_KEYS.state,
    STORAGE_KEYS.log,
    STORAGE_KEYS.pairings,
    STORAGE_KEYS.peerBookmarks,
    STORAGE_KEYS.lastSync,
]);

module.exports = { STORAGE_KEYS, DEFAULTS, RESET_KEYS };
