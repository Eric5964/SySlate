import Foundation
import UIKit
import CryptoKit
import Compression
import Network
import Security
import AVFoundation
import CoreImage
import Dispatch

// Native bridge for optional, local-first cross-device syncing and live
// Host/Remote control. Nothing in this file is started until JS calls
// startTransport(), which only happens while the "Enable Syncing" setting is
// on. There is no cloud component and no Apple-managed entitlement.

private enum SyncConst {
    static let maxFrameBytes = 4 * 1024 * 1024
    static let defaultServiceType = "_syslatesync._tcp"
    static let keychainService = "com.david.syslate.sync.v1"
    static let peerSecretPrefix = "sync_peer_secret_"
    static let pskIdentityPair = "pair"
    static let pairingCodeLifetimeSeconds: TimeInterval = 120
    static let connectTimeoutSeconds: TimeInterval = 15
    static let maxHostPairingFailures = 5
    static let maxClientPairingFailures = 5
    static let clientPairingFailureWindow: TimeInterval = 60
}

// MARK: - Length-prefixed JSON framer (4-byte big-endian length + UTF-8 JSON)

final class SyncFramer: NWProtocolFramerImplementation {
    static var label: String { "SySlate Sync" }
    static let definition = NWProtocolFramer.Definition(implementation: SyncFramer.self)

    required init(framer: NWProtocolFramer.Instance) {}

    func start(framer: NWProtocolFramer.Instance) -> NWProtocolFramer.StartResult {
        return .ready
    }

    func wakeup(framer: NWProtocolFramer.Instance) {}

    func stop(framer: NWProtocolFramer.Instance) -> Bool {
        return true
    }

    func cleanup(framer: NWProtocolFramer.Instance) {}

    func handleInput(framer: NWProtocolFramer.Instance) -> Int {
        while true {
            let headerSize = 4
            var headerLength: UInt32 = 0
            var parsedHeader = false
            let parsed = framer.parseInput(minimumIncompleteLength: headerSize, maximumLength: headerSize) { buffer, _ -> Int in
                guard let buffer = buffer, buffer.count >= headerSize else { return 0 }
                let b0 = UInt32(buffer[0]) << 24
                let b1 = UInt32(buffer[1]) << 16
                let b2 = UInt32(buffer[2]) << 8
                let b3 = UInt32(buffer[3])
                headerLength = b0 | b1 | b2 | b3
                parsedHeader = true
                return headerSize
            }
            guard parsed, parsedHeader else {
                // Ask to be woken up again once a full 4-byte length prefix is
                // available.
                return headerSize
            }
            guard headerLength > 0, headerLength <= UInt32(SyncConst.maxFrameBytes) else {
                // Match framing.js: zero-length and oversized frames are fatal.
                framer.markFailed(error: nil)
                return 0
            }
            let message = NWProtocolFramer.Message(definition: SyncFramer.definition)
            if !framer.deliverInputNoCopy(length: Int(headerLength), message: message, isComplete: true) {
                // Network.framework will deliver the reserved body bytes once
                // enough input arrives; wait for any amount of new data.
                return 0
            }
        }
    }

    func handleOutput(framer: NWProtocolFramer.Instance, message: NWProtocolFramer.Message, messageLength: Int, isComplete: Bool) {
        _ = message
        _ = isComplete
        guard messageLength > 0, messageLength <= SyncConst.maxFrameBytes, let length = UInt32(exactly: messageLength) else {
            framer.markFailed(error: nil)
            return
        }
        var beLength = length.bigEndian
        let header = withUnsafeBytes(of: &beLength) { Data($0) }
        framer.writeOutput(data: header)
        do {
            try framer.writeOutputNoCopy(length: messageLength)
        } catch {
            framer.markFailed(error: nil)
        }
    }
}

// MARK: - Internal state models

private struct DiscoveredPeer {
    let peerId: String
    let endpoint: NWEndpoint
    let serviceName: String
    let deviceId: String
    let deviceName: String
    let pairing: Bool
    let nonce: String
    var paired: Bool
    var signature: String
}

private final class PeerConnection {
    let peerId: String
    let connection: NWConnection
    var mode: String              // "paired" | "pair"
    let initiated: Bool
    var deviceId: String
    var deviceName: String
    let isIncoming: Bool
    var pairingCandidate: Bool
    var pairingGeneration: String?
    var isReady = false
    var closedHandled = false
    var timeoutToken: UUID?

    init(peerId: String,
         connection: NWConnection,
         mode: String,
         initiated: Bool,
         deviceId: String,
         deviceName: String,
         isIncoming: Bool,
         pairingCandidate: Bool,
         pairingGeneration: String?) {
        self.peerId = peerId
        self.connection = connection
        self.mode = mode
        self.initiated = initiated
        self.deviceId = deviceId
        self.deviceName = deviceName
        self.isIncoming = isIncoming
        self.pairingCandidate = pairingCandidate
        self.pairingGeneration = pairingGeneration
    }
}

private struct PairingHostState {
    let code: String
    let nonce: String
    let generation: String
    var failedAttempts: Int
}

private func syncError(_ code: String, _ message: String) -> NSError {
    return NSError(domain: "SyncBridge", code: 1, userInfo: [
        NSLocalizedDescriptionKey: message,
        "SyncErrorCode": code,
    ])
}

// MARK: - Bridge module

@objc(SyncBridge)
class SyncBridge: RCTEventEmitter {

    private let stateQueue = DispatchQueue(label: "com.david.syslate.sync.state")
    private let cryptoQueue = DispatchQueue(label: "com.david.syslate.sync.crypto", qos: .utility)
    private let listenersLock = NSLock()
    private var jsListenerCount = 0

    // Transport state (stateQueue only).
    private var transportActive = false
    private var ourDeviceId = ""
    private var ourDeviceName = ""
    private var serviceType = SyncConst.defaultServiceType
    private var p2pEnabled = false
    private var currentServiceName = ""

    private var listener: NWListener?
    private var browser: NWBrowser?
    private var pathMonitor: NWPathMonitor?
    private var listenerRetryCount = 0
    private var browserRetryCount = 0

    private var discovered: [String: DiscoveredPeer] = [:]
    private var connections: [String: PeerConnection] = [:]
    private var reconnectTokens: [String: UUID] = [:]
    private var reconnectAttempts: [String: Int] = [:]

    private var pairingHost: PairingHostState?
    private var pairingExpiryToken: UUID?
    private var pairingLockedUntil: Date?
    private var pairRequestSeq: Int = 0
    private var clientPairFailures: [Date] = []
    private var localNetworkDeniedEmitted = false

    // QR scanner state (main queue only).
    private var scannerController: QRScannerController?
    private var scanResolve: RCTPromiseResolveBlock?
    private var scanReject: RCTPromiseRejectBlock?
    private var scanPending = false

    override static func requiresMainQueueSetup() -> Bool {
        return false
    }

    override func supportedEvents() -> [String]! {
        return [
            "SyncPeerFound",
            "SyncPeerLost",
            "SyncConnectionState",
            "SyncMessage",
            "SyncPairingCode",
            "SyncPairingConfirm",
            "SyncPaired",
            "SyncError",
            "SyncLocalNetworkDenied",
            "SyncPathChanged",
            "SyncTransportState",
        ]
    }

    override func startObserving() {
        listenersLock.lock()
        jsListenerCount += 1
        listenersLock.unlock()
    }

    override func stopObserving() {
        listenersLock.lock()
        jsListenerCount = max(0, jsListenerCount - 1)
        listenersLock.unlock()
    }

    private func hasListeners() -> Bool {
        listenersLock.lock()
        defer { listenersLock.unlock() }
        return jsListenerCount > 0
    }

    // MARK: - Event emission

