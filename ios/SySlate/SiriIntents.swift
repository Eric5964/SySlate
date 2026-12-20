import Foundation
import UIKit
import AppIntents
import MediaPlayer
import Darwin

// Siri & Shortcuts (App Intents) for SySlate.
//
// Privacy: nothing here listens to anything. Siri does the listening and hands over the words; they are matched against a
// small song and playlist index kept in the app's own storage (never uploaded), and what goes on to the player is only an
// action and an id. The local debug log (on this phone only, never uploaded) keeps a short record of Siri commands and
// their parameters to help diagnose failures; it is trimmed automatically. Playlist names are offered to Siri (on this
// phone) only while Siri is on in Settings; with it off, the index file is deleted and Siri is offered nothing.
//
// The on/off choices come from Settings > Siri & Shortcuts (mirrored by AudioEngine.setSiriSettings into UserDefaults,
// because an intent can run while the app's JavaScript is not running).
//
// The deployment target is iOS 15.1 and App Intents need iOS 16, so every intent type is availability-guarded: on an
// iOS 15 phone none of it exists and the app behaves exactly as before.

// MARK: - Siri diagnostic trail

/// A small local file of [SIRI] lines, drained into the in-app debug log by the JavaScript side. Works even when the
/// JavaScript side is not running (an intent on a cold launch), so the next failure can be read from one log.
enum SiriTrace {
    private static let lock = NSLock()
    private static let maxBytes = 48 * 1024
    private static let processStartedAt = Date()

    /// Called early by AudioEngine.init so the age below starts near process start.
    static func markProcessStarted() { _ = processStartedAt }

    private static var fileURL: URL? {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("siri_trace.log")
    }

    static func isAppRunning() -> Bool {
        if Thread.isMainThread { return AudioEngine.siriInstance != nil }
        return DispatchQueue.main.sync { AudioEngine.siriInstance != nil }
    }

    static func appState() -> String {
        let age = Date().timeIntervalSince(processStartedAt)
        return "\(isAppRunning() ? "running" : "cold") age=\(String(format: "%.1f", age))s"
    }

    // Each line carries the time it HAPPENED. The debug log used to stamp it with the time it was read back,
    // which made "intent received" look later than "JS took command".
    private static let clock: DateFormatter = {
        let f = DateFormatter()
        f.dateFormat = "HH:mm:ss.SSS"
        return f
    }()

    static func write(_ message: String) {
        lock.lock()
        defer { lock.unlock() }
        let line = "[SIRI] (" + clock.string(from: Date()) + ") " + String(message.prefix(400))
        guard let url = fileURL else { return }
        do {
            try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
            var text = (try? String(contentsOf: url, encoding: .utf8)) ?? ""
            text += line + "\n"
            if text.utf8.count > maxBytes {
                let tail = Array(text.utf8.suffix(maxBytes / 2))
                if let cut = String(bytes: tail, encoding: .utf8) {
                    let parts = cut.split(separator: "\n", omittingEmptySubsequences: true)
                    text = parts.dropFirst().map(String.init).joined(separator: "\n") + (parts.count > 1 ? "\n" : "")
                }
            }
            try text.data(using: .utf8)?.write(to: url, options: .atomic)
        } catch { /* tracing must never break a command */ }
    }

    /// Everything written since the last call, or an empty string.
    static func take() -> String {
        lock.lock()
        defer { lock.unlock() }
        guard let url = fileURL, let text = try? String(contentsOf: url, encoding: .utf8) else { return "" }
        try? FileManager.default.removeItem(at: url)
        return text
    }

    static func intent(_ name: String, params: String) {
        let locked: String
        if let l = SiriLockState.shared.isLocked { locked = l ? "yes" : "no" } else { locked = "unknown" }
        let enabled = SiriSettings.load().enabled ? "true" : "false"
        write("intent received name=\(name) params={\(params)} locked=\(locked) siriEnabled=\(enabled) app=\(appState())")
    }
}

// MARK: - Settings

/// The switches from Settings, as last mirrored by the app.
struct SiriSettings {
    var enabled = false
    var locked = false

    static let defaultsKey = "siriSettingsJSON"

