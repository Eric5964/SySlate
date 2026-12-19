'use strict';
// Strict master-switch gate. When `enabled` is false every capability is off:
// no discovery, no sockets, no peer-to-peer radio, no background sync, no
// event recording. This is pure JS so the OFF-state guarantee is unit-tested.

function computeTransportConfig(prefs) {
    const enabled = !!prefs && prefs.enabled === true;
    if (!enabled) {
        return {
            enabled: false,
            discovery: false,
            autoSync: false,
            liveControl: false,
            p2p: false,
            allowEvents: false,
            allowNetworking: false,
        };
    }
    return {
        enabled: true,
        discovery: true,
        autoSync: prefs.autoSync !== false,
        liveControl: prefs.liveControl !== false,
        p2p: prefs.p2pWifi === true,
        allowEvents: true,
        allowNetworking: true,
    };
}

module.exports = { computeTransportConfig };