    private func emit(_ name: String, _ body: [String: Any] = [:]) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.hasListeners() else { return }
            self.sendEvent(withName: name, body: body)
        }
    }

    private func emitLocalNetworkDenied() {
        if localNetworkDeniedEmitted { return }
        localNetworkDeniedEmitted = true
        emit("SyncLocalNetworkDenied", [
            "message": "Local network access is off. Allow SySlate in Settings > Privacy & Security > Local Network to sync with your other devices.",
        ])
    }

    // MARK: - Keychain

    private func keychainBaseQuery(account: String) -> [String: Any] {
        return [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: SyncConst.keychainService,
            kSecAttrAccount as String: account,
        ]
    }

    private func keychainStatusError(_ status: OSStatus) -> NSError {
        let text = (SecCopyErrorMessageString(status, nil) as String?) ?? "Keychain error \(status)"
        return syncError("KEYCHAIN", text)
    }

    private func keychainWrite(account: String, data: Data) throws {
        let base = keychainBaseQuery(account: account)
        SecItemDelete(base as CFDictionary)
        var add = base
        add[kSecValueData as String] = data
        add[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        let status = SecItemAdd(add as CFDictionary, nil)
        if status != errSecSuccess {
            throw keychainStatusError(status)
        }
    }

    private func keychainRead(account: String) throws -> Data? {
        var query = keychainBaseQuery(account: account)
        query[kSecReturnData as String] = true
        query[kSecMatchLimit as String] = kSecMatchLimitOne
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status == errSecItemNotFound { return nil }
        if status != errSecSuccess { throw keychainStatusError(status) }
        return result as? Data
    }

    private func keychainRemove(account: String) throws {
        let status = SecItemDelete(keychainBaseQuery(account: account) as CFDictionary)
        if status != errSecSuccess && status != errSecItemNotFound {
            throw keychainStatusError(status)
        }
    }

    private func keychainAllAccounts() -> [String] {
        let query: [String: Any] = [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: SyncConst.keychainService,
            kSecReturnAttributes as String: true,
            kSecMatchLimit as String: kSecMatchLimitAll,
        ]
        var result: AnyObject?
        let status = SecItemCopyMatching(query as CFDictionary, &result)
        if status != errSecSuccess { return [] }
        if let items = result as? [[String: Any]] {
            return items.compactMap { $0[kSecAttrAccount as String] as? String }
        }
        if let items = result as? NSArray {
            return items.compactMap { ($0 as? NSDictionary)?[kSecAttrAccount as String] as? String }
        }
        return []
    }

    private func peerSecret(deviceId: String) -> Data? {
        guard !deviceId.isEmpty else { return nil }
        let data = try? keychainRead(account: SyncConst.peerSecretPrefix + deviceId)
        if let data = data, !data.isEmpty { return data }
        return nil
    }

    private func peerSecretExists(_ deviceId: String) -> Bool {
        return peerSecret(deviceId: deviceId) != nil
    }

    private func allPeerSecrets() -> [(deviceId: String, secret: Data)] {
        var out: [(String, Data)] = []
        for account in keychainAllAccounts() {
            guard account.hasPrefix(SyncConst.peerSecretPrefix) else { continue }
            let deviceId = String(account.dropFirst(SyncConst.peerSecretPrefix.count))
            guard !deviceId.isEmpty, let secret = peerSecret(deviceId: deviceId) else { continue }
            out.append((deviceId, secret))
        }
        return out
    }

    private func keychainDeleteAccounts(prefix: String) throws {
        for account in keychainAllAccounts() where account.hasPrefix(prefix) {
            try keychainRemove(account: account)
        }
    }

    // MARK: - Crypto helpers

    private func randomBytes(_ count: Int) throws -> Data {
        if count <= 0 { return Data() }
        var data = Data(count: count)
        let status = data.withUnsafeMutableBytes { (ptr: UnsafeMutableRawBufferPointer) -> OSStatus in
            guard let base = ptr.baseAddress else { return errSecParam }
            return SecRandomCopyBytes(kSecRandomDefault, count, base)
        }
        if status != errSecSuccess {
            throw syncError("RANDOM", "Could not generate secure random bytes")
        }
        return data
    }

    private func randomHex(_ byteCount: Int) throws -> String {
        let bytes = try randomBytes(byteCount)
        return bytes.map { String(format: "%02x", $0) }.joined()
    }

    private func makeSixDigitCode() throws -> String {
        let bytes = try randomBytes(4)
        var value: UInt32 = 0
        for b in bytes {
            value = (value << 8) | UInt32(b)
        }
        let code = value % 1000000
        return String(format: "%06d", Int(code))
    }

    private func derivePairingPSK(code: String, nonce: String) -> Data {
        let normalized = code.filter { $0.isNumber }
        let key = SymmetricKey(data: Data(normalized.utf8))
        let mac = HMAC<SHA256>.authenticationCode(for: Data(nonce.utf8), using: key)
        return Data(mac)
    }

    // MARK: - TLS PSK configuration

    private func dispatchData(_ data: Data) -> DispatchData {
        return data.withUnsafeBytes { DispatchData(bytes: $0) }
    }

    private func addPSK(_ sec: sec_protocol_options_t, psk: Data, identity: String) {
        let pskDD = dispatchData(psk)
        let idDD = dispatchData(Data(identity.utf8))
        sec_protocol_options_add_pre_shared_key(sec, pskDD as __DispatchData, idDD as __DispatchData)
    }

    private func appendPSKCipherSuite(_ sec: sec_protocol_options_t) {
        if let suite = tls_ciphersuite_t(rawValue: UInt16(TLS_PSK_WITH_AES_128_GCM_SHA256)) {
            sec_protocol_options_append_tls_ciphersuite(sec, suite)
        }
    }

    private func makeServerTLSOptions() -> NWProtocolTLS.Options {
        let tls = NWProtocolTLS.Options()
        let sec = tls.securityProtocolOptions
        appendPSKCipherSuite(sec)
        sec_protocol_options_set_tls_resumption_enabled(sec, false)
        sec_protocol_options_set_tls_tickets_enabled(sec, false)
        for peer in allPeerSecrets() {
            addPSK(sec, psk: peer.secret, identity: peer.deviceId)
        }
        if let host = pairingHost {
            let tempPSK = derivePairingPSK(code: host.code, nonce: host.nonce)
            addPSK(sec, psk: tempPSK, identity: SyncConst.pskIdentityPair)
        }
        return tls
    }

    private func makeClientTLSOptions(psk: Data, identity: String) -> NWProtocolTLS.Options {
        let tls = NWProtocolTLS.Options()
        let sec = tls.securityProtocolOptions
        appendPSKCipherSuite(sec)
        sec_protocol_options_set_tls_resumption_enabled(sec, false)
        sec_protocol_options_set_tls_tickets_enabled(sec, false)
        addPSK(sec, psk: psk, identity: identity)
        return tls
    }

    private func makeTCPOptions() -> NWProtocolTCP.Options {
        let tcp = NWProtocolTCP.Options()
        tcp.connectionTimeout = 10
        return tcp
    }

    private func attachFramer(_ params: NWParameters) {
        let framerOptions = NWProtocolFramer.Options(definition: SyncFramer.definition)
        params.defaultProtocolStack.applicationProtocols.insert(framerOptions, at: 0)
    }

    private func makeUniqueServiceName() -> String {
        let prefix = String(ourDeviceId.replacingOccurrences(of: "-", with: "").prefix(8))
        let suffixBytes = (try? randomBytes(2)) ?? Data([0x00, 0x01])
        let suffix = suffixBytes.map { String(format: "%02x", $0) }.joined()
        let base = prefix.isEmpty ? "SySlate" : "SySlate-\(prefix)"
        return "\(base)-\(suffix)"
    }

    private func currentTXTRecord() -> NWTXTRecord {
        var dict: [String: String] = [
            "v": "1",
            "deviceId": ourDeviceId,
            "deviceName": String(ourDeviceName.prefix(60)),
        ]
        if let host = pairingHost {
            dict["pairing"] = "1"
            dict["nonce"] = host.nonce
        }
        return NWTXTRecord(dict)
    }

    // MARK: - Transport lifecycle

    private func startListenerLocked() throws {
        listener?.cancel()
        listener = nil
        let tls = makeServerTLSOptions()
        let params = NWParameters(tls: tls, tcp: makeTCPOptions())
        params.includePeerToPeer = p2pEnabled
        attachFramer(params)
        currentServiceName = makeUniqueServiceName()
        let service = NWListener.Service(name: currentServiceName, type: serviceType, domain: nil, txtRecord: currentTXTRecord())
        let newListener = try NWListener(using: params)
        newListener.service = service
        listener = newListener
        newListener.newConnectionHandler = { [weak self] connection in
            self?.acceptIncomingConnection(connection)
        }
        newListener.stateUpdateHandler = { [weak self, weak newListener] state in
            guard let self = self, let l = newListener, self.listener === l else { return }
            self.handleListenerState(state)
        }
        newListener.start(queue: stateQueue)
    }

    private func rebuildListenerLocked() {
        guard transportActive else { return }
        do {
            try startListenerLocked()
        } catch {
            emit("SyncError", [
                "code": "LISTENER_FAILED",
                "message": "Could not advertise this device on the local network.",
            ])
        }
    }

    private func startBrowserLocked() {
        browser?.cancel()
        browser = nil
        let params = NWParameters(tls: nil, tcp: makeTCPOptions())
        params.includePeerToPeer = p2pEnabled
        let newBrowser = NWBrowser(for: .bonjourWithTXTRecord(type: serviceType, domain: nil), using: params)
        browser = newBrowser
        newBrowser.browseResultsChangedHandler = { [weak self, weak newBrowser] results, _ in
            guard let self = self, let b = newBrowser, self.browser === b else { return }
            self.handleBrowseResults(results)
        }
        newBrowser.stateUpdateHandler = { [weak self, weak newBrowser] state in
            guard let self = self, let b = newBrowser, self.browser === b else { return }
            self.handleBrowserState(state)
        }
        newBrowser.start(queue: stateQueue)
    }

    private func startPathMonitorLocked() {
        pathMonitor?.cancel()
        pathMonitor = nil
        let monitor = NWPathMonitor()
        pathMonitor = monitor
        monitor.pathUpdateHandler = { [weak self] path in
            guard let self = self, self.transportActive else { return }
            let status = path.status == .satisfied ? "satisfied" : "unsatisfied"
            self.emit("SyncPathChanged", [
                "status": status,
                "isExpensive": path.isExpensive,
                "isConstrained": path.isConstrained,
            ])
            if path.status == .satisfied {
                self.localNetworkDeniedEmitted = false
                self.reconnectDiscoveredPairedPeersLocked()
            }
        }
        monitor.start(queue: stateQueue)
    }

    private func reconnectDiscoveredPairedPeersLocked() {
        guard transportActive else { return }
        for peer in discovered.values where peer.paired && !peer.deviceId.isEmpty {
            startPairedConnectionLocked(to: peer)
        }
    }

    private func stopTransportLocked(notify: Bool) {
        transportActive = false
        pairingHost = nil
        pairingExpiryToken = nil
        pairRequestSeq += 1

        listener?.cancel()
        listener = nil
        browser?.cancel()
        browser = nil
        pathMonitor?.cancel()
        pathMonitor = nil
        currentServiceName = ""

        for pc in Array(connections.values) {
            closeConnection(pc, state: "disconnected", errorText: nil, allowReconnect: false, emitState: notify, countPairingFailure: false)
        }
        connections.removeAll()
        discovered.removeAll()
        reconnectTokens.removeAll()
        reconnectAttempts.removeAll()
        clientPairFailures.removeAll()
        localNetworkDeniedEmitted = false
        listenerRetryCount = 0
        browserRetryCount = 0
    }

    // MARK: - Listener / browser state

    private func handleListenerState(_ state: NWListener.State) {
        switch state {
        case .ready:
            listenerRetryCount = 0
            emit("SyncTransportState", [
                "state": "ready",
                "component": "listener",
                "p2p": p2pEnabled,
            ])
        case .waiting(let error):
            if isLocalNetworkPolicyError(error) {
                emitLocalNetworkDenied()
            }
        case .failed(let error):
            emit("SyncTransportState", [
                "state": "failed",
                "component": "listener",
                "p2p": p2pEnabled,
                "error": describeNWError(error),
            ])
            if isLocalNetworkPolicyError(error) {
                emitLocalNetworkDenied()
            }
            if transportActive {
                scheduleListenerRetryLocked()
            }
        case .cancelled:
            break
        case .setup:
            break
        @unknown default:
            break
        }
    }

    private func scheduleListenerRetryLocked() {
        if listenerRetryCount >= 5 { return }
        listenerRetryCount += 1
        let delay = min(30.0, pow(2.0, Double(listenerRetryCount - 1)) * 2.0)
        stateQueue.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, self.transportActive, self.listener != nil else { return }
            self.rebuildListenerLocked()
        }
    }

    private func handleBrowserState(_ state: NWBrowser.State) {
        switch state {
        case .ready:
            browserRetryCount = 0
            emit("SyncTransportState", [
                "state": "ready",
                "component": "browser",
                "p2p": p2pEnabled,
            ])
        case .waiting(let error):
            if isLocalNetworkPolicyError(error) {
                emitLocalNetworkDenied()
            }
        case .failed(let error):
            emit("SyncTransportState", [
                "state": "failed",
                "component": "browser",
                "p2p": p2pEnabled,
                "error": describeNWError(error),
            ])
            if isLocalNetworkPolicyError(error) {
                emitLocalNetworkDenied()
            }
            if transportActive {
                scheduleBrowserRetryLocked()
            }
        case .cancelled:
            break
        case .setup:
            break
        @unknown default:
            break
        }
    }

    private func scheduleBrowserRetryLocked() {
        if browserRetryCount >= 5 { return }
        browserRetryCount += 1
        let delay = min(30.0, pow(2.0, Double(browserRetryCount - 1)) * 2.0)
        stateQueue.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, self.transportActive else { return }
            self.startBrowserLocked()
        }
    }

    private func describeNWError(_ error: NWError) -> String {
        switch error {
        case .posix(let code):
            return "posix \(code.rawValue)"
        case .dns(let code):
            return "dns \(code)"
        case .tls(let status):
            return "tls \(status)"
        default:
            return String(describing: error)
        }
    }

    private func isLocalNetworkPolicyError(_ error: NWError) -> Bool {
        switch error {
        case .dns(let code):
            // kDNSServiceErr_PolicyDenied (-65570) / kDNSServiceErr_NoAuth (-65555)
            return code == -65570 || code == -65555
        case .posix(let code):
            return code.rawValue == EACCES || code.rawValue == EPERM
        default:
            return false
        }
    }

    // MARK: - Discovery

    private func handleBrowseResults(_ results: Set<NWBrowser.Result>) {
        var current: [String: DiscoveredPeer] = [:]
        for result in results {
            var serviceName = ""
            if case let .service(name, _, _, _) = result.endpoint {
                serviceName = name
            }
            var txt: [String: String] = [:]
            if case let .bonjour(record) = result.metadata {
                txt = record.dictionary
            }
            let deviceId = txt["deviceId"] ?? ""
            if !ourDeviceId.isEmpty && deviceId == ourDeviceId { continue }
            if !currentServiceName.isEmpty && serviceName == currentServiceName { continue }
            if deviceId.isEmpty && serviceName.isEmpty { continue }
            let deviceName = txt["deviceName"] ?? "Device"
            let pairing = txt["pairing"] == "1"
            let nonce = txt["nonce"] ?? ""
            let peerId = deviceId.isEmpty ? "svc:\(serviceName)" : "dev:\(deviceId)"
            let paired = !deviceId.isEmpty && peerSecretExists(deviceId)
            let signature = "\(serviceName)|\(deviceName)|\(pairing)|\(nonce)|\(paired)"
            let candidate = DiscoveredPeer(
                peerId: peerId,
                endpoint: result.endpoint,
                serviceName: serviceName,
                deviceId: deviceId,
                deviceName: deviceName,
                pairing: pairing,
                nonce: nonce,
                paired: paired,
                signature: signature
            )
            if let existing = current[peerId] {
                // If a device briefly has two registrations during a listener
                // rebuild, prefer the pairing advertisement when both exist.
                if existing.pairing && !candidate.pairing {
                    continue
                }
            }
            current[peerId] = candidate
        }

        for pid in Array(discovered.keys) where current[pid] == nil {
            emit("SyncPeerLost", ["peerId": pid])
        }
        for (pid, peer) in current {
            let previous = discovered[pid]
            if previous == nil || previous!.signature != peer.signature {
                emit("SyncPeerFound", [
                    "peerId": pid,
                    "deviceId": peer.deviceId,
                    "deviceName": peer.deviceName,
                    "paired": peer.paired,
                    "pairing": peer.pairing,
                    "serviceName": peer.serviceName,
                ])
            }
        }
        discovered = current
    }

    // MARK: - Connections

    private func acceptIncomingConnection(_ connection: NWConnection) {
        guard transportActive else {
            connection.cancel()
            return
        }
        let peerId = "in:\(UUID().uuidString)"
        let hostGeneration = pairingHost?.generation
        let candidate = hostGeneration != nil
        let pc = PeerConnection(
            peerId: peerId,
            connection: connection,
            mode: "paired",
            initiated: false,
            deviceId: "",
            deviceName: "",
            isIncoming: true,
            pairingCandidate: candidate,
            pairingGeneration: hostGeneration
        )
        connections[peerId] = pc
        installConnectionTimeout(pc, seconds: SyncConst.connectTimeoutSeconds)
        setupConnection(pc)
    }

    private func setupConnection(_ pc: PeerConnection) {
        pc.connection.stateUpdateHandler = { [weak self, weak pc] state in
            guard let self = self, let pc = pc else { return }
            self.handleConnectionState(pc, state)
        }
        pc.connection.start(queue: stateQueue)
    }

    private func installConnectionTimeout(_ pc: PeerConnection, seconds: TimeInterval) {
        let token = UUID()
        pc.timeoutToken = token
        stateQueue.asyncAfter(deadline: .now() + seconds) { [weak self, weak pc] in
            guard let self = self, let pc = pc else { return }
            guard self.connections[pc.peerId]?.connection === pc.connection,
                  pc.timeoutToken == token,
                  !pc.isReady,
                  !pc.closedHandled else { return }
            let wasPair = pc.mode == "pair"
            let wasHostPairingCandidate = pc.pairingCandidate
            if wasPair { self.recordClientPairFailureLocked() }
            if wasHostPairingCandidate { self.registerHostPairingFailureLocked(pc: pc) }
            self.closeConnection(
                pc,
                state: "failed",
                errorText: "Connection timed out",
                allowReconnect: pc.mode == "paired" && self.transportActive,
                emitState: true,
                countPairingFailure: false
            )
            if wasPair {
                self.emit("SyncError", [
                    "code": "PAIR_TIMEOUT",
                    "message": "Could not reach the pairing device. Make sure both devices are nearby and the code is correct.",
                ])
            }
        }
    }

    private func handleConnectionState(_ pc: PeerConnection, _ state: NWConnection.State) {
        guard connections[pc.peerId]?.connection === pc.connection, !pc.closedHandled else { return }
        switch state {
        case .ready:
            if pc.isReady { return }
            pc.isReady = true
            pc.timeoutToken = nil
            if !pc.deviceId.isEmpty {
                reconnectAttempts.removeValue(forKey: pc.deviceId)
            }
            emit("SyncConnectionState", [
                "peerId": pc.peerId,
                "state": "connected",
                "mode": pc.mode,
                "initiated": pc.initiated,
                "deviceId": pc.deviceId,
                "deviceName": pc.deviceName,
                "pairingCandidate": pc.pairingCandidate,
            ])
            receiveNext(pc)
        case .waiting(let error):
            if isLocalNetworkPolicyError(error) {
                emitLocalNetworkDenied()
            }
        case .failed(let error):
            let wasPair = pc.mode == "pair"
            if !pc.isReady {
                if wasPair { recordClientPairFailureLocked() }
                if pc.pairingCandidate { registerHostPairingFailureLocked(pc: pc) }
            }
            if isLocalNetworkPolicyError(error) {
                emitLocalNetworkDenied()
            }
            closeConnection(
                pc,
                state: "failed",
                errorText: describeNWError(error),
                allowReconnect: pc.mode == "paired" && transportActive,
                emitState: true,
                countPairingFailure: false
            )
            if wasPair {
                emit("SyncError", [
                    "code": "PAIR_FAILED",
                    "message": "Pairing failed. Check that the code matches both devices and try again.",
                ])
            }
        case .cancelled:
            closeConnection(
                pc,
                state: "disconnected",
                errorText: nil,
                allowReconnect: pc.mode == "paired" && transportActive,
                emitState: true,
                countPairingFailure: false
            )
        case .setup, .preparing:
            break
        @unknown default:
            break
        }
    }

    private func receiveNext(_ pc: PeerConnection) {
        guard connections[pc.peerId]?.connection === pc.connection, !pc.closedHandled else { return }
        pc.connection.receiveMessage { [weak self, weak pc] data, _, _, error in
            guard let self = self, let pc = pc else { return }
            guard self.connections[pc.peerId]?.connection === pc.connection, !pc.closedHandled else { return }
            if let data = data, !data.isEmpty {
                self.handleIncomingFrame(pc, data: data)
            }
            if let error = error {
                let allowReconnect = pc.mode == "paired" && self.transportActive
                if self.isLocalNetworkPolicyError(error) {
                    self.emitLocalNetworkDenied()
                }
                self.closeConnection(
                    pc,
                    state: "failed",
                    errorText: self.describeNWError(error),
                    allowReconnect: allowReconnect,
                    emitState: true,
                    countPairingFailure: false
                )
                return
            }
            if data == nil || (data?.isEmpty ?? false) {
                // Peer closed its side cleanly.
                self.closeConnection(
                    pc,
                    state: "disconnected",
                    errorText: nil,
                    allowReconnect: pc.mode == "paired" && self.transportActive,
                    emitState: true,
                    countPairingFailure: false
                )
                return
            }
            self.receiveNext(pc)
        }
    }

    private func handleIncomingFrame(_ pc: PeerConnection, data: Data) {
        guard let json = String(data: data, encoding: .utf8) else {
            emit("SyncError", [
                "code": "BAD_FRAME",
                "message": "Received an unreadable sync message.",
            ])
            return
        }
        // Learn device identity from small handshake frames without parsing
        // (potentially large) sync payloads on the fast path.
        if data.count <= 8192,
           let parsed = try? JSONSerialization.jsonObject(with: data),
           let obj = parsed as? [String: Any] {
            if let d = obj["deviceId"] as? String, !d.isEmpty,
               pc.deviceId.isEmpty || pc.mode == "pair" {
                pc.deviceId = d
            }
            if let n = obj["deviceName"] as? String, !n.isEmpty,
               pc.deviceName.isEmpty || pc.mode == "pair" {
                pc.deviceName = n
            }
            if (obj["t"] as? String) == "pairHello" {
                emit("SyncPairingConfirm", [
                    "peerId": pc.peerId,
                    "deviceId": pc.deviceId,
                    "deviceName": pc.deviceName,
                ])
            }
        }
        emit("SyncMessage", [
            "peerId": pc.peerId,
            "json": json,
            "deviceId": pc.deviceId,
            "deviceName": pc.deviceName,
        ])
    }

    private func closeConnection(_ pc: PeerConnection,
                                 state: String,
                                 errorText: String?,
                                 allowReconnect: Bool,
                                 emitState: Bool,
                                 countPairingFailure: Bool) {
        if pc.closedHandled { return }
        pc.closedHandled = true
        pc.timeoutToken = nil
        if let current = connections[pc.peerId], current.connection === pc.connection {
            connections.removeValue(forKey: pc.peerId)
        }
        pc.connection.stateUpdateHandler = nil
        pc.connection.cancel()

        if emitState {
            var body: [String: Any] = [
                "peerId": pc.peerId,
                "state": state,
                "mode": pc.mode,
                "initiated": pc.initiated,
                "deviceId": pc.deviceId,
                "deviceName": pc.deviceName,
                "pairingCandidate": pc.pairingCandidate,
            ]
            if let errorText = errorText, !errorText.isEmpty {
                body["error"] = errorText
            }
            emit("SyncConnectionState", body)
        }

        if allowReconnect && transportActive && pc.mode == "paired" && !pc.deviceId.isEmpty {
            scheduleReconnectLocked(deviceId: pc.deviceId)
        }
    }

    // MARK: - Paired reconnect

    private func scheduleReconnectLocked(deviceId: String) {
        guard transportActive, !deviceId.isEmpty else { return }
        guard peerSecretExists(deviceId) else { return }
        guard ourDeviceId < deviceId else { return }
        if connections.values.contains(where: { !$0.closedHandled && $0.deviceId == deviceId }) { return }
        if reconnectTokens[deviceId] != nil { return }
        let attempt = reconnectAttempts[deviceId] ?? 0
        reconnectAttempts[deviceId] = attempt + 1
        let delay = min(30.0, 2.0 * pow(2.0, Double(min(attempt, 4))))
        let token = UUID()
        reconnectTokens[deviceId] = token
        stateQueue.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, self.reconnectTokens[deviceId] == token else { return }
            self.reconnectTokens.removeValue(forKey: deviceId)
            guard self.transportActive else { return }
            guard self.peerSecretExists(deviceId) else { return }
            if self.connections.values.contains(where: { !$0.closedHandled && $0.deviceId == deviceId }) { return }
            guard let peer = self.discovered.values.first(where: { $0.deviceId == deviceId }) else { return }
            self.startPairedConnectionLocked(to: peer)
        }
    }

    private func startPairedConnectionLocked(to peer: DiscoveredPeer) {
        guard transportActive, !peer.deviceId.isEmpty else { return }
        guard peerSecretExists(peer.deviceId) else { return }
        // Only the lexicographically smaller device ID initiates, so the two
        // sides never race to open duplicate connections to each other.
        guard ourDeviceId < peer.deviceId else { return }
        if connections.values.contains(where: { !$0.closedHandled && $0.deviceId == peer.deviceId }) { return }
        if let existing = connections[peer.peerId], !existing.closedHandled { return }
        guard let secret = peerSecret(deviceId: peer.deviceId) else { return }

        let tls = makeClientTLSOptions(psk: secret, identity: ourDeviceId)
        let params = NWParameters(tls: tls, tcp: makeTCPOptions())
        params.includePeerToPeer = p2pEnabled
        attachFramer(params)
        let connection = NWConnection(to: peer.endpoint, using: params)
        let pc = PeerConnection(
            peerId: peer.peerId,
            connection: connection,
            mode: "paired",
            initiated: true,
            deviceId: peer.deviceId,
            deviceName: peer.deviceName,
            isIncoming: false,
            pairingCandidate: false,
            pairingGeneration: nil
        )
        connections[pc.peerId] = pc
        installConnectionTimeout(pc, seconds: SyncConst.connectTimeoutSeconds)
        setupConnection(pc)
    }

    // MARK: - Pairing host

    private func clearHostPairingLocked(rebuild: Bool) {
        if pairingHost != nil || pairingExpiryToken != nil {
            pairingHost = nil
            pairingExpiryToken = nil
            if rebuild { rebuildListenerLocked() }
        }
    }

    private func registerHostPairingFailureLocked(pc: PeerConnection) {
        guard let current = pairingHost,
              let gen = pc.pairingGeneration,
              current.generation == gen else { return }
        var updated = current
        updated.failedAttempts += 1
        pairingHost = updated
        if updated.failedAttempts >= SyncConst.maxHostPairingFailures {
            pairingHost = nil
            pairingExpiryToken = nil
            pairingLockedUntil = Date().addingTimeInterval(30)
            rebuildListenerLocked()
            emit("SyncError", [
                "code": "PAIR_RATE_LIMITED",
                "message": "Too many incorrect pairing attempts. Wait 30 seconds and show a new code.",
            ])
        }
    }

    private func recordClientPairFailureLocked() {
        pruneClientPairFailuresLocked()
        clientPairFailures.append(Date())
    }

    private func pruneClientPairFailuresLocked() {
        let cutoff = Date().addingTimeInterval(-SyncConst.clientPairingFailureWindow)
        clientPairFailures = clientPairFailures.filter { $0 > cutoff }
    }

    private func startPairConnectionLocked(endpoint: NWEndpoint,
                                           hostDeviceId: String,
                                           hostName: String,
                                           nonce: String,
                                           code: String) {
        let psk = derivePairingPSK(code: code, nonce: nonce)
        let tls = makeClientTLSOptions(psk: psk, identity: SyncConst.pskIdentityPair)
        let params = NWParameters(tls: tls, tcp: makeTCPOptions())
        params.includePeerToPeer = p2pEnabled
        attachFramer(params)
        let connection = NWConnection(to: endpoint, using: params)
        let peerId = "pair:\(UUID().uuidString)"
        let pc = PeerConnection(
            peerId: peerId,
            connection: connection,
            mode: "pair",
            initiated: true,
            deviceId: hostDeviceId,
            deviceName: hostName,
            isIncoming: false,
            pairingCandidate: false,
            pairingGeneration: nil
        )
        connections[peerId] = pc
        installConnectionTimeout(pc, seconds: SyncConst.connectTimeoutSeconds)
        setupConnection(pc)
    }

    private func findPairingHostLocked(hostDeviceId: String,
                                       attempt: Int,
                                       deadline: DispatchTime,
                                       requestSeq: Int,
                                       completion: @escaping (Result<DiscoveredPeer, NSError>) -> Void) {
        guard transportActive, pairRequestSeq == requestSeq else {
            completion(.failure(syncError("CANCELLED", "Pairing was cancelled.")))
            return
        }
        let candidates = discovered.values.filter { peer in
            guard peer.pairing, !peer.deviceId.isEmpty, !peer.nonce.isEmpty else { return false }
            if !hostDeviceId.isEmpty && peer.deviceId != hostDeviceId { return false }
            return true
        }
        if candidates.count == 1 {
            completion(.success(candidates[0]))
            return
        }
        if candidates.count > 1 {
            completion(.failure(syncError("PAIR_AMBIGUOUS", "More than one device is showing a pairing code. Scan the QR code instead.")))
            return
        }
        if DispatchTime.now() >= deadline {
            completion(.failure(syncError("PAIR_TARGET_NOT_FOUND", "No device is showing a pairing code nearby. Make sure Enable Syncing is on for the other device and it is showing a code.")))
            return
        }
        stateQueue.asyncAfter(deadline: .now() + 0.2) { [weak self] in
            guard let self = self else { return }
            self.findPairingHostLocked(hostDeviceId: hostDeviceId, attempt: attempt + 1, deadline: deadline, requestSeq: requestSeq, completion: completion)
        }
    }

    // MARK: - Exposed methods (utility / crypto / files)

    @objc(getDeviceInfo:rejecter:)
    func getDeviceInfo(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async {
            let device = UIDevice.current
            let name = device.name.isEmpty ? device.model : device.name
            resolve([
                "model": device.model,
                "name": name,
                "systemName": device.systemName,
                "systemVersion": device.systemVersion,
            ])
        }
    }

    @objc(randomUUID:rejecter:)
    func randomUUID(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        resolve(UUID().uuidString.lowercased())
    }

    @objc(randomBytesBase64:resolver:rejecter:)
    func randomBytesBase64(_ count: NSNumber,
                           resolver resolve: @escaping RCTPromiseResolveBlock,
                           rejecter reject: @escaping RCTPromiseRejectBlock) {
        let n = max(1, min(4096, count.intValue))
        do {
            let data = try randomBytes(n)
            resolve(data.base64EncodedString())
        } catch {
            reject("RANDOM_FAILED", "Could not generate secure random bytes.", error)
        }
    }

    @objc(uptimeMs:rejecter:)
    func uptimeMs(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        let ms = Int64(ProcessInfo.processInfo.systemUptime * 1000.0)
        resolve(NSNumber(value: ms))
    }

    @objc(hashFile:resolver:rejecter:)
    func hashFile(_ uri: String,
                  resolver resolve: @escaping RCTPromiseResolveBlock,
                  rejecter reject: @escaping RCTPromiseRejectBlock) {
        cryptoQueue.async {
            do {
                let digest = try self.hashFileSync(uri)
                resolve(digest)
            } catch {
                reject("HASH_FAILED", (error as NSError).localizedDescription, error)
            }
        }
    }

    private func fileURL(from uri: String) -> URL? {
        if uri.hasPrefix("file://") {
            if let url = URL(string: uri), url.isFileURL {
                return url
            }
            var path = String(uri.dropFirst("file://".count))
            if let decoded = path.removingPercentEncoding { path = decoded }
            return URL(fileURLWithPath: path)
        }
        return URL(fileURLWithPath: uri)
    }

    private func hashFileSync(_ uri: String) throws -> String {
        guard let url = fileURL(from: uri) else {
            throw syncError("BAD_PATH", "Invalid file path.")
        }
        guard let handle = FileHandle(forReadingAtPath: url.path) else {
            throw syncError("FILE_NOT_FOUND", "Could not open the audio file.")
        }
        defer { try? handle.close() }
        var hasher = SHA256()
        while true {
            let chunk = handle.readData(ofLength: 1024 * 1024)
            if chunk.isEmpty { break }
            hasher.update(data: chunk)
        }
        let digest = hasher.finalize()
        return digest.map { String(format: "%02x", $0) }.joined()
    }

    @objc(compressText:resolver:rejecter:)
    func compressText(_ text: String,
                      resolver resolve: @escaping RCTPromiseResolveBlock,
                      rejecter reject: @escaping RCTPromiseRejectBlock) {
        cryptoQueue.async {
            do {
                let data = Data(text.utf8)
                let compressed = try (data as NSData).compressed(using: .lzfse) as Data
                resolve(compressed.base64EncodedString())
            } catch {
                reject("COMPRESS_FAILED", "Could not compress the sync data.", error)
            }
        }
    }

    @objc(decompressText:maxBytes:resolver:rejecter:)
    func decompressText(_ b64: String,
                        maxBytes: NSNumber,
                        resolver resolve: @escaping RCTPromiseResolveBlock,
                        rejecter reject: @escaping RCTPromiseRejectBlock) {
        cryptoQueue.async {
            guard let raw = Data(base64Encoded: b64) else {
                reject("BAD_BASE64", "The sync payload is not valid base64.", nil)
                return
            }
            if raw.count > 128 * 1024 * 1024 {
                reject("TOO_LARGE", "The compressed sync payload is too large.", nil)
                return
            }
            do {
                let data = try (raw as NSData).decompressed(using: .lzfse) as Data
                let limit = maxBytes.intValue
                if limit > 0 && data.count > limit {
                    reject("TOO_LARGE", "The decompressed sync payload is larger than the allowed limit.", nil)
                    return
                }
                guard let text = String(data: data, encoding: .utf8) else {
                    reject("BAD_ENCODING", "The sync payload is not valid UTF-8.", nil)
                    return
                }
                resolve(text)
            } catch {
                reject("DECOMPRESS_FAILED", "Could not decompress the sync payload.", error)
            }
        }
    }

    @objc(hmacSHA256Text:text:resolver:rejecter:)
    func hmacSHA256Text(_ keyBase64: String,
                        text: String,
                        resolver resolve: @escaping RCTPromiseResolveBlock,
                        rejecter reject: @escaping RCTPromiseRejectBlock) {
        guard let keyData = Data(base64Encoded: keyBase64), !keyData.isEmpty else {
            reject("BAD_KEY", "The HMAC key is not valid base64.", nil)
            return
        }
        let key = SymmetricKey(data: keyData)
        let mac = HMAC<SHA256>.authenticationCode(for: Data(text.utf8), using: key)
        resolve(Data(mac).base64EncodedString())
    }

    @objc(makeQRCode:destPath:resolver:rejecter:)
    func makeQRCode(_ text: String,
                    destPath: String,
                    resolver resolve: @escaping RCTPromiseResolveBlock,
                    rejecter reject: @escaping RCTPromiseRejectBlock) {
        cryptoQueue.async {
            guard let filter = CIFilter(name: "CIQRCodeGenerator") else {
                reject("QR_FAILED", "QR generation is not available.", nil)
                return
            }
            filter.setValue(Data(text.utf8), forKey: "inputMessage")
            filter.setValue("M", forKey: "inputCorrectionLevel")
            guard let output = filter.outputImage else {
                reject("QR_FAILED", "Could not generate the QR code.", nil)
                return
            }
            let scaled = output.transformed(by: CGAffineTransform(scaleX: 10, y: 10))
            let context = CIContext()
            guard let cgImage = context.createCGImage(scaled, from: scaled.extent) else {
                reject("QR_FAILED", "Could not render the QR code.", nil)
                return
            }
            guard let png = UIImage(cgImage: cgImage).pngData() else {
                reject("QR_FAILED", "Could not encode the QR code image.", nil)
                return
            }
            let url = self.fileURL(from: destPath) ?? URL(fileURLWithPath: destPath)
            do {
                try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
                try png.write(to: url, options: .atomic)
                resolve(url.absoluteString)
            } catch {
                reject("QR_FAILED", "Could not save the QR code image.", error)
            }
        }
    }

    // MARK: - Keychain exposed methods

    @objc(keychainSet:b64:resolver:rejecter:)
    func keychainSet(_ account: String,
                     b64: String,
                     resolver resolve: @escaping RCTPromiseResolveBlock,
                     rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            guard !account.isEmpty else {
                reject("BAD_ACCOUNT", "Keychain account is empty.", nil)
                return
            }
            guard let data = Data(base64Encoded: b64), !data.isEmpty else {
                reject("BAD_VALUE", "Keychain value is not valid base64.", nil)
                return
            }
            do {
                try self.keychainWrite(account: account, data: data)
                resolve(nil)
            } catch {
                reject("KEYCHAIN_FAILED", (error as NSError).localizedDescription, error)
            }
        }
    }

    @objc(keychainGet:resolver:rejecter:)
    func keychainGet(_ account: String,
                     resolver resolve: @escaping RCTPromiseResolveBlock,
                     rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            do {
                if let data = try self.keychainRead(account: account), !data.isEmpty {
                    resolve(data.base64EncodedString())
                } else {
                    resolve(nil)
                }
            } catch {
                reject("KEYCHAIN_FAILED", (error as NSError).localizedDescription, error)
            }
        }
    }

    @objc(keychainDelete:resolver:rejecter:)
    func keychainDelete(_ account: String,
                        resolver resolve: @escaping RCTPromiseResolveBlock,
                        rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            do {
                try self.keychainRemove(account: account)
                resolve(nil)
            } catch {
                reject("KEYCHAIN_FAILED", (error as NSError).localizedDescription, error)
            }
        }
    }

    @objc(keychainDeleteAll:resolver:rejecter:)
    func keychainDeleteAll(_ prefix: String,
                           resolver resolve: @escaping RCTPromiseResolveBlock,
                           rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            guard !prefix.isEmpty else {
                reject("BAD_PREFIX", "Keychain prefix is empty.", nil)
                return
            }
            do {
                try self.keychainDeleteAccounts(prefix: prefix)
                resolve(nil)
            } catch {
                reject("KEYCHAIN_FAILED", (error as NSError).localizedDescription, error)
            }
        }
    }

    // MARK: - Transport exposed methods

    @objc(startTransport:resolver:rejecter:)
    func startTransport(_ options: NSDictionary,
                        resolver resolve: @escaping RCTPromiseResolveBlock,
                        rejecter reject: @escaping RCTPromiseRejectBlock) {
        let dict = (options as? [String: Any]) ?? [:]
        let deviceId = (dict["deviceId"] as? String) ?? ""
        let deviceName = (dict["deviceName"] as? String) ?? "iPhone"
        let p2p: Bool
        if let value = dict["p2p"] as? Bool {
            p2p = value
        } else if let number = dict["p2p"] as? NSNumber {
            p2p = number.boolValue
        } else {
            p2p = false
        }
        let requestedType = (dict["serviceType"] as? String) ?? ""
        let chosenType = requestedType.isEmpty ? SyncConst.defaultServiceType : requestedType

        stateQueue.async {
            guard !deviceId.isEmpty else {
                reject("BAD_OPTIONS", "Device ID is missing.", nil)
                return
            }
            self.stopTransportLocked(notify: false)
            self.ourDeviceId = deviceId
            self.ourDeviceName = deviceName
            self.serviceType = chosenType
            self.p2pEnabled = p2p
            self.transportActive = true
            self.localNetworkDeniedEmitted = false
            do {
                try self.startListenerLocked()
                self.startBrowserLocked()
                self.startPathMonitorLocked()
                resolve(nil)
            } catch {
                self.transportActive = false
                self.listener?.cancel()
                self.listener = nil
                reject("TRANSPORT_FAILED", "Could not start local sync networking.", error)
            }
        }
    }

    @objc(stopTransport:rejecter:)
    func stopTransport(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            self.stopTransportLocked(notify: false)
            resolve(nil)
        }
    }

    @objc(refreshDiscovery:rejecter:)
    func refreshDiscovery(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            guard self.transportActive else {
                resolve(nil)
                return
            }
            self.localNetworkDeniedEmitted = false
            if self.listener == nil {
                self.rebuildListenerLocked()
            }
            self.startBrowserLocked()
            resolve(nil)
        }
    }

    @objc(beginPairing:deviceName:resolver:rejecter:)
    func beginPairing(_ deviceId: String,
                      deviceName: String,
                      resolver resolve: @escaping RCTPromiseResolveBlock,
                      rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            guard self.transportActive else {
                reject("SYNC_OFF", "Turn on Enable Syncing first.", nil)
                return
            }
            if let lockedUntil = self.pairingLockedUntil {
                if Date() < lockedUntil {
                    let seconds = max(1, Int(ceil(lockedUntil.timeIntervalSinceNow)))
                    reject("PAIR_RATE_LIMITED", "Too many incorrect pairing attempts. Try again in \(seconds) seconds.", nil)
                    return
                }
                self.pairingLockedUntil = nil
            }
            if !deviceId.isEmpty && self.ourDeviceId.isEmpty {
                self.ourDeviceId = deviceId
            }
            if !deviceName.isEmpty {
                self.ourDeviceName = deviceName
            }
            do {
                let code = try self.makeSixDigitCode()
                let nonce = try self.randomHex(16)
                let generation = UUID().uuidString
                let expiresAtMs = Int(Date().timeIntervalSince1970 * 1000.0) + Int(SyncConst.pairingCodeLifetimeSeconds * 1000.0)
                self.pairingHost = PairingHostState(
                    code: code,
                    nonce: nonce,
                    generation: generation,
                    failedAttempts: 0
                )
                self.pairingExpiryToken = UUID()
                let token = self.pairingExpiryToken
                self.stateQueue.asyncAfter(deadline: .now() + SyncConst.pairingCodeLifetimeSeconds) { [weak self] in
                    guard let self = self, self.pairingExpiryToken == token else { return }
                    guard let host = self.pairingHost, host.generation == generation else { return }
                    self.pairingHost = nil
                    self.pairingExpiryToken = nil
                    self.rebuildListenerLocked()
                    self.emit("SyncError", [
                        "code": "PAIR_CODE_EXPIRED",
                        "message": "The pairing code expired. Show a new code to pair.",
                    ])
                }
                try self.startListenerLocked()
                let result: [String: Any] = [
                    "code": code,
                    "nonce": nonce,
                    "serviceName": self.currentServiceName,
                    "expiresAtMs": expiresAtMs,
                ]
                self.emit("SyncPairingCode", result)
                resolve(result)
            } catch {
                self.pairingHost = nil
                self.pairingExpiryToken = nil
                self.rebuildListenerLocked()
                reject("PAIR_START_FAILED", "Could not show a pairing code.", error)
            }
        }
    }

    @objc(pairWithCode:resolver:rejecter:)
    func pairWithCode(_ options: NSDictionary,
                      resolver resolve: @escaping RCTPromiseResolveBlock,
                      rejecter reject: @escaping RCTPromiseRejectBlock) {
        let dict = (options as? [String: Any]) ?? [:]
        let rawCode = (dict["code"] as? String) ?? ""
        let digits = rawCode.filter { $0.isNumber }
        let serviceName = (dict["serviceName"] as? String) ?? ""
        let hostDeviceId = (dict["hostDeviceId"] as? String) ?? ""
        let providedNonce = (dict["nonce"] as? String) ?? ""
        let providedDeviceId = (dict["deviceId"] as? String) ?? ""
        let providedDeviceName = (dict["deviceName"] as? String) ?? ""

        stateQueue.async {
            guard self.transportActive else {
                reject("SYNC_OFF", "Turn on Enable Syncing first.", nil)
                return
            }
            guard digits.count == 6 else {
                reject("BAD_CODE", "Enter the 6-digit pairing code.", nil)
                return
            }
            self.pruneClientPairFailuresLocked()
            if self.clientPairFailures.count >= SyncConst.maxClientPairingFailures {
                reject("PAIR_RATE_LIMITED", "Too many failed pairing attempts. Wait a minute and try again.", nil)
                return
            }
            let ourDeviceId = providedDeviceId.isEmpty ? self.ourDeviceId : providedDeviceId
            let ourDeviceName = providedDeviceName.isEmpty ? self.ourDeviceName : providedDeviceName

            if !serviceName.isEmpty {
                var nonce = providedNonce
                if nonce.isEmpty,
                   let known = self.discovered.values.first(where: { $0.deviceId == hostDeviceId || $0.serviceName == serviceName }) {
                    nonce = known.nonce
                }
                guard !nonce.isEmpty else {
                    reject("BAD_QR", "Invalid pairing QR code.", nil)
                    return
                }
                let hostName = self.discovered.values.first(where: { $0.deviceId == hostDeviceId || $0.serviceName == serviceName })?.deviceName ?? "Device"
                let endpoint = NWEndpoint.service(name: serviceName, type: self.serviceType, domain: "local.", interface: nil)
                self.startPairConnectionLocked(
                    endpoint: endpoint,
                    hostDeviceId: hostDeviceId,
                    hostName: hostName,
                    nonce: nonce,
                    code: digits
                )
                resolve(nil)
                return
            }

            self.pairRequestSeq += 1
            let requestSeq = self.pairRequestSeq
            let deadline = DispatchTime.now() + 6.0
            self.findPairingHostLocked(hostDeviceId: hostDeviceId, attempt: 0, deadline: deadline, requestSeq: requestSeq) { [weak self] result in
                guard let self = self else { return }
                switch result {
                case .failure(let error):
                    let code = (error.userInfo["SyncErrorCode"] as? String) ?? "PAIR_TARGET_NOT_FOUND"
                    reject(code, error.localizedDescription, error)
                case .success(let peer):
                    guard self.transportActive, self.pairRequestSeq == requestSeq else {
                        reject("CANCELLED", "Pairing was cancelled.", nil)
                        return
                    }
                    self.startPairConnectionLocked(
                        endpoint: peer.endpoint,
                        hostDeviceId: peer.deviceId,
                        hostName: peer.deviceName,
                        nonce: peer.nonce,
                        code: digits
                    )
                    resolve(nil)
                }
            }
        }
    }

    @objc(confirmPairing:resolver:rejecter:)
    func confirmPairing(_ peerId: String,
                        resolver resolve: @escaping RCTPromiseResolveBlock,
                        rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            if !peerId.isEmpty, let pc = self.connections[peerId] {
                pc.mode = "paired"
                pc.pairingCandidate = false
                if !pc.deviceId.isEmpty {
                    for pid in Array(self.discovered.keys) {
                        guard var peer = self.discovered[pid], peer.deviceId == pc.deviceId else { continue }
                        peer.paired = true
                        peer.signature = "\(peer.serviceName)|\(peer.deviceName)|\(peer.pairing)|\(peer.nonce)|true"
                        self.discovered[pid] = peer
                    }
                }
            }
            // Drop any other temporary/incoming pairing connections so a
            // pre-shared pairing code cannot leave a lingering session open.
            for other in Array(self.connections.values) where other.peerId != peerId && (other.mode == "pair" || other.pairingCandidate) {
                self.closeConnection(
                    other,
                    state: "disconnected",
                    errorText: nil,
                    allowReconnect: false,
                    emitState: true,
                    countPairingFailure: false
                )
            }
            self.clearHostPairingLocked(rebuild: false)
            if self.transportActive {
                self.rebuildListenerLocked()
            }
            self.emit("SyncPaired", ["peerId": peerId])
            resolve(nil)
        }
    }

    @objc(cancelPairing:resolver:rejecter:)
    func cancelPairing(_ peerId: String,
                       resolver resolve: @escaping RCTPromiseResolveBlock,
                       rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            self.pairRequestSeq += 1
            // Leave no unconfirmed connection or pairing advertisement behind.
            for pc in Array(self.connections.values) where pc.mode == "pair" || pc.pairingCandidate {
                self.closeConnection(
                    pc,
                    state: "disconnected",
                    errorText: nil,
                    allowReconnect: false,
                    emitState: true,
                    countPairingFailure: false
                )
            }
            if self.pairingHost != nil {
                self.pairingHost = nil
                self.pairingExpiryToken = nil
                self.rebuildListenerLocked()
            }
            _ = peerId
            resolve(nil)
        }
    }

    @objc(connectPeer:resolver:rejecter:)
    func connectPeer(_ peerId: String,
                     resolver resolve: @escaping RCTPromiseResolveBlock,
                     rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            guard self.transportActive else {
                resolve(nil)
                return
            }
            guard let peer = self.discovered[peerId] else {
                reject("PEER_NOT_FOUND", "That device is not nearby.", nil)
                return
            }
            guard !peer.deviceId.isEmpty else {
                reject("PEER_NOT_PAIRED", "That device is not paired yet.", nil)
                return
            }
            guard self.peerSecretExists(peer.deviceId) else {
                reject("PEER_NOT_PAIRED", "That device is not paired yet.", nil)
                return
            }
            if self.connections.values.contains(where: { !$0.closedHandled && $0.deviceId == peer.deviceId }) {
                resolve(nil)
                return
            }
            // The larger device id waits for the smaller one to initiate.
            guard self.ourDeviceId < peer.deviceId else {
                resolve(nil)
                return
            }
            self.startPairedConnectionLocked(to: peer)
            resolve(nil)
        }
    }

    @objc(disconnectPeer:resolver:rejecter:)
    func disconnectPeer(_ peerId: String,
                        resolver resolve: @escaping RCTPromiseResolveBlock,
                        rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            if !peerId.isEmpty, let pc = self.connections[peerId] {
                if !pc.deviceId.isEmpty {
                    self.reconnectTokens.removeValue(forKey: pc.deviceId)
                }
                self.closeConnection(
                    pc,
                    state: "disconnected",
                    errorText: nil,
                    allowReconnect: false,
                    emitState: true,
                    countPairingFailure: false
                )
            }
            resolve(nil)
        }
    }

    @objc(sendToPeer:json:resolver:rejecter:)
    func sendToPeer(_ peerId: String,
                    json: String,
                    resolver resolve: @escaping RCTPromiseResolveBlock,
                    rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            guard let pc = self.connections[peerId], pc.isReady, !pc.closedHandled else {
                reject("NOT_CONNECTED", "The other device is not connected.", nil)
                return
            }
            guard let data = json.data(using: .utf8), !data.isEmpty else {
                reject("BAD_MESSAGE", "The sync message is empty.", nil)
                return
            }
            guard data.count <= SyncConst.maxFrameBytes else {
                reject("FRAME_TOO_LARGE", "The sync message is too large to send.", nil)
                return
            }
            pc.connection.send(content: data, contentContext: .defaultMessage, isComplete: true, completion: .contentProcessed { error in
                if let error = error {
                    reject("SEND_FAILED", self.describeNWError(error), error)
                } else {
                    resolve(nil)
                }
            })
        }
    }

    @objc(unpairPeer:deviceId:resolver:rejecter:)
    func unpairPeer(_ peerId: String,
                    deviceId: String,
                    resolver resolve: @escaping RCTPromiseResolveBlock,
                    rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            if !deviceId.isEmpty {
                self.reconnectTokens.removeValue(forKey: deviceId)
                self.reconnectAttempts.removeValue(forKey: deviceId)
            }
            for pc in Array(self.connections.values) {
                let matchesPeer = !peerId.isEmpty && pc.peerId == peerId
                let matchesDevice = !deviceId.isEmpty && pc.deviceId == deviceId
                if matchesPeer || matchesDevice {
                    if !pc.deviceId.isEmpty {
                        self.reconnectTokens.removeValue(forKey: pc.deviceId)
                        self.reconnectAttempts.removeValue(forKey: pc.deviceId)
                    }
                    self.closeConnection(
                        pc,
                        state: "disconnected",
                        errorText: nil,
                        allowReconnect: false,
                        emitState: true,
                        countPairingFailure: false
                    )
                }
            }
            if !deviceId.isEmpty {
                for pid in Array(self.discovered.keys) {
                    guard var peer = self.discovered[pid], peer.deviceId == deviceId else { continue }
                    peer.paired = false
                    peer.signature = "\(peer.serviceName)|\(peer.deviceName)|\(peer.pairing)|\(peer.nonce)|false"
                    self.discovered[pid] = peer
                }
            }
            if self.transportActive {
                self.rebuildListenerLocked()
            }
            resolve(nil)
        }
    }

    @objc(openAppSettings)
    func openAppSettings() {
        DispatchQueue.main.async {
            if let url = URL(string: UIApplication.openSettingsURLString) {
                UIApplication.shared.open(url, options: [:], completionHandler: nil)
            }
        }
    }

    @objc(getPairingPeers:rejecter:)
    func getPairingPeers(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        stateQueue.async {
            let out: [[String: Any]] = self.discovered.values.sorted { $0.serviceName < $1.serviceName }.map { peer in
                return [
                    "peerId": peer.peerId,
                    "deviceId": peer.deviceId,
                    "deviceName": peer.deviceName,
                    "paired": peer.paired,
                    "pairing": peer.pairing,
                    "serviceName": peer.serviceName,
                ]
            }
            resolve(out)
        }
    }

    // MARK: - QR scanning

    @objc(scanQRCode:rejecter:)
    func scanQRCode(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if self.scanPending || self.scannerController != nil {
                reject("SCANNER_BUSY", "The QR scanner is already open.", nil)
                return
            }
            self.scanPending = true
            self.scanResolve = resolve
            self.scanReject = reject
            let status = AVCaptureDevice.authorizationStatus(for: .video)
            switch status {
            case .authorized:
                self.presentScanner()
            case .notDetermined:
                AVCaptureDevice.requestAccess(for: .video) { [weak self] granted in
                    DispatchQueue.main.async {
                        guard let self = self else { return }
                        if granted {
                            self.presentScanner()
                        } else {
                            self.finishScan(value: nil,
                                            errorCode: "CAMERA_DENIED",
                                            message: "Camera access is off. Allow Camera for SySlate in Settings to scan the QR code.",
                                            error: nil)
                        }
                    }
                }
            case .denied, .restricted:
                self.finishScan(value: nil,
                                errorCode: "CAMERA_DENIED",
                                message: "Camera access is off. Allow Camera for SySlate in Settings to scan the QR code.",
                                error: nil)
            @unknown default:
                self.finishScan(value: nil,
                                errorCode: "CAMERA_UNAVAILABLE",
                                message: "The camera is not available.",
                                error: nil)
            }
        }
    }

    private func presentScanner() {
        guard let presenter = topViewController() else {
            finishScan(value: nil, errorCode: "SCANNER_FAILED", message: "Could not open the QR scanner.", error: nil)
            return
        }
        let controller = QRScannerController()
        controller.onResult = { [weak self] text in
            self?.finishScan(value: text, errorCode: nil, message: nil, error: nil)
        }
        controller.onCancel = { [weak self] in
            self?.finishScan(value: nil, errorCode: "CANCELLED", message: "QR scanning was cancelled.", error: nil)
        }
        controller.onFailure = { [weak self] message in
            self?.finishScan(value: nil, errorCode: "CAMERA_UNAVAILABLE", message: message, error: nil)
        }
        scannerController = controller
        controller.modalPresentationStyle = .fullScreen
        presenter.present(controller, animated: true, completion: nil)
    }

    private func finishScan(value: String?, errorCode: String?, message: String?, error: Error?) {
        guard scanPending || scannerController != nil || scanResolve != nil || scanReject != nil else { return }
        let resolve = scanResolve
        let reject = scanReject
        scanResolve = nil
        scanReject = nil
        scanPending = false
        let controller = scannerController
        scannerController = nil
        if let controller = controller {
            controller.stopSession()
            if controller.presentingViewController != nil {
                controller.dismiss(animated: true, completion: nil)
            }
        }
        if let value = value {
            resolve?(value)
        } else {
            reject?(errorCode ?? "SCAN_FAILED", message ?? "Could not scan the QR code.", error)
        }
    }

    private func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first { $0.activationState == .foregroundActive } ?? scenes.first
        guard let window = scene?.windows.first(where: { $0.isKeyWindow }) ?? scene?.windows.first else {
            return nil
        }
        var top = window.rootViewController
        while let presented = top?.presentedViewController {
            top = presented
        }
        return top
    }
}