    static func load() -> SiriSettings {
        var out = SiriSettings()
        guard let text = UserDefaults.standard.string(forKey: defaultsKey),
              let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return out }
        if let v = obj["enabled"] as? Bool { out.enabled = v }
        if let v = obj["locked"] as? Bool { out.locked = v }
        return out
    }
}

// MARK: - Waiting commands (shared by the intents and the JavaScript side)

/// Commands stay here until JavaScript confirms it ran them, so a cold launch, a slow library load or an event that
/// arrives before the JS listeners exist cannot lose one.
enum SiriPendingStore {
    private static let defaultsKey = "siriPendingJSON"
    private static let ackKey = "siriAckResultsJSON"
    private static let lock = NSLock()

    private static func loadLocked() -> [[String: Any]] {
        guard let text = UserDefaults.standard.string(forKey: defaultsKey),
              let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) else { return [] }
        var entries: [[String: Any]]
        if let list = obj as? [[String: Any]] {
            entries = list
        } else if let one = obj as? [String: Any], one["cmd"] != nil {
            // A command left by an older build that stored one object instead of a list.
            entries = [one]
        } else {
            return []
        }
        var fixed = false
        for i in entries.indices where (entries[i]["id"] as? String) == nil {
            entries[i]["id"] = UUID().uuidString
            fixed = true
        }
        if fixed { saveLocked(entries) }
        return entries
    }

    private static func saveLocked(_ entries: [[String: Any]]) {
        if entries.isEmpty {
            UserDefaults.standard.removeObject(forKey: defaultsKey)
            return
        }
        if let data = try? JSONSerialization.data(withJSONObject: entries),
           let text = String(data: data, encoding: .utf8) {
            UserDefaults.standard.set(text, forKey: defaultsKey)
        }
    }

    private static func loadAcksLocked() -> [String: String] {
        guard let text = UserDefaults.standard.string(forKey: ackKey),
              let data = text.data(using: .utf8),
              let raw = try? JSONSerialization.jsonObject(with: data),
              let obj = raw as? [String: String] else { return [:] }
        return obj
    }

    private static func saveAcksLocked(_ acks: [String: String]) {
        if acks.isEmpty {
            UserDefaults.standard.removeObject(forKey: ackKey)
            return
        }
        if let data = try? JSONSerialization.data(withJSONObject: acks),
           let text = String(data: data, encoding: .utf8) {
            UserDefaults.standard.set(text, forKey: ackKey)
        }
    }

    private static func outcome(for result: String) -> SiriOutcome {
        switch result {
        case "ok": return .done
        case "notFound": return .notFound
        case "nothingLoaded": return .nothingLoaded
        case "failed": return .failed
        default: return .failed
        }
    }

    static func enqueue(_ cmd: [String: Any]) -> String {
        let action = (cmd["action"] as? String) ?? "unknown"
        lock.lock()
        var entries = loadLocked()
        let id = UUID().uuidString
        entries.append([
            "id": id,
            "at": Int(Date().timeIntervalSince1970),
            "cmd": cmd
        ])
        var evicted: [String] = []
        if entries.count > 20 {
            let removeCount = entries.count - 20
            evicted = entries.prefix(removeCount).compactMap { $0["id"] as? String }
            entries.removeFirst(removeCount)
        }
        saveLocked(entries)
        let count = entries.count
        lock.unlock()
        SiriTrace.write("command enqueued id=\(id) action=\(action) queue=\(count) app=\(SiriTrace.appState())")
        for old in evicted { SiriTrace.write("queue cap eviction id=\(old) (never ran)") }
        return id
    }

    /// Waits (about 9 s) for the app to carry a command out. Returning from an intent at once let iOS suspend the app
    /// before anything had started. A timed-out command is removed so it can never run later.
    static func waitUntilRun(_ id: String) async -> SiriOutcome {
        for _ in 0..<36 {
            lock.lock()
            let pending = loadLocked().contains { ($0["id"] as? String) == id }
            if pending {
                lock.unlock()
                try? await Task.sleep(nanoseconds: 250_000_000)
                continue
            }
            var acks = loadAcksLocked()
            let result = acks.removeValue(forKey: id)
            if result != nil { saveAcksLocked(acks) }
            lock.unlock()
            if let result = result {
                SiriTrace.write("ack observed id=\(id) result=\(result)")
                return outcome(for: result)
            }
            SiriTrace.write("command gone without ack id=\(id) (not run)")
            return .notRunning
        }
        lock.lock()
        var entries = loadLocked()
        entries.removeAll { ($0["id"] as? String) == id }
        saveLocked(entries)
        var acks = loadAcksLocked()
        acks.removeValue(forKey: id)
        saveAcksLocked(acks)
        lock.unlock()
        SiriTrace.write("wait timed out after 9s, command removed id=\(id)")
        return .notRunning
    }

    /// The oldest command, left in the queue until `ack` removes it.
    static func peek() -> String? {
        lock.lock()
        defer { lock.unlock() }
        guard let first = loadLocked().first,
              let data = try? JSONSerialization.data(withJSONObject: first),
              let text = String(data: data, encoding: .utf8) else { return nil }
        return text
    }

    /// Removes a command after JavaScript ran it and records the result for the waiting intent. An empty id drops the
    /// oldest entry (used for a malformed entry that cannot be run).
    static func ack(_ id: String, result: String) {
        lock.lock()
        var entries = loadLocked()
        if id.isEmpty {
            if !entries.isEmpty { entries.removeFirst() }
            saveLocked(entries)
            let count = entries.count
            lock.unlock()
            SiriTrace.write("malformed command dropped, queue=\(count)")
            return
        }
        let before = entries.count
        entries.removeAll { ($0["id"] as? String) == id }
        if entries.count == before {
            lock.unlock()
            SiriTrace.write("ack ignored, command no longer pending id=\(id) result=\(result)")
            return
        }
        saveLocked(entries)
        var acks = loadAcksLocked()
        acks[id] = result
        if acks.count > 40 {
            var remove = acks.count - 40
            for k in Array(acks.keys) where remove > 0 {
                if k != id { acks.removeValue(forKey: k); remove -= 1 }
            }
        }
        saveAcksLocked(acks)
        let count = entries.count
        lock.unlock()
        SiriTrace.write("ack id=\(id) result=\(result) queue=\(count)")
    }
}

