import Foundation
import UIKit
import AppIntents

// Siri & Shortcuts (App Intents) for SySlate.
//
// Privacy: nothing here listens to anything. Siri does the listening and hands over the words; they are matched against a
// small song and playlist index kept in the app's own storage (never uploaded), and what goes on to the player is only an
// action and an id. Nothing spoken is stored or logged. Playlist names are offered to Siri (on this phone) only while
// "Play by Name" is on in Settings; with it off, the index file is deleted and Siri is offered nothing.
//
// The on/off choices come from Settings > Siri & Shortcuts (mirrored by AudioEngine.setSiriSettings into UserDefaults,
// because an intent can run while the app's JavaScript is not running).
//
// The deployment target is iOS 15.1 and App Intents need iOS 16, so every intent type is availability-guarded: on an
// iOS 15 phone none of it exists and the app behaves exactly as before.

// MARK: - Settings

/// The switches from Settings, as last mirrored by the app.
struct SiriSettings {
    var enabled = false
    var controls = true
    var library = false
    var queue = true
    var speak = true
    var locked = false

    static let defaultsKey = "siriSettingsJSON"

    static func load() -> SiriSettings {
        var out = SiriSettings()
        guard let text = UserDefaults.standard.string(forKey: defaultsKey),
              let data = text.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data) as? [String: Any] else { return out }
        if let v = obj["enabled"] as? Bool { out.enabled = v }
        if let v = obj["controls"] as? Bool { out.controls = v }
        if let v = obj["library"] as? Bool { out.library = v }
        if let v = obj["queue"] as? Bool { out.queue = v }
        if let v = obj["speak"] as? Bool { out.speak = v }
        if let v = obj["locked"] as? Bool { out.locked = v }
        return out
    }
}

// MARK: - The song and playlist index

/// What the app mirrors for matching names: ids, titles, artists and playlist names. Short keys keep the file small.
struct SiriLibrary: Codable {
    struct Song: Codable { var i: String; var t: String; var a: String }
    struct Playlist: Codable { var i: String; var n: String }
    var songs: [Song]
    var playlists: [Playlist]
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
        if t.contains(q) { return 0.85 + 0.1 * Double(q.count) / Double(t.count) }
        if q.contains(t) && t.count >= 3 { return 0.8 }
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
    case notRunning      // the audio engine is not up yet (the app was not running)
    case locked          // needs the phone unlocked (Settings > Allow on Lock Screen is off)
    case notFound        // nothing in the library matches what was said
}

enum SiriNeeds: Equatable {
    case controls        // transport and shuffle: Playback Commands
    case library         // anything found by name: Play by Name
    case libraryQueue    // queueing something found by name: Play by Name and Play Next & Add to Queue
}

enum SiriBridge {
    /// Settings and lock screen rules. nil means go ahead.
    static func check(_ needs: SiriNeeds) async -> SiriOutcome? {
        let s = SiriSettings.load()
        guard s.enabled else { return .turnedOff }
        switch needs {
        case .controls: if !s.controls { return .turnedOff }
        case .library: if !s.library { return .turnedOff }
        case .libraryQueue: if !(s.library && s.queue) { return .turnedOff }
        }
        // Playback Commands always work on the lock screen; anything that touches the library needs an unlocked phone
        // unless Settings > Allow on Lock Screen is on.
        if needs != .controls && !s.locked {
            let locked = await MainActor.run { !UIApplication.shared.isProtectedDataAvailable }
            if locked { return .locked }
        }
        return nil
    }

    /// When the app was not running, the system starts it for the command: give the audio engine a few seconds to come up.
    private static func engineUp() async -> Bool {
        var waited = 0
        while AudioEngine.siriInstance == nil && waited < 30 {
            try? await Task.sleep(nanoseconds: 100_000_000)
            waited += 1
        }
        return AudioEngine.siriInstance != nil
    }

    /// Play, pause, next, previous (the lock screen paths).
    static func runPlayback(_ command: String) async -> SiriOutcome {
        if let blocked = await check(.controls) { return blocked }
        guard await engineUp() else { return .notRunning }
        await MainActor.run { AudioEngine.runSiriCommand(command) }
        return .done
    }

    /// An action the JavaScript side carries out (play a playlist, shuffle, queue a song, ...), with ids only.
    static func runAction(_ action: String, id: String?, needs: SiriNeeds) async -> SiriOutcome {
        if let blocked = await check(needs) { return blocked }
        guard await engineUp() else { return .notRunning }
        var payload: [String: Any] = ["action": action]
        if let id = id { payload["id"] = id }
        guard let data = try? JSONSerialization.data(withJSONObject: payload),
              let json = String(data: data, encoding: .utf8) else { return .notFound }
        await MainActor.run { AudioEngine.runSiriAction(json) }
        return .done
    }