// MARK: - QR scanner view controller

private final class QRScannerController: UIViewController, AVCaptureMetadataOutputObjectsDelegate {
    var onResult: ((String) -> Void)?
    var onCancel: (() -> Void)?
    var onFailure: ((String) -> Void)?

    private let session = AVCaptureSession()
    private let sessionQueue = DispatchQueue(label: "com.david.syslate.sync.qr.session")
    private let metadataOutput = AVCaptureMetadataOutput()
    private var previewLayer: AVCaptureVideoPreviewLayer?
    private var configured = false
    private var finished = false

    override func viewDidLoad() {
        super.viewDidLoad()
        view.backgroundColor = .black

        let layer = AVCaptureVideoPreviewLayer(session: session)
        layer.videoGravity = .resizeAspectFill
        layer.frame = view.bounds
        view.layer.addSublayer(layer)
        previewLayer = layer

        let cancelButton = UIButton(type: .system)
        cancelButton.setTitle("Cancel", for: .normal)
        cancelButton.setTitleColor(.white, for: .normal)
        cancelButton.titleLabel?.font = UIFont.systemFont(ofSize: 17, weight: .semibold)
        cancelButton.backgroundColor = UIColor(white: 0.0, alpha: 0.55)
        cancelButton.layer.cornerRadius = 8
        cancelButton.translatesAutoresizingMaskIntoConstraints = false
        cancelButton.addTarget(self, action: #selector(cancelTapped), for: .touchUpInside)
        view.addSubview(cancelButton)

        let label = UILabel()
        label.text = "Point the camera at the pairing QR code"
        label.textColor = .white
        label.textAlignment = .center
        label.numberOfLines = 0
        label.translatesAutoresizingMaskIntoConstraints = false
        view.addSubview(label)

        NSLayoutConstraint.activate([
            cancelButton.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 20),
            cancelButton.topAnchor.constraint(equalTo: view.safeAreaLayoutGuide.topAnchor, constant: 12),
            cancelButton.widthAnchor.constraint(greaterThanOrEqualToConstant: 88),
            cancelButton.heightAnchor.constraint(equalToConstant: 44),
            label.leadingAnchor.constraint(equalTo: view.leadingAnchor, constant: 24),
            label.trailingAnchor.constraint(equalTo: view.trailingAnchor, constant: -24),
            label.bottomAnchor.constraint(equalTo: view.safeAreaLayoutGuide.bottomAnchor, constant: -24),
        ])

        configureSession()
    }