// MARK: - Lock screen state

/// SpringBoard's Darwin lock-state notification. `isProtectedDataAvailable` stops tracking the lock after the first
/// unlock, so the "Allow on Lock Screen" gate cannot use it as the lock test.
final class SiriLockState {
    static let shared = SiriLockState()
    private var token: Int32 = 0
    private var registered = false

    private init() {
        var t: Int32 = 0
        let status = notify_register_dispatch("com.apple.springboard.lockstate", &t, DispatchQueue.main) { _ in }
        token = t
        registered = status == 0
    }

    /// nil when the notification state cannot be read.
    var isLocked: Bool? {
        guard registered else { return nil }
        var state: UInt64 = 0
        guard notify_get_state(token, &state) == 0 else { return nil }
        return state != 0
    }
}

// MARK: - The song and playlist index

/// What the app mirrors for matching names: ids, titles, artists and playlist names. Short keys keep the file small.
struct SiriLibrary: Codable {
    struct Song: Codable { var i: String; var t: String; var a: String }
    struct Playlist: Codable { var i: String; var n: String }
    var songs: [Song]
    var playlists: [Playlist]
    /// Each artist once, split with the separators chosen in Settings. Optional so an index from an older build still loads.
    var artists: [String]?
}

enum SiriLibraryStore {
    private static var fileURL: URL? {
        FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask).first?
            .appendingPathComponent("siri_library.json")
    }

    static func load() -> SiriLibrary {
        guard let url = fileURL,
              let data = try? Data(contentsOf: url),
              let lib = try? JSONDecoder().decode(SiriLibrary.self, from: data) else {
            return SiriLibrary(songs: [], playlists: [])
        }
        return lib
    }

    /// An empty string removes the file.
    static func save(_ json: String) {
        guard let url = fileURL else { return }
        if json.isEmpty {
            try? FileManager.default.removeItem(at: url)
            return
        }
        try? FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
        try? json.data(using: .utf8)?.write(to: url, options: .atomic)
    }
}

// MARK: - Matching what was said to a name