    /// A song said by name: find it in the index, then run `action` on it. Returns the title that was matched.
    static func runSong(query: String, action: String, needs: SiriNeeds) async -> (outcome: SiriOutcome, title: String) {
        if let blocked = await check(needs) { return (blocked, "") }
        guard let song = SiriMatch.bestSong(query, in: SiriLibraryStore.load().songs) else { return (.notFound, "") }
        let outcome = await runAction(action, id: song.i, needs: needs)
        return (outcome, song.t)
    }
}

extension SiriOutcome {
    @available(iOS 16.0, *)
    func dialog(done: IntentDialog) -> IntentDialog {
        switch self {
        case .done: return done
        case .turnedOff: return "Siri commands are turned off in SySlate's settings."
        case .notRunning: return "SySlate isn't running yet. Open it once and try again."
        case .locked: return "Unlock your phone first, or allow this on the lock screen in SySlate's settings."
        case .notFound: return "I couldn't find that in SySlate."
        }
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
        let outcome = await SiriBridge.runPlayback("previous")
        return .result(dialog: outcome.dialog(done: "Going back."))
    }
}

@available(iOS 16.0, *)
struct SySlateShuffleOnIntent: AppIntent {
    static let title: LocalizedStringResource = "Turn Shuffle On"
    static let description = IntentDescription("Turn shuffle on in SySlate.")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let outcome = await SiriBridge.runAction("shuffleOn", id: nil, needs: .controls)
        return .result(dialog: outcome.dialog(done: "Shuffle is on."))
    }
}

@available(iOS 16.0, *)
struct SySlateShuffleOffIntent: AppIntent {
    static let title: LocalizedStringResource = "Turn Shuffle Off"
    static let description = IntentDescription("Turn shuffle off in SySlate.")
    static let openAppWhenRun: Bool = false

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let outcome = await SiriBridge.runAction("shuffleOff", id: nil, needs: .controls)
        return .result(dialog: outcome.dialog(done: "Shuffle is off."))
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
        let outcome = await SiriBridge.runAction("shufflePlaylist", id: playlist.id, needs: .library)
        return .result(dialog: outcome.dialog(done: "Shuffling \(playlist.name)."))
    }
}

@available(iOS 16.0, *)
struct SySlatePlaySongIntent: AppIntent {
    static let title: LocalizedStringResource = "Play Song"
    static let description = IntentDescription("Play a song by name. You can add the artist to be sure of the right one.")
    static let openAppWhenRun: Bool = false

    @Parameter(title: "Song")
    var song: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let found = await SiriBridge.runSong(query: song, action: "playSong", needs: .library)
        return .result(dialog: found.outcome.dialog(done: "Playing \(found.title)."))
    }
}

@available(iOS 16.0, *)
struct SySlateQueueSongIntent: AppIntent {
    static let title: LocalizedStringResource = "Add Song to Queue"
    static let description = IntentDescription("Add a song to the queue, after the one playing and anything already queued.")
    static let openAppWhenRun: Bool = false

    @Parameter(title: "Song")
    var song: String

    func perform() async throws -> some IntentResult & ProvidesDialog {
        let found = await SiriBridge.runSong(query: song, action: "queueSong", needs: .libraryQueue)
        return .result(dialog: found.outcome.dialog(done: "Added \(found.title) to the queue."))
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
                "Play a track in \(.applicationName)",
                "Put on a song in \(.applicationName)"
            ],
            shortTitle: "Play Song",
            systemImageName: "music.note"
        )
        AppShortcut(
            intent: SySlateQueueSongIntent(),
            phrases: [
                "Add a song to the queue in \(.applicationName)",
                "Queue a song in \(.applicationName)",
                "Play a song next in \(.applicationName)",
                "Add a song next in \(.applicationName)"
            ],
            shortTitle: "Add Song to Queue",
            systemImageName: "text.badge.plus"
        )
        AppShortcut(
            intent: SySlateShuffleOnIntent(),
            phrases: [
                "Turn shuffle on in \(.applicationName)",
                "Shuffle on in \(.applicationName)",
                "Start shuffling in \(.applicationName)"
            ],
            shortTitle: "Shuffle On",
            systemImageName: "shuffle"
        )
        AppShortcut(
            intent: SySlateShuffleOffIntent(),
            phrases: [
                "Turn shuffle off in \(.applicationName)",
                "Shuffle off in \(.applicationName)",
                "Stop shuffling in \(.applicationName)"
            ],
            shortTitle: "Shuffle Off",
            systemImageName: "arrow.right"
        )
    }
}