    override func viewDidLayoutSubviews() {
        super.viewDidLayoutSubviews()
        previewLayer?.frame = view.bounds
    }

    private func configureSession() {
        sessionQueue.async { [weak self] in
            guard let self = self else { return }
            self.session.beginConfiguration()
            guard let device = AVCaptureDevice.default(for: .video),
                  let input = try? AVCaptureDeviceInput(device: device),
                  self.session.canAddInput(input) else {
                self.session.commitConfiguration()
                DispatchQueue.main.async { self.fail("No camera is available for QR scanning.") }
                return
            }
            self.session.addInput(input)
            guard self.session.canAddOutput(self.metadataOutput) else {
                self.session.commitConfiguration()
                DispatchQueue.main.async { self.fail("The camera cannot scan QR codes on this device.") }
                return
            }
            self.session.addOutput(self.metadataOutput)
            self.metadataOutput.setMetadataObjectsDelegate(self, queue: .main)
            guard self.metadataOutput.availableMetadataObjectTypes.contains(.qr) else {
                self.session.commitConfiguration()
                DispatchQueue.main.async { self.fail("QR scanning is not supported on this camera.") }
                return
            }
            self.metadataOutput.metadataObjectTypes = [.qr]
            self.session.commitConfiguration()
            self.configured = true
            if !self.session.isRunning {
                self.session.startRunning()
            }
        }
    }

    @objc private func cancelTapped() {
        finishCancel()
    }

    private func finishCancel() {
        if finished { return }
        finished = true
        stopSession()
        onCancel?()
    }

    private func fail(_ message: String) {
        if finished { return }
        finished = true
        stopSession()
        onFailure?(message)
    }

    func stopSession() {
        sessionQueue.async { [weak self] in
            guard let self = self else { return }
            if self.session.isRunning {
                self.session.stopRunning()
            }
        }
    }

    func metadataOutput(_ output: AVCaptureMetadataOutput,
                        didOutput metadataObjects: [AVMetadataObject],
                        from connection: AVCaptureConnection) {
        if finished { return }
        for object in metadataObjects {
            if let code = object as? AVMetadataMachineReadableCodeObject,
               code.type == .qr,
               let value = code.stringValue,
               !value.isEmpty {
                finished = true
                stopSession()
                onResult?(value)
                return
            }
        }
    }
}