enum SiriMatch {
    /// Lower case, no accents, no punctuation, single spaces: "Don't Stop (feat. X)" becomes "don t stop feat x".
    static func normalize(_ text: String) -> String {
        let folded = text.folding(options: [.diacriticInsensitive, .caseInsensitive], locale: nil)
        var out = ""
        for ch in folded {
            if ch.isLetter || ch.isNumber { out.append(ch) } else { out.append(" ") }
        }
        return out.split(separator: " ").joined(separator: " ")
    }

    /// 0 to 1: how well `query` names `target`. A whole-name match is 1, the name inside what was said (or what was said
    /// inside the name) is high, otherwise it is about how many of the spoken words are in the name.
    static func score(query: String, against target: String) -> Double {
        let q = normalize(query)
        let t = normalize(target)
        if q.isEmpty || t.isEmpty { return 0 }
        if q == t { return 1.0 }
        // Title contains spoken words: whole words only (a song called "Day" is not named by saying "yesterday").
        if (" " + t + " ").contains(" " + q + " ") { return 0.85 + 0.1 * Double(q.count) / Double(t.count) }
        // Whole words only: a song called "Day" is not named by saying "yesterday".
        if t.count >= 3 && (" " + q + " ").contains(" " + t + " ") { return 0.8 }
        let qTokens = q.split(separator: " ").map(String.init)
        let tTokens = t.split(separator: " ").map(String.init)
        let tSet = Set(tTokens)
        var hits = 0.0
        for tok in qTokens {
            if tSet.contains(tok) {
                hits += 1
            } else if tok.count >= 3 && tTokens.contains(where: { ($0.hasPrefix(tok)) || (tok.hasPrefix($0) && $0.count >= 4) }) {
                hits += 0.7
            }
        }
        let coverage = hits / Double(qTokens.count)
        let tightness = hits / Double(max(tTokens.count, qTokens.count))
        return coverage * 0.7 + tightness * 0.3
    }

    static let threshold = 0.6

    static func bestSong(_ query: String, in songs: [SiriLibrary.Song]) -> SiriLibrary.Song? {
        var best: SiriLibrary.Song?
        var bestScore = 0.0
        for song in songs {
            let s = max(
                score(query: query, against: song.t),
                score(query: query, against: song.t + " " + song.a),
                score(query: query, against: song.a + " " + song.t)
            )
            if s > bestScore || (s == bestScore && s > 0 && song.t.count < (best?.t.count ?? Int.max)) {
                best = song
                bestScore = s
            }
        }
        return bestScore >= threshold ? best : nil
    }

    enum Kind { case song, playlist, artist }

    /// The best thing in the library for what was said. "playlist X", "artist X" and "songs by X" narrow the search.
    /// Songs win ties, then playlists, then artists.
    static func bestNamed(_ spoken: String, in lib: SiriLibrary, allowArtist: Bool) -> (kind: Kind, id: String, name: String)? {
        var q = normalize(spoken)
        var only: Kind?
        let prefixes: [(String, Kind)] = [("the playlist ", .playlist), ("playlist ", .playlist), ("the artist ", .artist),
                                          ("artist ", .artist), ("songs by ", .artist), ("music by ", .artist)]
        for (prefix, kind) in prefixes where q.hasPrefix(prefix) {
            q = String(q.dropFirst(prefix.count))
            only = kind
            break
        }
        var best: (kind: Kind, id: String, name: String)?
        var bestScore = 0.0
        func offer(_ s: Double, _ kind: Kind, _ id: String, _ name: String) {
            if s >= threshold && s > bestScore { best = (kind, id, name); bestScore = s }
        }
        if only == nil, let song = bestSong(q, in: lib.songs) {
            offer(max(score(query: q, against: song.t),
                      score(query: q, against: song.t + " " + song.a),
                      score(query: q, against: song.a + " " + song.t)), .song, song.i, song.t)
        }
        if only == nil || only == .playlist {
            for p in lib.playlists { offer(score(query: q, against: p.n), .playlist, p.i, p.n) }
        }
        if allowArtist && (only == nil || only == .artist) {
            for a in lib.artists ?? [] { offer(score(query: q, against: a), .artist, a, a) }
        }
        return best
    }

    static func rankedPlaylists(_ query: String, in playlists: [SiriLibrary.Playlist], limit: Int) -> [SiriLibrary.Playlist] {
        let scored = playlists.map { (playlist: $0, score: score(query: query, against: $0.n)) }
            .filter { $0.score >= 0.5 }
            .sorted { $0.score > $1.score }
        return Array(scored.prefix(limit).map { $0.playlist })
    }
}

