import { NativeModules, NativeEventEmitter } from 'react-native';

// Single bridge to ios/SySlate/SyncBridge.swift. Nothing here is called while
// `Enable Syncing` is false (see SyncProvider's gate), so no listener,
// browser, socket or peer-to-peer radio is ever started in the OFF state.

const Bridge = NativeModules.SyncBridge || null;
let emitter = null;
if (Bridge) {
    try { emitter = new NativeEventEmitter(Bridge); } catch { emitter = null; }
}

export const EVENTS = {
    PEER_FOUND: 'SyncPeerFound',
    PEER_LOST: 'SyncPeerLost',
    CONNECTION_STATE: 'SyncConnectionState',
    MESSAGE: 'SyncMessage',
    PAIRING_CODE: 'SyncPairingCode',
    PAIRING_CONFIRM: 'SyncPairingConfirm',
    PAIRED: 'SyncPaired',
    ERROR: 'SyncError',
    LOCAL_NETWORK_DENIED: 'SyncLocalNetworkDenied',
    PATH_CHANGED: 'SyncPathChanged',
    TRANSPORT_STATE: 'SyncTransportState',
};

export const isAvailable = !!Bridge && typeof Bridge.hashFile === 'function';

function call(name, ...args) {
    if (!Bridge || typeof Bridge[name] !== 'function') {
        return Promise.reject(new Error(`SyncBridge.${name} is not available in this build`));
    }
    return Bridge[name](...args);
}

export function subscribe(event, handler) {
    if (!emitter) return () => { };
    const sub = emitter.addListener(event, handler);
    return () => { try { sub.remove(); } catch { } };
}

export const SyncNative = {
    isAvailable,
    getDeviceInfo: () => call('getDeviceInfo'),
    randomUUID: () => call('randomUUID'),
    randomBytesBase64: (count) => call('randomBytesBase64', count),
    uptimeMs: () => call('uptimeMs'),
    hashFile: (uri) => call('hashFile', uri),
    compressText: (text) => call('compressText', text),
    decompressText: (b64, maxBytes) => call('decompressText', b64, maxBytes),
    hmacSHA256Text: (keyBase64, text) => call('hmacSHA256Text', keyBase64, text),
    makeQRCode: (text, destPath) => call('makeQRCode', text, destPath),
    scanQRCode: () => call('scanQRCode'),
    keychainSet: (account, b64) => call('keychainSet', account, b64),
    keychainGet: (account) => call('keychainGet', account),
    keychainDelete: (account) => call('keychainDelete', account),
    keychainDeleteAll: (prefix) => call('keychainDeleteAll', prefix),
    startTransport: (options) => call('startTransport', options),
    stopTransport: () => call('stopTransport'),
    refreshDiscovery: () => call('refreshDiscovery'),
    beginPairing: (deviceId, deviceName) => call('beginPairing', deviceId, deviceName),
    pairWithCode: (options) => call('pairWithCode', options),
    confirmPairing: (peerId) => call('confirmPairing', peerId),
    cancelPairing: (peerId) => call('cancelPairing', peerId),
    connectPeer: (peerId) => call('connectPeer', peerId),
    disconnectPeer: (peerId) => call('disconnectPeer', peerId),
    sendToPeer: (peerId, json) => call('sendToPeer', peerId, json),
    unpairPeer: (peerId, deviceId) => call('unpairPeer', peerId, deviceId),
    openAppSettings: () => call('openAppSettings'),
    getPairingPeers: () => call('getPairingPeers'),
};