// MARK: - Running a command

enum SiriOutcome {
    case done
    case turnedOff       // Siri commands, or this kind of command, are switched off in Settings
    case notRunning      // the app did not carry it out in time, or the queued entry vanished
    case locked          // needs the phone unlocked (Settings > Allow on Lock Screen is off)
    case notFound        // nothing in the library matches what was said
    case nothingLoaded   // there was nothing to play, pause or queue
    case failed          // the app tried and could not do it
}

enum SiriNeeds: Equatable {
    case controls        // transport and shuffle: work whenever Siri is on
    case library         // anything found by name: needs an unlocked phone unless Settings allows the lock screen
}

enum SiriBridge {
    /// Settings and lock screen rules. nil means go ahead.
    static func check(_ needs: SiriNeeds) async -> SiriOutcome? {
        let s = SiriSettings.load()
        guard s.enabled else { return .turnedOff }
        if needs == .library && !s.locked {
            let locked = await MainActor.run { () -> Bool in
                if let state = SiriLockState.shared.isLocked { return state }
                return !UIApplication.shared.isProtectedDataAvailable
            }
            if locked { return .locked }
        }
        return nil
    }

    /// Play, pause, next, previous (the lock screen paths). Stored in the queue first: on a cold launch the JS side is
    /// not listening yet, and it picks the command up as soon as it is ready.
    static func runPlayback(_ command: String) async -> SiriOutcome {
        if let blocked = await check(.controls) { return blocked }
        let id = await MainActor.run { AudioEngine.runSiriCommand(command) }
        return await SiriPendingStore.waitUntilRun(id)
    }

    /// An action the JavaScript side carries out (play a playlist, shuffle, queue a song, ...), with ids only.
    static func runAction(_ action: String, id: String?, needs: SiriNeeds) async -> SiriOutcome {
        if let blocked = await check(needs) { return blocked }
        var payload: [String: Any] = ["action": action]
        if let id = id { payload["id"] = id }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return .notFound }
        guard let pending = await MainActor.run(body: { AudioEngine.runSiriAction(json) }) else { return .notFound }
        return await SiriPendingStore.waitUntilRun(pending)
    }

    /// Something said by name: find it in the index, then play or queue it. Returns how to say what was matched.
    static func runNamed(query: String, queue: Bool) async -> (outcome: SiriOutcome, name: String) {
        if let blocked = await check(.library) { return (blocked, "") }
        guard let hit = SiriMatch.bestNamed(query, in: SiriLibraryStore.load(), allowArtist: !queue) else { return (.notFound, "") }
        let action: String
        let name: String
        switch hit.kind {
        case .song:
            action = queue ? "queueSong" : "playSong"
            name = hit.name
        case .playlist:
            action = queue ? "queuePlaylist" : "playPlaylist"
            name = "the playlist " + hit.name
        case .artist:
            action = "playArtist"
            name = "songs by " + hit.name
        }
        let outcome = await runAction(action, id: hit.id, needs: .library)
        return (outcome, name)
    }
}

extension SiriOutcome {
    @available(iOS 16.0, *)
    func dialog(done: String) -> IntentDialog {
        let text: String
        switch self {
        case .done: text = done
        case .turnedOff: text = "Siri commands are turned off in SySlate's settings."
        case .notRunning: text = "SySlate did not answer in time. Try again."
        case .locked: text = "Unlock your phone first, or allow this on the lock screen in SySlate's settings."
        case .notFound: text = "I couldn't find that in SySlate."
        case .nothingLoaded: text = "Nothing is playing in SySlate."
        case .failed: text = "SySlate could not do that."
        }
        SiriTrace.write("intent outcome spoken: \(text)")
        return IntentDialog("\(text)")
    }
}

// MARK: - Playlists as something Siri can be told by name

@available(iOS 16.0, *)
struct SySlatePlaylistEntity: AppEntity {
    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Playlist"
    static let defaultQuery = SySlatePlaylistQuery()

    var id: String
    var name: String

    var displayRepresentation: DisplayRepresentation {
        DisplayRepresentation(title: "\(name)")
    }

    init(id: String, name: String) {
        self.id = id
        self.name = name
    }

    init(_ playlist: SiriLibrary.Playlist) {
        self.id = playlist.i
        self.name = playlist.n
    }
}

@available(iOS 16.0, *)
struct SySlatePlaylistQuery: EntityStringQuery {
    func entities(for identifiers: [String]) async throws -> [SySlatePlaylistEntity] {
        SiriLibraryStore.load().playlists
            .filter { identifiers.contains($0.i) }
            .map { SySlatePlaylistEntity($0) }
    }

    func entities(matching string: String) async throws -> [SySlatePlaylistEntity] {
        SiriMatch.rankedPlaylists(string, in: SiriLibraryStore.load().playlists, limit: 5)
            .map { SySlatePlaylistEntity($0) }
    }

    func suggestedEntities() async throws -> [SySlatePlaylistEntity] {
        SiriLibraryStore.load().playlists.map { SySlatePlaylistEntity($0) }
    }
}

// MARK: - Intents: transport

@available(iOS 16.0, *)
struct SySlatePlayIntent: AppIntent {
    static let title: LocalizedStringResource = "Play"
    static let description = IntentDescription("Resume playback in SySlate.")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        await SiriTrace.intent("Play", params: "")
        let outcome = await SiriBridge.runPlayback("play")
        return .result(dialog: outcome.dialog(done: "Playing."))
    }
}

@available(iOS 16.0, *)
struct SySlatePauseIntent: AppIntent {
    static let title: LocalizedStringResource = "Pause"
    static let description = IntentDescription("Pause playback in SySlate.")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        await SiriTrace.intent("Pause", params: "")
        let outcome = await SiriBridge.runPlayback("pause")
        return .result(dialog: outcome.dialog(done: "Paused."))
    }
}

@available(iOS 16.0, *)
struct SySlateNextIntent: AppIntent {
    static let title: LocalizedStringResource = "Next Song"
    static let description = IntentDescription("Skip to the next song in SySlate.")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        await SiriTrace.intent("Next Song", params: "")
        let outcome = await SiriBridge.runPlayback("next")
        return .result(dialog: outcome.dialog(done: "Skipping to the next song."))
    }
}

@available(iOS 16.0, *)
struct SySlatePreviousIntent: AppIntent {
    static let title: LocalizedStringResource = "Previous Song"
    static let description = IntentDescription("Go back to the previous song in SySlate.")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        await SiriTrace.intent("Previous Song", params: "")
        let outcome = await SiriBridge.runPlayback("previous")
        return .result(dialog: outcome.dialog(done: "Going back."))
    }
}

@available(iOS 16.0, *)
enum SySlateShuffleState: String, AppEnum {
    case on, off

    static let typeDisplayRepresentation: TypeDisplayRepresentation = "Shuffle"
    static let caseDisplayRepresentations: [SySlateShuffleState: DisplayRepresentation] = [
        .on: "On",
        .off: "Off"
    ]
}

@available(iOS 16.0, *)
struct SySlateShuffleIntent: AppIntent {
    static let title: LocalizedStringResource = "Set Shuffle"
    static let description = IntentDescription("Turn shuffle on or off in SySlate.")
    static let openAppWhenRun: Bool = false

    @Parameter(title: "Shuffle", requestValueDialog: "On or off?")
    var state: SySlateShuffleState

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let on = state == .on
        await SiriTrace.intent("Set Shuffle", params: "state=\(on ? "on" : "off")")
        let outcome = await SiriBridge.runAction(on ? "shuffleOn" : "shuffleOff", id: nil, needs: .controls)
        let done = on ? "Shuffle is on." : "Shuffle is off."
        return .result(dialog: outcome.dialog(done: done))
    }
}

// MARK: - Intents: what's playing

@available(iOS 16.0, *)
struct SySlateNowPlayingIntent: AppIntent {
    static let title: LocalizedStringResource = "What's Playing"
    static let description = IntentDescription("Say the title and artist of the current song.")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        await SiriTrace.intent("What's Playing", params: "")
        var line: String = "Nothing is playing in SySlate."
        if !SiriSettings.load().enabled {
            line = "Siri commands are turned off in SySlate's settings."
        } else {
            // What the lock screen is showing.
            let now = await MainActor.run { () -> (String, String) in
                let info = MPNowPlayingInfoCenter.default().nowPlayingInfo
                return (info?[MPMediaItemPropertyTitle] as? String ?? "",
                        info?[MPMediaItemPropertyArtist] as? String ?? "")
            }
            let title = now.0
            let artist = now.1.replacingOccurrences(of: " ...", with: " and others")
            if !title.isEmpty {
                if artist.isEmpty {
                    line = "This is \(title)."
                } else {
                    line = "This is \(title) by \(artist)."
                }
            }
        }
        SiriTrace.write("intent outcome spoken: \(line)")
        return .result(dialog: IntentDialog("\(line)"))
    }
}

// MARK: - Intents: by name

@available(iOS 16.0, *)
struct SySlatePlayPlaylistIntent: AppIntent {
    static let title: LocalizedStringResource = "Play Playlist"
    static let description = IntentDescription("Play a playlist in order, from the top.")
    static let openAppWhenRun: Bool = false

    @Parameter(title: "Playlist")
    var playlist: SySlatePlaylistEntity

    func perform() async throws -> some IntentResult & ProvidesDialog {
        await SiriTrace.intent("Play Playlist", params: "playlist=\(playlist.name) id=\(playlist.id)")
        let outcome = await SiriBridge.runAction("playPlaylist", id: playlist.id, needs: .library)
        return .result(dialog: outcome.dialog(done: "Playing \(playlist.name)."))
    }
}

@available(iOS 16.0, *)
struct SySlateShufflePlaylistIntent: AppIntent {
    static let title: LocalizedStringResource = "Shuffle Playlist"
    static let description = IntentDescription("Play a playlist shuffled.")
    static let openAppWhenRun: Bool = false

    @Parameter(title: "Playlist")
    var playlist: SySlatePlaylistEntity

    func perform() async throws -> some IntentResult & ProvidesDialog {
        await SiriTrace.intent("Shuffle Playlist", params: "playlist=\(playlist.name) id=\(playlist.id)")
        let outcome = await SiriBridge.runAction("shufflePlaylist", id: playlist.id, needs: .library)
        return .result(dialog: outcome.dialog(done: "Shuffling \(playlist.name)."))
    }
}

@available(iOS 16.0, *)
struct SySlatePlaySongIntent: AppIntent {
    static let title: LocalizedStringResource = "Play by Name"
    static let description = IntentDescription("Play a song, artist or playlist by name.")
    static let openAppWhenRun: Bool = false

    @Parameter(title: "Name", requestValueDialog: "Which song or artist?")
    var song: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        await SiriTrace.intent("Play by Name", params: "query=\(song)")
        let found = await SiriBridge.runNamed(query: song, queue: false)
        return .result(dialog: found.outcome.dialog(done: "Playing \(found.name)."))
    }
}

@available(iOS 16.0, *)
struct SySlateQueueSongIntent: AppIntent {
    static let title: LocalizedStringResource = "Add to Queue"
    static let description = IntentDescription("Queue a song or a whole playlist.")
    static let openAppWhenRun: Bool = false

    @Parameter(title: "Name", requestValueDialog: "Which song or playlist?")
    var song: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        await SiriTrace.intent("Add to Queue", params: "query=\(song)")
        let found = await SiriBridge.runNamed(query: song, queue: true)
        return .result(dialog: found.outcome.dialog(done: "Queued \(found.name)."))
    }
}

// MARK: - What Siri understands without any setup

/// Each phrase has to contain the app's name; several phrases per action cover the different ways of saying it.
/// (An app can have 10 of these.)
@available(iOS 16.0, *)
struct SySlateShortcuts: AppShortcutsProvider {
    static var appShortcuts: [AppShortcut] {
        AppShortcut(
            intent: SySlatePlayIntent(),
            phrases: [
                "Play \(.applicationName)",
                "Resume \(.applicationName)",
                "Continue \(.applicationName)",
                "Start the music in \(.applicationName)",
                "Unpause \(.applicationName)"
            ],
            shortTitle: "Play",
            systemImageName: "play.fill"
        )
        AppShortcut(
            intent: SySlatePauseIntent(),
            phrases: [
                "Pause \(.applicationName)",
                "Stop \(.applicationName)",
                "Pause the music in \(.applicationName)",
                "Stop the music in \(.applicationName)"
            ],
            shortTitle: "Pause",
            systemImageName: "pause.fill"
        )
        AppShortcut(
            intent: SySlateNextIntent(),
            phrases: [
                "Next song in \(.applicationName)",
                "Skip song in \(.applicationName)",
                "Skip this song in \(.applicationName)",
                "Next track in \(.applicationName)",
                "Skip in \(.applicationName)"
            ],
            shortTitle: "Next Song",
            systemImageName: "forward.fill"
        )
        AppShortcut(
            intent: SySlatePreviousIntent(),
            phrases: [
                "Previous song in \(.applicationName)",
                "Last song in \(.applicationName)",
                "Go back in \(.applicationName)",
                "Previous track in \(.applicationName)"
            ],
            shortTitle: "Previous Song",
            systemImageName: "backward.fill"
        )
        AppShortcut(
            intent: SySlatePlayPlaylistIntent(),
            phrases: [
                "Play \(\.$playlist) in \(.applicationName)",
                "Play the playlist \(\.$playlist) in \(.applicationName)",
                "Put on \(\.$playlist) in \(.applicationName)",
                "Start \(\.$playlist) in \(.applicationName)"
            ],
            shortTitle: "Play Playlist",
            systemImageName: "music.note.list"
        )
        AppShortcut(
            intent: SySlateShufflePlaylistIntent(),
            phrases: [
                "Shuffle \(\.$playlist) in \(.applicationName)",
                "Shuffle the playlist \(\.$playlist) in \(.applicationName)",
                "Play \(\.$playlist) on shuffle in \(.applicationName)"
            ],
            shortTitle: "Shuffle Playlist",
            systemImageName: "shuffle"
        )
        AppShortcut(
            intent: SySlatePlaySongIntent(),
            phrases: [
                "Play a song in \(.applicationName)",
                "Play song in \(.applicationName)",
                "Play an artist in \(.applicationName)",
                "Play something in \(.applicationName)",
                "Put on a song in \(.applicationName)"
            ],
            shortTitle: "Play by Name",
            systemImageName: "music.note"
        )
        AppShortcut(
            intent: SySlateQueueSongIntent(),
            phrases: [
                "Add a song to the queue in \(.applicationName)",
                "Queue a song in \(.applicationName)",
                "Queue a playlist in \(.applicationName)",
                "Add a playlist to the queue in \(.applicationName)",
                "Play a song next in \(.applicationName)"
            ],
            shortTitle: "Add to Queue",
            systemImageName: "text.badge.plus"
        )
        AppShortcut(
            intent: SySlateShuffleIntent(),
            phrases: [
                "Turn shuffle \(\.$state) in \(.applicationName)",
                "Shuffle \(\.$state) in \(.applicationName)",
                "Set shuffle \(\.$state) in \(.applicationName)"
            ],
            shortTitle: "Shuffle On or Off",
            systemImageName: "shuffle"
        )
        AppShortcut(
            intent: SySlateNowPlayingIntent(),
            phrases: [
                "What's playing in \(.applicationName)",
                "What song is this in \(.applicationName)",
                "What is playing on \(.applicationName)",
                "Name this song in \(.applicationName)"
            ],
            shortTitle: "What's Playing",
            systemImageName: "waveform"
        )
    }
}

// These intents start sound. Marking them as audio-starting (iOS 17 and later) lets the system keep the app alive and
// allows the audio session to be activated when the intent runs while the app is in the background. Without it the session
// activation failed, the app was suspended and Siri answered "did not answer in time" (seen in the 12:57 log).
@available(iOS 17.0, *)
extension SySlatePlayIntent: AudioStartingIntent {}
@available(iOS 17.0, *)
extension SySlatePlayPlaylistIntent: AudioStartingIntent {}
@available(iOS 17.0, *)
extension SySlateShufflePlaylistIntent: AudioStartingIntent {}
@available(iOS 17.0, *)
extension SySlatePlaySongIntent: AudioStartingIntent {}
@available(iOS 17.0, *)
extension SySlateNextIntent: AudioStartingIntent {}
@available(iOS 17.0, *)
extension SySlatePreviousIntent: AudioStartingIntent {}
