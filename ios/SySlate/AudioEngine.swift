import Foundation
import AVFoundation
import AudioToolbox
import Accelerate
import MediaPlayer
import UIKit
import ImageIO

// MARK: - Track model
//
// Field names assumed to match what PlaybackContext.js already passes
// around for a song (id/url/title/artist/album/artwork/duration). Check
// this against the real shape before wiring PlaybackContext.js up to this
// module — if the app uses different keys, only this struct's `init?`
// needs to change, nothing else in the file cares.
struct Track {
    let id: String
    let url: URL
    var title: String?
    var artist: String?
    var album: String?
    var artwork: String?   // local file uri, expected already-resolved (embeddedArt.js / coverColor.js already produce these upstream)
    var duration: Double?  // seconds, may be nil until we've loaded the file
    // Real bug found here: PlaybackContext.js's stampQid() tags every track
    // it sends over with a `_qid` (a unique per-queue-slot id, separate
    // from the song's own `id` — needed to tell two genuine occurrences of
    // the SAME song apart, e.g. one in Priority and one further down in Up
    // Next). This struct never had a matching field, so init?(dict:) below
    // silently dropped it and toDict() never sent it back — any JS code
    // comparing by `_qid` (see PlaybackContext.js's PlaybackTrackChanged
    // listener) was always comparing `undefined === undefined`, silently
    // no-op'ing back to comparing by `id` alone regardless.
    var qid: String?
    // ReplayGain-style track gain from the song's tags, in dB, already limited
    // by the tag's peak on the JS side. Only sent when "Use Volume Tags" is on.
    var replayGainDb: Double?
    // The album written in the song's tags (not the folder name): part of what makes a song "the same
    // song" for play counts. Only carried through so the queue and the Player still have it.
    var tagAlbum: String?

    init?(dict: NSDictionary) {
        guard let idVal = dict["id"] as? String,
              let urlString = dict["url"] as? String,
              let url = URL(string: urlString) ?? URL(fileURLWithPath: urlString) as URL? else {
            return nil
        }
        self.id = idVal
        self.url = url
        self.title = dict["title"] as? String
        self.artist = dict["artist"] as? String
        self.album = dict["album"] as? String
        self.artwork = dict["artwork"] as? String
        self.duration = dict["duration"] as? Double
        self.qid = dict["_qid"] as? String
        self.replayGainDb = dict["replayGainDb"] as? Double
        self.tagAlbum = dict["tagAlbum"] as? String
    }

    func toDict() -> [String: Any] {
        return [
            "id": id,
            "url": url.absoluteString,
            "title": title as Any,
            "artist": artist as Any,
            "album": album as Any,
            "artwork": artwork as Any,
            "duration": duration as Any,
            "_qid": qid as Any,
            "replayGainDb": replayGainDb as Any,
            "tagAlbum": tagAlbum as Any,
        ]
    }
}

// MARK: - Repeat mode (matches RNTP's RepeatMode.Off / .Track / .Queue)
enum RepeatModeValue: Int {
    case off = 0
    case track = 1
    case queue = 2
}

// MARK: - Playback state (matches RNTP's State enum values loosely — JS side keys off these strings, not raw ints, on purpose so this is easier to eyeball in logs)
enum PlaybackStateValue: String {
    case none = "none"
    case ready = "ready"
    case playing = "playing"
    case paused = "paused"
    case stopped = "stopped"
    case buffering = "buffering"
    case ended = "ended"
}

// State shared between the crossfade's fade queue and the main thread. Every volume write happens while holding `lock`,
// and `cancel()` takes the same lock: once cancel() has returned, the fade can never touch a volume again (so a late
// step cannot undo the level a pause or a skip has just set).
final class CrossfadeFadeHandle {
    let lock = NSLock()
    private var cancelledFlag = false
    private var source: DispatchSourceTimer?
    var clockStart: Date?
    var step = 0
    var duration: Double = 0
    var totalSteps = 0
    var stepInterval: Double = 0.004
    var midpointSent = false
    var finished = false
    var isCancelled: Bool { lock.lock(); defer { lock.unlock() }; return cancelledFlag }
    var isCancelledLocked: Bool { return cancelledFlag }   // caller already holds `lock`
    func attach(_ s: DispatchSourceTimer) { lock.lock(); source = s; lock.unlock() }
    func setClockStart(_ d: Date) { lock.lock(); if clockStart == nil { clockStart = d }; lock.unlock() }
    func updateTiming(duration: Double, steps: Int) {
        lock.lock()
        self.duration = duration
        self.totalSteps = steps
        self.stepInterval = steps > 0 ? duration / Double(steps) : 0.004
        lock.unlock()
    }
    func cancel() {
        lock.lock(); cancelledFlag = true; let s = source; source = nil; lock.unlock()
        s?.cancel()
    }
}

@objc(AudioEngine)
class AudioEngine: RCTEventEmitter {

    // MARK: - Engine graph
    private let engine = AVAudioEngine()
    // Two player nodes instead of one — a real overlapping crossfade needs
    // both the outgoing and incoming track's audio playing simultaneously,
    // which a single AVAudioPlayerNode fundamentally can't do (it's one
    // audio stream). activeNode is whichever one is currently the "real"
    // track for every existing purpose (position, pause, seek, progress);
    // the other is idle except during the brief crossfade overlap window.
    // They swap roles at the end of each crossfade rather than either one
    // being permanently "the" player node.
    private let nodeA = AVAudioPlayerNode()
    private let nodeB = AVAudioPlayerNode()
    // Third player: when a song is tapped while a crossfade is still running, the song that was
    // fading out keeps fading on this spare player instead of being cut (see handOffToDyingNode).
    private let nodeC = AVAudioPlayerNode()
    private var dyingNode: AVAudioPlayerNode? = nil
    private var dyingTimer: CrossfadeFadeHandle? = nil
    private var activeNode: AVAudioPlayerNode!
    // The player that is neither playing nor still fading out.
    private var idleNode: AVAudioPlayerNode { [nodeA, nodeB, nodeC].first { $0 !== activeNode && $0 !== dyingNode } ?? (activeNode === nodeA ? nodeB : nodeA) }
    // Both nodes feed into this before EQ/normalization — AVAudioUnitEQ
    // and AVAudioUnitEffect each only take one input, so two simultaneous
    // player nodes need a mixer ahead of them regardless of crossfade
    // being active at that moment or not.
    private let preMixNode = AVAudioMixerNode()
    // 10-band graphic EQ, frequencies matching src/utils/eq.js's presets
    // exactly (32/64/125/250/500/1k/2k/4k/8k/16k) so a preset's `bands`
    // array maps directly onto eqNode.bands by index with no translation.
    private let eqNode = AVAudioUnitEQ(numberOfBands: 10)
    // Playback speed with the pitch kept. Sits between the two players'
    // mixer and the EQ, so everything (crossfades included) is stretched
    // together. Bypassed at 1x so normal listening is untouched.
    private let timePitchNode = AVAudioUnitTimePitch()
    private var playbackRate: Float = 1.0
    // Apple's built-in dynamics processor AudioUnit — used here as a
    // volume-normalization approximation (consistent perceived loudness
    // across tracks recorded at different levels) since these are local
    // files with no embedded loudness metadata (ReplayGain etc.) to read
    // instead. Real per-track loudness analysis would need decoding each
    // full file up front, which isn't practical to add on top of
    // everything else this pass — this is a legitimate, standard
    // alternative (this is literally what it's for), not a placeholder.
    private var normalizerNode: AVAudioUnitEffect!
    private var currentFile: AVAudioFile?
    private var currentFileSampleRate: Double = 44100
    // The song whose audio the active player node is playing right now. During
    // a crossfade this stays the OUTGOING song until the halfway point, while
    // currentIndex already points at the incoming one. The lock screen /
    // Bluetooth display and the progress readings follow this, so they switch
    // at the same moment as the in-app display (halfway through the fade).
    private var activeNodeTrack: Track? = nil

    // MARK: - Queue state
    private var queue: [Track] = []
    private var currentIndex: Int? = nil
    private var repeatMode: RepeatModeValue = .off
    private var state: PlaybackStateValue = .none
    private var volume: Float = 1.0
    // Drives rampVolume(from:to:duration:) below — a single native-side
    // timer instead of JS calling setVolume() ~25x/sec over the bridge.
    // rampGeneration invalidates any in-flight ramp the instant a NEWER one
    // starts (or setVolume()/cancelVolumeRamp() is called directly) without
    // needing the timer to notice on its own next tick — the tick itself
    // checks this before writing anything. pendingRampResolve is kept so a
    // superseded ramp's JS promise can be resolved immediately instead of
    // left hanging forever (the caller `await`s it).
    private var rampTimer: Timer?
    private var rampGeneration: UInt64 = 0
    private var pendingRampResolve: RCTPromiseResolveBlock?
    private var crossfadeEnabled: Bool = false
    // Split to match Audio Ramp's granularity (On Play / On Skip / End of
    // Track each have their own duration) — crossfade only ever fires on a
    // genuine forward track change (see advance()'s crossfadeEnabled gate),
    // so there's no "on play" equivalent (nothing precedes a fresh play to
    // crossfade FROM), but a manual skip and a track naturally ending are
    // different enough moments that one duration for both was the actual
    // ask being split up here. crossfadeDurationSkipSeconds keeps the
    // original property name's storage-key/setter pairing on the JS side
    // (setCrossfadeDuration) for backward compatibility with the existing
    // AsyncStorage value — it's the "manual skip" duration now, not "the"
    // duration.
    private var crossfadeDurationSkipSeconds: Double = 0
    private var crossfadeDurationEndOfTrackSeconds: Double = 0
    // Between-track normalization: a rough per-file gain correction so a
    // notably quiet or loud track doesn't stand out next to its neighbors.
    // Separate from normalizerNode above (Apple's DynamicsProcessor,
    // compression WITHIN a track) — this instead nudges playback volume
    // per-file based on a cheap sampled loudness estimate. Off by default.
    private var betweenTrackNormEnabled: Bool = false
    // Silence trim: skip detected leading/trailing silence on a track's
    // natural start/end. Off by default.
    private var silenceTrimEnabled: Bool = false
    // True only for the duration of an actual overlap — guards against
    // starting a second crossfade (e.g. a rapid double-skip) while one is
    // already using the idle node, which would need a THIRD node to do
    // correctly. A skip/natural-end that lands mid-crossfade just falls
    // back to the plain instant swap instead.
    private var isCrossfading: Bool = false

    // One-shot timer that starts a NATURAL end-of-track crossfade early
    // enough to actually overlap — see scheduleCrossfadeLeadIn() below for
    // the real architectural bug this exists to fix (crossfade was only
    // ever triggered AFTER the outgoing track had already finished
    // playing, which isn't an overlap at all).
    private var crossfadeLeadTimer: Timer?

    // Instance-level so a pause (or anything else) mid-crossfade can find
    // and finish it — these used to be purely local to runCrossfade, which
    // meant nothing outside that one method's closures could ever
    // intervene in an in-progress crossfade. See settleCrossfadeToIncoming.
    private var crossfadeOwnerToken: UInt64 = 0
    private var crossfadeFadeTimer: CrossfadeFadeHandle?
    // When the running crossfade's fade clock started and how long it is. An
    // EQ change that lands during (or just after) the fade is morphed over
    // what is left of it instead of jumping.
    private var crossfadeStartedAt: Date?
    private var crossfadeLengthSeconds: Double = 0
    private var crossfadeEndedAt: Date?
    private var eqMorphTimer: Timer?
    // The crossfade's volume curve runs on its own high-priority queue, not on the main thread (the main thread is busy
    // with the UI and React Native, and a late step was a small unevenness in the fade).
    private let crossfadeFadeQueue = DispatchQueue(label: "syslate.crossfade.fade", qos: .userInteractive)
    private var crossfadeIncomingFile: AVAudioFile?
    private var crossfadeIncomingSampleRate: Double = 0
    private var crossfadeIncomingTrack: Track?
    private var crossfadeIncomingIndex: Int?
    private var crossfadeIncomingNode: AVAudioPlayerNode?
    // Real bug found here: PlaybackTrackChanged fires at the crossfade's
    // halfway point (see runCrossfade below) so title/cover switch without
    // waiting for the whole multi-second crossfade to finish — but
    // position/duration (getProgress, the progress timer) deliberately kept
    // reporting the OUTGOING track's numbers until the actual node handoff
    // completes at the very end. That's correct in isolation (position
    // matches whichever file is actually still playing through activeNode)
    // but WRONG paired with the track identity JS now has from that early
    // announcement — for the whole second half of every crossfade, JS knew
    // "current track = the incoming song" while position/duration still
    // described the outgoing one. Anything matching lyrics or the progress
    // bar to "the current track" during that window was matching the wrong
    // song's timeline. Set true right when that halfway announcement
    // fires; currentPositionSeconds/getProgress/the progress timer check
    // this to switch to reporting the INCOMING node's own elapsed time
    // instead, closing the gap between what JS is told the track is and
    // what position it's given for it.
    private var crossfadeAnnouncedIncoming: Bool = false
    // True while the running crossfade is a single-track loop (the song
    // fading into a fresh copy of itself). Same queue slot, so JS must not
    // be told the track changed.
    private var crossfadeSelfLoop: Bool = false
    // A skip that arrives while a crossfade is already running. It used to
    // cancel that crossfade on the spot (current song cut off, next one
    // started instantly). Now it waits for the running crossfade to finish
    // and then crossfades into the next song. 1 = next, -1 = previous.
    private var queuedSkipDirection: Int? = nil
    // True while the running crossfade was started by a skip button / tapped song (not by a song ending on its own).
    // Those can be chained: another skip hands the fading-out song to the spare player and starts the next fade at once.
    private var crossfadeIsManual: Bool = false
    private var crossfadeIsNaturalEnd: Bool = false
    // Where the volume ramp currently in flight is headed. If a crossfade
    // interrupts a fade-in that is still climbing, the crossfade must target
    // that final level, not whatever partial value the ramp had reached.
    private var rampInFlightTarget: Float? = nil
    private var crossfadeTargetVolume: Float = 1
    // Raw gain correction alone (crossfadeTargetVolume above is volume ×
    // this, already multiplied together) — settleCrossfadeToIncoming needs
    // the unmultiplied value to correctly set currentGainCorrection for
    // whatever setVolume() calls come after a pause/seek interrupts a
    // crossfade partway through.
    private var crossfadeIncomingGainCorrection: Float = 1.0
    // Mirrors crossfadeIncomingGainCorrection above — same reasoning, now
    // that crossfade actually applies Silence Trim to the incoming track
    // (see startCrossfade/runCrossfade). settleCrossfadeToIncoming (a
    // pause/seek landing mid-crossfade) needs these too, not just the
    // normal full-duration timer completion in runCrossfade.
    private var crossfadeIncomingLeadInSeconds: Double = 0
    private var crossfadeIncomingTrailingCutSeconds: Double = 0

    // Guards the specific race RNTP's own completion callback used to hit:
    // scheduleFile's completion handler firing after we've already moved
    // on (skip/seek/stop called while a completion callback was in flight).
    // Every scheduleFile call gets a token; a stale token's completion is
    // ignored instead of acting on outdated state.
    private var playbackToken: UInt64 = 0

    private var progressTimer: Timer?
    private var progressIntervalSeconds: Double = 1.0

    // Temporary diagnosis for splash stars freezing while reading song info: a background timer pings the main queue
    // and reports replies slower than 300 ms. The engine's method queue is the main queue, so a stall here freezes
    // everything on screen, native animations included.
    private let mainPingQueue = DispatchQueue(label: "syslate.splash.ping", qos: .utility)
    private let mainPingLock = NSLock()
    private var mainPingPending = false
    private var mainPingTimer: DispatchSourceTimer?

    // Made the first time Picture in Picture is asked for.
    private var pipController: PipController?
    // True while PiP itself took the session from the launch mixable category and activated it, so the
    // session can go back to mixing with other apps if PiP closes without playback ever taking over.
    private var pipSessionOwned = false

    // Seconds into the file where the CURRENTLY scheduled segment begins —
    // 0 for a normal track start, non-zero after a seek. AVAudioPlayerNode's
    // own playerTime resets to 0 relative to whatever segment is currently
    // scheduled (see currentPositionSeconds below), it does NOT track
    // position within the underlying file when scheduleSegment was given a
    // non-zero startingFrame. Without adding this back in, position/elapsed
    // time would appear to snap back to 0 and count up from there every
    // time you seek, while the audio itself correctly plays from the seeked
    // position — a real, easy-to-miss AVAudioEngine gotcha.
    // The origin of the scheduled segment. Whenever it changes (new load, seek,
    // crossfade handoff) the fallback position becomes that segment's own origin — NOT nil. Dropping it used to make
    // currentPositionSeconds answer 0:00 for a frame whenever the node had no render time yet (see below), which the
    // progress bars followed as a visible snap at song ends. A crossfade handoff overwrites it with the incoming
    // node's real position (see runCrossfade/settleCrossfadeToIncoming).
    private var segmentStartOffsetSeconds: Double = 0 {
        didSet {
            lastLivePositionSeconds = segmentStartOffsetSeconds
            lastLivePositionAt = Date()
            lastLiveIsReading = false
        }
    }
    // False while lastLivePositionSeconds is only a segment origin (after a load or seek). An origin must not be
    // carried forward by the clock: Play after a seek while paused counted up to 1.5 s of the pause as played, and
    // the crossfade timer armed from that fired early and cut the end of the song.
    private var lastLiveIsReading = false
    // Last position read from the node while it was really rendering, and when.
    // The node briefly reports no render time after an interruption, a pause or
    // a restart of the engine. Reading the segment ORIGIN then (e.g. 67s after a
    // scratch ended there) made the position, the pause snapshot and the
    // natural-end crossfade timer all wrong by however long the song had played
    // since: a crossfade that fired 20s early/late. This is used instead.
    private var lastLivePositionSeconds: Double?
    private var lastLivePositionAt: Date = .distantPast
    // How much silence was cut from the END of the current file by silence
    // trim (0 when trim is off, or when the current track arrived via
    // crossfade — see runCrossfade/settleCrossfadeToIncoming, which don't
    // apply trim at all currently). Needed to report an accurate duration —
    // see loadAndScheduleCurrentTrack's comment on the bug this fixes.
    private var currentTrailingCutSeconds: Double = 0
    private var currentTailRampSeconds: Double = 0   // the part of the end that is eased out (see scheduleTrimmedSegment)
    // Mirrors the current file's FileAnalysis.tailIsNaturalFade. When true the end fade must not
    // stack another volume ramp on top of the song's own fade (see fireEndFade).
    private var currentTailIsNaturalFade: Bool = false
    private var crossfadeIncomingTailRampSeconds: Double = 0
    private var crossfadeIncomingTailIsNaturalFade: Bool = false
    // Real bug found here — this is THE reason Match Volume Between Songs
    // doesn't actually work: gainCorrection (the per-track loudness
    // correction from analyzeFile) was only ever a local variable, applied
    // ONCE at the exact moment a track loads (activeNode.volume = volume *
    // gainCorrection in finishLoadingTrack/runCrossfade) and never stored
    // anywhere afterward. setVolume() below — called constantly by every
    // ramp step, every fade, every "just snap to full volume" fallback
    // throughout PlaybackService.js — set activeNode.volume = volume
    // directly, with NO gain correction applied at all. In practice that
    // means the correction only survived until the very next setVolume()
    // call, which for a track played with ANY ramping happens almost
    // immediately — so it was being computed correctly and then
    // overwritten right back out, for nearly every real play. Stored here
    // now so setVolume() (and anything else touching volume) can keep
    // applying it consistently instead of just at the one instant a track
    // loads.
    private var currentGainCorrection: Float = 1.0
    // Frozen position snapshot for display while paused — separate from
    // segmentStartOffsetSeconds, see pauseInternal below for why conflating
    // the two caused a real "jumps forward" bug on resume.
    private var frozenPositionSeconds: Double?

    // DJ disc scratching (see scratchBegin). A small window of the current
    // song is held in memory and played by a render-callback node at a
    // speed (and direction) set from the disc, while the normal player node
    // is silenced. Position reads come from the scratch while it is active.
    private let scratchCore = ScratchCore()
    private var scratchNode: AVAudioSourceNode?
    private var scratchFormat: AVAudioFormat?
    private var scratchActive: Bool = false
    private var scratchWasPlaying: Bool = false
    // Set by JS when a scratch that began while paused should carry on playing
    // when it ends (the disc was turned, not just touched).
    private var scratchForcePlay: Bool = false
    private var scratchWindowStartSeconds: Double = 0
    private var scratchFileRate: Double = 44100
    private var scratchLoading: Bool = false
    // How far BEHIND the disc the normal player is when it first sounds after a scratch: it takes a moment to
    // start, and the disc keeps playing meanwhile, so a player started at the disc's exact spot repeated that
    // moment (heard as the end of the release played twice). It is started this far ahead instead, and the value
    // is corrected after every release from what was actually measured.
    private var scratchHandoverLead: Double = 0.06
    // Length chosen when the natural-end crossfade timer was armed (shorter
    // than the setting when the song's audible end leaves less runway).
    private var crossfadeLeadDurationSeconds: Double? = nil

    // MARK: - RCTEventEmitter

    override static func requiresMainQueueSetup() -> Bool { true }

    // Without this, JS-bridge method calls (play/pause/skip/etc.) run on
    // RN's default background method queue, while MPRemoteCommandCenter
    // targets and the interruption/route-change notification handlers fire
    // on the main thread — meaning `queue`/`currentIndex`/`playerNode`
    // could be mutated from two different threads concurrently with no
    // synchronization at all (a plain Swift Array isn't safe for that).
    // requiresMainQueueSetup only affects module INIT timing, not this —
    // forcing every exposed method onto the main thread too puts all of
    // it (JS calls, remote commands, notifications, the scheduleSegment
    // completion handler, which already explicitly hops to main) on one
    // thread, which removes the race entirely rather than trying to guard
    // each mutation site individually.
    override var methodQueue: DispatchQueue! { return DispatchQueue.main }

    override func supportedEvents() -> [String]! {
        return [
            "PlaybackState",
            "PlaybackTrackChanged",
            "OutputRouteChanged",
            "PlaybackProgressUpdated",
            "EndFadeStarted",
            "SleepAtEndFired",
            "ImportProgress",
            "VizLevels",
            "SiriCommand",
            "RemotePlay",
            "RemotePause",
            "RemoteStop",
            "RemoteNext",
            "RemotePrevious",
            // Lock screen / Control Center scrubber. Not part of RNTP's
            // event set (RNTP maps this to a native seek internally) — kept
            // as a JS event instead, same pattern as the other Remote*
            // commands, so PlaybackService.js can route it through the same
            // seek path AllSongsScreen/PlayerScreen already use rather than
            // duplicating seek logic natively.
            "RemoteSeek",
            // Not part of RNTP's event set — added specifically so JS can
            // run the existing ramp-based pause path on a real interruption
            // instead of this module doing a raw stop. See spec doc,
            // decision #2.
            "AudioInterruptionBegan",
            "AudioInterruptionEnded",
            // In-app debug log viewer (no Xcode/console access on a
            // sideloaded/GH-Actions build) — see debugLog()'s own comment.
            "DebugLog",
            // The Picture in Picture window opened, closed or could not open.
            "PipState",
            // Physical device orientation. The app is portrait-only; the
            // Player draws its own content sideways instead of rotating the
            // interface. See beginDeviceOrientationTrackingIfNeeded().
            "DeviceOrientationChanged",
        ]
    }

    // Real gap found here: every [RAMP-DEBUG]/[SEEK-DEBUG] line so far only
    // ever went to NSLog — genuinely useless without Xcode's console, which
    // is exactly the situation for a GitHub-Actions-built, sideloaded app.
    // This is the same NSLog call sites now also route through, PLUS an RN
    // event JS can collect into an in-app, on-device log buffer (see
    // utils/debugLog.js) with its own viewer screen. NSLog stays too — free,
    // and still useful on the rare occasion Xcode IS available.
    private func debugLog(_ message: String) {
        // "%@" here, not NSLog(message) directly — message is arbitrary
        // text (could contain a literal '%' from a track title, a file
        // path, etc.), and NSLog treats its first argument as its OWN
        // format string. Passing it as a %@ argument instead avoids that
        // ever being misinterpreted.
        // The in-app Debug Log gets every line through the event below. The system log (NSLog is a slow synchronous
        // write) is only kept for debug builds run from Xcode.
        #if DEBUG
        NSLog("%@", message)
        #endif
        sendEvent(withName: "DebugLog", body: ["message": message, "at": Date().timeIntervalSince1970])
    }

    // The app is portrait-only now. The Player still needs to know when the
    // phone itself is held sideways, so it can draw its content rotated in
    // place without asking iOS to rotate anything. Started once, here, and
    // the notification only reports the three stable orientations (portrait /
    // landscape left / landscape right); face-up, face-down, unknown and
    // upside-down keep the last stable value.
    private var lastStableDeviceOrientation = "portrait"
    private var deviceOrientationObserver: NSObjectProtocol?

    private func beginDeviceOrientationTrackingIfNeeded() {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in self?.beginDeviceOrientationTrackingIfNeeded() }
            return
        }
        if !UIDevice.current.isGeneratingDeviceOrientationNotifications {
            UIDevice.current.beginGeneratingDeviceOrientationNotifications()
        }
        if let current = AudioEngine.stableOrientationName(UIDevice.current.orientation) {
            lastStableDeviceOrientation = current
        }
        guard deviceOrientationObserver == nil else { return }
        deviceOrientationObserver = NotificationCenter.default.addObserver(
            forName: UIDevice.orientationDidChangeNotification,
            object: nil,
            queue: .main
        ) { [weak self] _ in
            guard let self = self else { return }
            guard let value = AudioEngine.stableOrientationName(UIDevice.current.orientation),
                  value != self.lastStableDeviceOrientation else { return }
            self.lastStableDeviceOrientation = value
            // Always safe: the JS AudioEngine module keeps permanent
            // listeners (PlaybackState and friends) on this emitter, so the
            // value is cached even when no Player is listening to it.
            self.sendEvent(withName: "DeviceOrientationChanged", body: ["orientation": value])
        }
    }

    private static func stableOrientationName(_ orientation: UIDeviceOrientation) -> String? {
        switch orientation {
        case .portrait: return "portrait"
        case .landscapeLeft: return "landscapeLeft"
        case .landscapeRight: return "landscapeRight"
        default: return nil
        }
    }

    deinit {
        if let observer = deviceOrientationObserver {
            NotificationCenter.default.removeObserver(observer)
        }
    }

    override init() {
        super.init()
        AudioEngine.siriInstance = self
        SiriTrace.markProcessStarted()
        beginDeviceOrientationTrackingIfNeeded()
        // The old per-device "no autoplay on connect" list is gone. Clear it
        // once so nothing stale is left in UserDefaults.
        UserDefaults.standard.removeObject(forKey: "blockAutoplayDevices")
        UserDefaults.standard.removeObject(forKey: "knownOutputDevices")
        activeNode = nodeA

        var normalizerDesc = AudioComponentDescription()
        normalizerDesc.componentType = kAudioUnitType_Effect
        normalizerDesc.componentSubType = kAudioUnitSubType_DynamicsProcessor
        normalizerDesc.componentManufacturer = kAudioUnitManufacturer_Apple
        normalizerDesc.componentFlags = 0
        normalizerDesc.componentFlagsMask = 0
        normalizerNode = AVAudioUnitEffect(audioComponentDescription: normalizerDesc)
        // Apple's DynamicsProcessor stock defaults (~-20dB threshold, a
        // ~0.1ms near-instant attack, and a 2:1 downward expander below
        // -80dB) are tuned more for broadcast/voice leveling than
        // transparent music normalization — that near-instant attack in
        // particular audibly "pumps"/breathes on transients (kicks,
        // plosives), and the expander fights the exact thing Volume
        // Normalization is trying to do (keep quiet passages audible), not
        // helping it. Matches "volume normalization sounds weird." Gentler,
        // more transparent settings: raise the threshold so it only
        // engages on genuinely loud peaks instead of constantly reshaping
        // the whole track, slow the attack down enough to not react to
        // individual transients, and disable the expander entirely.
        // audioUnit is a non-optional AudioUnit on this SDK (not AudioUnit?),
        // so no `if let` here — that's exactly what failed to build.
        // kDynamicsProcessorParam_MasterGain is also gone in Swift (renamed
        // to kDynamicsProcessorParam_OverallGain — the old symbol still
        // exists in the ObjC/C headers but is marked unavailable in Swift).
        let unit = normalizerNode.audioUnit
        // Starts at the "off" settings (threshold at its top, head room at its
        // widest: nothing is ever compressed). Switching the feature on or off
        // slides these two values to the "on" settings (-12 dB, 5 dB) and back
        // (see toggleNormalizerBypass) instead of flipping the unit's bypass
        // while sound is playing, which was a click.
        AudioUnitSetParameter(unit, kDynamicsProcessorParam_Threshold, kAudioUnitScope_Global, 0, 20.0, 0)
        AudioUnitSetParameter(unit, kDynamicsProcessorParam_HeadRoom, kAudioUnitScope_Global, 0, 40.0, 0)
        AudioUnitSetParameter(unit, kDynamicsProcessorParam_ExpansionRatio, kAudioUnitScope_Global, 0, 1.0, 0)
        AudioUnitSetParameter(unit, kDynamicsProcessorParam_AttackTime, kAudioUnitScope_Global, 0, 0.02, 0)
        AudioUnitSetParameter(unit, kDynamicsProcessorParam_ReleaseTime, kAudioUnitScope_Global, 0, 0.15, 0)
        AudioUnitSetParameter(unit, kDynamicsProcessorParam_OverallGain, kAudioUnitScope_Global, 0, 0.0, 0)

        engine.attach(nodeA)
        engine.attach(nodeB)
        engine.attach(nodeC)
        engine.attach(preMixNode)
        engine.attach(eqNode)
        engine.attach(timePitchNode)
        engine.attach(normalizerNode)

        engine.connect(nodeA, to: preMixNode, format: nil)
        engine.connect(nodeB, to: preMixNode, format: nil)
        engine.connect(nodeC, to: preMixNode, format: nil)
        nodeC.volume = 0
        // Node B has never been used before the first crossfade and would
        // otherwise sit at its default full volume, which is the loud blip at
        // the start of the first crossfade. Idle nodes now always rest at 0.
        nodeB.volume = 0
        engine.connect(preMixNode, to: timePitchNode, format: nil)
        engine.connect(timePitchNode, to: eqNode, format: nil)
        timePitchNode.rate = 1.0
        timePitchNode.pitch = 0
        timePitchNode.bypass = true
        engine.connect(eqNode, to: normalizerNode, format: nil)
        engine.connect(normalizerNode, to: engine.mainMixerNode, format: nil)
        // The scratch source is wired in now, with the rest of the graph, so the
        // first touch of the disc does not have to change a running engine.
        _ = ensureScratchNode()

        // Frequencies match src/utils/eq.js's BAND_HZ exactly (index-for-
        // index) so a preset's bands array can be applied directly with
        // no remapping. .parametric gives each band a bell/peaking curve,
        // the standard shape for a graphic EQ band.
        let eqFrequencies: [Float] = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
        for (i, freq) in eqFrequencies.enumerated() where i < eqNode.bands.count {
            eqNode.bands[i].filterType = .parametric
            eqNode.bands[i].frequency = freq
            eqNode.bands[i].bandwidth = 1.0
            eqNode.bands[i].gain = 0
            eqNode.bands[i].bypass = false
        }
        eqNode.bypass = false
        eqNode.globalGain = 0 // pre-amp default — restored to its saved value from JS at startup, same as EQ bands
        // Normalization off by default until a preference explicitly
        // turns it on — see setWithinTrackNormEnabled.
        normalizerNode.bypass = true

        configureAudioSession()

        // Real cause of the loud pop on the FIRST play after launch
        // (every play after that is silent/clean): engine.start() was only
        // ever called lazily, right at the moment of the first actual
        // play() — the exact same instant audio starts getting pushed
        // through it. Starting an AVAudioEngine cold and immediately
        // playing through freshly-activated hardware I/O in the same beat
        // is a well-known way to get a transient pop (the DAC/hardware
        // route hasn't settled). Warming the engine up here instead, right
        // after the graph is wired, means it's already running by the time
        // any play() call happens — first tap included — so there's
        // nothing left to cold-start at that critical moment.
        // The audio session is NOT activated at launch any more: claiming it took the
        // sound from other apps (music, a podcast) the moment SySlate was merely
        // opened. The first play activates it (playInternal / finishLoadingTrack do),
        // and, like after an interruption, waits a little longer for the hardware
        // to wake so the start is clean.
        coldWakeExtra = true
        // The engine used to be started here and left running, silently,
        // from launch. A running engine makes iOS treat the app as
        // playing, so the lock screen and Control Center showed "playing"
        // for a paused song every time the app opened. It is now only
        // prepared (resources allocated, hardware not started); play()
        // starts it with the output held muted (outputIsCold starts true),
        // which is what prevents the first-play pop.
        engine.prepare()

        configureRemoteCommandCenter()
        NotificationCenter.default.addObserver(self, selector: #selector(handleInterruption(_:)), name: AVAudioSession.interruptionNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(handleRouteChange(_:)), name: AVAudioSession.routeChangeNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(handleAppDidBecomeActive(_:)), name: UIApplication.didBecomeActiveNotification, object: nil)
        _ = newOutputAppearedSinceLastLook()   // remember which outputs exist now
        NotificationCenter.default.addObserver(self, selector: #selector(handleEngineConfigChange(_:)), name: .AVAudioEngineConfigurationChange, object: engine)
        // Requested: ramp out briefly (not an instant cut) specifically when
        // the app is force-quit from the app switcher — background play via
        // the "audio" background mode is untouched, this only fires on
        // actual termination. willTerminateNotification only fires at all
        // for a running-in-background app (which this is, while playing
        // audio) being user-killed from the switcher — a suspended or
        // already-purged app gets no notification whatsoever, nothing to
        // hook for that case.
        NotificationCenter.default.addObserver(self, selector: #selector(handleMemoryWarning), name: UIApplication.didReceiveMemoryWarningNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(handleAppWillTerminate), name: UIApplication.willTerminateNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(handleAppResigned), name: UIApplication.willResignActiveNotification, object: nil)
        NotificationCenter.default.addObserver(self, selector: #selector(handleAppResigned), name: UIApplication.didEnterBackgroundNotification, object: nil)
        // The Width/Balance effect is put into the signal path now, while the engine
        // is idle, and stays there (it passes the sound through untouched at the
        // default settings). Adding it later, in the middle of a song, did not
        // take effect until the next pause and play; with it already in place a
        // slider only changes numbers and works at once.
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in self?.installSpatialUnit() }
        startMainPingMonitor()
    }

    private func startMainPingMonitor() {
        guard mainPingTimer == nil else { return }
        let timer = DispatchSource.makeTimerSource(queue: mainPingQueue)
        timer.schedule(deadline: .now() + 0.1, repeating: .milliseconds(100))
        // Only for the first 90 seconds: the freeze being looked for is on the loading screen, and a timer that wakes
        // ten times a second must not run for the life of the app.
        var ticks = 0
        timer.setEventHandler { [weak self, weak timer] in
            guard let self = self else { return }
            ticks += 1
            if ticks > 900 { timer?.cancel(); return }
            self.mainPingLock.lock()
            if self.mainPingPending {
                self.mainPingLock.unlock()
                return
            }
            self.mainPingPending = true
            self.mainPingLock.unlock()
            let sentAt = DispatchTime.now().uptimeNanoseconds
            DispatchQueue.main.async { [weak self] in
                guard let self = self else { return }
                let ms = Double(DispatchTime.now().uptimeNanoseconds - sentAt) / 1_000_000.0
                self.mainPingLock.lock()
                self.mainPingPending = false
                self.mainPingLock.unlock()
                if ms > 300 {
                    self.debugLog(String(format: "[SPLASH] main queue ping reply %.0f ms", ms))
                }
            }
        }
        mainPingTimer = timer
        timer.resume()
    }

    // MARK: - Playback snapshot (where the user left off)

    // Which song and how far in, written to UserDefaults often and at every
    // moment the app might be about to lose its chance: pause, another app
    // taking over the audio, a route change, going to the background,
    // termination. The JS-side save lives in React Native and can be
    // suspended or killed before it runs; this one is plain native code
    // that runs right where the playback state is.
    private var lastSnapshotAt: Date = .distantPast
    private static let snapshotKey = "SySlatePlaybackSnapshotV1"

    private func savePlaybackSnapshot(force: Bool = false) {
        if !force && Date().timeIntervalSince(lastSnapshotAt) < 1.5 { return }
        guard let idx = currentIndex, idx >= 0, idx < queue.count else { return }
        let position = frozenPositionSeconds ?? currentPositionSeconds()
        guard position.isFinite, position >= 0 else { return }
        lastSnapshotAt = Date()
        let track = queue[idx]
        let snapshot: [String: Any] = [
            "id": track.id,
            "qid": track.qid ?? "",
            "position": position,
            "savedAt": Date().timeIntervalSince1970,
        ]
        UserDefaults.standard.set(snapshot, forKey: AudioEngine.snapshotKey)
    }

    @objc private func handleAppResigned() {
        savePlaybackSnapshot(force: true)
    }

    // iOS is running low on memory. The biggest thing this module keeps that can simply be
    // rebuilt is the ready copy of the disc's scratch window (about 10 MB for a normal file,
    // several times that for hi-res ones): drop it, and stop a load still in flight from
    // putting it back. A scratch that is under way has its own copy and is not touched.
    @objc private func handleMemoryWarning() {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.scratchPrefetchToken &+= 1
            self.scratchPrefetching = false
            self.scratchCache = nil
            self.debugLog("[MEM] memory warning: released the scratch copy (scratching=\(self.scratchActive))")
        }
    }

    @objc(getSavedSnapshot:rejecter:)
    func getSavedSnapshot(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(UserDefaults.standard.dictionary(forKey: AudioEngine.snapshotKey))
    }

    // MARK: - App termination

    @objc private func handleAppWillTerminate() {
        guard state == .playing else { savePlaybackSnapshot(force: true); return }
        // The process can be killed very shortly after this returns, so the
        // fade has to start at once and be synchronous. The fade used to
        // begin only after the snapshot was saved, and its first step was a
        // sleep, so the already-short window was spent before any volume
        // change happened and the sound got cut mid-fade. Now: the first
        // step is applied immediately, the steps are finer (smoother),
        // both players are faded (a crossfade has two audible), and the
        // snapshot is saved afterwards (it is also saved every time the app
        // goes to the background, so nothing is lost).
        var bgTask = UIBackgroundTaskIdentifier.invalid
        bgTask = UIApplication.shared.beginBackgroundTask {
            UIApplication.shared.endBackgroundTask(bgTask)
        }
        let startA = nodeA.volume
        let startB = nodeB.volume
        let startC = nodeC.volume
        let duration = 0.4
        let steps = 40
        for i in 1...steps {
            let t = Double(i) / Double(steps)
            let gain = Float((1 - t) * (1 - t))      // drops right away, so even a cut-short fade is heard as a fade
            nodeA.volume = startA * gain
            nodeB.volume = startB * gain
            nodeC.volume = startC * gain
            Thread.sleep(forTimeInterval: duration / Double(steps))
        }
        nodeA.volume = 0
        nodeB.volume = 0
        nodeC.volume = 0
        killDyingNode()
        nodeA.pause()
        nodeB.pause()
        nodeC.pause()
        savePlaybackSnapshot(force: true)
        if bgTask != .invalid {
            UIApplication.shared.endBackgroundTask(bgTask)
        }
    }

    // MARK: - Session

    private func configureAudioSession() {
        let session = AVAudioSession.sharedInstance()
        do {
            // At launch the category is set so that other apps keep playing. A plain .playback
            // category (the kind that stops other apps) takes effect the moment it is applied to the
            // session the app starts with, which silenced whatever you were listening to as soon as
            // SySlate opened, before any song was played. The exclusive kind is applied in
            // activateSession(), right before a song actually starts.
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            debugLog("[SESSION] launch: category set to mix with other apps, other audio playing=\(session.isOtherAudioPlaying)")
        } catch {
            NSLog("AudioEngine: failed to set audio session category: \(error)")
        }
    }

    // The effect units (EQ, time-stretch, normalizer) keep a little of the sound that was passing
    // through them when iOS stopped the engine (an interruption by another app, a route change).
    // When the engine starts again they let that old sound out together with the new one: a burst
    // of the music from before the stop at the moment of Play, which then goes quiet before the
    // fade-in. They are cleared here, every time the engine is started from a stopped state.
    private func resetEffectStates() {
        guard !engine.isRunning else { return }
        timePitchNode.auAudioUnit.reset()
        eqNode.auAudioUnit.reset()
        normalizerNode.auAudioUnit.reset()
        spatialAV?.auAudioUnit.reset()
    }

    private func startEngineFresh() throws {
        let wasRunning = engine.isRunning
        resetEffectStates()
        try engine.start()
        if !wasRunning {
            // A stopped engine drops the visualizer's tap; put it back at once instead of waiting for JS to notice that
            // no readings are coming (the visualizer started late after every new playlist).
            if vizOn || pipVizOn { DispatchQueue.main.async { [weak self] in if let self = self, self.vizOn || self.pipVizOn { self.installVizTap() } } }
            debugLog(String(format: "[POP] engine started after a stop, effect units cleared (mixerVol=%.2f nodeVol=%.3f muteHeld=%@)", engine.mainMixerNode.outputVolume, activeNode.volume, coldMuteHeld ? "true" : "false"))
        }
    }

    private func activateSession() {
        do {
            let session = AVAudioSession.sharedInstance()
            if session.categoryOptions.contains(.mixWithOthers) {
                try session.setCategory(.playback, mode: .default, options: [])
                debugLog("[SESSION] a song is starting: taking the sound from other apps now")
            }
            // Slow, low-memory phones (iPhone 7 Plus and the like): a longer output buffer gives the audio thread more
            // room when the app is busy drawing, so the sound breaks up less. Costs a little latency, which a music
            // player does not need. Newer phones keep the system's default.
            if AudioEngine.isLowEndDevice {
                try? session.setPreferredIOBufferDuration(0.043)
            }
            try session.setActive(true)
            pipSessionOwned = false   // playback owns the session now, not PiP
        } catch {
            NSLog("AudioEngine: failed to activate session: \(error)")
            // Said in the Debug Log too: a session that would not activate (another app still
            // holding the sound after an interruption) is a way to end up playing while iOS
            // shows paused or shows no player at all. One retry shortly after.
            debugLog("[SESSION] activation failed: \(error.localizedDescription); trying once more shortly")
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.4) { [weak self] in
                guard let self = self, self.state == .playing else { return }
                do {
                    try AVAudioSession.sharedInstance().setActive(true)
                    self.pipSessionOwned = false
                    self.debugLog("[SESSION] second activation worked")
                } catch {
                    self.debugLog("[SESSION] second activation failed too: \(error.localizedDescription)")
                }
            }
        }
    }

    // PiP takes the session from the launch mixable category so the video call window can open. If it
    // fails, is cancelled or closes before playback has taken over, put the launch state back.
    private func restorePipSessionIfOwned() {
        guard pipSessionOwned else { return }
        pipSessionOwned = false
        guard state != .playing else { return }
        let session = AVAudioSession.sharedInstance()
        do {
            try session.setActive(false, options: .notifyOthersOnDeactivation)
        } catch let deactivateError {
            debugLog("[SESSION] PiP close: deactivate failed: \(deactivateError.localizedDescription)")
        }
        do {
            try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
            debugLog("[SESSION] PiP closed: back to mixing with other apps")
        } catch let categoryError {
            debugLog("[SESSION] PiP close: category restore failed: \(categoryError.localizedDescription)")
        }
    }

    private func deactivateSession() {
        do {
            try AVAudioSession.sharedInstance().setActive(false, options: .notifyOthersOnDeactivation)
        } catch {
            NSLog("AudioEngine: failed to deactivate session: \(error)")
        }
    }

    // True from the moment another app/call/device takes the sound until we are
    // given it back or the user presses play. The repair paths below must leave
    // the engine alone during that time (they used to restart it underneath the
    // app that had taken over).
    private var interruptionActive = false

    @objc private func handleInterruption(_ notification: Notification) {
        // iOS may post this on a background thread. The queue, the state and the nodes are
        // only ever touched on the main thread, so hop there first (a call arriving while a
        // skip or an add was changing the queue could otherwise read it half-changed).
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in self?.handleInterruption(notification) }
            return
        }
        guard let info = notification.userInfo,
              let typeValue = info[AVAudioSessionInterruptionTypeKey] as? UInt,
              let type = AVAudioSession.InterruptionType(rawValue: typeValue) else { return }

        if type == .began {
            // Reason 1 = "the app was suspended": iOS reports that its session was taken while
            // the app sat idle in the background. Nothing was playing, nothing was cut off and
            // no matching "ended" follows, so it must not count as a real interruption (it only
            // made the next play wait for the hardware, and held the repair paths off).
            if state != .playing, let reasonValue = info[AVAudioSessionInterruptionReasonKey] as? UInt, reasonValue == 1 {
                debugLog("[INTERRUPT] ignored 'began' (the app was suspended, nothing was playing)")
                return
            }
            // [RAMP-DEBUG] Diagnostic — chasing "the starting glitch also
            // happens after something interrupts playback and you have to
            // start the song again", same bug class as the cold-launch
            // repro (see advance()/reset()'s matching comments): logging
            // currentIndex right at the moment of interruption so a
            // capture spanning an interruption shows whether it's already
            // nil here, or goes nil sometime between this and the next
            // Play tap.
            debugLog("[RAMP-DEBUG] interruption BEGAN — currentIndex=\(currentIndex.map(String.init) ?? "nil"), state=\(state)")
            // Deliberately NOT calling pause() here. Per decision #2,
            // interruptions should fade out using the existing "Ramp on
            // Pause" JS setting, same as a manual pause — and in Milestone
            // 1 that ramp logic still lives in PlaybackService.js. So this
            // just tells JS an interruption started; JS's existing
            // pause-with-ramp function is expected to call this module's
            // pause()/setVolume() itself, same as it does for a manual
            // pause tap.
            interruptionActive = true
            needsNowPlayingReclaim = true
            // The system stops the engine for a call or another app, like it does for a route
            // change, so the song scheduled on the node may be gone when playback resumes. Load
            // it again at its position on the next play (see playInternal) instead of risking
            // "playing" with silence.
            if state == .playing { markScheduledAudioStale() }
            markOutputCold()
            coldWakeExtra = true   // an ENDED notice may never arrive (the user just switches back), so the first play after this waits for the hardware too
            savePlaybackSnapshot(force: true)
            sendEvent(withName: "AudioInterruptionBegan", body: nil)
        } else if type == .ended {
            var shouldResume = false
            if let optionsValue = info[AVAudioSessionInterruptionOptionKey] as? UInt {
                shouldResume = AVAudioSession.InterruptionOptions(rawValue: optionsValue).contains(.shouldResume)
            }
            interruptionActive = false
            needsNowPlayingReclaim = true
            markOutputCold()
            coldWakeExtra = true
            debugLog("[RAMP-DEBUG] interruption ENDED — currentIndex=\(currentIndex.map(String.init) ?? "nil"), state=\(state), shouldResume=\(shouldResume)")
            // Deliberately not auto-resuming even when iOS suggests it's
            // safe to — most players require an explicit tap back to play.
            // Flip this if that's not what's wanted.
            sendEvent(withName: "AudioInterruptionEnded", body: ["shouldResume": shouldResume])
        }
    }

    // After a route change (Bluetooth connecting, a different output) or an
    // engine configuration change, the song that was scheduled on the player
    // node may no longer be there, so a plain play() can report "playing" and
    // advance the position while nothing is heard until the next song is
    // loaded (a skip or the next track). Remember the load this applies to;
    // the next play() then loads the current song again at its position.
    private var staleScheduleToken: UInt64? = nil
    // The output devices (by id) as of the last look. A device that connected while the app was
    // asleep sends no route-change notification until later (or never), so the app only finds out
    // when something else wakes it, such as the car's automatic Play. Comparing against this
    // tells it a new output appeared.
    private var knownOutputUIDs: Set<String>? = nil
    private func newOutputAppearedSinceLastLook() -> Bool {
        let cur = Set(AVAudioSession.sharedInstance().currentRoute.outputs.map { $0.uid })
        defer { knownOutputUIDs = cur }
        guard let known = knownOutputUIDs else { return false }
        return !cur.subtracting(known).isEmpty
    }

    // MARK: - Click guards around route and engine changes
    // A device disconnecting used to cut the sound off in one step (a click on
    // whatever it moved to), and an engine restart after a route change started
    // the output again at full level (a pop). Both are now softened: the sound
    // fades out over about 70 ms before the pause, and the main mixer is held
    // at 0 across a restart and eased back up.
    private var deviceLossFadeToken: UInt64 = 0
    private var softMuteToken: UInt64 = 0

    // The level the node had before a device-loss fade started. Kept so a second
    // route event during the 70 ms fade (common when Bluetooth drops) does not
    // take the already-lowered level as the "original" and leave it there.
    private var deviceLossBaseVol: Float? = nil

    private func fadeOutThenPause(completion: (() -> Void)? = nil) {
        guard state == .playing, !isCrossfading, !scratchActive else {
            deviceLossFadeToken &+= 1   // cancel any steps of an earlier fade still waiting
            pauseInternal()
            if let base = deviceLossBaseVol { activeNode.volume = base; deviceLossBaseVol = nil }
            completion?()
            return
        }
        deviceLossFadeToken &+= 1
        let t = deviceLossFadeToken
        let startVol = deviceLossBaseVol ?? activeNode.volume
        deviceLossBaseVol = startVol
        let steps = 24
        debugLog("[POP] output device gone: fading out over \(steps * 4) ms before pausing (nodeVol=\(startVol))")
        for i in 1...steps {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.004 * Double(i)) { [weak self] in
                guard let self = self, t == self.deviceLossFadeToken else { return }
                let remain = Float(steps - i) / Float(steps)
                self.activeNode.volume = startVol * remain * remain
                if i == steps {
                    self.pauseInternal()
                    // Paused and silent: put the level back as it was before, so
                    // whatever plays next starts from the same level as ever.
                    self.activeNode.volume = startVol
                    self.deviceLossBaseVol = nil
                    completion?()
                }
            }
        }
    }

    // Mutes the main mixer now and eases it back up after `hold` seconds.
    // (A cold-start mute in progress is left alone: it has its own release.)
    private func softMute(holdFor hold: TimeInterval) {
        guard !coldMuteHeld else { return }
        softMuteToken &+= 1
        let t = softMuteToken
        let mixerNow = engine.mainMixerNode.outputVolume
        if engine.isRunning, mixerNow > 0.02 {
            // Down in a few short steps (about 25 ms) rather than one jump, which is a
            // click whenever sound is passing through at that moment.
            let downSteps = 12
            for i in 1...downSteps {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.0025 * Double(i)) { [weak self] in
                    guard let self = self, t == self.softMuteToken, !self.coldMuteHeld else { return }
                    self.engine.mainMixerNode.outputVolume = mixerNow * Float(downSteps - i) / Float(downSteps)
                }
            }
        } else {
            engine.mainMixerNode.outputVolume = 0
        }
        debugLog("[POP] soft mute for \(hold)s (state=\(state), engineRunning=\(engine.isRunning))")
        DispatchQueue.main.asyncAfter(deadline: .now() + hold) { [weak self] in
            guard let self = self, t == self.softMuteToken else { return }
            let steps = 16
            for i in 1...steps {
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.005 * Double(i)) { [weak self] in
                    guard let self = self, t == self.softMuteToken, !self.coldMuteHeld else { return }
                    self.engine.mainMixerNode.outputVolume = Float(i) / Float(steps)
                }
            }
        }
    }
    private func markScheduledAudioStale() { staleScheduleToken = playbackToken }
    @objc private func handleEngineConfigChange(_ notification: Notification) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.debugLog("[POP] engine configuration change: state=\(self.state) engineRunning=\(self.engine.isRunning)")
            self.markScheduledAudioStale()
            self.repairPlaybackAfterEngineStop("engine config change")
            // A stop that lands in the middle of a crossfade is skipped by the repair above (it must not
            // fight the fade). Nothing came back to it afterwards, so connecting to a car or a Bluetooth
            // device right at a song change left the engine stopped, and the song silent, until the app
            // was opened again. Look again once the crossfade is over.
            if self.isCrossfading, !self.engine.isRunning { self.repairAfterCrossfadeIfNeeded() }
            // The stop this notice reports may already have been undone by somebody else's engine
            // restart (a watchdog, a play press) before the notice got here. The restart does not bring
            // back the song that was scheduled, so the engine runs with nothing to play: silence, with
            // the app showing "playing". If the song was loaded before this stop (more than half a second
            // ago) and nothing has repaired it since, load it again at its current position.
            let sinceLoad = self.lastScheduleAt.map { Date().timeIntervalSince($0) } ?? 100
            let sinceRepair = self.lastEngineRepairAt.map { Date().timeIntervalSince($0) } ?? 100
            if self.state == .playing, self.engine.isRunning, !self.isCrossfading, !self.scratchActive,
               !self.interruptionActive, self.currentIndex != nil, sinceLoad > 0.5, sinceRepair > 2 {
                self.debugLog("[REPAIR] engine config change, engine already running again: reloading the song so it is not silent")
                self.lastEngineRepairAt = Date()
                self.staleScheduleToken = nil
                let resumeAt = max(0, self.frozenPositionSeconds ?? self.currentPositionSeconds())
                self.loadAndScheduleCurrentTrack(startAtSeconds: resumeAt, autoPlay: true, announceChange: false)
                self.scheduleSilenceWatchdog()
            }
        }
    }

    // Re-checks a few times, a second apart, until a running crossfade is over, then repairs a stopped engine.
    // repairPlaybackAfterEngineStop does nothing unless the engine is really stopped while playing.
    private func repairAfterCrossfadeIfNeeded(attempt: Int = 0) {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.0) { [weak self] in
            guard let self = self else { return }
            if self.isCrossfading {
                if attempt < 8 { self.repairAfterCrossfadeIfNeeded(attempt: attempt + 1) }
                return
            }
            self.repairPlaybackAfterEngineStop("engine stopped during a crossfade")
        }
    }

    // If iOS stopped the engine while a song was playing (output hardware
    // switch), the scheduled audio is gone and a plain engine restart would
    // play silence. Only acts when the engine is really stopped.
    private func repairPlaybackAfterEngineStop(_ why: String) {
        guard state == .playing, !isCrossfading, !scratchActive, !interruptionActive, !engine.isRunning, currentIndex != nil else { return }
        debugLog("[REPAIR] engine was stopped while playing (\(why)): restarting the song at its current position")
        lastEngineRepairAt = Date()
        staleScheduleToken = nil
        let resumeAt = max(0, frozenPositionSeconds ?? currentPositionSeconds())
        activateSession()
        try? startEngineFresh()
        loadAndScheduleCurrentTrack(startAtSeconds: resumeAt, autoPlay: true, announceChange: false)
        scheduleSilenceWatchdog()
    }

    // Safety net after every play: if the sound path is not actually live a
    // moment later, repair it instead of leaving the song silent. Only the
    // latest play (and only while still playing, no crossfade, no scratch)
    // is checked; a pause, stop or newer play cancels it.
    private var silenceWatchdogToken: UInt64 = 0
    private var lastEngineRepairAt: Date? = nil
    private var lastScheduleAt: Date? = nil
    private func scheduleSilenceWatchdog() {
        silenceWatchdogToken &+= 1
        let t = silenceWatchdogToken
        for delay in [1.0, 9.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self = self, t == self.silenceWatchdogToken,
                      self.state == .playing, !self.isCrossfading, !self.scratchActive, !self.interruptionActive else { return }
                var repaired = false
                if !self.engine.isRunning {
                    if self.currentIndex != nil, self.lastEngineRepairAt.map({ Date().timeIntervalSince($0) > 3 }) ?? true {
                        // Starting the engine alone is not enough: when iOS stops it (a Bluetooth device
                        // connecting, an output change) the song that was scheduled on the player is thrown
                        // away, so a plain restart plays silence. This watchdog used to do exactly that and,
                        // by restarting the engine first, also made the proper repair (which only acts on a
                        // stopped engine) skip itself when the config-change notice arrived a moment later.
                        // So: load the song again at its current position, like the route-change repair does.
                        self.repairPlaybackAfterEngineStop("watchdog, \(delay)s after play")
                        self.debugLog("[WATCHDOG] repaired a silent play (after \(delay)s): engine was stopped, song reloaded")
                        return
                    }
                    self.softMute(holdFor: 0.12)
                    self.activateSession()
                    try? self.startEngineFresh()
                    repaired = true
                }
                if self.engine.isRunning, !self.activeNode.isPlaying {
                    self.activeNode.play()
                    repaired = true
                }
                if delay > 5 {
                    // Output mute that never lifted.
                    if !self.coldMuteHeld, self.engine.mainMixerNode.outputVolume < 0.99 {
                        self.engine.mainMixerNode.outputVolume = 1
                        repaired = true
                    }
                    // A fade-in that never ran (volume left at 0 with no fade
                    // under way and nothing asking for 0 for a long while).
                    let zeroAge = self.lastZeroVolumeAt.map { Date().timeIntervalSince($0) } ?? 100
                    if self.rampTimer == nil, self.volume < 0.02, zeroAge > 8 {
                        self.volume = 1
                        self.activeNode.volume = self.currentGainCorrection
                        repaired = true
                    }
                }
                if repaired { self.debugLog("[WATCHDOG] repaired a silent play (after \(delay)s)") }
            }
        }
    }

    @objc private func handleRouteChange(_ notification: Notification) {
        // Same as handleInterruption: iOS may post this off the main thread.
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in self?.handleRouteChange(notification) }
            return
        }
        guard let info = notification.userInfo,
              let reasonValue = info[AVAudioSessionRouteChangeReasonKey] as? UInt,
              let reason = AVAudioSession.RouteChangeReason(rawValue: reasonValue) else { return }

        // A new output appeared under any route-change reason (a car often reports something other
        // than "new device"): claim Now Playing again so the lock screen and car follow it.
        if newOutputAppearedSinceLastLook(), reason != .newDeviceAvailable {
            scheduleNowPlayingClaimForNewOutput()
        }
        sendEvent(withName: "OutputRouteChanged", body: outputRouteInfo())
        markOutputCold()
        coldWakeExtra = true
        markScheduledAudioStale()
        // A new or lost output (a car, headphones) can make iOS forget which app is Now Playing, which
        // showed as the lock screen player vanishing and Control Center / the car stuck at a few seconds.
        // The next play claims it afresh.
        needsNowPlayingReclaim = true
        savePlaybackSnapshot(force: true)
        debugLog("[POP] route change: reason=\(reasonValue) state=\(state) engineRunning=\(engine.isRunning) mixerVol=\(engine.mainMixerNode.outputVolume) route=\(currentOutputsDescription())")
        if reason == .newDeviceAvailable {
            scheduleNowPlayingClaimForNewOutput()
            // The output hardware is switching while sound is playing: keep the
            // mixer quiet through the switch and the engine reconfiguring.
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.state == .playing else { return }
                self.softMute(holdFor: 0.3)
            }
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.7) { [weak self] in
                self?.repairPlaybackAfterEngineStop("new output device")
            }
        }
        if reason == .oldDeviceUnavailable {
            DispatchQueue.main.async { [weak self] in
                self?.fadeOutThenPause()
            }
            return
        }

        // A device connecting (e.g. Bluetooth) or the route otherwise
        // reconfiguring. AVAudioEngine can come out of one of these still
        // reporting .playing and still advancing position, but no longer
        // actually wired to the active output, which plays back completely
        // silently despite every outward sign of working — pausing and
        // restarting the engine (NOT stopping it — that would drop the
        // player node's scheduled buffer) re-establishes it against the new
        // route. That fix is what's now suspected of CAUSING a different
        // bug: "connecting Bluetooth permanently skips/glitches the
        // current song." Plausible mechanism — if engine.start() throws
        // here (quite possible mid route-reconfiguration on a real
        // device), the engine is left not-running with nothing to retry it
        // (now guarded against in playInternal, see its comment), or the
        // pause/restart itself disrupts the player node's scheduled-buffer
        // timing enough to misfire its completion handler early, which
        // would look exactly like an unwanted skip.
        //
        // Trying his suggestion: skip the reset specifically for
        // .newDeviceAvailable (a device connecting — the Bluetooth case he
        // described) while still doing it for the other two reasons, which
        // are different situations (nothing connecting, just the route or
        // category changing under an already-connected output). If the
        // Bluetooth silent-audio bug this was originally added for comes
        // back, that tells us which of the two bugs is real/worse and we
        // can revert just this one condition.
        if reason == .routeConfigurationChange || reason == .categoryChange {
            DispatchQueue.main.async { [weak self] in
                guard let self = self, self.state == .playing else { return }
                self.softMute(holdFor: 0.3)
                // The engine is only paused once the mute has had time to take effect
                // (pausing straight away cut the output at full level).
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { [weak self] in
                    guard let self = self, self.state == .playing else { return }
                    self.engine.pause()
                    do {
                        try self.startEngineFresh()
                    } catch {
                        NSLog("AudioEngine: failed to restart engine after route change: \(error)")
                    }
                }
            }
        }
    }

    // MARK: - Remote command center / now playing

    private func configureRemoteCommandCenter() {
        let center = MPRemoteCommandCenter.shared()

        center.playCommand.isEnabled = true
        center.pauseCommand.isEnabled = true
        center.togglePlayPauseCommand.isEnabled = true
        center.playCommand.addTarget { [weak self] _ in
            self?.handleRemotePlayPause(wantsPlay: true)
            return .success
        }
        center.pauseCommand.addTarget { [weak self] _ in
            self?.handleRemotePlayPause(wantsPlay: false)
            return .success
        }
        // Headphone/car/lock-screen single-button toggles. Left unregistered
        // iOS translates them into play/pause on its own, but only from the
        // state it last saw, which is what made a quick second press act on
        // stale info. Handled here from the state the app is showing now.
        center.togglePlayPauseCommand.addTarget { [weak self] _ in
            guard let self = self else { return .commandFailed }
            let showingPlaying = self.displayedAsPaused.map { !$0 } ?? (self.state == .playing)
            self.handleRemotePlayPause(wantsPlay: !showingPlaying)
            return .success
        }
        center.stopCommand.addTarget { [weak self] _ in
            self?.sendEvent(withName: "RemoteStop", body: nil)
            return .success
        }
        center.nextTrackCommand.addTarget { [weak self] _ in
            self?.debugLog("[NP] remote NEXT command received")
            self?.sendEvent(withName: "RemoteNext", body: nil)
            return .success
        }
        center.previousTrackCommand.addTarget { [weak self] _ in
            self?.debugLog("[NP] remote PREVIOUS command received")
            self?.sendEvent(withName: "RemotePrevious", body: nil)
            return .success
        }
        // Real bug found here: this handler was never registered at all.
        // MPRemoteCommandCenter's changePlaybackPositionCommand is a
        // SEPARATE opt-in from the play/pause/next/previous ones above —
        // leaving it unregistered doesn't just mean drags are ignored, iOS
        // disables the scrubber interaction entirely on both the lock
        // screen and Control Center widgets (exactly "cannot use the
        // progress bar on either iOS player"). Emitting an event here
        // rather than seeking directly so this reuses PlaybackService.js's
        // existing seek path (same one AllSongsScreen/PlayerScreen already
        // go through), not a second parallel seek implementation.
        center.changePlaybackPositionCommand.isEnabled = true
        center.changePlaybackPositionCommand.addTarget { [weak self] event in
            guard let positionEvent = event as? MPChangePlaybackPositionCommandEvent else { return .commandFailed }
            self?.sendEvent(withName: "RemoteSeek", body: ["position": positionEvent.positionTime])
            return .success
        }
    }

    // Real bug found here: this used to strip "file://" with a plain
    // string replace and hand the rest straight to
    // UIImage(contentsOfFile:), which expects a raw filesystem path — not
    // a URL. Any artwork path containing characters a file:// URI
    // percent-encodes (spaces, #, %, non-ASCII artist/album names from
    // embeddedArt.js's cache filenames) silently failed to load, with no
    // error surfaced anywhere, since UIImage(contentsOfFile:) just returns
    // nil for a path that doesn't exist on disk verbatim. That matches
    // "iOS player doesn't always take the cover for some reason" exactly —
    // it would only fail for filenames that happened to need encoding.
    // Going through URL(string:)?.path decodes it properly; falling back
    // to the old naive strip only if that somehow fails to parse at all.
    private func loadArtworkImage(_ artworkPath: String) -> UIImage? {
        if let url = URL(string: artworkPath), url.isFileURL, let image = UIImage(contentsOfFile: url.path) {
            return image
        }
        if let image = UIImage(contentsOfFile: artworkPath.replacingOccurrences(of: "file://", with: "")) {
            return image
        }
        // Real bug found here — specific to sideloaded (SideStore/LiveContainer)
        // installs. See Settings' own "Known issue" note: on some SideStore
        // installs, the Documents folder JS resolves through expo-file-system
        // (this artwork path's origin — see embeddedArt.js) points at a
        // DIFFERENT container UUID than what THIS native code's own sandbox
        // resolves "Documents" to. The path JS hands over is a perfectly real
        // file that genuinely exists — just not at that exact absolute path
        // from this process's actual, current sandbox perspective. RN's own
        // <Image> component still shows it fine in-app because it goes
        // through that same JS-side resolution, consistently — only this
        // native-side load (used for the lock screen/Control Center) sees
        // the mismatch. That matches "covers work in-app but never show up
        // outside the app" exactly — for every song, not just some, since
        // it's an environment-level path mismatch, not anything song-
        // specific. Last resort: re-anchor anything under a "Documents/"
        // segment to this process's own real Documents directory instead of
        // trusting the absolute path JS provided.
        if let range = artworkPath.range(of: "/Documents/"),
           let realDocs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first {
            let relative = String(artworkPath[range.upperBound...])
            let rebased = realDocs.appendingPathComponent(relative)
            if let image = UIImage(contentsOfFile: rebased.path) {
                return image
            }
        }
        return nil
    }

    // Real regression found here, introduced by THIS round's own earlier
    // fix (the periodic updateNowPlayingInfo() push, throttled to ~once a
    // second): this used to only build a fresh MPMediaItemArtwork on a rare
    // state transition. Now that it runs roughly every second while
    // playing, it was re-reading the artwork file from disk and handing
    // iOS a BRAND NEW MPMediaItemArtwork object every single time, even
    // though the actual artwork hadn't changed. Control Center/lock screen
    // artwork rendering doesn't handle that kind of constant churn well —
    // it doesn't reliably keep up when the artwork instance changes every
    // tick, which reads exactly as "song covers do not work outside the
    // app now" (a regression, not something intermittent — it lines up
    // with when the periodic push was added). Cached below, keyed by the
    // artwork path — only reloads from disk and rebuilds the
    // MPMediaItemArtwork when the path actually changes (a real track
    // change), not on every elapsed-time tick.
    private var cachedArtworkPath: String?
    private var cachedArtwork: MPMediaItemArtwork?
    // The cover last actually handed to the lock screen. A new song starts before its cover is
    // ready (JS pushes the artwork path a moment later, and the cover inside the file is read off
    // the main thread), and the old code cleared the artwork in that gap, so the lock screen went
    // blank for a moment and then popped the cover back in. This keeps the previous picture up
    // until the new one is ready, instead of flickering to nothing.
    private var lastShownArtwork: MPMediaItemArtwork?
    // When the song shown on the lock screen last changed. Used to hold the previous cover for a
    // short moment after a change, covering both a cover file still being read and the JS side
    // pushing the new cover path a moment later.
    private var nowPlayingArtworkKey: String?
    private var nowPlayingArtworkSince = Date.distantPast

    // Play/pause from the lock screen/Control Center are ramp-aware and go
    // through JS (see the RemotePlay/RemotePause comment above) — a real
    // round trip through the bridge, not a same-frame native state change.
    // Without this, the lock screen's own play/pause icon only updates once
    // that whole round trip finishes and setState() runs — checked via
    // screen recording, and it was visibly laggy, holding the old icon for
    // a beat after tapping. This just flips the rate iOS displays
    // immediately on tap; setState()'s own update a moment later confirms
    // (or corrects, if JS ends up not honoring it for some reason) it once
    // the real ramp actually starts.
    // One place for every remote Play/Pause. The fade-out on pause and the
    // fade-in on play both take a couple of seconds, during which the real
    // engine state has not flipped yet, so the periodic Now Playing refresh
    // kept rewriting the OLD state and Control Center bounced back to
    // "playing" (lock screen only looked right because it happened to
    // refresh at a different moment). The wanted state is now held as the
    // displayed state right away, and every refresh during the fade agrees
    // with it until the real state change lands.
    private func handleRemotePlayPause(wantsPlay: Bool) {
        debugLog("[NP] remote \(wantsPlay ? "PLAY" : "PAUSE") command received (engine state=\(state))")
        // A device that connected while the app was asleep: find out now, and prepare the output
        // for the new route (the song then plays against it instead of progressing silently).
        if wantsPlay, state != .playing, newOutputAppearedSinceLastLook() {
            debugLog("[NP] a new output device appeared while the app was asleep")
            markOutputCold()
            coldWakeExtra = true
            markScheduledAudioStale()
        }
        // iOS says paused but the sound is on (it lost track of us after an interruption or
        // another app's audio). Starting a play here restarted the fade-in for nothing and
        // changed nothing on screen, which read as "play does nothing". Instead tell iOS the
        // truth again, the way a pause does, and leave playback alone. Not while a pause fade
        // is under way (the held display state is then "paused") - that Play must still go
        // through to cancel the fade.
        if wantsPlay, state == .playing, displayedAsPaused != true {
            debugLog("[NP] remote PLAY while already playing: iOS showed paused, telling it playing again")
            displayedAsPaused = nil
            displayedAsPausedAt = nil
            reclaimNowPlaying()
            return
        }
        displayedAsPaused = !wantsPlay
        displayedAsPausedAt = Date()
        optimisticallySetPlaybackRate(wantsPlay ? 1.0 : 0.0)
        sendEvent(withName: wantsPlay ? "RemotePlay" : "RemotePause", body: nil)
    }

    // Set when something else may have taken the Now Playing spot from us (an interruption
    // began or ended). The next time playback really starts, Now Playing is claimed afresh.
    // Starts true: the first play after launch claims Now Playing afresh. At launch the restored song
    // is written to iOS as paused before the audio session is active, and a later reset clears it
    // (nil + stopped); the next play then wrote a new entry that iOS sometimes never picked up, so
    // the lock screen, Control Center and the car showed no player at all.
    private var needsNowPlayingReclaim = true
    private var reclaimToken: Int = 0
    private var lastReclaimAt = Date.distantPast

    // Coming back to the app: iOS can lose track of us while we sat in the background (the lock screen, Control
    // Center or the car then show paused, or nothing, while the song plays). Nothing ever told it otherwise,
    // because a reclaim only happened on an interruption or after a long silence. So when the app becomes active
    // while the song really plays (and no pause fade is under way), claim Now Playing again; when it is really
    // paused, send that again instead.
    @objc private func handleAppDidBecomeActive(_ notification: Notification) {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in self?.handleAppDidBecomeActive(notification) }
            return
        }
        let wakeStartedAt = Date()
        if interruptionActive { return }
        if state == .playing, displayedAsPaused != true {
            if Date().timeIntervalSince(lastReclaimAt) < 5 {
                debugLog(String(format: "[WAKE] NP re-send wake took %.1fms (skipped, recent reclaim)", Date().timeIntervalSince(wakeStartedAt) * 1000))
                return
            }
            // Only claim again when what we last told iOS is missing or says "not playing" (or a reclaim is already
            // pending). Clearing and rewriting the entry makes iOS treat it as a new claim, and a car display then
            // refreshes (flashes the track, resets) every time the app comes to the foreground, even though it was
            // already showing the right thing.
            let center = MPNowPlayingInfoCenter.default()
            let info = center.nowPlayingInfo
            let rate = (info?[MPNowPlayingInfoPropertyPlaybackRate] as? Double) ?? 0
            let looksWrong = needsNowPlayingReclaim || info == nil || center.playbackState != .playing || rate <= 0
            if !looksWrong {
                debugLog("[NP] app became active while playing: Now Playing already says playing, leaving it alone")
                debugLog(String(format: "[WAKE] NP re-send wake took %.1fms (already playing)", Date().timeIntervalSince(wakeStartedAt) * 1000))
                return
            }
            debugLog("[NP] app became active while playing: claiming Now Playing again so iOS shows playing")
            reclaimNowPlaying()
            debugLog(String(format: "[WAKE] NP re-send wake took %.1fms (reclaimed)", Date().timeIntervalSince(wakeStartedAt) * 1000))
        } else if state != .playing, displayedAsPaused != false {
            debugLog("[NP] app became active while paused: sending paused to iOS again")
            updateNowPlayingInfo()
            debugLog(String(format: "[WAKE] NP re-send wake took %.1fms (paused)", Date().timeIntervalSince(wakeStartedAt) * 1000))
        }
    }

    // What the sound goes out of right now (speaker, headphones, a car...). `key` is stable for one device (port type +
    // its unique id), `name` is what the device calls itself.
    private func outputRouteInfo() -> [String: Any] {
        guard let o = AVAudioSession.sharedInstance().currentRoute.outputs.first else { return ["key": "none", "name": "No output", "type": "none"] }
        // One Bluetooth device shows up as different ports (A2DP for music, HFP for calls) with different uids.
        // Bluetooth is keyed by its name instead, so it is one device.
        let bt = o.portType == .bluetoothA2DP || o.portType == .bluetoothHFP || o.portType == .bluetoothLE
        let key = bt ? "bluetooth|\(o.portName)" : "\(o.portType.rawValue)|\(o.uid)"
        return ["key": key, "name": o.portName, "type": o.portType.rawValue]
    }

    @objc(getOutputRoute:rejecter:)
    func getOutputRoute(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(outputRouteInfo())
    }

    private func currentOutputsDescription() -> String {
        let outs = AVAudioSession.sharedInstance().currentRoute.outputs
        return outs.isEmpty ? "none" : outs.map { "\($0.portType.rawValue):\($0.portName)" }.joined(separator: ",")
    }

    private func outputIsBluetoothOrCar() -> Bool {
        return AVAudioSession.sharedInstance().currentRoute.outputs.contains {
            $0.portType == .bluetoothA2DP || $0.portType == .bluetoothLE || $0.portType == .bluetoothHFP || $0.portType == .carAudio
        }
    }

    // A new output (the car) connecting while a song is already playing: nothing used to claim Now Playing again until
    // the next play (a skip or the next song), so the car showed nothing for the rest of the song. Claim it again once
    // the route has settled.
    private func scheduleNowPlayingClaimForNewOutput() {
        DispatchQueue.main.asyncAfter(deadline: .now() + 1.5) { [weak self] in
            guard let self = self, self.state == .playing, self.displayedAsPaused != true else { return }
            self.debugLog("[NP] output changed while playing, claiming Now Playing for it")
            self.reclaimNowPlaying()
        }
    }

    // Takes the Now Playing spot back: the session is activated, the entry is cleared and
    // written again (iOS treats that as a new claim, which is what brings the lock screen
    // player and Control Center back), and "playing" is repeated a few times because one
    // write was not trusted to stick (the same reason a pause is repeated).
    private func reclaimNowPlaying() {
        if !Thread.isMainThread {
            DispatchQueue.main.async { [weak self] in self?.reclaimNowPlaying() }
            return
        }
        needsNowPlayingReclaim = false
        reclaimToken += 1
        lastReclaimAt = Date()
        let token = reclaimToken
        activateSession()
        UIApplication.shared.beginReceivingRemoteControlEvents()
        let other = AVAudioSession.sharedInstance().isOtherAudioPlaying
        debugLog("[NP] reclaiming Now Playing (other audio playing=\(other), engine running=\(engine.isRunning), route=\(currentOutputsDescription()))")
        MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
        updateNowPlayingInfo()
        MPNowPlayingInfoCenter.default().playbackState = .playing
        // A car or other Bluetooth output often subscribes to the song info several seconds after the song starts, and
        // misses writes made before that: on those routes the info is sent again later too (it is only a rewrite, no
        // clearing).
        var resendDelays = [0.25, 0.8, 2.0, 4.0]
        if outputIsBluetoothOrCar() { resendDelays += [8.0, 15.0] }
        for delay in resendDelays {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self = self, token == self.reclaimToken else { return }
                guard self.state == .playing, self.displayedAsPaused != true else { return }
                self.updateNowPlayingInfo()
                MPNowPlayingInfoCenter.default().playbackState = .playing
                self.debugLog("[NP] re-sent playing to iOS after \(delay)s")
            }
        }
    }

    private func optimisticallySetPlaybackRate(_ rate: Double) {
        var info = MPNowPlayingInfoCenter.default().nowPlayingInfo ?? [:]
        info[MPNowPlayingInfoPropertyPlaybackRate] = rate
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        MPNowPlayingInfoCenter.default().playbackState = rate > 0 ? .playing : .paused
    }

    // Real bug found here — this is why the lock screen play/pause icon
    // flickers during a pause-ramp instead of just switching once: the
    // progress timer keeps firing (and calling updateNowPlayingInfo below,
    // periodically) for the ENTIRE duration of a ramp-out, because `state`
    // doesn't actually flip to .paused until the real pause() call at the
    // very end of the fade — see setNowPlayingPaused's own comment. Every
    // one of those in-between ticks computed rate from raw `state`
    // (.playing the whole time), silently overwriting whatever
    // setNowPlayingPaused had just set the moment before — so for a 2-4s
    // ramp, the lock screen would flip to "paused" once, then get stomped
    // back to "playing" by the next tick a fraction of a second later,
    // repeatedly, until the ramp actually finished. setNowPlayingPaused now
    // sets this instead of writing directly to MPNowPlayingInfoCenter once
    // and being done — updateNowPlayingInfo (below) checks it on every
    // call, so every tick during the fade keeps agreeing with it instead of
    // only the very first one.
    private var displayedAsPaused: Bool? = nil
    // When displayedAsPaused was last set to true. Real bug found here
    // (matches a screenshot: Control Center showing PAUSED at 0:03 while
    // the app itself was playing at 0:36): displayedAsPaused is only ever
    // cleared by setState(), i.e. by a real state TRANSITION. If a pause
    // fade starts (setNowPlayingPaused(true)) and then never reaches its
    // real pause() — interrupted, superseded by a resume/skip/song tap, a
    // crossfade taking over — state stays .playing the whole time, no
    // transition ever fires, and this override sticks forever: the lock
    // screen/Bluetooth display reports "paused" (rate 0) for a song that's
    // audibly playing. No ramp lasts anywhere near this long, so an
    // override still standing while state is .playing is stale by
    // definition — updateNowPlayingInfo drops it (below).
    private var displayedAsPausedAt: Date? = nil

    // Last real duration per track, so a moment where the current track's
    // duration is briefly unknown can't blank the lock screen progress bar.
    // iOS drops the bar entirely when a Now Playing update has no duration.
    private var lastKnownDurationByKey: [String: Double] = [:]
    private var lastNowPlayingLogKey: String = ""
    private var lastNowPlayingWriteSig: String = ""

    // Lock screen / Control Center / car cover fallback. The cover normally
    // comes from the file JS extracted. If that file can't be read from this
    // side (sideloaded installs can resolve the Documents folder differently),
    // the cover is read straight out of the song file instead, which needs no
    // JS-side path at all. Attempted once per track, off the main thread.
    // Cover path and display artist JS last sent for each song id. Kept apart
    // from the queue entries so they survive the queue being rebuilt (reset
    // and re-add), which used to silently drop the cover and the formatted
    // artist from the lock screen.
    private var artworkOverrideById: [String: String] = [:]
    private var artistOverrideById: [String: String] = [:]
    // Covers read out of song files, by song key. It used to be ONE slot (the last song read),
    // so the next song's cover could not be ready before the song changed: the lock screen /
    // car showed the new title with NO cover for a moment, then flashed the cover in. Now the
    // next song's cover is read ahead of time and waits here.
    private var embeddedArtworkCache: [String: MPMediaItemArtwork] = [:]
    private var embeddedArtworkAttempted = Set<String>()
    // Read and came back empty: this song really has no cover inside its file. Kept apart from
    // embeddedArtworkAttempted, which is set the moment a read STARTS, so "still reading" can be
    // told apart from "nothing there" and the previous cover is only held while one may still arrive.
    private var embeddedArtworkFailed = Set<String>()
    private var artLogged = Set<String>()

    private func readEmbeddedArtwork(from url: URL) -> UIImage? {
        let asset = AVURLAsset(url: url)
        var items = AVMetadataItem.metadataItems(from: asset.commonMetadata, filteredByIdentifier: .commonIdentifierArtwork)
        if items.isEmpty {
            items = asset.metadata.filter { item in
                let id = item.identifier?.rawValue.lowercased() ?? ""
                let key = (item.commonKey?.rawValue ?? "").lowercased()
                return key == "artwork" || id.contains("artwork") || id.contains("covr") || id.contains("apic") || id.contains("picture")
            }
        }
        for item in items {
            if let data = item.dataValue, let image = UIImage(data: data) { return image }
            if let data = item.value as? Data, let image = UIImage(data: data) { return image }
        }
        return nil
    }

    private func loadEmbeddedArtworkIfNeeded(for track: Track, key: String) {
        if embeddedArtworkCache[key] != nil { return }
        if embeddedArtworkAttempted.contains(key) { return }
        embeddedArtworkAttempted.insert(key)
        let url = track.url
        DispatchQueue.global(qos: .utility).async { [weak self] in
            let image = self?.readEmbeddedArtwork(from: url)
            DispatchQueue.main.async {
                guard let self = self else { return }
                if let image = image {
                    if self.embeddedArtworkCache.count >= 8 {
                        // Evicted songs must be readable again later (replay, loop), so forget that they were attempted.
                        for k in self.embeddedArtworkCache.keys { self.embeddedArtworkAttempted.remove(k) }
                        self.embeddedArtworkFailed.removeAll()
                        self.embeddedArtworkCache.removeAll()
                    }
                    self.embeddedArtworkCache[key] = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                    self.embeddedArtworkFailed.remove(key)
                    self.debugLog("[ART] lock screen cover read straight from the song file for \(track.title ?? "?")")
                    self.updateNowPlayingInfo()
                } else {
                    self.embeddedArtworkFailed.insert(key)
                    self.debugLog("[ART] no cover could be read from the song file for \(track.title ?? "?")")
                    // The previous cover was being held while this read ran; now that it is
                    // known there is none, take it down instead of leaving the wrong picture up.
                    self.updateNowPlayingInfo()
                }
            }
        }
    }

    // AVAudioPlayerNode.playerTime(forNodeTime:) raises an ObjC exception
    // ("required condition is false: nodeTime == nil ||
    // nodeTime.sampleTimeValid || nodeTime.hostTimeValid") when the render
    // time it is handed is not valid yet. lastRenderTime can return a
    // non-nil AVAudioTime whose sample/host time is still invalid for a
    // frame right after play() starts, so validate it first and let each
    // caller keep its existing nil handling.
    private func safePlayerTime(_ node: AVAudioPlayerNode) -> AVAudioTime? {
        guard let nt = node.lastRenderTime, nt.isSampleTimeValid || nt.isHostTimeValid else { return nil }
        return node.playerTime(forNodeTime: nt)
    }

    // Where the song shown on the lock screen / Control Center is. During a
    // crossfade the shown song is already the incoming one (title, cover and
    // length switch the moment it starts), so its elapsed time has to come
    // from the incoming player too. It used to read the outgoing player until
    // the crossfade finished, so iOS showed the new song with the old song's
    // position until then.
    private func nowPlayingElapsedSeconds() -> Double {
        if isCrossfading, crossfadeAnnouncedIncoming, let node = crossfadeIncomingNode, crossfadeIncomingSampleRate > 0 {
            if let pt = safePlayerTime(node) {
                return max(0, crossfadeIncomingLeadInSeconds + Double(pt.sampleTime) / (pt.sampleRate > 0 ? pt.sampleRate : crossfadeIncomingSampleRate))
            }
            return crossfadeIncomingLeadInSeconds
        }
        return currentPositionSeconds()
    }

    private func updateNowPlayingInfo() {
        guard let idx = currentIndex, idx >= 0, idx < queue.count else {
            MPNowPlayingInfoCenter.default().nowPlayingInfo = nil
            MPNowPlayingInfoCenter.default().playbackState = .stopped
            cachedArtworkPath = nil
            cachedArtwork = nil
            lastShownArtwork = nil
            return
        }
        var track = queue[idx]
        // During a crossfade currentIndex already points at the incoming song,
        // but the display (lock screen, Bluetooth, car) keeps showing the
        // outgoing song until the halfway point, like the in-app display.
        if isCrossfading, !crossfadeAnnouncedIncoming, let outgoing = activeNodeTrack {
            track = queue.first(where: { $0.id == outgoing.id && $0.qid == outgoing.qid }) ?? outgoing
        }
        // A held display state that never got confirmed by a real state
        // change (fade interrupted, action dropped) must not stick forever.
        if let held = displayedAsPaused, let at = displayedAsPausedAt {
            let age = Date().timeIntervalSince(at)
            let contradictsReality = held ? (state == .playing) : (state != .playing)
            if contradictsReality && age > (held ? 12 : 8) {
                displayedAsPaused = nil
                displayedAsPausedAt = nil
            }
        }
        let isPlayingForDisplay = displayedAsPaused.map { !$0 } ?? (state == .playing)
        // Logged only when something changes, so the Debug Log shows exactly
        // what the lock screen / Control Center were told and when.
        let npKey = "\(isPlayingForDisplay)|\(state)|\(displayedAsPaused.map { String($0) } ?? "nil")"
        if npKey != lastNowPlayingLogKey {
            lastNowPlayingLogKey = npKey
            debugLog("[NP] telling iOS: \(isPlayingForDisplay ? "playing" : "paused") (engine state=\(state), held paused=\(displayedAsPaused.map { String($0) } ?? "nil"))")
        }
        var info: [String: Any] = [
            MPMediaItemPropertyTitle: track.title ?? "",
            MPMediaItemPropertyArtist: artistOverrideById[track.id] ?? track.artist ?? "",
            MPMediaItemPropertyAlbumTitle: track.album ?? "",
            MPNowPlayingInfoPropertyElapsedPlaybackTime: nowPlayingElapsedSeconds(),
            MPNowPlayingInfoPropertyPlaybackRate: isPlayingForDisplay ? Double(playbackRate) : 0.0,
        ]
        let durKey = "\(track.id)|\(track.qid ?? "")"
        if nowPlayingArtworkKey != durKey {
            nowPlayingArtworkKey = durKey
            nowPlayingArtworkSince = Date()
            // With no cover ready, the previous picture is held for a short grace window. The
            // "file had no cover" callback usually lands inside that window, so nothing would
            // re-evaluate after it ends unless something else happened to push an update.
            // One delayed re-check makes the placeholder come down at the end of the window.
            DispatchQueue.main.asyncAfter(deadline: .now() + 3.1) { [weak self] in
                guard let self = self, self.nowPlayingArtworkKey == durKey else { return }
                self.updateNowPlayingInfo()
            }
        }
        if let duration = track.duration, duration > 0 {
            lastKnownDurationByKey[durKey] = duration
        }
        if let duration = lastKnownDurationByKey[durKey] {
            info[MPMediaItemPropertyPlaybackDuration] = duration
        }
        info[MPNowPlayingInfoPropertyDefaultPlaybackRate] = 1.0
        info[MPNowPlayingInfoPropertyMediaType] = MPNowPlayingInfoMediaType.audio.rawValue
        info[MPNowPlayingInfoPropertyIsLiveStream] = false
        if let artworkPath = track.artwork ?? artworkOverrideById[track.id] {
            if artworkPath != cachedArtworkPath {
                // Real bug found here: on failure this still set
                // cachedArtworkPath = artworkPath below, permanently —
                // the very next check above would see the path as
                // "already cached" and never try loading it again, even
                // though cachedArtwork was nil. If JS calls
                // updateMetadataForTrack with the artwork path slightly
                // before the actual file exists on disk (embedded-art
                // extraction is async), that first failed load became
                // the FINAL answer for that track — lock screen/Control
                // Center artwork for it, forever. Only advance
                // cachedArtworkPath on a successful load now, so a
                // failure just leaves it retrying (still throttled to
                // ~once/sec by the caller) instead of giving up for good.
                if let image = loadArtworkImage(artworkPath) {
                    cachedArtwork = MPMediaItemArtwork(boundsSize: image.size) { _ in image }
                    cachedArtworkPath = artworkPath
                } else {
                    cachedArtwork = nil
                    if !artLogged.contains(artworkPath) {
                        artLogged.insert(artworkPath)
                        debugLog("[ART] could not load cover file for lock screen: \(artworkPath) exists=\(FileManager.default.fileExists(atPath: URL(string: artworkPath)?.path ?? artworkPath))")
                    }
                }
            }
        } else {
            cachedArtworkPath = nil
            cachedArtwork = nil
            if !artLogged.contains("none|" + durKey) {
                artLogged.insert("none|" + durKey)
                debugLog("[ART] native has no cover path yet for \(track.title ?? "?")")
            }
        }
        var artworkForDisplay: MPMediaItemArtwork? = cachedArtwork
        if artworkForDisplay == nil, let embedded = embeddedArtworkCache[durKey] {
            // No usable file from JS: fall back to the cover inside the song.
            artworkForDisplay = embedded
        }
        if artworkForDisplay == nil {
            // Try the cover inside the file too (once; the helper ignores repeat calls).
            loadEmbeddedArtworkIfNeeded(for: track, key: durKey)
            // Keep the picture already on the lock screen while a new one may still arrive:
            // just after a song change (JS pushes the path a moment later), or while the
            // cover inside the file is still being read. Once that window is over and no
            // cover turned up, let it clear instead of holding a stale cover forever.
            let justChanged = Date().timeIntervalSince(nowPlayingArtworkSince) < 3
            let readStillRunning = embeddedArtworkAttempted.contains(durKey) && !embeddedArtworkFailed.contains(durKey)
            if justChanged || readStillRunning { artworkForDisplay = lastShownArtwork }
        }
        if let artwork = artworkForDisplay {
            lastShownArtwork = artwork
            info[MPMediaItemPropertyArtwork] = artwork
        }
        // Logged only when the song, its cover or the play state changes, so
        // a log taken during a car/Bluetooth blank shows exactly what was
        // sent to the system and when.
        let npSig = "\(track.id)|\(info[MPMediaItemPropertyArtwork] != nil)|\(isPlayingForDisplay)|\(isCrossfading)"
        if npSig != lastNowPlayingWriteSig {
            lastNowPlayingWriteSig = npSig
            debugLog("[NP-WRITE] title=\(track.title ?? "?") cover=\(info[MPMediaItemPropertyArtwork] != nil) playing=\(isPlayingForDisplay) crossfading=\(isCrossfading)")
        }
        MPNowPlayingInfoCenter.default().nowPlayingInfo = info
        // Read the NEXT song's cover ahead of time (once per song, off the main thread), so
        // it is ready the moment the song changes or a crossfade reaches its halfway point.
        if idx + 1 < queue.count {
            let nextTrack = queue[idx + 1]
            if nextTrack.artwork == nil && artworkOverrideById[nextTrack.id] == nil {
                loadEmbeddedArtworkIfNeeded(for: nextTrack, key: "\(nextTrack.id)|\(nextTrack.qid ?? "")")
            }
        }
        // Control Center reads this explicit state, not just the rate above.
        // Without it, Control Center could show or snap back to "playing"
        // while the lock screen (which follows the rate) stayed paused.
        MPNowPlayingInfoCenter.default().playbackState = isPlayingForDisplay ? .playing : .paused
    }

    // MARK: - Playback engine internals

    private func setState(_ newState: PlaybackStateValue) {
        state = newState
        // Any real, definitive state transition supersedes whatever
        // setNowPlayingPaused's display-only override was holding — clear
        // it so updateNowPlayingInfo goes back to trusting `state` directly
        // instead of possibly holding on to a stale ramp-in-progress guess.
        displayedAsPaused = nil
        displayedAsPausedAt = nil
        sendEvent(withName: "PlaybackState", body: ["state": newState.rawValue])
        updateNowPlayingInfo()
        if newState == .playing && needsNowPlayingReclaim { reclaimNowPlaying() }
    }

    // MARK: - File analysis (silence trim + between-track loudness)
    //
    // One-time-per-file scan, not a full decode: silence trim only samples
    // bounded chunks in from each end (capped at 20s of scanning either
    // way), and the loudness estimate only samples a handful of chunks
    // spread across the file. Both were explicitly asked to stay cheap —
    // this is deliberately a rough estimate, not accurate LUFS/ReplayGain-
    // style analysis, which would mean decoding the whole file. Result is
    // cached per file path (invalidated if the file's size changes) in
    // UserDefaults, so a given file is only ever scanned once, not on every
    // play — same spirit as the existing tag/art caches, just native-side
    // since this needs actual PCM samples.
    private struct FileAnalysis: Codable {
        let fileSize: Int64
        let leadInSeconds: Double
        let trailingCutSeconds: Double
        let gainCorrection: Float
        let hasTrim: Bool
        let hasNorm: Bool
        // Match Volume: how the song's loudness is spread over 24 bands (20 Hz to 20 kHz, equal ratio steps), the typical
        // reading of the song. The gain is worked out from this at play time, so it can take the current EQ and the
        // hearing curve into account. nil in entries saved before this existed (they are measured again when needed).
        let bands: [Float]?
        // True when the song's own ending is already a fade (the last 1.5 s of audible audio is much
        // quieter than the song's typical level). Optional so entries saved before this existed still
        // decode; nil is treated as false.
        let tailIsNaturalFade: Bool?
        // What is actually played. The cut points are pulled back by the edge ramp so that the ramp sits inside the quiet
        // stretch just before the first sound and just after the last sound: the music itself stays at full level and the
        // audio no longer starts or stops with a hard cut.
        var playLeadIn: Double { leadInSeconds > 0.001 ? max(0, leadInSeconds - AudioEngine.trimEdgeRampSeconds) : 0 }
        var playTrailingCut: Double { trailingCutSeconds > 0.001 ? max(0, trailingCutSeconds - AudioEngine.trimEdgeRampSeconds) : 0 }
        var headRampSeconds: Double { leadInSeconds > 0.001 ? leadInSeconds - playLeadIn : 0 }
        var tailRampSeconds: Double { trailingCutSeconds > 0.001 ? trailingCutSeconds - playTrailingCut : 0 }
    }
    static let trimEdgeRampSeconds: Double = 0.1
    private static let analysisLock = NSLock()
    private static var analysisCache: [String: FileAnalysis] = {
        // V6 — bumped so every device abandons whatever it cached under the
        // old key instead of trusting stale results computed before the
        // stricter natural-tail test (the last 0.25 s must now also be at
        // most half the level of the -1.5 s...-0.75 s window).
        // Same file, same size, but a different tailIsNaturalFade —
        // file size alone as a cache key can't tell the two apart, so the
        // only safe option is to stop reading the old entries at all.
        guard let data = UserDefaults.standard.data(forKey: "SySlateFileAnalysisCacheV6"),
              let decoded = try? JSONDecoder().decode([String: FileAnalysis].self, from: data) else { return [:] }
        return decoded
    }()
    private func saveAnalysisCache() {
        // Don't let the disk write add to a track's actual load time — the
        // caller (analyzeFile, on the load path) only needs the freshly
        // computed result back, not confirmation this persisted. Encoding
        // and writing the whole growing dictionary happens off to the side.
        AudioEngine.analysisLock.lock()
        let snapshot = AudioEngine.analysisCache
        AudioEngine.analysisLock.unlock()
        DispatchQueue.global(qos: .utility).async {
            guard let data = try? JSONEncoder().encode(snapshot) else { return }
            UserDefaults.standard.set(data, forKey: "SySlateFileAnalysisCacheV6")
        }
    }
    // MARK: - Match Volume: hearing-weighted loudness
    //
    // The loudness of a song is not the plain RMS of its samples. Each reading is split into 24 bands (20 Hz to 20 kHz,
    // equal frequency ratio steps) and every band counts by how audible that range is (hearingWeights below): very
    // low and very high ranges barely count (20 kHz almost not at all), the middle and the presence range (about
    // 3 kHz) count fully. The result is a single blanket gain for the song (the EQ and the pre-amp are not part of it).
    private static let loudBandCount = 24
    private static let loudChunkFrames = 16384
    private static let loudBandCenters: [Double] = (0..<24).map { 20.0 * pow(1000.0, (Double($0) + 0.5) / 24.0) }
    // Power weight per band. A smooth curve, no steps: 2nd-order rise below about 60 Hz, a steep smooth fall above about
    // 8 kHz (about -7 dB at 10 kHz, -18 dB at 16 kHz, -24 dB at 20 kHz), and a gentle lift around 3 kHz where hearing
    // is most sensitive. Scaled so that equal energy in every band (pink-noise like music) reads as its plain RMS: the
    // overall level of the matching stays where it was.
    private static let hearingWeights: [Float] = {
        func raw(_ f: Double) -> Double {
            let hp = pow(f / 60.0, 2) / (1.0 + pow(f / 60.0, 2))
            let lp = 1.0 / (1.0 + pow(f / 8000.0, 6))
            let l = log2(f / 3000.0)
            let presence = 1.0 + exp(-(l * l) / 2.0)
            return hp * lp * presence
        }
        let r = AudioEngine.loudBandCenters.map(raw)
        let mean = r.reduce(0, +) / Double(r.count)
        return r.map { Float($0 / mean) }
    }()
    private static let loudFFTSetup: FFTSetup = vDSP_create_fftsetup(14, FFTRadix(kFFTRadix2))!
    private static let loudWindow: [Float] = {
        var w = [Float](repeating: 0, count: AudioEngine.loudChunkFrames)
        vDSP_hann_window(&w, vDSP_Length(AudioEngine.loudChunkFrames), Int32(vDSP_HANN_NORM))
        return w
    }()

    // Mean-square level of one reading, spread over the 24 bands (the bands add up to the reading's plain mean square).
    private func loudnessBandPowers(_ buffer: AVAudioPCMBuffer, sampleRate: Double) -> [Float]? {
        let n = AudioEngine.loudChunkFrames
        guard Int(buffer.frameLength) >= n, let data = buffer.floatChannelData else { return nil }
        let channels = Int(buffer.format.channelCount)
        guard channels > 0 else { return nil }
        var mags = [Float](repeating: 0, count: n / 2)
        var sumSquares: Float = 0
        for ch in 0..<channels {
            let ptr = data[ch]
            var sq: Float = 0
            vDSP_svesq(ptr, 1, &sq, vDSP_Length(n))
            sumSquares += sq
            var windowed = [Float](repeating: 0, count: n)
            vDSP_vmul(ptr, 1, AudioEngine.loudWindow, 1, &windowed, 1, vDSP_Length(n))
            var real = [Float](repeating: 0, count: n / 2)
            var imag = [Float](repeating: 0, count: n / 2)
            var chMags = [Float](repeating: 0, count: n / 2)
            real.withUnsafeMutableBufferPointer { rp in
                imag.withUnsafeMutableBufferPointer { ip in
                    var split = DSPSplitComplex(realp: rp.baseAddress!, imagp: ip.baseAddress!)
                    windowed.withUnsafeBufferPointer { wp in
                        wp.baseAddress!.withMemoryRebound(to: DSPComplex.self, capacity: n / 2) { cp in
                            vDSP_ctoz(cp, 2, &split, 1, vDSP_Length(n / 2))
                        }
                    }
                    vDSP_fft_zrip(AudioEngine.loudFFTSetup, &split, 1, 14, FFTDirection(FFT_FORWARD))
                    vDSP_zvmags(&split, 1, &chMags, 1, vDSP_Length(n / 2))
                }
            }
            for k in 0..<(n / 2) { mags[k] += chMags[k] }
        }
        mags[0] = 0   // slot 0 holds DC and Nyquist packed together
        let meanSquare = sumSquares / Float(n * channels)
        var bandSum = [Float](repeating: 0, count: AudioEngine.loudBandCount)
        let binHz = sampleRate / Double(n)
        let logRange = log(1000.0)
        var total: Float = 0
        for k in 1..<(n / 2) {
            let f = Double(k) * binHz
            let idx = f <= 20 ? 0 : min(AudioEngine.loudBandCount - 1, Int(log(f / 20.0) / logRange * Double(AudioEngine.loudBandCount)))
            bandSum[idx] += mags[k]
            total += mags[k]
        }
        guard total > 0 else { return nil }
        let scale = meanSquare / total
        return bandSum.map { $0 * scale }
    }

    private func weightedLevel(_ bands: [Float], response: [Float]? = nil) -> Float {
        var sum: Float = 0
        for k in 0..<min(bands.count, AudioEngine.loudBandCount) {
            sum += bands[k] * AudioEngine.hearingWeights[k] * (response?[k] ?? 1)
        }
        return sum
    }

    // Power response of one EQ band's filter (the standard biquad formulas for peak and shelf filters) at angular
    // frequency w, for a given sample rate.
    private static func biquadPower(type: AVAudioUnitEQFilterType, f0: Double, gainDb: Double, bandwidthOctaves: Double, sampleRate sr: Double, w: Double) -> Double {
        let w0 = 2.0 * Double.pi * min(f0, sr * 0.49) / sr
        let A = pow(10.0, gainDb / 40.0)
        let sinw = sin(w0), cosw = cos(w0)
        var b0 = 1.0, b1 = 0.0, b2 = 0.0, a0 = 1.0, a1 = 0.0, a2 = 0.0
        switch type {
        case .lowShelf:
            let alpha = sinw / 2.0 * 2.0.squareRoot()
            let sq = 2.0 * A.squareRoot() * alpha
            b0 = A * ((A + 1) - (A - 1) * cosw + sq); b1 = 2 * A * ((A - 1) - (A + 1) * cosw); b2 = A * ((A + 1) - (A - 1) * cosw - sq)
            a0 = (A + 1) + (A - 1) * cosw + sq; a1 = -2 * ((A - 1) + (A + 1) * cosw); a2 = (A + 1) + (A - 1) * cosw - sq
        case .highShelf:
            let alpha = sinw / 2.0 * 2.0.squareRoot()
            let sq = 2.0 * A.squareRoot() * alpha
            b0 = A * ((A + 1) + (A - 1) * cosw + sq); b1 = -2 * A * ((A - 1) + (A + 1) * cosw); b2 = A * ((A + 1) + (A - 1) * cosw - sq)
            a0 = (A + 1) - (A - 1) * cosw + sq; a1 = 2 * ((A - 1) - (A + 1) * cosw); a2 = (A + 1) - (A - 1) * cosw - sq
        case .parametric:
            let alpha = sinw * sinh(log(2.0) / 2.0 * max(0.05, bandwidthOctaves) * w0 / max(sinw, 1e-6))
            b0 = 1 + alpha * A; b1 = -2 * cosw; b2 = 1 - alpha * A
            a0 = 1 + alpha / A; a1 = -2 * cosw; a2 = 1 - alpha / A
        default:
            return 1
        }
        let c1 = cos(w), c2 = cos(2 * w)
        let num = b0 * b0 + b1 * b1 + b2 * b2 + 2 * (b0 * b1 + b1 * b2) * c1 + 2 * b0 * b2 * c2
        let den = a0 * a0 + a1 * a1 + a2 * a2 + 2 * (a0 * a1 + a1 * a2) * c1 + 2 * a0 * a2 * c2
        return den > 1e-12 ? max(num / den, 1e-6) : 1
    }

    // Volume Leveling is one blanket gain per song, like the pre-amp: it is worked out from the song alone (its 24
    // hearing-weighted bands) and never from the EQ or the pre-amp. So the EQ and the pre-amp keep their full audible
    // effect, and the leveling only evens out how loud songs are against each other. Every band counts as 1 here;
    // the hearing weights are applied in weightedLevel.
    private func eqResponsePower() -> [Float] {
        return [Float](repeating: 1, count: AudioEngine.loudBandCount)
    }

    private func gainFromBands(_ bands: [Float]) -> Float {
        let level = weightedLevel(bands, response: eqResponsePower())
        return min(max(targetSampleRms / max(level.squareRoot(), 0.0005), 0.12), 2.5)
    }

    // Gain for a song under the current EQ; `bands` is returned when the gain came from them (so it can follow a later
    // EQ change). Entries from before the bands existed fall back to their saved flat gain.
    private func matchedGain(for analysis: FileAnalysis?) -> (gain: Float, bands: [Float]?) {
        guard let a = analysis else { return (1.0, nil) }
        guard let b = a.bands, b.count == AudioEngine.loudBandCount else { return (a.gainCorrection, nil) }
        return (gainFromBands(b), b)
    }

    // The bands of the song that is playing, kept so a change of EQ can change its gain too (nil: tag gain or no match).
    private var currentLoudnessBands: [Float]? = nil
    private var crossfadeIncomingLoudnessBands: [Float]? = nil
    private var loudnessRefreshWork: DispatchWorkItem? = nil
    private var loudGlideGen = 0

    // The EQ changed (preset, band, pre-amp): once it has settled, the playing song's gain follows it, with a short glide.
    private func scheduleLoudnessRefresh() {
        guard betweenTrackNormEnabled else { return }
        loudnessRefreshWork?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.refreshLoudnessForEQ() }
        loudnessRefreshWork = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.15, execute: work)
    }

    // Same as refreshLoudnessForEQ, but at once and with a very short glide (about 30 ms, enough to avoid a click),
    // for an EQ switch where the bands and the gain have to change together.
    private func applyLoudnessForEQNow() {
        loudnessRefreshWork?.cancel()
        loudGlideGen += 1
        guard betweenTrackNormEnabled, let bands = currentLoudnessBands else { return }
        let target = gainFromBands(bands)
        let old = currentGainCorrection
        if abs(target - old) < 0.005 { return }
        currentGainCorrection = target
        debugLog(String(format: "[LOUD] EQ switched: song gain %.3f -> %.3f", old, target))
        guard state == .playing, !isCrossfading, rampTimer == nil, !scratchActive else { return }
        let gen = loudGlideGen
        let steps = 3
        for i in 1...steps {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.01 * Double(i)) { [weak self] in
                guard let self = self, gen == self.loudGlideGen, self.state == .playing, !self.isCrossfading, self.rampTimer == nil, !self.scratchActive else { return }
                let g = old + (target - old) * Float(i) / Float(steps)
                self.activeNode.volume = self.volume * g
            }
        }
    }

    private func refreshLoudnessForEQ() {
        guard betweenTrackNormEnabled, let bands = currentLoudnessBands else { return }
        let target = gainFromBands(bands)
        let old = currentGainCorrection
        if abs(target - old) < 0.005 { return }
        currentGainCorrection = target
        debugLog(String(format: "[LOUD] EQ changed: song gain %.3f -> %.3f", old, target))
        guard state == .playing, !isCrossfading, rampTimer == nil, !scratchActive else { return }
        loudGlideGen += 1
        let gen = loudGlideGen
        let steps = 10
        for i in 1...steps {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.02 * Double(i)) { [weak self] in
                guard let self = self, gen == self.loudGlideGen, self.state == .playing, !self.isCrossfading, self.rampTimer == nil, !self.scratchActive else { return }
                let g = old + (target - old) * Float(i) / Float(steps)
                self.activeNode.volume = self.volume * g
            }
        }
    }

    // Rough reference level the gain-correction estimate below aims for —
    // not a real loudness standard (LUFS etc.), just an internally
    // consistent target across files given how it's measured.
    private let targetSampleRms: Float = 0.09

    // Volume Match from the song's own tag: linear gain, kept in a safe range.
    private func tagGain(for track: Track) -> Float? {
        guard let db = track.replayGainDb, db.isFinite else { return nil }
        return Float(min(2.5, max(0.12, pow(10.0, db / 20.0))))
    }

    // Body of a PlaybackTrackChanged event. Besides the queue index it says exactly where the new song starts (position,
    // length, id, slot), so the progress bars start at the real spot at once instead of guessing it or asking back.
    private func trackChangedBody(index: Int, track: Track?, position: Double, duration: Double) -> [String: Any] {
        var body: [String: Any] = ["nextTrack": index]
        if let t = track, duration > 0, position.isFinite {
            body["position"] = max(0, position)
            body["duration"] = duration
            body["tagDur"] = t.duration ?? 0
            body["id"] = t.id
            body["qid"] = t.qid ?? ""
        }
        return body
    }

    // Schedules frames [startFrame, startFrame + frameCount) of `file` on `node`. When silence trimming cut something off the
    // start or the end, `headFrames` / `tailFrames` say how much of the first / last part is eased in / out with a smooth
    // (raised cosine) curve, applied sample by sample to a small buffer, so the audio never starts or stops with a hard cut.
    // The head buffer, the untouched middle (still read straight from the file) and the tail buffer are queued back to back,
    // so the node's clock and the position maths are unchanged. `completion` fires after the last piece, as before.
    private func scheduleTrimmedSegment(on node: AVAudioPlayerNode, file: AVAudioFile, startFrame: AVAudioFramePosition, frameCount: AVAudioFrameCount, headFrames: AVAudioFrameCount, tailFrames: AVAudioFrameCount, completion: @escaping () -> Void) {
        // Completion only counts once the audio has actually played through
        // the device (not when it was merely consumed into the render
        // queue), so a natural song end is never handled early.
        func plain() {
            node.scheduleSegment(file, startingFrame: startFrame, frameCount: frameCount, at: nil, completionCallbackType: .dataPlayedBack) { _ in completion() }
        }
        let format = file.processingFormat
        guard (headFrames > 0 || tailFrames > 0), frameCount > headFrames + tailFrames + 16, !format.isInterleaved,
              let reader = try? AVAudioFile(forReading: file.url), reader.processingFormat == format else { plain(); return }

        func eased(from frame: AVAudioFramePosition, count: AVAudioFrameCount, fadeIn: Bool) -> AVAudioPCMBuffer? {
            guard count > 0, let buf = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: count) else { return nil }
            reader.framePosition = frame
            do { try reader.read(into: buf, frameCount: count) } catch { return nil }
            guard buf.frameLength == count, let data = buf.floatChannelData else { return nil }
            let n = Int(count)
            for ch in 0..<Int(format.channelCount) {
                let p = data[ch]
                for i in 0..<n {
                    let x = Float(i + 1) / Float(n + 1)
                    let g = 0.5 - 0.5 * cosf(Float.pi * x)
                    p[i] *= fadeIn ? g : (1 - g)
                }
            }
            return buf
        }

        var head = headFrames, tail = tailFrames
        debugLog(String(format: "[TRIM] edge ramps: in %.3fs, out %.3fs", Double(headFrames) / format.sampleRate, Double(tailFrames) / format.sampleRate))
        let headBuf = head > 0 ? eased(from: startFrame, count: head, fadeIn: true) : nil
        if headBuf == nil { head = 0 }
        let tailBuf = tail > 0 ? eased(from: startFrame + AVAudioFramePosition(frameCount - tail), count: tail, fadeIn: false) : nil
        if tailBuf == nil { tail = 0 }
        if head == 0 && tail == 0 { plain(); return }

        if let hb = headBuf { node.scheduleBuffer(hb, at: nil, options: [], completionHandler: nil) }
        let midStart = startFrame + AVAudioFramePosition(head)
        let midCount = frameCount - head - tail
        if let tb = tailBuf {
            node.scheduleSegment(file, startingFrame: midStart, frameCount: midCount, at: nil, completionHandler: nil)
            node.scheduleBuffer(tb, at: nil, options: [], completionCallbackType: .dataPlayedBack) { _ in completion() }
        } else {
            node.scheduleSegment(file, startingFrame: midStart, frameCount: midCount, at: nil, completionCallbackType: .dataPlayedBack) { _ in completion() }
        }
    }

    private func analyzeFile(_ file: AVAudioFile, path: String) -> FileAnalysis {
        let sizeKey = (try? FileManager.default.attributesOfItem(atPath: path)[.size] as? Int64 ?? 0) ?? 0
        AudioEngine.analysisLock.lock()
        let cachedEntry = AudioEngine.analysisCache[path]
        AudioEngine.analysisLock.unlock()
        let cached = (cachedEntry?.fileSize == sizeKey) ? cachedEntry : nil
        let wantTrim = silenceTrimEnabled
        let wantNorm = betweenTrackNormEnabled
        if let c = cached, (!wantTrim || c.hasTrim), (!wantNorm || (c.hasNorm && c.bands != nil)) {
            return c
        }
        let format = file.processingFormat
        let sampleRate = format.sampleRate
        let totalFrames = file.length
        let chunkFrames: AVAudioFrameCount = 4096
        let silenceThreshold: Float = 0.006 // roughly -44 dBFS
        // The trailing scan is deliberately more sensitive and finer than the leading one: a quiet
        // reverb tail or a slow decay should count as sound, not be cut as silence.
        let trailingSilenceThreshold: Float = 0.002 // roughly -54 dBFS
        let trailingChunkFrames: AVAudioFrameCount = 2048
        let channels = Int(format.channelCount)

        func rms(atFrame frame: AVAudioFramePosition, chunkFrames: AVAudioFrameCount = 4096) -> Float? {
            guard frame >= 0, frame < totalFrames, channels > 0,
                  let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: chunkFrames) else { return nil }
            file.framePosition = frame
            guard (try? file.read(into: buffer, frameCount: chunkFrames)) != nil,
                  buffer.frameLength > 0, let data = buffer.floatChannelData else { return nil }
            var sumSquares: Float = 0
            var count = 0
            for ch in 0..<channels {
                let ptr = data[ch]
                for i in 0..<Int(buffer.frameLength) {
                    let s = ptr[i]
                    sumSquares += s * s
                    count += 1
                }
            }
            guard count > 0 else { return nil }
            return sqrtf(sumSquares / Float(count))
        }

        func rmsRange(_ startFrame: AVAudioFramePosition, _ endFrame: AVAudioFramePosition) -> Float? {
            guard endFrame > startFrame, channels > 0 else { return nil }
            let window: AVAudioFrameCount = 2048
            var p = startFrame
            var sumSquares = 0.0
            var totalCount = 0
            while p < endFrame {
                let want = AVAudioFrameCount(min(AVAudioFramePosition(window), endFrame - p))
                guard want > 0, let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: want) else { break }
                file.framePosition = p
                guard (try? file.read(into: buffer, frameCount: want)) != nil,
                      buffer.frameLength > 0, let data = buffer.floatChannelData else { break }
                for ch in 0..<channels {
                    let ptr = data[ch]
                    for i in 0..<Int(buffer.frameLength) {
                        let s = ptr[i]
                        sumSquares += Double(s * s)
                    }
                }
                totalCount += Int(buffer.frameLength) * channels
                p += AVAudioFramePosition(buffer.frameLength)
            }
            guard totalCount > 0 else { return nil }
            return Float(sqrt(sumSquares / Double(totalCount)))
        }

        var leadInFrames: AVAudioFramePosition = 0
        var trailingCutFrames: AVAudioFramePosition = 0
        if silenceTrimEnabled, totalFrames > 0 {
            let scanCap = AVAudioFramePosition(sampleRate * 20) // don't scan more than 20s in from either end
            var pos: AVAudioFramePosition = 0
            leadInFrames = min(totalFrames, scanCap)
            while pos < min(totalFrames, scanCap) {
                guard let r = rms(atFrame: pos) else { break }
                if r > silenceThreshold { leadInFrames = pos; break }
                pos += AVAudioFramePosition(chunkFrames)
            }
            let trailCap = max(0, totalFrames - scanCap)
            pos = totalFrames
            trailingCutFrames = totalFrames - trailCap
            while pos > trailCap {
                let chunkStart = max(0, pos - AVAudioFramePosition(trailingChunkFrames))
                guard let r = rms(atFrame: chunkStart, chunkFrames: trailingChunkFrames) else { break }
                if r > trailingSilenceThreshold { trailingCutFrames = totalFrames - pos; break }
                pos = chunkStart
            }
            // Keep a small safety pad beyond the last sound found. Quiet reverb tails and decays
            // must survive, so do not cut exactly at the last frame above the threshold.
            let trailingPadFrames = AVAudioFramePosition(sampleRate * 0.4)
            trailingCutFrames = max(0, trailingCutFrames - trailingPadFrames)
            // Real bug found here (direct feedback: progress bar "just
            // didn't work at all... may have worked on some songs" — plus
            // "songs sometimes cut off early... make sure it works
            // perfectly with trim silence"): for any file shorter than the
            // 20s scan cap, trailCap collapses to 0, which means the
            // starting default above — before either loop finds real
            // sound — is trailingCutFrames = totalFrames, i.e. the file's
            // ENTIRE length. A short track that's quiet enough for even a
            // few chunks to read as "silent" near the tail (not silent
            // enough to be wrong to trim SOME of, just enough for the scan
            // to occasionally never hit the exact chunk containing where
            // sound picks back up before running out of frames to check)
            // could keep that full-length default instead of ever
            // overwriting it — reported duration then computes to file
            // length minus its own full length: ~0 or, with leadIn
            // overlapping the same range too, genuinely negative.
            // currentDurationSeconds()/currentPositionSeconds() both feed
            // straight from this, so a duration of ~0 makes `duration > 0`
            // false forever for that track (progress bar never starts
            // moving — matches "may have worked on some songs" exactly,
            // since it only bites short/quiet tracks), and separately,
            // trimming virtually the whole file plays as "cuts off early"
            // in the most literal sense possible. Clamped here so lead-in
            // and trailing cut combined can never eat more than the file
            // has, always leaving at least a floor of real playable audio
            // regardless of what the scan concluded.
            let minPlayableFrames = AVAudioFramePosition(sampleRate * 1) // always leave at least 1s playable
            let maxCombinedCut = max(0, totalFrames - minPlayableFrames)
            if leadInFrames + trailingCutFrames > maxCombinedCut {
                // Scale both down proportionally rather than just capping
                // trailingCutFrames alone — preserves whichever one found a
                // more confident (shorter scan) result relative to the
                // other instead of always sacrificing the same side.
                let totalCut = leadInFrames + trailingCutFrames
                let scale = Double(maxCombinedCut) / Double(totalCut)
                leadInFrames = AVAudioFramePosition(Double(leadInFrames) * scale)
                trailingCutFrames = AVAudioFramePosition(Double(trailingCutFrames) * scale)
            }
        }

        // Does the song already fade out by itself? Compare the last 1.5 s of the audible region
        // (after the trailing cut) with the song's typical level. Only meaningful while trim is on.
        var tailNaturalFade: Bool?
        if silenceTrimEnabled, totalFrames > 0 {
            let audibleEnd = max(0, totalFrames - trailingCutFrames)
            let audibleStart = min(audibleEnd, max(0, leadInFrames))
            if audibleEnd - audibleStart > AVAudioFramePosition(sampleRate * 0.2) {
                let tailStart = max(audibleStart, audibleEnd - AVAudioFramePosition(sampleRate * 1.5))
                let tailRms = rmsRange(tailStart, audibleEnd)
                // The very end must itself be dying away, not merely quieter
                // than the song overall: compare the last 0.25 s with the
                // -1.5 s...-0.75 s window just before it. A quiet-but-steady
                // outro (or one loud hit at the very end) is not a natural
                // fade, and stacking the end-fade on it would cut it short.
                let lastQuarterStart = max(audibleStart, audibleEnd - AVAudioFramePosition(sampleRate * 0.25))
                let windowStart = max(audibleStart, audibleEnd - AVAudioFramePosition(sampleRate * 1.5))
                let windowEnd = max(windowStart, audibleEnd - AVAudioFramePosition(sampleRate * 0.75))
                let lastQuarterRms = rmsRange(lastQuarterStart, audibleEnd)
                let beforeWindowRms = rmsRange(windowStart, windowEnd)
                let decaysToSilence = (lastQuarterRms ?? .greatestFiniteMagnitude) < (beforeWindowRms ?? 0) * 0.5
                var levels: [Float] = []
                let sampleCount = 16
                let span = audibleEnd - audibleStart
                for i in 0..<sampleCount {
                    let framePos = audibleStart + AVAudioFramePosition(Double(span) * (Double(i) + 0.5) / Double(sampleCount))
                    if let r = rms(atFrame: framePos), r > 0.002 { levels.append(r) }   // ignore near-silent windows
                }
                if let tr = tailRms, !levels.isEmpty, decaysToSilence {
                    let sorted = levels.sorted()
                    let med = sorted.count % 2 == 1
                        ? sorted[sorted.count / 2]
                        : (sorted[sorted.count / 2 - 1] + sorted[sorted.count / 2]) / 2
                    tailNaturalFade = med > 0 && tr < med * 0.35
                }
            }
        }

        if !wantTrim, let c = cached, c.hasTrim {
            leadInFrames = AVAudioFramePosition(c.leadInSeconds * sampleRate)
            trailingCutFrames = AVAudioFramePosition(c.trailingCutSeconds * sampleRate)
        }
        var gain: Float = (!wantNorm ? cached?.gainCorrection : nil) ?? 1.0
        var normBands: [Float]? = !wantNorm ? cached?.bands : nil
        if betweenTrackNormEnabled, totalFrames > 0 {
            // Was 12 samples of a 4096-frame chunk each — ~93ms per sample,
            // ~1.1s of actual audio measured out of a whole song. That's
            // small enough to easily land unrepresentatively (a quiet
            // bridge, one loud chorus hit) and skew the average either way
            // — "make Match Volume more accurate" tracks directly to this:
            // more, and longer, sample windows make the average far less
            // sensitive to any single point landing somewhere unusual, for
            // a trivial extra cost (still only reading a small fraction of
            // the file — 30 * 16384 frames is ~11s of audio out of a whole
            // song, and read/decoded, not the whole file).
            // Loudness of the song while it is really playing, one number per song:
            //  - 48 readings of 16384 frames (0.37 s each) spread over the whole song;
            //  - readings that are near silence (an intro, a gap, the tail) are left out;
            //  - the MEDIAN of the rest is used, not the mean: a few very loud hits or one quiet bridge
            //    barely move it, where the mean of the readings followed every outlier;
            //  - then the readings far below that median (a breakdown that is almost silent) are dropped
            //    and the median is taken again over what is left.
            // Before, 30 readings were averaged and the correction was kept between 0.4 and 2.5: a loud
            // master that needed 0.2 got 0.4, so loud songs stayed louder than the rest. The correction may
            // now go down to 0.12 (the limiter at the end of the signal path takes care of boosted peaks).
            // Now each reading is split into hearing-weighted bands (see loudnessBandPowers); the median and the
            // "far below the middle" rule work on the weighted level, and the song keeps the typical reading per band
            // so the gain can follow the EQ at play time.
            let sampleCount = 48
            let sampleChunkFrames = AVAudioFrameCount(AudioEngine.loudChunkFrames)
            var readings: [[Float]] = []
            for i in 0..<sampleCount {
                let framePos = AVAudioFramePosition(Double(totalFrames) * (Double(i) + 0.5) / Double(sampleCount))
                guard framePos >= 0, framePos < totalFrames, channels > 0,
                      let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: sampleChunkFrames) else { continue }
                file.framePosition = framePos
                guard (try? file.read(into: buffer, frameCount: sampleChunkFrames)) != nil,
                      let bp = loudnessBandPowers(buffer, sampleRate: sampleRate) else { continue }
                if bp.reduce(0, +) > 9e-6 { readings.append(bp) }   // under about -50 dBFS is not music
            }
            func median(_ values: [Float]) -> Float {
                let v = values.sorted()
                guard !v.isEmpty else { return 0 }
                return v.count % 2 == 1 ? v[v.count / 2] : (v[v.count / 2 - 1] + v[v.count / 2]) / 2
            }
            if !readings.isEmpty {
                let levels = readings.map { weightedLevel($0) }
                let firstMed = median(levels)
                var active = readings.enumerated().filter { levels[$0.offset] >= firstMed * 0.1225 }.map { $0.element }   // within about 9 dB of the middle
                if active.isEmpty { active = readings }
                let activeLevels = active.map { weightedLevel($0) }
                let levelMed = median(activeLevels)
                var typical = [Float](repeating: 0, count: AudioEngine.loudBandCount)
                for k in 0..<AudioEngine.loudBandCount { typical[k] = median(active.map { $0[k] }) }
                // The per-band medians do not add up to the median level exactly; scale them so they do.
                let typLevel = weightedLevel(typical)
                if typLevel > 0 { let sc = levelMed / typLevel; typical = typical.map { $0 * sc } }
                normBands = typical
                gain = min(max(targetSampleRms / max(weightedLevel(typical).squareRoot(), 0.0005), 0.12), 2.5)
            } else {
                gain = 1.0
                normBands = nil
            }
        }

        let result = FileAnalysis(
            fileSize: sizeKey,
            leadInSeconds: Double(leadInFrames) / sampleRate,
            trailingCutSeconds: Double(trailingCutFrames) / sampleRate,
            gainCorrection: gain,
            hasTrim: wantTrim || (cached?.hasTrim ?? false),
            hasNorm: wantNorm || (cached?.hasNorm ?? false),
            bands: normBands,
            tailIsNaturalFade: tailNaturalFade
        )
        AudioEngine.analysisLock.lock()
        AudioEngine.analysisCache[path] = result
        AudioEngine.analysisLock.unlock()
        saveAnalysisCache()
        return result
    }

    private func currentPositionSeconds() -> Double {
        if scratchActive { return scratchCore.windowStart + scratchCore.pos / scratchFileRate }
        // Once the halfway announcement has told JS the current track is
        // the INCOMING one (crossfadeAnnouncedIncoming), report ITS elapsed
        // time instead of activeNode's (still the outgoing track until the
        // handoff completes at the end of the crossfade) — see
        // crossfadeAnnouncedIncoming's declaration for the sync bug this
        // fixes. Was assuming the incoming node always starts at frame 0 —
        // no longer true now that crossfade applies Silence Trim's lead-in
        // to it (see startCrossfade/runCrossfade); crossfadeIncomingLeadInSeconds
        // is that same offset, playing the same role segmentStartOffsetSeconds
        // plays for activeNode's calculation just below.
        if isCrossfading, crossfadeAnnouncedIncoming, let incoming = crossfadeIncomingNode,
           let playerTime = safePlayerTime(incoming) {
            // sampleTime is counted in the node's own rate (playerTime.sampleRate), which is not always the
            // file's rate: dividing by the file's rate made the clock run slow after a crossfade (seen in a
            // log: about half speed). Use the rate the count is really in.
            let rate = playerTime.sampleRate > 0 ? playerTime.sampleRate : crossfadeIncomingSampleRate
            return crossfadeIncomingLeadInSeconds + Double(playerTime.sampleTime) / rate
        }
        // While paused, always report the frozen snapshot.
        if state != .playing, let frozen = frozenPositionSeconds { return frozen }
        guard let playerTime = safePlayerTime(activeNode) else {
            // The node has no render time for a moment after every play()
            // (more so now that a start is delayed ~80ms and the engine is
            // restarted after a pause). This used to fall back to the
            // segment ORIGIN (often 0:00) once the pause snapshot had been
            // cleared, so the first poll after Play reported the start of
            // the song and the progress bar jumped back for a beat. The
            // snapshot is now kept until the node is truly rendering.
            if let frozen = frozenPositionSeconds { return frozen }
            if let lp = lastLivePositionSeconds {
                if state == .playing && lastLiveIsReading {
                    // Still playing: carry on from the last real reading (capped, so
                    // a long gap cannot run the position away).
                    return lp + min(Date().timeIntervalSince(lastLivePositionAt), 1.5) * Double(playbackRate)
                }
                return lp
            }
            return segmentStartOffsetSeconds
        }
        let liveRate = playerTime.sampleRate > 0 ? playerTime.sampleRate : currentFileSampleRate   // see the crossfade branch above
        let live = segmentStartOffsetSeconds + Double(playerTime.sampleTime) / liveRate
        lastLivePositionSeconds = live
        lastLivePositionAt = Date()
        lastLiveIsReading = true
        if state == .playing { frozenPositionSeconds = nil }
        return live
    }

    // Wall-clock seconds of audio left on the given node's scheduled segment
    // (used for the outgoing song right as a crossfade starts). Reads the
    // node's own render clock so a late start is measured from where the audio
    // really is; falls back to the shared position only if no time is valid yet.
    private func remainingAudioSeconds(on node: AVAudioPlayerNode) -> Double {
        let rate = Double(max(0.25, playbackRate))
        if let pt = safePlayerTime(node), pt.sampleRate > 0 {
            let audibleEnd = currentFile.map { max(0, Double($0.length) / currentFileSampleRate - currentTrailingCutSeconds) } ?? 0
            let pos = segmentStartOffsetSeconds + Double(pt.sampleTime) / pt.sampleRate
            return (audibleEnd - pos) / rate
        }
        return (currentDurationSeconds() - currentPositionSeconds()) / rate
    }

    private func loadAndScheduleCurrentTrack(startAtSeconds: Double = 0, autoPlay: Bool, announceChange: Bool = true, skipDirection: Int = 1) {
        playBlockedAfterReplace = false   // a song is being loaded: Play works again
        abortScratch()   // a song change during a scratch ends the scratch (no two songs at once)
        guard let idx = currentIndex, idx >= 0, idx < queue.count else {
            setState(.stopped)
            return
        }
        let track = queue[idx]

        // Belt-and-suspenders, same choke point nearly every load/skip/seek
        // path funnels through: clears any leftover crossfade state (both
        // nodes, the fade timer) AND any pending lead-in timer, so neither
        // can act on a currentIndex that's already been reassigned to the
        // new track by the caller. Both are no-ops if nothing was pending.
        cancelCrossfadeIfNeeded()
        crossfadeLeadTimer?.invalidate()
        crossfadeLeadTimer = nil
        playbackToken &+= 1
        let token = playbackToken
        loadPendingToken = token   // a ramp-in must not start running before this song is actually loaded (see rampVolume)

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            let debugT0 = Date()
            do {
                let file = try AVAudioFile(forReading: track.url)
                // Real bug found here: analyzeFile used to run INSIDE
                // finishLoadingTrack, which runs on the main thread — for
                // a file analyzeFile hasn't cached yet (see its cache
                // check), that's a synchronous PCM scan of real audio data
                // (up to 20s sampled from each end for Silence Trim, 12
                // sample points across the whole file for Match Volume)
                // happening directly on the main thread, freezing the UI
                // and dropping touch input for however long the scan
                // takes. startCrossfade already does this analysis off
                // the main thread for exactly this reason (see its own
                // comment) — this was the one remaining place it still
                // ran synchronously, on EVERY plain track load/skip/
                // natural-advance when either Silence Trim or Match
                // Volume is on, which is "the app lags and drops all
                // inputs with audio ramping" (ramping's plain skip/advance
                // path goes through here, not through startCrossfade).
                let analysis: FileAnalysis? = (self?.silenceTrimEnabled == true || (self?.betweenTrackNormEnabled == true && track.replayGainDb == nil))
                    ? self?.analyzeFile(file, path: track.url.path) : nil
                // Temporary diagnostic logging — tagged [RAMP-DEBUG], see
                // the matching tag in PlaybackService.js's playWithRamp.
                // Cross-referencing the two timelines is the actual point
                // — safe to strip once the silence-trim-ramp issue is
                // diagnosed.
                let analysisMs = Int(Date().timeIntervalSince(debugT0) * 1000)
                // self?. here, not bare debugLog(...) — this closure only
                // weakly captured self ([weak self] above), and self isn't
                // unwrapped to a non-optional until the guard let inside the
                // nested DispatchQueue.main.async below. Calling an instance
                // method on a still-optional self needs the explicit `?`.
                self?.debugLog(String(format: "[RAMP-DEBUG] native: analysis took %dms, leadIn=%.3fs trailingCut=%.3fs (nil analysis = trim/normalize both off)", analysisMs, analysis?.leadInSeconds ?? -1, analysis?.trailingCutSeconds ?? -1))
                DispatchQueue.main.async {
                    guard let self = self, token == self.playbackToken else { return } // superseded by a newer load
                    self.finishLoadingTrack(file: file, track: track, idx: idx, startAtSeconds: startAtSeconds, autoPlay: autoPlay, announceChange: announceChange, token: token, precomputedAnalysis: analysis)
                }
            } catch {
                DispatchQueue.main.async {
                    guard let self = self, token == self.playbackToken else { return }
                    self.loadPendingToken = nil
                    NSLog("AudioEngine: failed to load track \(track.url): \(error)")
                    // A file that cannot be opened (deleted, damaged, not downloaded) used to stop the whole
                    // queue dead. While playing, move on in the direction that was requested instead; after 5
                    // failures in a row (or at the end of the queue) it stops as before so it can never spin.
                    // Previous matters here too: a song removed by Sync Folder can still be in the played part
                    // of the queue, and advancing forward made Previous look like it did nothing.
                    self.consecutiveLoadFailures += 1
                    let idxNow = self.currentIndex ?? -1
                    let canMove = skipDirection < 0
                        ? (idxNow > 0 || self.repeatMode == .queue)
                        : (idxNow + 1 < self.queue.count || self.repeatMode == .queue)
                    if autoPlay, canMove, self.consecutiveLoadFailures <= min(5, max(1, self.queue.count)) {
                        self.debugLog("[LOAD] could not open \(track.url.lastPathComponent) (\(error.localizedDescription)): skipping to the \(skipDirection < 0 ? "previous" : "next") song")
                        self.advance(direction: skipDirection, wrap: self.repeatMode == .queue, autoPlay: true, isManualSkip: false)
                        return
                    }
                    self.consecutiveLoadFailures = 0
                    self.setState(.stopped)
                }
            }
        }
    }

    // The token of a song load that has not finished yet (file opening + analysis run off the main thread).
    // It counts as pending only while it is still the current token, so a seek, stop or crossfade that
    // supersedes it can never leave a ramp waiting.
    private var loadPendingToken: UInt64? = nil
    private var loadIsPending: Bool { loadPendingToken != nil && loadPendingToken == playbackToken }

    private func finishLoadingTrack(file: AVAudioFile, track: Track, idx: Int, startAtSeconds: Double, autoPlay: Bool, announceChange: Bool, token: UInt64, precomputedAnalysis: FileAnalysis?) {
        loadPendingToken = nil
        do {
            consecutiveLoadFailures = 0   // this one opened fine
            lastScheduleAt = Date()
            currentFile = file
            activeNodeTrack = track
            currentFileSampleRate = file.processingFormat.sampleRate

            // Analysis (silence trim points + loudness gain) only runs when
            // at least one of the two features is actually on, and only
            // costs anything the first time a given file is seen — see
            // analyzeFile's cache. startAtSeconds == 0 specifically means a
            // genuine fresh start (tapped a song, natural advance, repeat) —
            // NOT a session-restore or a manual seek (seeks use a separate,
            // lighter reschedule path and never call this), so silence trim
            // only ever applies to a track's real natural start/end, never
            // second-guessing a position the user or a restored session
            // explicitly asked for.
            var effectiveStartAtSeconds = startAtSeconds
            var trailingCutSeconds: Double = 0
            var headRampSeconds: Double = 0
            var tailRampSeconds: Double = 0
            var tailIsNaturalFade = false
            var gainCorrection: Float = 1.0
            var usedLoudnessBands: [Float]? = nil
            // Now computed by the caller, off the main thread, before this
            // function ever runs — see loadAndScheduleCurrentTrack's
            // comment. precomputedAnalysis is nil exactly when neither
            // feature is on, same condition this used to check itself.
            if let analysis = precomputedAnalysis {
                if silenceTrimEnabled {
                    // The lead-in is only skipped on a real start (position 0). The tail cut does not depend
                    // on where playback starts: it used to be dropped on every reload at a later position
                    // (resume after the output was lost, a repair restart, a restored session), which made the
                    // song 3 to 9 seconds "longer" mid-song (the progress bar re-scaled and jumped back) and
                    // played the silent tail. A start inside the tail itself keeps the whole file.
                    if startAtSeconds == 0 { effectiveStartAtSeconds = analysis.playLeadIn; headRampSeconds = analysis.headRampSeconds }
                    let fileSeconds = Double(file.length) / file.processingFormat.sampleRate
                    if startAtSeconds < fileSeconds - analysis.trailingCutSeconds - 0.25 {
                        trailingCutSeconds = analysis.playTrailingCut
                        tailRampSeconds = analysis.tailRampSeconds
                        tailIsNaturalFade = analysis.tailIsNaturalFade ?? false
                    }
                }
                if betweenTrackNormEnabled {
                    let m = matchedGain(for: analysis)   // hearing-weighted, through the current EQ
                    gainCorrection = m.gain
                    usedLoudnessBands = m.bands
                }
            }
            if betweenTrackNormEnabled, let tg = tagGain(for: track) { gainCorrection = tg; usedLoudnessBands = nil }
            segmentStartOffsetSeconds = effectiveStartAtSeconds
            frozenPositionSeconds = nil // new segment: its origin is the truth
            currentTrailingCutSeconds = trailingCutSeconds
            currentTailRampSeconds = tailRampSeconds
            currentTailIsNaturalFade = silenceTrimEnabled && tailIsNaturalFade
            // Stored so setVolume() keeps applying this correction on every
            // subsequent call, not just the activeNode.volume line below —
            // see currentGainCorrection's declaration for the full bug this
            // fixes. gainCorrection is 1.0 (no-op) whenever normalization
            // is off or analysis wasn't run, so this is always safe to set
            // unconditionally here.
            currentGainCorrection = gainCorrection
            currentLoudnessBands = usedLoudnessBands

            killDyingNode(); activeNode.stop()

            let startFrame = AVAudioFramePosition(effectiveStartAtSeconds * currentFileSampleRate)
            let trailingCutFrames = AVAudioFramePosition(trailingCutSeconds * currentFileSampleRate)
            let frameCount = AVAudioFrameCount(max(0, file.length - startFrame - trailingCutFrames))

            if frameCount > 0 {
                scheduleTrimmedSegment(on: activeNode, file: file, startFrame: startFrame, frameCount: frameCount,
                                       headFrames: AVAudioFrameCount(headRampSeconds * currentFileSampleRate),
                                       tailFrames: AVAudioFrameCount(tailRampSeconds * currentFileSampleRate)) { [weak self] in
                    DispatchQueue.main.async {
                        self?.handlePlaybackCompleted(token: token)
                    }
                }
            } else {
                // Real gap found here: nothing scheduled means
                // scheduleSegment's completion handler above never fires —
                // AVFoundation has no "instant" segment to complete. Without
                // this, seeking (or, rarer, a restored session position)
                // landing past a silence-trimmed track's effective end would
                // leave playback stuck: state says .playing, position frozen,
                // nothing audible, and no natural advance to the next track
                // ever happens since nothing ever "completes." Triggering it
                // directly (dispatched, not synchronous — this function is
                // still unwinding, and handlePlaybackCompleted can call back
                // into this same function via advance() for the NEXT track)
                // treats a zero-frame segment as having already finished.
                DispatchQueue.main.async { [weak self] in
                    self?.handlePlaybackCompleted(token: token)
                }
            }

            let trackWithDuration = track
            // Real bug found here: this only filled `duration` in when it
            // was nil, i.e. only for tracks JS hadn't already tagged with
            // one — meaning queue[idx].duration was the JS/tag-reported
            // value for basically every normal track, UNCHECKED against
            // the real file we just loaded. For a file with an inaccurate
            // tag duration (common on certain VBR-encoded files with a
            // missing/wrong Xing header), that mismatched value is exactly
            // what scheduleCrossfadeLeadIn() uses to compute `remaining` —
            // so a track like this either arms its crossfade at the wrong
            // moment or never arms it at all, and playback instead falls
            // through to the raw native completion handler, well after
            // (or before) the UI's own displayed duration (which already
            // came from this same real file, not the tag) said it should.
            // Always overwriting with the just-measured value — instead of
            // only when nil — keeps every duration-dependent computation
            // (this scheduler, the natural-end-of-track ramp trigger, the
            // minimum-length-for-crossfade rule) reading the exact same
            // real number the screen is already showing, tag data aside.
            let liveIdx = commitMeasuredDuration(Double(file.length) / file.processingFormat.sampleRate - trailingCutSeconds, for: trackWithDuration, hint: idx)

            if announceChange {
                sendEvent(withName: "PlaybackTrackChanged", body: trackChangedBody(index: liveIdx, track: track, position: effectiveStartAtSeconds, duration: Double(file.length) / file.processingFormat.sampleRate - trailingCutSeconds))
            }

            // Output muted BEFORE the engine/session wake up, so the wake-up
            // click never reaches the speaker.
            let coldStart = autoPlay ? beginColdStartMuteIfNeeded() : false
            let engineWasRunning = engine.isRunning
            if autoPlay, !engine.isRunning {   // a song loaded paused no longer wakes the output hardware just to pause it again
                activateSession()
                try startEngineFresh()
            }
            // Only a load that is going to play takes the sound from other apps. A song loaded
            // paused (the one restored when the app opens, or a skip while paused) used to claim
            // the session here too, which silenced other apps' audio the moment SySlate opened.
            if autoPlay { activateSession() }
            // [RAMP-DEBUG] — this line sets activeNode.volume directly,
            // unconditionally, every load — including a fresh ramp-in JS
            // just set to 0 a moment ago via setVolume(0) before calling
            // this. Logging the actual value so it's visible whether this
            // is stomping a ramp-in back to full right as it starts.
            debugLog(String(format: "[RAMP-DEBUG] native: about to set activeNode.volume=%.3f (volume param=%.3f * gainCorrection=%.3f), autoPlay=%@", volume * gainCorrection, volume, gainCorrection, autoPlay ? "true" : "false"))
            activeNode.volume = volume * gainCorrection

            if autoPlay {
                lastAudibleAt = Date()
                setState(.playing)
                startActiveNodeAfterGainSettles(needsSettle: coldStart || activeNode.volume < 0.02)
                debugLog("[RAMP-DEBUG] native: play requested + setState(.playing) fired")
            } else {
                setState(.ready)
                // A load that does not start playing (a skip while paused)
                // must not leave the audio hardware running, or iOS shows
                // the app as playing again. The engine was only started
                // here so the segment could be scheduled; stop it again if
                // it was stopped before. play() restarts it.
                if !engineWasRunning, engine.isRunning { engine.pause() }
            }
            startProgressTimer()
            if autoPlay { scheduleCrossfadeLeadIn() }
        } catch {
            NSLog("AudioEngine: failed to start engine for \(track.url): \(error)")
            setState(.stopped)
        }
    }

    // MARK: - Crossfade lead-in (natural end-of-track)
    //
    // Real architectural gap found here: a natural end-of-track crossfade
    // only ever ran from handlePlaybackCompleted, which only fires once
    // the outgoing track's FULL scheduled segment has already finished
    // playing every frame. By that point there's nothing left to overlap
    // WITH — calling startCrossfade there just fades the new track in over
    // silence, not a real crossfade. This instead arms a one-shot timer
    // whenever a track starts/resumes/seeks with a known duration,
    // crossfade enabled, and enough of the track left — firing EARLY
    // enough (crossfadeDurationEndOfTrackSeconds before natural end) for
    // the two tracks to genuinely overlap, the same way a manual skip's
    // crossfade already does (that one overlaps correctly because the
    // outgoing track is still actually playing when advance() runs for a
    // skip — this gives natural completion that same real head start).
    // The next song's analysis (silence trim, match volume) used to run only when that song was loaded,
    // 0.3 to 2 s of work for a file not seen before (every file after the V6 cache bump). A crossfade
    // then started that much late and the outgoing song ran out partway down its fade; a plain skip or
    // natural advance started late. Measuring it ahead, while the current song plays, avoids both.
    private var prewarmedPaths = Set<String>()
    private func prewarmAnalysisForNextTrack() {
        guard silenceTrimEnabled || betweenTrackNormEnabled, let idx = currentIndex else { return }
        let next = idx + 1
        guard next >= 0, next < queue.count else { return }
        let track = queue[next]
        guard silenceTrimEnabled || track.replayGainDb == nil else { return }
        let path = track.url.path
        if prewarmedPaths.contains(path) { return }
        if prewarmedPaths.count > 400 { prewarmedPaths.removeAll() }
        prewarmedPaths.insert(path)
        DispatchQueue.global(qos: .utility).async { [weak self] in
            guard let self = self, let file = try? AVAudioFile(forReading: track.url) else { return }
            _ = self.analyzeFile(file, path: path)
        }
    }

    // ---- End-of-song fade-out, timed here on the audio clock ----
    // JS used to time this from progress events, which can reach it a second late when the JS thread is
    // busy, so the song often ended with the fade still 15 to 35 percent up (heard as "cuts early at the
    // very bottom"). Here the fade starts exactly `endFadeSeconds` (minus a small margin for the output
    // delay) before the real end of the audible audio, whatever JS is doing. JS only sets the length and
    // is told with EndFadeStarted so it can ramp the next song in.
    private var endFadeSeconds: Double = 0
    private var endFadeTimer: Timer?
    private var endFadeArmedAt: Date?
    // Output latency instead of a fixed 0.3 s: the fade should reach zero about at the audible end,
    // not 0.3 s of silence before it. Kept within 0.05...0.2 s.
    private var endFadeMargin: TimeInterval {
        let latency = AVAudioSession.sharedInstance().outputLatency
        return min(0.2, max(0.05, latency.isFinite ? latency : 0.05))
    }
    // True while the end-of-song fade-out ramp is running, with the level it started from. A seek back out of the
    // fade must cancel it and restore that level: the ramp used to carry on to silence under the new position (the song
    // faded out in the middle), and the seek's cut landed on a half-faded node (a click).
    private var endFadeRampActive = false
    private var endFadeRestoreVolume: Float = 1

    // Whether iOS Low Power Mode is on (JS uses plainer screen transitions then).
    @objc(isLowPowerMode:rejecter:)
    func isLowPowerMode(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(ProcessInfo.processInfo.isLowPowerModeEnabled)
    }

    // Sleep timer, "End of current track": the song plays to its own end and the next one is only cued, paused.
    // While armed no crossfade into the next song is started (it would be heard before the pause).
    private var stopAtTrackEnd = false

    @objc(setStopAtTrackEnd:)
    func setStopAtTrackEnd(_ on: NSNumber) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, on.boolValue != self.stopAtTrackEnd else { return }
            self.stopAtTrackEnd = on.boolValue
            if self.stopAtTrackEnd {
                self.crossfadeLeadTimer?.invalidate()
                self.crossfadeLeadTimer = nil
            } else if self.state == .playing, !self.isCrossfading {
                self.scheduleCrossfadeLeadIn()
            }
        }
    }

    @objc(setEndFade:resolver:rejecter:)
    func setEndFade(_ seconds: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let v = max(0, min(30, seconds.doubleValue))
        let changed = abs(v - endFadeSeconds) > 0.001
        endFadeSeconds = v
        if changed { scheduleEndFade() }
        resolve(nil)
    }

    private func endFadeRemainingWall() -> Double {
        let speed = Double(max(0.25, playbackRate))
        return (currentDurationSeconds() - currentPositionSeconds()) / speed
    }

    private func scheduleEndFade() {
        endFadeTimer?.invalidate()
        endFadeTimer = nil
        endFadeArmedAt = nil
        guard endFadeSeconds > 0.05, !isCrossfading, !scratchActive,
              let idx = currentIndex, idx >= 0, idx < queue.count else { return }
        if crossfadeEnabled && crossfadeDurationEndOfTrackSeconds > 0.05 { return }   // the crossfade owns this transition
        let remaining = endFadeRemainingWall()
        guard remaining > 0.5 else { return }
        let margin = endFadeMargin
        let d = min(endFadeSeconds, remaining - margin)
        guard d >= 0.2 else { return }
        let fireIn = max(0.02, remaining - margin - d)
        let token = playbackToken
        let fileSeconds = currentFile.map { Double($0.length) / currentFileSampleRate } ?? 0
        debugLog(String(format: "[FADE] end fade armed: starts in %.2fs, lasts %.2fs (file=%.2fs dur=%.2fs pos=%.2fs segOff=%.2fs trailingCut=%.2fs naturalTail=%@ token=\(token))", fireIn, d, fileSeconds, currentDurationSeconds(), currentPositionSeconds(), segmentStartOffsetSeconds, currentTrailingCutSeconds, currentTailIsNaturalFade ? "true" : "false"))
        endFadeArmedAt = Date().addingTimeInterval(fireIn)
        let timer = Timer.scheduledTimer(withTimeInterval: fireIn, repeats: false) { [weak self] _ in
            self?.fireEndFade(token: token)
        }
        RunLoop.main.add(timer, forMode: .common)
        endFadeTimer = timer
    }

    private func fireEndFade(token: UInt64) {
        endFadeTimer = nil
        let armedAt = endFadeArmedAt
        endFadeArmedAt = nil
        guard state == .playing, !isCrossfading, !scratchActive, token == playbackToken else { return }
        let remaining = endFadeRemainingWall()
        let margin = endFadeMargin
        // Paused, resumed or sought since it was armed: arm again from the real position.
        if remaining - margin > endFadeSeconds + 0.4 { scheduleEndFade(); return }
        let late = armedAt.map { Date().timeIntervalSince($0) } ?? 0
        if late > 0.5 {
            debugLog(String(format: "[FADE] end fade fired %.2fs late, using %.2fs left from %.3f", late, remaining, volume))
        }
        let d = max(0.2, min(endFadeSeconds, remaining - margin))
        guard remaining > 0.2 else { return }
        debugLog(String(format: "[FADE] end fade starting now: %.2fs left, fading over %.2fs from %.3f", remaining, d, volume))
        sendEvent(withName: "EndFadeStarted", body: nil)
        if silenceTrimEnabled, currentTailIsNaturalFade {
            // The song is already fading itself out. JS only needs the event so it can ramp the next
            // song in; stacking another ramp here would cut the natural fade short.
            debugLog("[FADE] natural tail, skipping volume ramp")
            endFadeRampActive = false
            return
        }
        endFadeRestoreVolume = volume
        endFadeRampActive = true
        rampVolume(NSNumber(value: volume), to: NSNumber(value: 0), duration: NSNumber(value: d), resolver: { [weak self] _ in self?.endFadeRampActive = false }, rejecter: { _, _, _ in })
    }

    private func scheduleCrossfadeLeadIn() {
        scheduleEndFade()
        prewarmAnalysisForNextTrack()
        leadDeferCount = 0
        crossfadeLeadTimer?.invalidate()
        crossfadeLeadTimer = nil
        guard !stopAtTrackEnd, crossfadeEnabled, crossfadeDurationEndOfTrackSeconds > 0.05 else { return }
        // Matches handlePlaybackCompleted's own carve-out — a single-track
        // repeat never goes through advance()/crossfade today (it
        // reschedules the same file silently instead), so this
        // deliberately doesn't try to crossfade a track into itself.
        guard let idx = currentIndex, idx >= 0, idx < queue.count, let duration = queue[idx].duration, duration > 0 else { return }
        // Single-track loop now crossfades too (the song into itself), as
        // long as the song is long enough for the overlap to make sense.
        if repeatMode == .track && duration < crossfadeDurationEndOfTrackSeconds * 2 { return }
        // The song's REAL end is earlier than the file's when Trim Silence
        // cut its tail (currentTrailingCutSeconds). The timer used to count
        // down to the file's full length, so the crossfade started after the
        // audible end: the old song had already finished and the next one
        // simply started (or faded in out of a gap).
        let audibleEnd = currentFile.map { Double($0.length) / currentFileSampleRate - max(0, currentTrailingCutSeconds) } ?? duration
        let remaining = audibleEnd - currentPositionSeconds()
        // At a playback speed other than 1x the song's remaining time passes
        // faster or slower in real time, and a crossfade of N real seconds
        // eats N x speed seconds of the song.
        let speed = Double(max(0.25, playbackRate))
        var fireIn = (remaining - crossfadeDurationEndOfTrackSeconds * speed) / speed
        var useDuration = crossfadeDurationEndOfTrackSeconds
        if fireIn <= 0.1 {
            // Not enough runway for the full length (short song, or a long
            // trimmed tail): still crossfade, as long as what is left allows.
            guard remaining / speed > 0.8 else { return }
            fireIn = 0.05
            useDuration = max(0.3, remaining / speed - 0.4)
        }
        // Play holds the node back for a moment (longer on Bluetooth). The song does not move until it starts.
        fireIn += nodeStartPlannedAt.map { max(0, $0.timeIntervalSinceNow) } ?? 0
        crossfadeLeadDurationSeconds = useDuration
        debugLog(String(format: "[XFADE] lead-in armed: fires in %.2fs, length %.2fs (audibleEnd=%.2fs, trailingCut=%.2fs)", fireIn, useDuration, audibleEnd, currentTrailingCutSeconds))
        let timer = Timer.scheduledTimer(withTimeInterval: fireIn, repeats: false) { [weak self] _ in
            self?.fireCrossfadeLeadIn()
        }
        RunLoop.main.add(timer, forMode: .common)
        crossfadeLeadTimer = timer
    }

    private var leadDeferCount = 0
    private var prematureCompletionTimes: [Date] = []
    private var consecutiveLoadFailures = 0
    private func fireCrossfadeLeadIn() {
        crossfadeLeadTimer = nil
        // Conditions may have changed since this was armed (paused,
        // settings toggled off, another crossfade already running from
        // some other path) — re-check everything rather than trusting the
        // state from when it was scheduled.
        guard state == .playing, !isCrossfading, !stopAtTrackEnd, crossfadeEnabled, crossfadeDurationEndOfTrackSeconds > 0.05 else { leadDeferCount = 0; return }
        guard let idx = currentIndex else { return }
        // A pause is fading out right now (JS marks the display as paused
        // when the pause ramp starts, the real pause comes at its end). Do NOT
        // start the crossfade into the next song then: it used to cut the
        // pause ramp short and move on to the next song while "paused". Check
        // again shortly. If the pause completes, state is no longer .playing
        // and the next Play re-arms this timer; if playback resumed instead,
        // work out the timing again from the real position.
        if displayedAsPaused == true && leadDeferCount < 40 {
            leadDeferCount += 1
            let timer = Timer.scheduledTimer(withTimeInterval: 0.3, repeats: false) { [weak self] _ in
                self?.fireCrossfadeLeadIn()
            }
            RunLoop.main.add(timer, forMode: .common)
            crossfadeLeadTimer = timer
            return
        }
        if leadDeferCount > 0 {
            leadDeferCount = 0
            debugLog("[XFADE] lead-in was held back during a pause fade; re-timing from the real position")
            scheduleCrossfadeLeadIn()
            return
        }
        // B1: a Play/resume ramp-in that is still under way must not be taken over by the crossfade's own
        // curve. Wait for it, then crossfade over whatever is left. Moving to the next song right here made it
        // come in already part way up the ramp (a sudden start) and cut this one off. With almost nothing
        // left, do nothing: the song ends on its own and advance() handles it.
        if rampInProgressInCrossfadeWindow() {
            let left = max(0, currentDurationSeconds() - currentPositionSeconds())
            guard left > 0.6 else { return }
            let timer = Timer.scheduledTimer(withTimeInterval: 0.2, repeats: false) { [weak self] _ in
                self?.fireCrossfadeLeadIn()
            }
            RunLoop.main.add(timer, forMode: .common)
            crossfadeLeadTimer = timer
            return
        }
        if repeatMode == .track {
            crossfadeSelfLoop = true
            startCrossfade(toIndex: idx, duration: crossfadeLeadDurationSeconds ?? crossfadeDurationEndOfTrackSeconds, why: "lead-in timer, loop", naturalEnd: true)
            return
        }
        crossfadeSelfLoop = false
        var newIndex = idx + 1
        if newIndex >= queue.count {
            // Nothing to crossfade INTO — off the end of the queue with no
            // wrap. Leave it alone; natural completion's existing
            // handlePlaybackCompleted path already handles ending/stopping
            // correctly, no need to duplicate that here.
            guard repeatMode == .queue else { return }
            newIndex = 0
        }
        guard newIndex >= 0, newIndex < queue.count else { return }
        currentIndex = newIndex
        startCrossfade(toIndex: newIndex, duration: crossfadeLeadDurationSeconds ?? crossfadeDurationEndOfTrackSeconds, why: "lead-in timer", naturalEnd: true)
    }

    // Fires when a scheduled segment finishes playing to the end on its
    // own (i.e. NOT from a manual stop/skip/seek, which all bump
    // playbackToken first specifically so this stale callback gets
    // ignored here instead of double-advancing).
    private func handlePlaybackCompleted(token: UInt64) {
        // [RAMP-DEBUG] Diagnostic only. If this fires with token !=
        // playbackToken during a "stuck, position past duration" repro,
        // that confirms a stale/orphaned completion — see startCrossfade's
        // matching comment for the leading theory on how it gets orphaned.
        // Every crossfade leaves exactly one stale completion (token one behind); only a bigger gap is worth a line.
        if token != playbackToken, playbackToken &- token > 1 {
            debugLog("[RAMP-DEBUG] handlePlaybackCompleted: STALE token (\(token) != current \(playbackToken)) — ignored, this segment's completion is being dropped")
        }
        guard token == playbackToken else { return }

        // "The song finished" can also arrive when it did not: a read of the file failing (the
        // phone busy writing a download), or the engine or node being reset by the system. That
        // used to be taken as a natural end, so the queue moved on by itself, sometimes several
        // songs in a row (log Nov 1: a crossfade 3 minutes before the armed time, then five within
        // 4 seconds, nobody touching the phone). A completion while the song is still well short of
        // its end is now put back at the place it had reached instead. Three in 15 seconds mean the
        // file really cannot be played from there, and then it moves on as before.
        if state == .playing, !scratchActive, !isCrossfading, let file = currentFile, currentFileSampleRate > 0 {
            let audibleEnd = Double(file.length) / currentFileSampleRate - max(0, currentTrailingCutSeconds)
            let pos = currentPositionSeconds()
            let remaining = (audibleEnd - pos) / Double(max(0.25, playbackRate))
            if remaining > 4.0 {
                let now = Date()
                prematureCompletionTimes = prematureCompletionTimes.filter { now.timeIntervalSince($0) < 15 }
                prematureCompletionTimes.append(now)
                debugLog(String(format: "[XFADE] song-finished signal at %.1fs of %.1fs (%.1fs early; engine running=%@, queue index %@): %@",
                                pos, audibleEnd, remaining, engine.isRunning ? "true" : "false",
                                currentIndex.map(String.init) ?? "nil",
                                prematureCompletionTimes.count >= 3 ? "third one in 15 s, moving on" : "not the end, putting it back at that place"))
                if prematureCompletionTimes.count < 3 {
                    loadAndScheduleCurrentTrack(startAtSeconds: pos, autoPlay: true, announceChange: false)
                    return
                }
                prematureCompletionTimes.removeAll()
            }
        }

        let endPos = currentPositionSeconds()
        let endAudible = currentFile.map { Double($0.length) / currentFileSampleRate - max(0, currentTrailingCutSeconds) } ?? currentDurationSeconds()
        debugLog(String(format: "[FADE] natural song end: volume=%.3f endFadeRampActive=%@ pos=%.3fs audibleEnd=%.3fs diff=%.3fs", volume, endFadeRampActive ? "true" : "false", endPos, endAudible, endAudible - endPos))
        if stopAtTrackEnd {
            stopAtTrackEnd = false
            debugLog("[SLEEP] end of track: pausing, next song cued")
            pauseInternal()
            sendEvent(withName: "SleepAtEndFired", body: nil)
            if repeatMode == .track {
                loadAndScheduleCurrentTrack(startAtSeconds: 0, autoPlay: false, announceChange: false)
            } else {
                advance(direction: 1, wrap: repeatMode == .queue, autoPlay: false, isManualSkip: false)
            }
            return
        }

        if repeatMode == .track {
            // RNTP doesn't fire PlaybackTrackChanged for a same-track
            // repeat — PlaybackService.js's natural-end-of-track ramp
            // watcher depends on that exact absence to tell a real repeat
            // apart from a real track change. Preserve that: reschedule
            // silently, no PlaybackTrackChanged event here.
            loadAndScheduleCurrentTrack(startAtSeconds: 0, autoPlay: true, announceChange: false)
            return
        }

        // Natural song end (not a manual skip, not a crossfade — those
        // transitions have their own volume handling — and not the
        // single-track repeat branch above). If an end fade is configured,
        // drop the LOGICAL volume to zero BEFORE advance() loads the next
        // track, so JS's ramp-in starts from silence. The outgoing node is
        // deliberately not touched here: it has already finished playing,
        // and the fade (when it ran) owns its own last ramp.
        if endFadeSeconds > 0.05 {
            volume = 0
            debugLog("[FADE] natural end: logical volume set to 0 before advance (node untouched)")
        }
        advance(direction: 1, wrap: repeatMode == .queue, autoPlay: true, isManualSkip: false)
    }

    // A skip/advance while a crossfade is still running bumps
    // playbackToken, which makes the fade timer's own guard invalidate
    // itself on its very next tick — but that early-exit path (see
    // runCrossfade below) never reaches the node cleanup lines further
    // down (outgoingNode.stop(), flipping activeNode to the incoming
    // node), since those only run on NORMAL completion. Both nodes
    // involved in the interrupted crossfade were left playing forever,
    // unmanaged — the reported "stacking, never gets rid of the old
    // song." There are only ever two nodes total (nodeA/nodeB), so
    // stopping both unconditionally here is always safe — whichever one
    // becomes active next gets a fresh schedule right after this runs.
    private func cancelCrossfadeIfNeeded() {
        guard isCrossfading else { return }
        queuedSkipDirection = nil
        // Also invalidate the fade timer itself here now — it used to only
        // stop implicitly (on its own next tick, once whatever call site
        // bumps playbackToken) rather than immediately. Harmless in
        // practice since the nodes below are already stopped by the time
        // it would fire again, but explicit beats implicit.
        crossfadeFadeTimer?.cancel()
        crossfadeFadeTimer = nil
        crossfadeIncomingFile = nil
        crossfadeIncomingTrack = nil
        crossfadeIncomingIndex = nil
        crossfadeIncomingNode = nil
        crossfadeAnnouncedIncoming = false
        crossfadeSelfLoop = false
        nodeA.stop()
        nodeB.stop()
        nodeC.stop()
        killDyingNode()
        isCrossfading = false
        crossfadeStartedAt = nil
        crossfadeEndedAt = Date()
    }

    // A song that was fading out when another song was tapped keeps fading to silence by itself
    // (about 0.7 s) instead of being stopped dead, so quick taps never cut a song off.
    private func handOffToDyingNode(_ node: AVAudioPlayerNode, seconds: Double = 0.7) {
        killDyingNode()   // only one can fade at a time: an older one is already almost silent
        dyingNode = node
        let start = node.volume
        // Same curve and length as before (start * (1 - t)^2 over 0.7 s), but taken from the clock on the fade queue,
        // about 250 steps a second instead of 28 steps on the main thread.
        let total = seconds
        let t0 = Date()
        let handle = CrossfadeFadeHandle()
        let src = DispatchSource.makeTimerSource(flags: .strict, queue: crossfadeFadeQueue)
        handle.attach(src)
        src.schedule(deadline: .now() + 0.004, repeating: 0.004, leeway: .milliseconds(1))
        src.setEventHandler { [weak node, weak handle] in
            guard let node = node, let handle = handle else { return }
            handle.lock.lock()
            if handle.isCancelledLocked || handle.finished { handle.lock.unlock(); return }
            let t = Float(min(1.0, Date().timeIntervalSince(t0) / total))
            node.volume = start * (1 - t) * (1 - t)
            let done = t >= 1
            if done { handle.finished = true }
            handle.lock.unlock()
            if done {
                DispatchQueue.main.async { [weak self, weak node] in
                    guard let self = self, let node = node, !handle.isCancelled, self.dyingNode === node else { return }
                    handle.cancel()
                    self.dyingTimer = nil
                    node.stop()
                    node.volume = 0
                    self.dyingNode = nil
                }
            }
        }
        dyingTimer = handle
        src.resume()
    }

    private func killDyingNode() {
        dyingTimer?.cancel()
        dyingTimer = nil
        if let n = dyingNode { n.stop(); n.volume = 0 }
        dyingNode = nil
    }

    // Single-use override — set by JS right before a plain (non-crossfade)
    // ramp-driven skipToNext/skipToPrevious call, for the exact same reason
    // load() exists for skip(index): advance() below makes its own
    // independent crossfade decision from crossfadeEnabled, which can
    // disagree with whatever JS already decided (and already ran its own
    // JS ramp-out for) — same "ramps out of the previous song, never ramps
    // into the new one" bug as skip(index) had, just for the Next/Previous
    // buttons instead of tapping a song. Unlike skip(index), there's no
    // index-free "just do a plain track change" native method to swap in
    // (the target is relative — +1/-1 with wrap — not a known index), so
    // this is a targeted one-shot suppression instead: JS sets it
    // immediately before the call, advance() consumes (clears) it the
    // moment it's read regardless of which branch runs, so it can never
    // leak into some LATER, unrelated advance() call.
    private var suppressNextCrossfade = false
    // When that flag was set. A flag nobody consumed (e.g. a restart-in-place
    // seek never reaches advance()) used to stay armed and silently turn the
    // NEXT skip into a plain cut; it now only counts for a few seconds.
    private var suppressNextCrossfadeAt: Date? = nil

    private func advance(direction: Int, wrap: Bool, autoPlay: Bool, isManualSkip: Bool) {
        abortScratch()
        let suppressCrossfade = suppressNextCrossfade && (suppressNextCrossfadeAt.map { Date().timeIntervalSince($0) < 5 } ?? false)
        suppressNextCrossfade = false
        suppressNextCrossfadeAt = nil
        // Next/Previous pressed while a crossfade is running: the song that is fading out
        // is NOT cut here. It is handed to the spare player below (settleCrossfadeToIncoming
        // with fadeOutOutgoing) and fades to silence by itself while the new fade starts.
        // Every other case still stops the running crossfade first.
        let keepFade = isManualSkip && isCrossfading && crossfadeEnabled && crossfadeDurationSkipSeconds > 0.05 && autoPlay && state == .playing && !suppressCrossfade
        if !keepFade { cancelCrossfadeIfNeeded() }
        // Hand the running fade over BEFORE the next slot is worked out: while the incoming song was still being opened
        // the settle points currentIndex back at the song that is playing, and the chained skip must go on from the
        // slot the previous skip meant, not from there.
        if keepFade, isCrossfading {
            let intendedIndex = currentIndex
            let incomingStillLoading = crossfadeIncomingFile == nil
            settleCrossfadeToIncoming(snapToFull: false, fadeOutOutgoing: true)
            if incomingStillLoading, let i = intendedIndex { currentIndex = i }
        }
        guard !queue.isEmpty else {
            cancelCrossfadeIfNeeded()
            debugLog("[RAMP-DEBUG] advance(): queue is empty, clearing currentIndex (was \(currentIndex.map(String.init) ?? "nil"))")
            currentIndex = nil
            setState(.stopped)
            return
        }
        guard let idx = currentIndex else {
            cancelCrossfadeIfNeeded()
            currentIndex = 0
            loadAndScheduleCurrentTrack(autoPlay: autoPlay)
            return
        }
        var newIndex = idx + direction
        if newIndex >= queue.count {
            newIndex = wrap ? 0 : queue.count
        } else if newIndex < 0 {
            newIndex = wrap ? queue.count - 1 : -1
        }
        if newIndex < 0 || newIndex >= queue.count {
            // [RAMP-DEBUG] Diagnostic — chasing "first Play after a fresh
            // launch does a slow reload from 0:00 instead of just resuming
            // the restored position/track", per playInternal()'s own
            // nil-currentIndex fallback (see its comment). If this fires
            // during that repro, it's the direct cause: something called
            // advance() past the end of the queue (a stray natural-
            // completion, e.g.) sometime between restore finishing and
            // Play being tapped, clearing currentIndex in the background
            // with nothing visibly wrong on screen since nothing was
            // playing yet to visibly stop.
            debugLog("[RAMP-DEBUG] advance(): newIndex \(newIndex) out of bounds (queue.count=\(queue.count), from idx=\(idx), direction=\(direction), wrap=\(wrap)) — clearing currentIndex")
            cancelCrossfadeIfNeeded()
            currentIndex = nil
            killDyingNode(); activeNode.stop()
            setState(.ended)
            return
        }

        // Pressing Next/Previous while a crossfade is still running used to
        // fall through to a hard cut (a crossfade can't start while one is
        // running). Finish the running one at its current level first, then
        // fade onward from there.
        let crossfadeDuration = isManualSkip ? crossfadeDurationSkipSeconds : crossfadeDurationEndOfTrackSeconds
        // Added: guard against the INCOMING track itself being too short for
        // the configured crossfade duration to make sense on — e.g.
        // crossfading over 4s into a 3s clip means the crossfade is still
        // ramping up after the track has already naturally ended.
        // scheduleCrossfadeLeadIn already guards the OUTGOING side (won't
        // even arm the lead-in timer if too little of the current track is
        // left — see its own fireIn > 0.1 check); this is the missing other
        // half. Minimum: the incoming track needs to be at least double the
        // crossfade duration, same "double the longest duration" rule
        // requested for ramping generally.
        let incomingDuration = queue[newIndex].duration ?? 0
        let incomingLongEnough = incomingDuration <= 0 || incomingDuration >= crossfadeDuration * 2
        // B1: plain (non-manual) advances also respect a play/resume ramp-in.
        let rampInProgress = !isManualSkip && rampInProgressInCrossfadeWindow()
        if rampInProgress, crossfadeEnabled, crossfadeDuration > 0.05, incomingLongEnough, autoPlay, !isCrossfading, state == .playing {
            let left = max(0, currentDurationSeconds() - currentPositionSeconds())
            debugLog(String(format: "[RAMP] resume landed in the crossfade window (left %.2fs): crossfade skipped, plain advance with ramp", left))
        }
        // Real bug found here: this used to require direction == 1, so the
        // Previous button could never crossfade at all, even with it on —
        // it always did a plain cut. startCrossfade(toIndex:duration:)
        // itself has no notion of direction at all — it just crossfades
        // from whatever's currently playing to queue[toIndex] — so nothing
        // about going backward is actually unsupported by the mechanism;
        // this condition was just never opened up for it. direction == -1
        // can only ever reach advance() from a manual Previous press
        // (fireCrossfadeLeadIn, the only caller for the natural
        // end-of-track case, always passes direction: 1), so this doesn't
        // need an isManualSkip check alongside it to stay scoped correctly.
        if !rampInProgress, !suppressCrossfade, crossfadeEnabled, crossfadeDuration > 0.05, incomingLongEnough, autoPlay, (direction == 1 || direction == -1), !isCrossfading, state == .playing {
            currentIndex = newIndex
            crossfadeSelfLoop = false
            startCrossfade(toIndex: newIndex, duration: crossfadeDuration, why: "advance()", skipDirection: direction, manual: isManualSkip, naturalEnd: !isManualSkip)
            return
        }

        currentIndex = newIndex
        loadAndScheduleCurrentTrack(autoPlay: autoPlay, skipDirection: direction)
    }

    // MARK: - Crossfade

    // Crossfades run for seconds, during which JS can legitimately add or
    // remove queue entries (top-ups, removals, shuffle). The index captured
    // when the crossfade began then points at a DIFFERENT slot, and using it
    // blindly overwrote that slot with this track's stale copy (wrong
    // title/cover, duplicate entries) and announced the wrong index to JS.
    // Resolve the slot by identity (qid, then song id) instead, closest to
    // currentIndex, and only ever patch the measured duration into it.
    private func liveIndex(for track: Track, hint: Int) -> Int {
        if hint >= 0, hint < queue.count, queue[hint].id == track.id, queue[hint].qid == track.qid { return hint }
        var best: Int? = nil
        for (i, t) in queue.enumerated() where t.id == track.id && (track.qid == nil || t.qid == track.qid) {
            if best == nil { best = i; continue }
            let ref = currentIndex ?? hint
            if abs(i - ref) < abs(best! - ref) { best = i }
        }
        return best ?? hint
    }

    private func commitMeasuredDuration(_ duration: Double, for track: Track, hint: Int) -> Int {
        let live = liveIndex(for: track, hint: hint)
        if live >= 0, live < queue.count, queue[live].id == track.id { queue[live].duration = duration }
        return live
    }

    private func startCrossfade(toIndex idx: Int, duration: Double, why: String = "", skipDirection: Int = 1, manual: Bool = false, naturalEnd: Bool = false) {
        crossfadeIsManual = manual
        crossfadeIsNaturalEnd = naturalEnd
        if rampInProgressInCrossfadeWindow() {
            debugLog(String(format: "[RAMP] crossfade took over the ramp-in (len %.2fs)", duration))
        }
        // The length of the song fading OUT (currentIndex already points at the incoming one, so the queue cannot say).
        let fromDuration = currentDurationSeconds()
        debugLog("[XFADE] starting (\(why)): position=\(String(format: "%.2f", currentPositionSeconds()))s of \(String(format: "%.2f", fromDuration))s, duration=\(String(format: "%.2f", duration))s, to index \(idx)")
        abortScratch()   // a song change during a scratch ends the scratch (no two songs at once)
        guard idx >= 0, idx < queue.count else { return }
        // Whichever path got here (manual skip via advance(), or the early
        // lead-in timer for a natural end), a crossfade is now genuinely
        // starting — any OTHER still-pending lead-in timer (there
        // shouldn't be one, but belt-and-suspenders again) is now stale.
        crossfadeLeadTimer?.invalidate()
        crossfadeLeadTimer = nil
        // Real bug found here — the other half of the gap rampVolume/
        // setVolume's own "if isCrossfading { settleCrossfadeToIncoming() }"
        // fix covers: THAT fix stops a JS ramp from colliding with a
        // crossfade already running. This is the reverse case — a JS ramp
        // (most commonly: resume's ramp-in, from tapping Play shortly after
        // pausing) that's still actively ticking via its own native Timer
        // the moment a crossfade STARTS, e.g. this fires autonomously from
        // the natural end-of-track lead-in timer without any JS
        // involvement at all, so JS's own lock has no way to have deferred
        // it. Nothing here ever stopped that ramp's Timer before this
        // function started driving the SAME node's volume via its own
        // crossfadeFadeTimer in runCrossfade below — two independent
        // Timers on outgoingNode.volume, exactly the same class of bug as
        // rampVolume/setVolume's fix, just starting from the opposite
        // side. Matches "playing ramps up, then overlaps with the ramp out
        // at the end of the song" — a resume tapped close enough to a
        // track's end that its ramp-in hadn't finished yet when the
        // natural crossfade lead-in fired on its own. Cancelling first
        // also means outgoingVolumeStart, captured right after, reflects
        // wherever the ramp had actually gotten to and stays accurate
        // instead of going stale the moment a still-running ramp keeps
        // moving it after this snapshot.
        if let climbing = rampInFlightTarget, climbing > volume { volume = climbing }
        cancelActiveRampLocked()
        // The JS fade-in is what normally lifts the cold-start mute (it waits for the
        // node to really start). Cancelling it here, with the mute still held, left the
        // output muted for good: a song resumed a few seconds from its end (after
        // connecting Bluetooth) went straight into the crossfade, the mixer stayed at 0
        // and only the silence watchdog fixed it, 9 s later. Lift it ourselves, after
        // the node has started, exactly like the ramp would have.
        if coldMuteHeld {
            let nodeWait: TimeInterval = nodeStartPlannedAt.map { max(0, $0.timeIntervalSinceNow + 0.06) } ?? 0
            releaseColdStartMute(after: coldLiftDelay + nodeWait)
        }
        // Forget the previous crossfade's incoming file. Until runCrossfade sets
        // it again (after the async load below), a settle call must see "nothing
        // loaded yet" instead of the stale file from an earlier crossfade.
        crossfadeIncomingFile = nil
        crossfadeIncomingIndex = nil
        let track = queue[idx]
        let outgoingNode = activeNode!
        let incomingNode = idleNode
        let outgoingVolumeStart = outgoingNode.volume

        playbackToken &+= 1
        let token = playbackToken
        crossfadeOwnerToken = token
        isCrossfading = true

        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            do {
                let file = try AVAudioFile(forReading: track.url)
                // Analysis (when either feature is on) runs here, off the
                // main thread, same reasoning as the file open itself —
                // doing this synchronously in runCrossfade below would
                // block the main thread on first-time PCM sampling for a
                // file that hasn't been cached yet.
                let analysis: FileAnalysis? = (self?.silenceTrimEnabled == true || (self?.betweenTrackNormEnabled == true && track.replayGainDb == nil))
                    ? self?.analyzeFile(file, path: track.url.path) : nil
                DispatchQueue.main.async {
                    guard let self = self, token == self.playbackToken else {
                        // [RAMP-DEBUG] Diagnostic only, no behavior change —
                        // logging this rather than acting on it. Real
                        // question this answers: does a resume tapped close
                        // to a track's end (ramp-in still active) cause
                        // playbackToken to get bumped AGAIN before this
                        // crossfade's own async load finishes, abandoning
                        // it here with nothing left driving playback
                        // forward (the outgoing node's OWN completion
                        // callback was already invalidated by THIS
                        // crossfade's own earlier token bump above, and
                        // nothing here replaces it)? That's the leading
                        // theory for "pause then resume, overlaps the
                        // natural crossfade out, then position runs past
                        // the track's length forever until you skip or tap
                        // another song." Deliberately NOT adding a fallback
                        // load here yet — a token mismatch is supposed to
                        // mean something else already took over and is
                        // responsible for its own scheduling; blindly
                        // rescheduling here risks fighting whatever that is
                        // instead. Confirm from this log first.
                        self?.debugLog("[RAMP-DEBUG] startCrossfade: ABANDONED — token changed during async load/analysis (superseded, or the exact stuck-forever bug)")
                        // Only clear the flag if no newer crossfade has taken it over meanwhile: a stale
                        // completion used to switch a NEWER, running crossfade's flag off (skip storms).
                        if let me = self, me.crossfadeOwnerToken == token { me.isCrossfading = false }
                        return
                    }
                    // Real bug found here (Eric: songs needing Silence Trim
                    // "didn't handle crossfade... properly, mainly when
                    // clicking"): this only ever pulled gainCorrection out
                    // of the analysis — leadInSeconds/trailingCutSeconds
                    // were computed (when Silence Trim is on) and then just
                    // discarded, so crossfading INTO a track with a
                    // silence-trimmed lead-in used to fade all the way up
                    // to volume 1 over several seconds of literal silence
                    // before any real audio started. Now passed through so
                    // runCrossfade can actually apply the trim, same as a
                    // plain load already does.
                    // The incoming song of a crossfade is cut and timed exactly as before the edge ramps existed (full lead-in cut,
                    // no head ramp): the crossfade itself fades it in from silence, so a second ramp on top would only blur its first
                    // notes. The edge ramps only ever touch the ends of a song that nothing else is fading.
                    let leadIn = self.silenceTrimEnabled ? (analysis?.leadInSeconds ?? 0) : 0
                    let trailingCut = self.silenceTrimEnabled ? (analysis?.playTrailingCut ?? 0) : 0
                    let headRamp = 0.0
                    let tailRamp = self.silenceTrimEnabled ? (analysis?.tailRampSeconds ?? 0) : 0
                    let tailNatural = self.silenceTrimEnabled ? (analysis?.tailIsNaturalFade ?? false) : false
                    // Same gain as the plain load: the song's tag when it has one, else the hearing-weighted match through the
                    // current EQ. With Match Volume off the gain is 1 (the crossfade used to take a saved gain even then).
                    var xfGain: Float = 1.0
                    var xfBands: [Float]? = nil
                    if self.betweenTrackNormEnabled {
                        if let tg = self.tagGain(for: track) { xfGain = tg } else { let m = self.matchedGain(for: analysis); xfGain = m.gain; xfBands = m.bands }
                    }
                    self.crossfadeIncomingLoudnessBands = xfBands
                    self.runCrossfade(file: file, track: track, idx: idx, outgoingNode: outgoingNode, incomingNode: incomingNode, outgoingVolumeStart: outgoingVolumeStart, gainCorrection: xfGain, leadInSeconds: leadIn, trailingCutSeconds: trailingCut, headRampSeconds: headRamp, tailRampSeconds: tailRamp, tailIsNaturalFade: tailNatural, duration: duration, token: token)
                }
            } catch {
                DispatchQueue.main.async {
                    guard let self = self else { return }
                    if self.crossfadeOwnerToken == token { self.isCrossfading = false }
                    NSLog("AudioEngine: crossfade load failed for \(track.url): \(error)")
                    // Falls back to a plain load so playback doesn't just
                    // silently stop because specifically the crossfade
                    // path failed (missing file, unreadable format, etc).
                    // The same direction is carried over, so a missing
                    // Previous target is skipped backward, not forward.
                    guard token == self.playbackToken else { return }
                    self.loadAndScheduleCurrentTrack(autoPlay: true, skipDirection: skipDirection)
                }
            }
        }
    }

    private func runCrossfade(file: AVAudioFile, track: Track, idx: Int, outgoingNode: AVAudioPlayerNode, incomingNode: AVAudioPlayerNode, outgoingVolumeStart: Float, gainCorrection: Float, leadInSeconds: Double, trailingCutSeconds: Double, headRampSeconds: Double, tailRampSeconds: Double, tailIsNaturalFade: Bool, duration requestedDuration: Double, token: UInt64) {
        let sampleRate = file.processingFormat.sampleRate
        // A fade must never be longer than what is left of the song it fades out of. A late start (the next file took a moment
        // to open and analyze) used to leave the old song running out of audio in the middle of the fade, which cut it off
        // instead of fading it. Only matters near a natural end; a skip has far more than a crossfade left.
        var fadeLength = requestedDuration
        do {
            let left = (currentDurationSeconds() - currentPositionSeconds()) / Double(max(0.25, playbackRate))
            // The fade clock starts ~50 ms from now (when the incoming song begins), so the fade needs `requested + 0.05 s` of
            // the old song's audio; 0.02 s margin. A normal lead-in start has exactly that (the timer fires one fade length
            // before the end), so only a really late start (more than a few hundredths short) is shortened.
            let available = left - 0.07
            if currentDurationSeconds() > 1, left.isFinite, available < requestedDuration {
                fadeLength = min(requestedDuration, max(0.12, available))
                if requestedDuration - fadeLength > 0.25 {
                    debugLog(String(format: "[XFADE] late start: %.2fs of the old song left, fade shortened from %.2fs to %.2fs", left, requestedDuration, fadeLength))
                }
            }
        }
        let plannedDuration = fadeLength
        crossfadeStartedAt = Date()
        crossfadeLengthSeconds = plannedDuration
        crossfadeEndedAt = nil
        incomingNode.stop()
        // Same lead-in/trailing-cut math loadAndScheduleCurrentTrack uses —
        // see startCrossfade's comment for why this used to always be
        // startingFrame: 0 / the full file length regardless of Silence
        // Trim.
        let startFrame = AVAudioFramePosition(leadInSeconds * sampleRate)
        let trailingCutFrames = AVAudioFramePosition(trailingCutSeconds * sampleRate)
        let frameCount = AVAudioFrameCount(max(0, file.length - startFrame - trailingCutFrames))
        scheduleTrimmedSegment(on: incomingNode, file: file, startFrame: startFrame, frameCount: frameCount,
                               headFrames: AVAudioFrameCount(headRampSeconds * sampleRate),
                               tailFrames: AVAudioFrameCount(tailRampSeconds * sampleRate)) { [weak self] in
            DispatchQueue.main.async {
                self?.handlePlaybackCompleted(token: token)
            }
        }
        incomingNode.volume = 0
        if !engine.isRunning {
            try? startEngineFresh()
        }
        activateSession()
        // Same stale-level race as the first-play pop: the node's volume was
        // written only moments before play(), and the first render slice
        // can still carry an old level (the first crossfade after launch is
        // the one that sounds like a pop). Starting the incoming node a few
        // ms later lets the fade curve's own first values land before any
        // audio does. 50ms of slip on a multi-second crossfade is not
        // audible.
        debugLog(String(format: "[XFADE] arm: outgoingTrailingCut=%.2fs", currentTrailingCutSeconds))
        // The outgoing level is only held when the old song is really about to end by itself (its own fade-out does the
        // fading). A skip in the middle of a song must fade it out like any other song, or it is heard cut off at full level.
        let outgoingLeftSeconds = (currentDurationSeconds() - currentPositionSeconds()) / Double(max(0.25, playbackRate))
        let holdOutgoing = currentTailIsNaturalFade && !crossfadeIsManual && outgoingLeftSeconds.isFinite && outgoingLeftSeconds <= plannedDuration + 0.6
        if holdOutgoing {
            debugLog("[XFADE] outgoing has a natural fade, outgoing level held")
        }
        debugLog(String(format: "[POP] crossfade arm: duration=%.1fs leadIn=%.2fs incomingVol=%.3f outgoingVol=%.3f mixerVol=%.3f", plannedDuration, leadInSeconds, incomingNode.volume, outgoingNode.volume, engine.mainMixerNode.outputVolume))
        // 100 volume steps a second (was 25): 40 ms steps were audible as a grainy, uneven fade, more so when the main thread
        // was busy for a moment. The step is always taken from the clock, so a late tick catches up instead of slowing the fade.
        // 250 steps a second now (was 100), run off the main thread; the curve and the clock are unchanged.
        let plannedSteps = max(20, Int(plannedDuration * 250))
        let plannedStepInterval = plannedDuration / Double(plannedSteps)
        // The fade clock starts when the incoming song really starts playing (50 ms after it is scheduled), not when it was
        // scheduled: starting it earlier lowered the old song 50 ms before the new one came in, a small dip every time.
        let handle = CrossfadeFadeHandle()
        handle.updateTiming(duration: plannedDuration, steps: plannedSteps)
        let timerCreatedAt = Date()
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
            guard let self = self, token == self.playbackToken, self.isCrossfading, self.state == .playing else { return }
            if !self.engine.isRunning { try? self.startEngineFresh() }
            incomingNode.play()
            // Only now (after play() returned) is the incoming song's clock really running: start the fade clock here so its
            // first step and the first audio line up. A natural end also re-checks the old song's remaining audio from the
            // outgoing node itself and shortens the fade to min(planned, remaining - 0.08) so its audio outlasts the fade.
            let clockStart = Date()
            let oldRemaining = self.remainingAudioSeconds(on: outgoingNode)
            var actualDuration = plannedDuration
            if self.crossfadeIsNaturalEnd, oldRemaining.isFinite {
                let shortened = min(plannedDuration, oldRemaining - 0.08)
                if shortened < plannedDuration { actualDuration = min(plannedDuration, max(0.12, shortened)) }
            }
            let actualSteps = max(20, Int(actualDuration * 250))
            handle.updateTiming(duration: actualDuration, steps: actualSteps)
            self.crossfadeLengthSeconds = actualDuration
            handle.setClockStart(clockStart)
            let startDelay = clockStart.timeIntervalSince(timerCreatedAt)
            self.debugLog(String(format: "[XFADE] start: start delay=%.3fs (planned 0.05s, late %.3fs), old song remaining=%.2fs, fade=%.2fs of planned %.2fs, steps=%d", startDelay, startDelay - 0.05, oldRemaining, actualDuration, plannedDuration, actualSteps))
            // Tell iOS about the incoming song's position straight away (it
            // extrapolates from there), instead of waiting for the next
            // periodic push or the end of the crossfade.
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                guard let self = self, token == self.playbackToken, self.isCrossfading else { return }
                self.updateNowPlayingInfo()
            }
        }
        // Same between-track gain correction as the plain-load path
        // (finishLoadingTrack) — otherwise a track that needed a gain
        // correction would fade in at the wrong final volume specifically
        // when it arrives via crossfade instead of a plain track change.
        // Computed on the background thread by the caller (startCrossfade),
        // not here — see its comment for why.
        let targetVolume = volume * gainCorrection

        // Mirrored into instance vars so settleCrossfadeToIncoming (called
        // from pauseInternal, a totally different call stack) can complete
        // this handoff early instead of only this closure ever being able
        // to. See that method for the bug this exists to fix — a
        // still-running crossfade timer surviving a pause.
        crossfadeIncomingFile = file
        crossfadeIncomingSampleRate = sampleRate
        crossfadeIncomingTrack = track
        crossfadeIncomingIndex = idx
        crossfadeIncomingNode = incomingNode
        crossfadeIncomingLeadInSeconds = leadInSeconds
        crossfadeIncomingTrailingCutSeconds = trailingCutSeconds
        crossfadeIncomingTailRampSeconds = tailRampSeconds
        crossfadeIncomingTailIsNaturalFade = tailIsNaturalFade
        // The lock screen / car draws its progress bar only once it knows the
        // song's length. The incoming song's length used to be learned only
        // when the crossfade finished, so the bar appeared late. Known now,
        // from the file, before the midpoint update.
        do {
            let incKey = "\(track.id)|\(track.qid ?? "")"
            if sampleRate > 0, lastKnownDurationByKey[incKey] == nil {
                let d = Double(file.length) / sampleRate - trailingCutSeconds
                if d > 1 { lastKnownDurationByKey[incKey] = d }
            }
        }
        crossfadeAnnouncedIncoming = false
        crossfadeTargetVolume = targetVolume
        crossfadeIncomingGainCorrection = gainCorrection

        // Fade controlling both nodes in lockstep, run on crossfadeFadeQueue (off the main thread). The step is always
        // taken from the clock, so a late tick catches up instead of slowing the fade. Equal-power curve: outgoing
        // follows cos(t*pi/2), incoming sin(t*pi/2), so the combined loudness stays constant through the fade.
        // The halfway moment (title/art/lock screen switch) and the handover at the end run on the main thread.
        let fadeSource = DispatchSource.makeTimerSource(flags: .strict, queue: crossfadeFadeQueue)
        handle.attach(fadeSource)
        fadeSource.schedule(deadline: .now() + plannedStepInterval, repeating: plannedStepInterval, leeway: .milliseconds(1))
        fadeSource.setEventHandler { [weak self, weak handle] in
            guard let self = self, let handle = handle else { return }
            if token != self.playbackToken { handle.cancel(); return }
            handle.lock.lock()
            if handle.isCancelledLocked || handle.finished { handle.lock.unlock(); return }
            if handle.clockStart == nil {
                // The incoming song has not started yet. If it never does (the start was refused), do not wait forever.
                if Date().timeIntervalSince(timerCreatedAt) < 0.4 { handle.lock.unlock(); return }
                handle.clockStart = Date()
            }
            // Timing (fade length and step count) may have been adjusted at the moment the incoming song really started.
            let steps = max(1, handle.totalSteps)
            let stepInterval = handle.stepInterval > 0 ? handle.stepInterval : 0.004
            let clockStep = Int(Date().timeIntervalSince(handle.clockStart!) / stepInterval)
            handle.step = min(steps, max(handle.step, clockStep))
            let currentStep = handle.step
            let t = Float(currentStep) / Float(steps)
            let angle = t * .pi / 2
            // A song whose own ending is already a fade does not get a
            // second, stacked fade-out: hold its level and let the recording
            // finish the fade itself.
            outgoingNode.volume = holdOutgoing ? outgoingVolumeStart : (outgoingVolumeStart * cos(angle))
            incomingNode.volume = self.crossfadeTargetVolume * sin(angle)   // read live: a fade-in asked for mid-crossfade can raise it
            let wantMid = !handle.midpointSent && currentStep >= steps / 2
            if wantMid { handle.midpointSent = true }
            let isDone = currentStep >= steps
            if isDone { handle.finished = true }
            let fadeClockStart = handle.clockStart ?? Date()
            handle.lock.unlock()

            if wantMid {
                DispatchQueue.main.async { [weak self] in
                    guard let self = self, token == self.playbackToken, !handle.isCancelled else { return }
                // Flag first, event second: JS asks for the position the moment it hears the
                // event, and must be told about the incoming song, not the outgoing one.
                self.crossfadeAnnouncedIncoming = true
                if !self.crossfadeSelfLoop {
                    // The incoming song's own position, from its render clock (never the outgoing song's).
                    var incomingPos = leadInSeconds + max(0, Date().timeIntervalSince(fadeClockStart)) * Double(max(0.25, self.playbackRate))
                    if let pt = self.safePlayerTime(incomingNode), pt.sampleRate > 0 {
                        incomingPos = leadInSeconds + Double(pt.sampleTime) / pt.sampleRate
                    }
                    self.sendEvent(withName: "PlaybackTrackChanged", body: self.trackChangedBody(index: self.liveIndex(for: track, hint: idx), track: track, position: incomingPos, duration: Double(file.length) / sampleRate - trailingCutSeconds))
                }
                // The lock screen / Bluetooth display switches to the new
                // song now too (same moment as the in-app display).
                self.updateNowPlayingInfo()
                }
            }

            if isDone {
                DispatchQueue.main.async { [weak self] in
                    guard let self = self, token == self.playbackToken, !handle.isCancelled else { return }
                    handle.cancel()
                    self.crossfadeFadeTimer = nil
                // Read the OUTGOING node directly: after the midpoint
                // announcement currentPositionSeconds() already describes
                // the incoming song.
                var outgoingPos = self.segmentStartOffsetSeconds
                if let pt = self.safePlayerTime(outgoingNode), pt.sampleRate > 0 {
                    outgoingPos = self.segmentStartOffsetSeconds + Double(pt.sampleTime) / pt.sampleRate
                }
                // The outgoing song's own end. (currentDurationSeconds() already names the incoming song here, which made
                // this log line report nonsense such as "diff -50".)
                let audibleEnd = self.currentFile.map { max(0, Double($0.length) / self.currentFileSampleRate - self.currentTrailingCutSeconds) } ?? 0
                outgoingNode.stop()
                outgoingNode.volume = 0

                self.activeNode = incomingNode
                self.isCrossfading = false
                self.crossfadeEndedAt = Date()
                self.crossfadeStartedAt = nil
                self.currentFile = file
                self.activeNodeTrack = track
                self.currentFileSampleRate = sampleRate
                self.crossfadeAnnouncedIncoming = false
                // Same fix as setVolume()/finishLoadingTrack — keeps the
                // INCOMING track's own gain correction in effect for
                // whatever setVolume() calls come after the crossfade
                // finishes, instead of leaving whatever the outgoing
                // track's correction happened to be.
                self.currentGainCorrection = gainCorrection
                self.currentLoudnessBands = self.crossfadeIncomingLoudnessBands
                // Now applies the incoming track's real trim (see
                // startCrossfade/runCrossfade above) instead of always
                // resetting to 0 — this is that same value, just kept
                // through to the moment the incoming node actually becomes
                // `current`, matching what a plain load already does at an
                // equivalent point (loadAndScheduleCurrentTrack).
                self.currentTrailingCutSeconds = trailingCutSeconds
                self.currentTailRampSeconds = tailRampSeconds
                self.currentTailIsNaturalFade = tailIsNaturalFade
                self.segmentStartOffsetSeconds = leadInSeconds
                self.frozenPositionSeconds = nil
                // The incoming node has already been playing for the whole crossfade. Use its own clock as the
                // fallback if it stops reporting a render time for a frame right at the handoff — otherwise
                // getProgress answers 0:00 for that frame and the bar visibly snaps back at the end of a song.
                var incomingNow = leadInSeconds + self.crossfadeLengthSeconds * Double(max(0.25, self.playbackRate))
                if let pt = self.safePlayerTime(incomingNode), pt.sampleRate > 0 {
                    incomingNow = leadInSeconds + Double(pt.sampleTime) / pt.sampleRate
                }
                self.lastLivePositionSeconds = incomingNow
                self.lastLivePositionAt = Date()
                self.lastLiveIsReading = true
                self.debugLog(String(format: "[XFADE] done: outgoing pos=%.2f audibleEnd=%.2f (diff %.2f), incoming pos=%.2f", outgoingPos, audibleEnd, audibleEnd - outgoingPos, incomingNow))
                self.crossfadeIncomingFile = nil
                self.crossfadeIncomingTrack = nil
                self.crossfadeIncomingIndex = nil
                self.crossfadeIncomingNode = nil

                // Same fix as loadAndScheduleCurrentTrack's equivalent —
                // always trust the just-measured real duration over
                // whatever JS/tag value was there, not just when nil.
                let measuredDur = Double(file.length) / sampleRate - trailingCutSeconds
                let liveIdx = self.commitMeasuredDuration(measuredDur, for: track, hint: idx)

                if !self.crossfadeSelfLoop {
                    self.sendEvent(withName: "PlaybackTrackChanged", body: ["nextTrack": liveIdx, "tagDur": track.duration ?? 0, "engineDur": measuredDur, "durDone": true])
                }
                self.crossfadeSelfLoop = false
                self.setState(.playing)
                self.startProgressTimer()
                // Handoff just completed — this crossfade's job is done,
                // arm the NEXT one for whatever's now playing (idx here
                // IS the current track already, currentIndex was updated
                // when this crossfade started).
                self.scheduleCrossfadeLeadIn()
                if let queued = self.queuedSkipDirection {
                    self.queuedSkipDirection = nil
                    DispatchQueue.main.async { [weak self] in
                        guard let self = self, self.state == .playing, !self.isCrossfading else { return }
                        if queued > 0 { self.skipToNextInternal() } else { self.skipToPreviousInternal() }
                    }
                }
                }
            }
        }
        crossfadeFadeTimer = handle
        fadeSource.resume()
    }

    private func startProgressTimer() {
        progressTimer?.invalidate()
        // Real bug found here: this timer's interval was whatever App.js's
        // progressUpdateEventInterval configured — 1 full second. That's
        // also exactly what feeds checkRampWindow in PlaybackService.js
        // (its NATURAL END-OF-TRACK ramp-out trigger watches for
        // `remaining <= ramp` on every PlaybackProgressUpdated). Ramp
        // durations go as low as 1s on the settings sliders — at 1s
        // polling resolution, a 1-2s ramp window can easily get caught
        // late (say, 0.3s of a 1s window left by the time the next check
        // happens), which then computes a barely-there fade duration and
        // reads as "cuts off early, genuinely zero ramping." This is
        // probabilistic depending on exactly where in the 1s polling cycle
        // the track happens to cross into the window — matches "only
        // sometimes, ~1/3 defective" closely. Firing this timer itself
        // every 0.25s instead (hardcoded here, decoupled from the
        // JS-configurable interval below) gives checkRampWindow 4x the
        // resolution to catch that window accurately, and incidentally
        // sharpens the same precision play-count crediting depends on
        // (also fed by this same event, unrelated to this specific bug).
        // updateNowPlayingInfo() below is throttled separately so this
        // doesn't also mean hammering MPNowPlayingInfoCenter 4x as often —
        // Apple's API isn't meant for sub-second update rates regardless
        // of how often position itself needs checking.
        let tickInterval = min(progressIntervalSeconds, 0.25)
        let nowPlayingInfoEveryNTicks = max(1, Int((progressIntervalSeconds / tickInterval).rounded()))
        var tickCount = 0
        progressTimer = Timer.scheduledTimer(withTimeInterval: tickInterval, repeats: true) { [weak self] _ in
            guard let self = self, self.state == .playing else { return }
            let position = max(0, self.currentPositionSeconds())
            // Now shares getProgress's currentDurationSeconds() helper —
            // includes the crossfade-mid-announcement branch too, see its
            // comment.
            let duration = self.currentDurationSeconds()
            let who = self.progressTrackIdentity()
            self.sendEvent(withName: "PlaybackProgressUpdated", body: [
                "position": position,
                "duration": duration,
                "buffered": duration, // local files: fully "buffered" once loaded, no network buffering to report
                "id": who.id,
                "qid": who.qid,
            ])
            self.savePlaybackSnapshot()
            tickCount += 1
            guard tickCount % nowPlayingInfoEveryNTicks == 0 else { return }
            // Real bug found here: updateNowPlayingInfo() only ever ran
            // from setState() — i.e. only on play/pause/track-change, never
            // while just sitting there playing. iOS DOES extrapolate the
            // lock screen's displayed elapsed time on its own between
            // updates (using the elapsed/rate it was last given), but that
            // extrapolation has no way to know about anything that isn't a
            // full state transition — a seek, a ramp landing mid-track, a
            // between-track gain correction, engine drift after a route
            // change. Any of those leaves the OS-side clock and the app's
            // own JS-polled position quietly diverging until the next real
            // state change resyncs them, which reads exactly as "iOS
            // players and our player are desynced." Throttled to roughly
            // once a second (see nowPlayingInfoEveryNTicks above) rather
            // than every 0.25s tick — keeps both sides re-anchored
            // continuously without calling this more than Apple's API is
            // meant for.
            self.updateNowPlayingInfo()
        }
        // Also run while a list is being dragged (the default run loop mode pauses during touch scrolling,
        // which froze progress readings and the saved position). The fade and ramp timers already do this.
        if let t = progressTimer { RunLoop.main.add(t, forMode: .common) }
    }

    // MARK: - Cold-start pop guard

    // The first play after launch, after a Bluetooth/route change, or after
    // sitting paused for a while can produce a one-off pop as the EQ,
    // normalizer and output hardware come alive at the same instant audio
    // starts. The JS ramp-in can't cover it (it fades the player node, which
    // is upstream of that). So on a cold start the very last stage, the main
    // mixer, is held at 0 for a moment and then eased back up, hiding the
    // wake-up before anything reaches the speaker. Normal warm plays are
    // untouched.
    private var outputIsCold: Bool = true
    private var lastAudibleAt: Date? = nil
    private var coldStartToken: Int = 0

    // Set when the output was disturbed from outside (a device connected or
    // disconnected, another app took over). The first play after that holds
    // the engine running in silence a little longer before the song starts, so
    // the output hardware (a DAC, Bluetooth, IEMs) is fully awake first. Cleared
    // once that first play has used it.
    private var coldWakeExtra: Bool = false
    private func markOutputCold() { outputIsCold = true }

    // The pop on the first play (and after a route change) was measured from a
    // screen recording: a full-scale burst about 25ms long at the instant
    // playback starts, before the fade-in, then a clean ramp. That is the
    // first slice of real song audio going out at a STALE node gain (the old
    // 0.4 level, plus the EQ pre-amp, clipping) because the node was told
    // "volume 0" only a few milliseconds before play(), less than one render
    // slice, so the mixer had not applied it yet. Giving the gain a moment to
    // land before play() starts removes the burst.
    private var pendingPlayToken: Int = 0
    private let gainSettleDelay: TimeInterval = 0.08

    // When the node is due to start (set while its start is being held back, e.g.
    // for a waking device). A fade-in and the lifting of the cold-start mute both
    // wait for it, so the mute never opens before the first sound has gone out.
    private var nodeStartPlannedAt: Date? = nil

    private func startActiveNodeAfterGainSettles(needsSettle: Bool) {
        pendingPlayToken += 1
        if !needsSettle {
            nodeStartPlannedAt = nil
            playNodeWithMicroFade()
            return
        }
        let token = pendingPlayToken
        // A Bluetooth link takes a few hundred ms to wake; starting the song only
        // after that keeps the first notes from being swallowed.
        let btExtra: TimeInterval = (coldMuteHeld && isBluetoothOutput()) ? 0.4 : 0
        let wakeExtra: TimeInterval = (coldMuteHeld && coldWakeExtra) ? 0.5 : 0   // after another app or a route change; was 0.3, a pop was still heard
        if coldMuteHeld { coldWakeExtra = false }
        nodeStartPlannedAt = Date().addingTimeInterval(gainSettleDelay + max(btExtra, wakeExtra))
        DispatchQueue.main.asyncAfter(deadline: .now() + gainSettleDelay + max(btExtra, wakeExtra)) { [weak self] in
            guard let self = self, token == self.pendingPlayToken, self.state == .playing else { return }
            self.nodeStartPlannedAt = nil
            // Belt and braces: a fade-in must start from true silence. If JS
            // asked for volume 0, write it again right before the node
            // starts so nothing else can have left a stale level on it.
            if !self.isCrossfading, self.volume < 0.02 {
                self.activeNode.volume = 0
            }
            self.debugLog(String(format: "[POP] node starts: nodeVol=%.3f mixerVol=%.3f muteHeld=%@", self.activeNode.volume, self.engine.mainMixerNode.outputVolume, self.coldMuteHeld ? "true" : "false"))
            self.playNodeWithMicroFade()
        }
    }

    // Starting a song (or resuming) at full level in the middle of a wave is
    // itself a click. Without a fade-in of its own, the node starts from
    // silence and reaches its level over about 30 ms. A fade-in from JS
    // (volume near 0) is left alone.
    private func playNodeWithMicroFade() {
        let wanted = volume * currentGainCorrection
        guard !isCrossfading, volume >= 0.02, wanted > 0.02 else {
            // A fade-in from JS is coming (volume ~0): the node must never start at a stale level.
            if !isCrossfading, volume < 0.02 { activeNode.volume = volume * currentGainCorrection }
            activeNode.play()
            return
        }
        activeNode.volume = 0
        activeNode.play()
        // After the output has been asleep (a cold start) with no fade-in from
        // JS, the song comes up over ~250ms instead of ~30ms, so it never
        // arrives at full level in one step.
        let cold = coldMuteHeld
        // Many small steps: a handful of big ones is a staircase, and every stair is a click.
        let steps = cold ? 50 : 32
        let stepSec = cold ? 0.005 : 0.002
        // The level this fade was armed for. Each step used to recompute its
        // target from whatever self.volume was AT THAT MOMENT, so anything
        // that wrote the volume while the steps were still running (JS
        // starting its own fade for a pause, a crossfade, a device-loss fade)
        // got a LOWer level written back underneath it on the next step,
        // audible as a pop/dip mid-fade. Now the first sign of another writer
        // ends this fade instead of fighting it.
        let armedVolume = volume
        for i in 1...steps {
            DispatchQueue.main.asyncAfter(deadline: .now() + stepSec * Double(i)) { [weak self] in
                guard let self = self, self.state == .playing, !self.isCrossfading, !self.scratchActive,
                      self.volume >= 0.02, abs(self.volume - armedVolume) < 0.0001 else { return }
                self.activeNode.volume = self.volume * self.currentGainCorrection * Float(i) / Float(steps)
            }
        }
    }

    // True while the main mixer is being held at 0 for a cold start. The
    // pop on the first play lined up with the moment this mute lifted on a
    // fixed timer (about 0.33s after play), which is also the moment the
    // JS fade-in begins, so leftover level on the node leaked through for
    // one render slice. The mute is now released by the fade-in itself,
    // only after the node has been written to 0 and a moment has passed,
    // with a timer only as a fallback for plays that have no fade-in.
    private var coldMuteHeld: Bool = false
    // When JS last set the volume to ~0 (the first step of every fade-in).
    private var lastZeroVolumeAt: Date? = nil

    // B1: true while a play/resume ramp-in is starting or under way, so an
    // automatic crossfade must step aside and let the normal Audio Ramp run.
    private func rampInProgressInCrossfadeWindow() -> Bool {
        if rampInFlightTarget != nil || coldMuteHeld { return true }
        if let z = lastZeroVolumeAt, Date().timeIntervalSince(z) < 3 { return true }
        return false
    }

    // The mute lifts in a few short steps (was 8 x 15 ms) and a fade-in waits for
    // the whole lift to finish before it starts, so the ramp is heard in full.
    private let coldLiftSteps = 24
    private let coldLiftStepSec: TimeInterval = 0.0025
    private let coldLiftDelay: TimeInterval = 0.05

    private func releaseColdStartMute(after delay: TimeInterval) {
        guard coldMuteHeld else { return }
        coldMuteHeld = false
        debugLog(String(format: "[POP] cold-start mute lifts in %.2fs: nodeVol=%.3f nodePlaying=%@ mixerVol=%.2f", delay, activeNode.volume, activeNode.isPlaying ? "true" : "false", engine.mainMixerNode.outputVolume))
        let token = coldStartToken
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, token == self.coldStartToken else { return }
            let steps = self.coldLiftSteps
            for i in 1...steps {
                DispatchQueue.main.asyncAfter(deadline: .now() + self.coldLiftStepSec * Double(i)) { [weak self] in
                    guard let self = self, token == self.coldStartToken else { return }
                    self.engine.mainMixerNode.outputVolume = Float(i) / Float(steps)
                }
            }
        }
    }

    private func isBluetoothOutput() -> Bool {
        AVAudioSession.sharedInstance().currentRoute.outputs.contains { $0.portType == .bluetoothA2DP || $0.portType == .bluetoothLE || $0.portType == .bluetoothHFP }
    }

    @discardableResult
    private func beginColdStartMuteIfNeeded() -> Bool {
        // Still playing means the output is warm, however long ago play was pressed.
        if !outputIsCold, state != .playing, let last = lastAudibleAt, Date().timeIntervalSince(last) > 4 { outputIsCold = true }
        guard outputIsCold else { return false }
        outputIsCold = false
        coldStartToken += 1
        let token = coldStartToken
        let mixer = engine.mainMixerNode
        mixer.outputVolume = 0
        coldMuteHeld = true
        // A fade-in is coming if JS just set the volume to 0: wait for it
        // (it releases the mute itself). Otherwise keep the old short hold.
        let rampExpected = lastZeroVolumeAt.map { Date().timeIntervalSince($0) < 3 } ?? false
        debugLog(String(format: "[POP] cold-start mute holds the mixer: nodeVol=%.3f mixerVol=%.2f rampExpected=%@ nodePlaying=%@", activeNode.volume, mixer.outputVolume, rampExpected ? "true" : "false", activeNode.isPlaying ? "true" : "false"))
        let fallback: TimeInterval = rampExpected ? 1.5 : (isBluetoothOutput() ? 0.75 : 0.15)
        DispatchQueue.main.asyncAfter(deadline: .now() + fallback) { [weak self] in
            guard let self = self, token == self.coldStartToken else { return }
            self.releaseColdStartMute(after: 0)
        }
        return true
    }

    // Set when the song that is playing was replaced by a newer copy of itself (an import).
    // The loaded audio is the old file, so Play does nothing until a song is chosen or skipped to.
    private var playBlockedAfterReplace = false

    private func playInternal() {
        if playBlockedAfterReplace {
            debugLog("[REPLACE] play ignored: the song was replaced, pick or skip to a song first")
            return
        }
        interruptionActive = false   // a play press takes the sound back
        // After a long pause (hours) iOS may have dropped the Now Playing entry, and a plain write then is
        // not picked up: no lock screen player, Control Center and the car frozen. Claim it afresh.
        if state != .playing, let last = lastAudibleAt, Date().timeIntervalSince(last) > 120 { needsNowPlayingReclaim = true }
        deviceLossFadeToken &+= 1   // a play cancels a device-loss fade-out that is still under way
        // and puts the level back. It is the level JS last asked for, not the level the node had before the
        // fade: when JS had set 0 for a fade-in, the old value put the node back at full level and the
        // song started loud, then dropped to 0 when the ramp began a moment later.
        if deviceLossBaseVol != nil { activeNode.volume = volume * currentGainCorrection; deviceLossBaseVol = nil }
        guard currentIndex != nil else {
            if !queue.isEmpty {
                currentIndex = 0
                loadAndScheduleCurrentTrack(autoPlay: true)
            }
            return
        }
        // The song scheduled before a route change may be gone: load it again
        // at the same position (this also starts playback) instead of
        // playing nothing. Cleared by any load that has happened since.
        if state != .playing, !isCrossfading, let stale = staleScheduleToken, stale == playbackToken {
            staleScheduleToken = nil
            let resumeAt = max(0, frozenPositionSeconds ?? currentPositionSeconds())
            debugLog(String(format: "[POS] resuming after the output was lost: reloading at %.2fs (held position %@)", resumeAt, frozenPositionSeconds.map { String(format: "%.2f", $0) } ?? "none"))
            // This restart of the output (session on again, engine started, song loaded again) went
            // without the cold-start mute the normal play path has, so the restart could be heard as a
            // pop: a Play from Control Center after the output had gone away (car, headphones) popped,
            // then the fade-in began from silence. The mute lets go by itself (fallback timer, or the
            // ramp's own release).
            _ = beginColdStartMuteIfNeeded()
            activateSession()
            if !engine.isRunning { try? startEngineFresh() }
            loadAndScheduleCurrentTrack(startAtSeconds: resumeAt, autoPlay: true, announceChange: false)
            scheduleSilenceWatchdog()
            return
        }
        let coldStart = beginColdStartMuteIfNeeded()
        activateSession()
        // frozenPositionSeconds is deliberately NOT cleared here: it keeps
        // the position steady until the node reports a real render time
        // (see currentPositionSeconds).
        // Real bug: unlike finishLoadingTrack and runCrossfade (both check
        // this before calling play()), this never checked whether `engine`
        // itself was actually running before telling the node to play.
        // Calling AVAudioPlayerNode.play() while the ENGINE isn't running
        // marks the node as wanting to play but produces no audio at all —
        // state still flips to .playing (everything downstream looks
        // correct), it's just silent. handleRouteChange pauses/restarts the
        // engine on a Bluetooth connect or route change and only logs if
        // that restart throws, with nothing to retry it afterward — so a
        // failed restart there leaves the engine permanently not-running
        // until this guard exists. That matches "doesn't unpause once
        // fading finishes" exactly: any pause→play cycle after that silent
        // failure hits this same path, fade timing or not.
        if !engine.isRunning {
            try? startEngineFresh()
        }
        pauseReassertToken += 1
        lastAudibleAt = Date()
        setState(.playing)
        scheduleSilenceWatchdog()
        startActiveNodeAfterGainSettles(needsSettle: coldStart || activeNode.volume < 0.02)
        // Resume — reschedule the lead-in timer from the CURRENT position,
        // not whatever was left when it was invalidated on pause below.
        scheduleCrossfadeLeadIn()
    }

    // Tells iOS "paused" again a few times after a pause has finished.
    // Control Center was reverting to "playing" after a pause while the lock
    // screen stayed paused, so a single paused update right at the pause is
    // not trusted to stick. Each repeat only fires if we are still paused,
    // and does nothing if playback resumed in the meantime.
    private var pauseReassertToken: Int = 0
    private func reassertPausedToSystem() {
        pauseReassertToken += 1
        let token = pauseReassertToken
        for delay in [0.25, 0.8, 2.0, 4.0] {
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self = self, token == self.pauseReassertToken else { return }
                guard self.state == .paused, self.displayedAsPaused != false else { return }
                self.updateNowPlayingInfo()
                MPNowPlayingInfoCenter.default().playbackState = .paused
                self.debugLog("[NP] re-sent paused to iOS after \(delay)s")
            }
        }
    }

    // Drops an in-progress scratch without resuming from it (a pause, stop
    // or track change arrived mid-scratch). The playhead stays where the
    // normal player had it; the disc's later scratchEnd then finds nothing
    // to end.
    private func abortScratch() {
        guard scratchActive else { return }
        stopScratchRefillTimer()
        scratchCore.release()
        scratchActive = false
        timePitchNode.bypass = abs(playbackRate - 1) < 0.001
        if state == .playing { activeNode.volume = volume * currentGainCorrection }
    }

    private func pauseInternal() {
        silenceWatchdogToken &+= 1
        abortScratch()
        // Freeze the real position for display while paused — activeNode's
        // lastRenderTime/playerTime go nil/stale once paused, so
        // currentPositionSeconds() needs a snapshot to fall back to.
        //
        // Real bug found here: this used to overwrite
        // segmentStartOffsetSeconds itself with that snapshot.
        // segmentStartOffsetSeconds is the ORIGIN a scheduled segment's
        // playerTime is measured relative to — that origin does NOT change
        // across a plain pause/resume (nothing gets rescheduled; the same
        // segment just keeps counting from its original start once resumed,
        // playerTime included). Overwriting it added the elapsed-at-pause
        // time a SECOND time on top of playerTime's own already-correct
        // count the moment playback resumed — e.g. pausing at 60s set
        // segmentStartOffsetSeconds to 60, and on resume playerTime
        // continued reporting ~60s+ on its own (it was never reset), so
        // currentPositionSeconds() read 60 + 60+ instead of just 60+. That's
        // exactly "hitting play jumps forward greatly" — and identical
        // in-app or via a remote/lock-screen Play, since both go through
        // this same pause/resume path. Storing the snapshot separately
        // instead leaves segmentStartOffsetSeconds untouched, so resuming
        // counts correctly from the same original origin it always had.
        //
        // Real bug found here: this never checked for an in-progress
        // crossfade at all. activeNode.pause() below only ever paused the
        // OUTGOING node — the crossfade's own fade timer (a completely
        // separate Timer, not touched by anything in this method) kept
        // running regardless, still actively fading the INCOMING node
        // in — meaning that node kept audibly PLAYING, volume still
        // climbing, for however much of the crossfade duration was left
        // after pause was pressed. That alone is "audio keeps playing
        // after pause with crossfade on." Combine it with JS's OWN
        // pause-ramp (fadeVol, which assumes a fresh 1→0 start and calls
        // setVolume() repeatedly) fighting over the SAME outgoing node's
        // volume property at the same time as the crossfade timer's own
        // per-step write to it, and the result is exactly "ramping up
        // then down" — two independent fades landing conflicting values
        // on the same node in whatever order their timers happened to
        // fire. settleCrossfadeToIncoming ends the crossfade immediately
        // (promoting the incoming node to activeNode) so everything below then
        // operates on ONE settled node instead of two nodes mid-fight.
        // snapToFull: false, the incoming song keeps whatever level the
        // crossfade had already faded it to, instead of being stepped up to
        // full volume for the instant between this call and the pause below,
        // which was audible as a blip right as pause was pressed. Nothing
        // needs that level kept: the resume path rebuilds the node's volume
        // from the engine's own volume (playNodeWithMicroFade), and JS's
        // ramp-in writes it from zero anyway.
        if isCrossfading { settleCrossfadeToIncoming(snapToFull: false) }
        lastAudibleAt = Date()
        pendingPlayToken += 1
        frozenPositionSeconds = currentPositionSeconds()
        killDyingNode()
        activeNode.pause()
        setState(.paused)
        savePlaybackSnapshot(force: true)
        reassertPausedToSystem()
        // Stop the audio hardware too, not just the player node. With the
        // engine left running, iOS still sees the app producing output
        // (silence) and Control Center flips back to "playing" a moment
        // after a pause. Pausing the engine keeps the node's scheduled
        // audio (same as the route-change restart does); playInternal
        // starts it again. The next start is treated as cold so the
        // restart cannot click.
        if engine.isRunning {
            engine.pause()
        }
        markOutputCold()
        // Don't let a natural-end crossfade fire while paused — playInternal
        // reschedules it from wherever playback actually resumes.
        crossfadeLeadTimer?.invalidate()
        crossfadeLeadTimer = nil
    }

    // See pauseInternal's comment above for the bug this fixes — and
    // seekWithinCurrentTrack's, which had the SAME underlying problem for a
    // different reason: seeking used to call the plain
    // cancelCrossfadeIfNeeded(), which stops both crossfade nodes but never
    // promotes the incoming one, leaving activeNode/currentFile pointing at
    // the OUTGOING track while currentIndex already said the incoming one —
    // seeking then rescheduled the WRONG file entirely, while the UI (bound
    // to currentIndex) showed the seek having moved. That's "using the
    // progress bar with crossfade doesn't work at all, it's just visuals."
    // This brings an in-progress crossfade to its completed state
    // immediately instead — the outgoing node stops, the incoming node
    // (already playing) is promoted to activeNode at full target volume,
    // same bookkeeping runCrossfade's own completion does on a normal
    // finish — so whatever called this can then operate on ONE consistent,
    // already-correct node instead of stale crossfade leftovers.
    // `snapToFull: false` leaves the incoming song at whatever level the
    // crossfade had already faded it to instead of jumping it to full
    // volume. The jump was audible as a loud blip whenever anything (a JS
    // fade, a volume write) landed in the middle of a crossfade.
    private func settleCrossfadeToIncoming(snapToFull: Bool = true, fadeOutOutgoing: Bool = false) {
        guard isCrossfading else { return }
        queuedSkipDirection = nil
        crossfadeFadeTimer?.cancel()
        crossfadeFadeTimer = nil
        guard let outgoingNode = activeNode, let file = crossfadeIncomingFile, let idx = crossfadeIncomingIndex else {
            // The crossfade was still on its async file-load (started in
            // startCrossfade, hasn't reached runCrossfade yet) when this
            // ran — nothing to hand off to yet. Bumping the token here is
            // what actually stops it: startCrossfade's completion checks
            // `token == self.playbackToken` before ever calling
            // incomingNode.play(), so without this the load would still
            // complete a moment later and start playing anyway, ignoring
            // whatever just interrupted it (pause or seek).
            playbackToken &+= 1
            isCrossfading = false
            crossfadeStartedAt = nil
            crossfadeEndedAt = Date()
            crossfadeIncomingNode = nil
            crossfadeAnnouncedIncoming = false
            // The incoming song was still being opened, so nothing has changed audibly: the song on the
            // player is still the old one. currentIndex had already moved on to the next slot, which made
            // the queue skip a song after a pause/resume in this moment. Point it back at what is playing.
            if let t = activeNodeTrack { currentIndex = liveIndex(for: t, hint: currentIndex ?? 0) }
            return
        }
        // The node the crossfade is really using. idleNode is worked out fresh and can name a DIFFERENT node
        // (e.g. a fading-out node finished meanwhile and sorts first): the real incoming node then kept playing
        // on its own while the seek started a second copy of the same song on the wrong node.
        let incomingNode = crossfadeIncomingNode ?? idleNode
        if fadeOutOutgoing { handOffToDyingNode(outgoingNode, seconds: 1.2) } else { outgoingNode.stop(); outgoingNode.volume = 0 }
        if snapToFull { incomingNode.volume = crossfadeTargetVolume }

        activeNode = incomingNode
        isCrossfading = false
        crossfadeStartedAt = nil
        crossfadeEndedAt = Date()
        // runCrossfade starts the incoming node on a 50ms delay (its own
        // comment explains why), and that closure bails the moment
        // isCrossfading is false, which is exactly the state this just
        // created. So a pause or a seek landing inside that window used to
        // hand off to a node that had never been started: state, currentFile
        // and currentIndex all said the incoming song was playing while
        // nothing actually was, and the position then ran on past the end of
        // the track with nothing left to finish it. Started here if it is
        // still idle (a no-op in the normal case, where it is already playing).
        if state == .playing, !incomingNode.isPlaying {
            if !engine.isRunning { try? startEngineFresh() }
            incomingNode.play()
        }
        // Same fix as runCrossfade's own handoff — keeps the INCOMING
        // track's gain correction in effect for setVolume() calls after
        // this (a pause or seek interrupting the crossfade), instead of
        // leaving whatever the outgoing track's correction was.
        currentGainCorrection = crossfadeIncomingGainCorrection
        currentLoudnessBands = crossfadeIncomingLoudnessBands
        currentFile = file
        currentFileSampleRate = crossfadeIncomingSampleRate
        // Now uses the incoming track's real lead-in/trailing-cut instead
        // of always 0 — same fix as runCrossfade's own handoff, needed here
        // too since a pause or seek landing mid-crossfade completes the
        // handoff through this function instead.
        segmentStartOffsetSeconds = crossfadeIncomingLeadInSeconds
        currentTrailingCutSeconds = crossfadeIncomingTrailingCutSeconds
        currentTailRampSeconds = crossfadeIncomingTailRampSeconds
        currentTailIsNaturalFade = crossfadeIncomingTailIsNaturalFade
        // Same handoff fallback as runCrossfade: keep the incoming node's already-elapsed position as the reading
        // instead of letting the new segment origin (often 0:00) show for a frame when the node has no render time.
        var incomingNow = crossfadeIncomingLeadInSeconds
        if let pt = safePlayerTime(incomingNode), pt.sampleRate > 0 {
            incomingNow = crossfadeIncomingLeadInSeconds + Double(pt.sampleTime) / pt.sampleRate
        }
        lastLivePositionSeconds = incomingNow
        lastLivePositionAt = Date()
        lastLiveIsReading = true

        if let incomingTrack = crossfadeIncomingTrack {
            activeNodeTrack = incomingTrack
            // Same fix as loadAndScheduleCurrentTrack's equivalent —
            // always trust the just-measured real duration over whatever
            // JS/tag value was there, not just when nil.
            let measuredDur = Double(file.length) / crossfadeIncomingSampleRate - crossfadeIncomingTrailingCutSeconds
            let liveIdx = commitMeasuredDuration(measuredDur, for: incomingTrack, hint: idx)
            // Covers landing here before runCrossfade's own halfway-point
            // announcement ever fired - JS still needs to know the track
            // changed. Harmless if it already fired; JS de-dupes by queue
            // slot (see PlaybackContext.js's PlaybackTrackChanged listener).
            if !crossfadeSelfLoop {
                sendEvent(withName: "PlaybackTrackChanged", body: ["nextTrack": liveIdx, "tagDur": incomingTrack.duration ?? 0, "engineDur": measuredDur, "durDone": true])
            }
        }
        crossfadeSelfLoop = false

        crossfadeIncomingFile = nil
        crossfadeIncomingTrack = nil
        crossfadeIncomingIndex = nil
        crossfadeIncomingNode = nil
        crossfadeAnnouncedIncoming = false
    }

    private func stopInternal() {
        silenceWatchdogToken &+= 1
        abortScratch()
        cancelCrossfadeIfNeeded()
        crossfadeLeadTimer?.invalidate()
        crossfadeLeadTimer = nil
        playbackToken &+= 1
        killDyingNode(); activeNode.stop()
        progressTimer?.invalidate()
        setState(.stopped)
        // Speculative fix, lower confidence than most of this file's other
        // comments — for "sometimes the songs pop when clicking them",
        // separate from the (already-fixed) very-first-play-after-launch
        // pop: this used to deactivateSession() here, on every natural
        // queue-end/stop, while the app stays open. Reactivating a session
        // (activateSession(), called at the start of the next play/skip/
        // load) is its own hardware I/O route event — the same class of
        // thing that causes the first-play pop init now avoids by keeping
        // the engine warm continuously. Deactivating here just to
        // re-activate moments later, the next time the user taps
        // something, pays that same cost repeatedly instead of once.
        // Genuinely deactivating when the app is about to die is still
        // handled — see handleAppWillTerminate above. Not deactivating on
        // every in-app stop is the same "stay warm while the app is
        // alive" philosophy as the engine already gets, just not
        // confirmed against a device the way that fix was.
    }

    // A crossfade's first half: the song on screen is still the outgoing one. A skip
    // here is ignored, not queued, so one tap at the end of a song can never also
    // skip the next one. Past the halfway point (crossfadeAnnouncedIncoming) skips
    // queue as before. Covers the short async load before the fade timer starts too.
    // Every abandon and failure path already resets isCrossfading to false, so this
    // cannot stay true on its own.
    private var isCrossfadeFirstHalf: Bool {
        isCrossfading && !crossfadeAnnouncedIncoming && !crossfadeIsManual
    }

    @objc(getCrossfadeFirstHalf:rejecter:)
    func getCrossfadeFirstHalf(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(isCrossfadeFirstHalf)
    }

    // 0 = no crossfade running, 1 = first half (taps and skips are ignored), 2 = second half (they wait for the end).
    @objc(getCrossfadePhase:rejecter:)
    func getCrossfadePhase(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(isCrossfadeFirstHalf ? 1 : (isCrossfading ? 2 : 0))
    }

    private func skipToNextInternal() {
        if isCrossfadeFirstHalf {
            debugLog("[SKIP] NEXT ignored: first half of a crossfade")
            return
        }
        if isCrossfading, !(crossfadeIsManual && crossfadeEnabled && crossfadeDurationSkipSeconds > 0.05 && state == .playing) {
            queuedSkipDirection = 1
            debugLog("[RAMP-DEBUG] skip NEXT arrived mid-crossfade, queued until it finishes")
            return
        }
        // Next while paused only changes the song: it stays paused (JS ramps the song in only when it was playing).
        advance(direction: 1, wrap: repeatMode == .queue, autoPlay: state == .playing, isManualSkip: true)
    }

    private func skipToPreviousInternal() {
        if isCrossfadeFirstHalf {
            debugLog("[SKIP] PREVIOUS ignored: first half of a crossfade")
            return
        }
        if isCrossfading, !(crossfadeIsManual && crossfadeEnabled && crossfadeDurationSkipSeconds > 0.05 && state == .playing) {
            queuedSkipDirection = -1
            debugLog("[RAMP-DEBUG] skip PREVIOUS arrived mid-crossfade, queued until it finishes")
            return
        }
        advance(direction: -1, wrap: repeatMode == .queue, autoPlay: state == .playing, isManualSkip: true)
    }

    // MARK: - Exposed methods (mirrors RNTP's method names/shapes)

    @objc(setupPlayer:resolver:rejecter:)
    func setupPlayer(_ options: NSDictionary, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        // minBuffer/maxBuffer from RNTP don't have a direct AVAudioEngine
        // equivalent for local-file playback (those were about network
        // streaming buffer windows) — accepted here for call-site
        // compatibility and otherwise ignored. Flag if this app ever
        // plays anything non-local.
        resolve(nil)
    }

    @objc(updateOptions:resolver:rejecter:)
    func updateOptions(_ options: NSDictionary, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        if let interval = options["progressUpdateEventInterval"] as? Double {
            progressIntervalSeconds = interval
        }
        // capabilities / compactCapabilities: MPRemoteCommandCenter targets
        // are already registered unconditionally in
        // configureRemoteCommandCenter(). Selectively enabling/disabling
        // per the `capabilities` array is a straightforward follow-up
        // (`.isEnabled = false` per command) if this app ever needs fewer
        // than all five — not done yet since App.js currently requests
        // all five anyway.
        resolve(nil)
    }

    @objc(add:insertBeforeIndex:resolver:rejecter:)
    func add(_ tracks: [NSDictionary], insertBeforeIndex: NSNumber?, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let parsed = tracks.compactMap { Track(dict: $0) }
        if let idx = insertBeforeIndex?.intValue, idx >= 0, idx <= queue.count {
            queue.insert(contentsOf: parsed, at: idx)
            if let current = currentIndex, idx <= current {
                currentIndex = current + parsed.count
            }
        } else {
            queue.append(contentsOf: parsed)
        }
        resolve(nil)
    }

    // Index-based, matching RNTP's actual remove(indexes) — same reasoning
    // as skip above: every call site passes an index (`TrackPlayer.remove
    // (realIndex)`), and id-based matching breaks the moment a song is
    // queued more than once. Removing by index also needs currentIndex
    // shifted for whichever removed slots sat before it — process from
    // highest index to lowest so earlier removals don't shift the meaning
    // of indexes still waiting to be removed.
    @objc(remove:resolver:rejecter:)
    func remove(_ indexes: [NSNumber], resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let sorted = Array(Set(indexes.map { $0.intValue }.filter { $0 >= 0 && $0 < queue.count })).sorted(by: >)   // a repeated index must not remove a second, different song
        for idx in sorted {
            queue.remove(at: idx)
            if let current = currentIndex {
                if idx < current {
                    currentIndex = current - 1
                } else if idx == current {
                    // Removing the currently-playing slot itself — not a
                    // case PlaybackContext.js's existing call sites
                    // trigger today (removeFromQueue only ever targets
                    // realIndex values after currentIndex), but handled
                    // rather than left to silently corrupt state if
                    // something ever does hit this path.
                    debugLog("[RAMP-DEBUG] remove(): removing the CURRENT index (\(current)) itself — clearing currentIndex. If this fires unexpectedly during a repro, a call site is hitting this \"shouldn't happen today\" path.")
                    currentIndex = nil
                }
            }
        }
        resolve(nil)
    }

    @objc(removeUpcomingTracks:rejecter:)
    func removeUpcomingTracks(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        if let idx = currentIndex, idx >= 0, idx + 1 <= queue.count {
            queue.removeSubrange((idx + 1)...)
            if queue.count == idx { /* nothing after current, no-op */ }
        }
        resolve(nil)
    }

    // Index-based, matching RNTP's actual skip(index) — every existing call
    // site in PlaybackService.js/PlaybackContext.js already passes a queue
    // index (e.g. `TrackPlayer.skip(realIndex)`), never an id. Matching by
    // id here would also independently be wrong for a duplicated song (the
    // same song genuinely queued twice, which this app's priority-queue
    // design explicitly relies on being able to do) — firstIndex(where:)
    // would always resolve to whichever copy comes first, not necessarily
    // the one actually being tapped. Both problems disappear by taking the
    // index directly instead of searching for it.
    @objc(skip:resolver:rejecter:)
    func skip(_ index: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        abortScratch()   // a song change during a scratch ends the scratch (no two songs at once)
        let idx = index.intValue
        guard idx >= 0, idx < queue.count else {
            resolve(nil)
            return
        }
        // Real bug found here: this always hard-cancelled any crossfade
        // and force-reloaded, regardless of the Crossfade setting —
        // jumping straight to an arbitrary song in the queue (tapping it
        // in a song list, or in the Up Next sheet) never crossfaded even
        // with Crossfade on and something already playing, unlike a
        // plain next/previous skip. startCrossfade(toIndex:duration:) is
        // already index-agnostic (advance() below only ever calls it for
        // idx+1, but it works for any target still in the current
        // queue), so route through it here too under the same conditions
        // a manual skip uses.
        // Tapping a song while a crossfade is already running used to hard-stop
        // both players (cancelCrossfadeIfNeeded) and cold-start the new song,
        // which cut the fade off dead. Instead the running fade is brought to
        // its current state (the song fading in is kept at the level it had
        // reached, nothing jumps) and a fresh crossfade from there to the
        // tapped song starts straight away.
        if crossfadeEnabled, crossfadeDurationSkipSeconds > 0.05, isCrossfading, state == .playing, idx != currentIndex {
            settleCrossfadeToIncoming(snapToFull: false, fadeOutOutgoing: true)
        }
        if crossfadeEnabled, crossfadeDurationSkipSeconds > 0.05, !isCrossfading, state == .playing, idx != currentIndex {
            currentIndex = idx
            startCrossfade(toIndex: idx, duration: crossfadeDurationSkipSeconds, why: "skip()", manual: true)
            resolve(nil)
            return
        }
        cancelCrossfadeIfNeeded()
        currentIndex = idx
        loadAndScheduleCurrentTrack(autoPlay: true)
        resolve(nil)
    }

    // Real bug found here (still-reported "queues the song but then just
    // goes straight to it, no crossfade" after the JS-side transition lock
    // added for this same symptom in an earlier round): that JS lock only
    // ever blocked JS's OWN natural-end-of-track polling from interleaving
    // with primeQueueForTransition's insert->skip->remove sequence — it has
    // no way to touch THIS side's completely independent natural-end
    // detection (startProgressTimer's tick -> handlePlaybackCompleted ->
    // advance()), which runs regardless of any JS lock. If the outgoing
    // song happens to hit its own real end natively in the narrow window
    // between JS deciding "crossfade should apply here" and its skip()
    // call actually landing, state/currentIndex can have already moved by
    // the time skip() re-derives its own crossfade decision from current
    // state — silently falling through to the hard-cut branch instead,
    // even though every precondition was genuinely true when JS checked.
    // primeQueueForTransition already verifies crossfade should apply
    // before it ever gets here; having skip() re-verify the exact same
    // thing again after an async gap is exactly what leaves the opening
    // for state to shift in between. This bypasses that re-check entirely
    // and goes straight to the same startCrossfade() skip() would have
    // used — correct precisely because the caller already confirmed
    // everything moments ago, not despite it.
    @objc(crossfadeToIndex:duration:resolver:rejecter:)
    func crossfadeToIndex(_ index: NSNumber, duration: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        abortScratch()   // a song change during a scratch ends the scratch (no two songs at once)
        let idx = index.intValue
        guard idx >= 0, idx < queue.count else { resolve(nil); return }
        // Tapping a song while a crossfade is already running: starting a
        // second crossfade on top used the song fading IN as the "idle" player
        // and stopped it dead. Bring the running fade to its current state
        // first (nothing jumps), then fade from there to the tapped song.
        if isCrossfading { settleCrossfadeToIncoming(snapToFull: false, fadeOutOutgoing: true) }
        // Same song again (Previous restarting it, or tapping the song that is
        // already playing): the song fades into its own start. It is not a
        // track change, so no change event is sent for it.
        crossfadeSelfLoop = (idx == currentIndex)
        currentIndex = idx
        startCrossfade(toIndex: idx, duration: duration.doubleValue, why: "crossfadeToIndex from JS")
        resolve(nil)
    }

    // Real bug found here (there wasn't a fix for it before — this method
    // didn't exist): restoreSession (PlaybackContext.js, cold app launch)
    // had no way to get a specific track actually loaded/cued without
    // ALSO forcing playback. skip() is the only other way to make
    // loadAndScheduleCurrentTrack run, and it hardcodes autoPlay: true —
    // using it here would blast audio the instant the app opens, every
    // time. seekTo()'s own "not loaded yet" fallback looks like it should
    // cover this (it calls loadAndScheduleCurrentTrack when currentFile is
    // nil), but that fallback requires currentIndex to ALREADY be set —
    // and at a cold launch, after primeNativeQueue's reset()+add(),
    // nothing had EVER set it. The whole restore chain (primeNativeQueue →
    // wait for a real duration → seekTo → its fallback → loadAndSchedule
    // CurrentTrack) was a dead end: loadAndScheduleCurrentTrack's own guard
    // (`guard let idx = currentIndex ... else { setState(.stopped); return }`)
    // silently no-ops whenever currentIndex is nil, so cold-launch restore
    // never actually loaded a file — the getProgress() duration-polling
    // loop in restoreSession would just spin for its full 4s timeout doing
    // nothing, and the very first tap of the plain Play button afterward
    // (playInternal's own nil-currentIndex fallback) would start the
    // native queue's index 0 from 0:00, NOT last.position, regardless of
    // which track/position was actually being restored. This is
    // deliberately its own method rather than adding an autoPlay param to
    // skip() — skip()'s every other call site (manual skip, jumpToQueueIndex,
    // primeQueueForTransition's crossfade branch) legitimately wants the
    // existing always-autoplay behavior and its crossfade handling; a
    // cold-launch restore should never crossfade (nothing was already
    // playing) and needs autoPlay controllable, so a separate, simpler
    // method is lower-risk than changing skip()'s signature/behavior for
    // every existing caller.
    @objc(load:autoPlay:resolver:rejecter:)
    func load(_ index: NSNumber, autoPlay: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let idx = index.intValue
        guard idx >= 0, idx < queue.count else { resolve(nil); return }
        cancelCrossfadeIfNeeded()
        currentIndex = idx
        loadAndScheduleCurrentTrack(autoPlay: autoPlay.boolValue)
        resolve(nil)
    }

    // Sets suppressNextCrossfade (see its declaration for the full
    // reasoning) — called from JS immediately before skipToNext/Previous
    // whenever JS has already decided this specific skip should be a plain
    // JS-driven ramp, not native's own crossfade.
    @objc(setSuppressNextCrossfade:resolver:rejecter:)
    func setSuppressNextCrossfade(_ v: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        suppressNextCrossfade = v.boolValue
        suppressNextCrossfadeAt = v.boolValue ? Date() : nil
        resolve(nil)
    }

    @objc(skipToNext:rejecter:)
    func skipToNext(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        skipToNextInternal()
        resolve(nil)
    }

    @objc(skipToPrevious:rejecter:)
    func skipToPrevious(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        skipToPreviousInternal()
        resolve(nil)
    }

    @objc(getQueue:rejecter:)
    func getQueue(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(queue.map { $0.toDict() })
    }

    // Index-based, matching RNTP's actual getCurrentTrack() — it returns
    // the QUEUE INDEX, not the track's id. PlaybackContext.js does
    // arithmetic directly on this value everywhere (currentIndex + 1,
    // queue[currentIndex], realIndex <= currentIndex, ...) — returning the
    // id here instead would silently break essentially all of that math
    // the moment this module got wired in, not just this one call site.
    @objc(getCurrentTrack:rejecter:)
    func getCurrentTrack(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(currentIndex.map { NSNumber(value: $0) })
    }

    @objc(reset:rejecter:)
    func reset(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        // [RAMP-DEBUG] Diagnostic — same chase as advance()'s. If this
        // fires between a fresh launch's restore finishing and the first
        // Play tap, something called reset() in that window (a stray
        // fresh-song-tap sequence, e.g.) and that's the direct cause of
        // the slow-reload-from-0:00 bug this session's log already
        // narrowed down to a nil currentIndex.
        debugLog("[RAMP-DEBUG] reset() called — clearing queue and currentIndex (was \(currentIndex.map(String.init) ?? "nil"), queue had \(queue.count) tracks)")
        stopInternal()
        queue.removeAll()
        currentIndex = nil
        activeNodeTrack = nil
        // A reset clears the Now Playing entry (nil + stopped) and iOS can drop us as the player;
        // the play that follows (a new song or playlist started) claims it afresh.
        needsNowPlayingReclaim = true
        sendEvent(withName: "PlaybackTrackChanged", body: ["nextTrack": NSNull()])
        resolve(nil)
    }

    // Swaps queue entries for a song that was replaced by a newer copy (an import of the same
    // title + artist). Every slot holding the old song (played, current or upcoming) now holds
    // the new file, keeping the slot's own id (`qid`). If the CURRENT slot was swapped, the audio
    // already loaded is the old file, so Play is ignored until a song is loaded again.
    // pairs: [{ oldId: String, track: {id, url, ...} }]
    @objc(replaceTracks:resolver:rejecter:)
    func replaceTracks(_ pairs: [NSDictionary], resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        var swappedCurrent = false
        for pair in pairs {
            guard let oldId = pair["oldId"] as? String,
                  let dict = pair["track"] as? NSDictionary,
                  let fresh = Track(dict: dict) else { continue }
            for i in queue.indices where queue[i].id == oldId {
                var t = fresh
                t.qid = queue[i].qid
                queue[i] = t
                if i == currentIndex { swappedCurrent = true }
                if let ci = currentIndex, i == ci + 1 { debugLog("[REPLACE] the slot right after the playing song was swapped (isCrossfading=\(isCrossfading))") }
            }
            let oldPrefix = oldId + "|"
            let staleDur = lastKnownDurationByKey.keys.filter { $0.hasPrefix(oldPrefix) }
            for k in staleDur { lastKnownDurationByKey.removeValue(forKey: k) }
            let staleArt = embeddedArtworkCache.keys.filter { $0.hasPrefix(oldPrefix) }
            for k in staleArt {
                embeddedArtworkCache.removeValue(forKey: k)
                embeddedArtworkAttempted.remove(k)
                embeddedArtworkFailed.remove(k)
            }
            artworkOverrideById.removeValue(forKey: oldId)
            artistOverrideById.removeValue(forKey: oldId)
        }
        if swappedCurrent {
            playBlockedAfterReplace = true
            debugLog("[REPLACE] current song swapped for a newer copy: Play is ignored until a song is loaded")
        }
        resolve(nil)
    }

    // Index-based, matching RNTP's real updateMetadataForTrack(index,
    // metadata) — PlaybackContext.js already calls this with the queue
    // index it just resolved (`TrackPlayer.updateMetadataForTrack(idx,
    // {artwork: uri})`), not an id. Same class of mismatch as
    // getCurrentTrack/skip/remove above.
    @objc(updateMetadataForTrack:metadata:resolver:rejecter:)
    func updateMetadataForTrack(_ index: NSNumber, metadata: NSDictionary, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let idx = index.intValue
        guard idx >= 0, idx < queue.count else {
            resolve(nil)
            return
        }
        var track = queue[idx]
        // The caller names the song it means. If the queue has shifted since it
        // looked, the slot now holds a different song: change nothing, so one
        // song never gets another's artist or cover.
        if let wantQid = metadata["_qid"] as? String, !wantQid.isEmpty, let haveQid = track.qid, haveQid != wantQid { resolve(nil); return }
        if let wantId = metadata["id"] as? String, !wantId.isEmpty, track.id != wantId { resolve(nil); return }
        if let title = metadata["title"] as? String { track.title = title }
        if let artist = metadata["artist"] as? String {
            track.artist = artist
            artistOverrideById[track.id] = artist
        }
        if let album = metadata["album"] as? String { track.album = album }
        if let artwork = metadata["artwork"] as? String {
            track.artwork = artwork
            artworkOverrideById[track.id] = artwork
        }
        queue[idx] = track
        if idx == currentIndex { updateNowPlayingInfo() }
        resolve(nil)
    }

    // Writes a downscaled JPEG copy of an image (longest side = maxPixel).
    // iOS empties React Native's decoded-image cache every time the app goes
    // to the background, so every cover had to be decoded again from its
    // full-size file on return, which is the blank-then-fill flash on lists.
    // A ~160px copy decodes near-instantly, so lists use those; the same
    // helper makes a screen-sized copy of the custom background.
    @objc(makeThumbnail:destPath:maxPixel:resolver:rejecter:)
    func makeThumbnail(_ src: String, destPath dest: String, maxPixel: NSNumber, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.global(qos: .utility).async {
            func plainPath(_ p: String) -> String {
                if p.hasPrefix("file://"), let u = URL(string: p) { return u.path }
                return p
            }
            var srcPath = plainPath(src)
            let destPathPlain = plainPath(dest)
            if !FileManager.default.fileExists(atPath: srcPath),
               let range = srcPath.range(of: "/Documents/"),
               let realDocs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first {
                srcPath = realDocs.appendingPathComponent(String(srcPath[range.upperBound...])).path
            }
            guard let source = CGImageSourceCreateWithURL(URL(fileURLWithPath: srcPath) as CFURL, nil) else {
                resolve(false)
                return
            }
            let options: [CFString: Any] = [
                kCGImageSourceCreateThumbnailFromImageAlways: true,
                kCGImageSourceCreateThumbnailWithTransform: true,
                kCGImageSourceShouldCacheImmediately: true,
                kCGImageSourceThumbnailMaxPixelSize: maxPixel.intValue,
            ]
            guard let cg = CGImageSourceCreateThumbnailAtIndex(source, 0, options as CFDictionary),
                  let data = UIImage(cgImage: cg).jpegData(compressionQuality: 0.85) else {
                resolve(false)
                return
            }
            do {
                try FileManager.default.createDirectory(atPath: (destPathPlain as NSString).deletingLastPathComponent, withIntermediateDirectories: true, attributes: nil)
                try data.write(to: URL(fileURLWithPath: destPathPlain), options: .atomic)
                resolve(true)
            } catch {
                resolve(false)
            }
        }
    }

    // Copies `length` bytes of a file, starting at `offset`, into a new file, a megabyte at a time.
    // Used for big embedded cover pictures: they never have to exist as one big string in JS.
    @objc(copyFileRange:offset:length:destPath:resolver:rejecter:)
    func copyFileRange(_ src: String, offset: NSNumber, length: NSNumber, destPath dest: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.global(qos: .utility).async {
            func plainPath(_ p: String) -> String {
                if p.hasPrefix("file://"), let u = URL(string: p) { return u.path }
                return p
            }
            let fm = FileManager.default
            var srcPath = plainPath(src)
            let destPlain = plainPath(dest)
            if !fm.fileExists(atPath: srcPath),
               let range = srcPath.range(of: "/Documents/"),
               let realDocs = fm.urls(for: .documentDirectory, in: .userDomainMask).first {
                srcPath = realDocs.appendingPathComponent(String(srcPath[range.upperBound...])).path
            }
            let start = offset.int64Value
            var remaining = length.int64Value
            guard start >= 0, remaining > 0, let input = FileHandle(forReadingAtPath: srcPath) else {
                resolve(false)
                return
            }
            let tmp = destPlain + ".part"
            var ok = true
            do {
                try fm.createDirectory(atPath: (destPlain as NSString).deletingLastPathComponent, withIntermediateDirectories: true, attributes: nil)
                fm.createFile(atPath: tmp, contents: nil, attributes: nil)
                guard let output = FileHandle(forWritingAtPath: tmp) else {
                    try? input.close()
                    resolve(false)
                    return
                }
                try input.seek(toOffset: UInt64(start))
                while remaining > 0 && ok {
                    autoreleasepool {
                        do {
                            let want = Int(min(remaining, 1_048_576))
                            guard let data = try input.read(upToCount: want), !data.isEmpty else { ok = false; return }
                            try output.write(contentsOf: data)
                            remaining -= Int64(data.count)
                        } catch { ok = false }
                    }
                }
                try? output.close()
            } catch {
                ok = false
            }
            try? input.close()
            if ok {
                try? fm.removeItem(atPath: destPlain)
                do { try fm.moveItem(atPath: tmp, toPath: destPlain); resolve(true) } catch { try? fm.removeItem(atPath: tmp); resolve(false) }
            } else {
                try? fm.removeItem(atPath: tmp)
                resolve(false)
            }
        }
    }

    @objc(play:rejecter:)
    func play(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        playInternal()
        resolve(nil)
    }

    @objc(pause:rejecter:)
    func pause(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        // With the pause ramp off the sound used to be cut mid-wave (a click).
        // A very short fade (about 70 ms) hides it; when the ramp already took
        // the volume to zero this goes straight to the pause.
        if state == .playing, !isCrossfading, !scratchActive, activeNode.volume > 0.05 {
            fadeOutThenPause(completion: { resolve(nil) })
        } else {
            pauseInternal()
            resolve(nil)
        }
    }

    @objc(stop:rejecter:)
    func stop(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        stopInternal()
        resolve(nil)
    }

    @objc(setPlaybackRate:resolver:rejecter:)
    func setPlaybackRate(_ rate: NSNumber, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { resolve(nil); return }
            let r = max(0.25, min(3.0, rate.floatValue))
            self.playbackRate = r
            self.timePitchNode.rate = r
            self.timePitchNode.pitch = 0
            // While scratching the stretch stays off so the scratch sounds like
            // a record; it is applied again when the scratch ends.
            self.timePitchNode.bypass = abs(r - 1) < 0.001 || self.scratchActive
            // The song's end now comes sooner or later in real time.
            if self.state == .playing, !self.isCrossfading { self.scheduleCrossfadeLeadIn() }
            self.updateNowPlayingInfo()
            self.debugLog(String(format: "[RATE] playback speed %.2fx", r))
            resolve(nil)
        }
    }

    // MARK: - DJ disc scratching

    private func ensureScratchNode() -> Bool {
        if scratchNode != nil { return true }
        let sr = engine.mainMixerNode.outputFormat(forBus: 0).sampleRate
        guard let fmt = AVAudioFormat(standardFormatWithSampleRate: sr > 0 ? sr : 44100, channels: 2) else { return false }
        let core = scratchCore
        let node = AVAudioSourceNode(format: fmt) { _, _, frameCount, audioBufferList -> OSStatus in
            let bufs = UnsafeMutableAudioBufferListPointer(audioBufferList)
            let n = Int(frameCount)
            guard core.active, core.left != nil, core.right != nil, core.frames > 4, bufs.count >= 2,
                  let outL = bufs[0].mData?.assumingMemoryBound(to: Float.self),
                  let outR = bufs[1].mData?.assumingMemoryBound(to: Float.self) else {
                for b in bufs { if let d = b.mData { memset(d, 0, Int(b.mDataByteSize)) } }
                return noErr
            }
            var pos = core.pos
            if let pl = core.pendL, let pr = core.pendR, core.pendFrames > 4 {
                core.retiredL = core.left; core.retiredR = core.right
                core.left = pl; core.right = pr
                core.frames = core.pendFrames
                pos -= core.pendShift
                core.windowStart = core.pendStart
                core.pendL = nil; core.pendR = nil; core.pendFrames = 0
            }
            guard let l = core.left, let r = core.right else { return noErr }
            var cur = core.cur
            var g = core.gain
            let tgt = core.target
            let loAbs = core.limitLo
            let gTgt = core.gainTarget
            let hiAbs = core.limitHi
            let fr = max(1, core.fileRate)
            let ws = core.windowStart
            let level = core.level
            let step = core.step
            let maxPos = Double(core.frames - 2)
            let gr = core.gainRate
            var mg = core.motion
            for i in 0..<n {
                // Smoothing: the speed glides toward what the disc asks for
                // (about 10ms) so a finger's jitter does not crackle.
                cur += (tgt - cur) * 0.0018
                g += (gTgt - g) * gr
                // Held still = true silence (not the one sample the disc
                // is parked on, which sounds like a DC click when it starts or stops).
                // During a release/edge ease the speed legitimately crosses
                // zero (backward -> forward); that must not be treated as
                // "held", or the disc dips to silence and clicks back in.
                let mt: Float = core.keepMotion ? 1 : (abs(cur) > 0.02 ? 1 : 0)
                mg += (mt - mg) * 0.003
                var spd = cur
                let absNow = ws + pos / fr
                if spd > 0 {
                    let room = hiAbs - absNow
                    if room <= 0 { spd = 0 } else if room < 0.15 { spd *= Float(room / 0.15) }
                } else if spd < 0 {
                    let room = absNow - loAbs
                    if room <= 0 { spd = 0 } else if room < 0.15 { spd *= Float(room / 0.15) }
                }
                pos += Double(spd) * step
                if pos < 0 { pos = 0 }
                if pos > maxPos { pos = maxPos }
                let i0 = Int(pos)
                let f = Float(pos - Double(i0))
                let a = g * level * mg
                outL[i] = (l[i0] * (1 - f) + l[i0 + 1] * f) * a
                outR[i] = (r[i0] * (1 - f) + r[i0 + 1] * f) * a
            }
            core.pos = pos
            core.cur = cur
            core.gain = g
            core.motion = mg
            return noErr
        }
        engine.attach(node)
        engine.connect(node, to: preMixNode, format: fmt)
        scratchNode = node
        scratchFormat = fmt
        return true
    }

    // A copy of about 24 seconds of the current song around the playing spot,
    // kept ready so scratchBegin does not have to read the file at the touch.
    private struct ScratchPrefetch { var url: URL; var start: Double; var rate: Double; var l: [Float]; var r: [Float] }
    private var scratchCache: ScratchPrefetch? = nil
    private var scratchPrefetching = false
    // Bumped every time a prefetch is started, or when the disc leaves the
    // screen. A background load whose token no longer matches is dropped
    // instead of writing its buffer back into scratchCache, the old code had
    // no way to tell "the disc left and JS asked me to free this memory" from
    // "a newer load is running", so a load already in flight when JS called
    // scratchPrefetch(false) put the whole buffer straight back.
    private var scratchPrefetchToken: Int = 0

    // JS calls this while the disc is on screen (on = true, every few seconds;
    // it only loads when the ready copy no longer covers the playing spot) and
    // once more with on = false when it leaves, which frees the memory.
    @objc(scratchPrefetch:)
    func scratchPrefetch(_ on: NSNumber) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            if !on.boolValue {
                // Leaving the disc: free the memory AND stop the load that
                // might still be running from putting it back (see the token).
                self.scratchPrefetchToken &+= 1
                self.scratchPrefetching = false
                self.scratchCache = nil
                return
            }
            guard !self.scratchActive, !self.scratchLoading, !self.scratchPrefetching, !self.isCrossfading,
                  let idx = self.currentIndex, idx >= 0, idx < self.queue.count, let file = self.currentFile else { return }
            let url = self.queue[idx].url
            let rate = file.processingFormat.sampleRate
            let total = Double(file.length) / rate
            let now = self.currentPositionSeconds()
            guard now >= 1, now <= total - 4 else { return }
            if let c = self.scratchCache, c.url == url, abs(c.rate - rate) < 1 {
                let end = c.start + Double(c.l.count) / rate
                if now - c.start > 5 && end - now > 5 { return }   // still covers the spot with room to spare
            }
            let ws = max(0, now - 12), we = min(total, now + 12)
            self.scratchPrefetchToken &+= 1
            let token = self.scratchPrefetchToken
            self.scratchPrefetching = true
            DispatchQueue.global(qos: .utility).async { [weak self] in
                var out: ScratchPrefetch? = nil
                if let f = try? AVAudioFile(forReading: url) {
                    let count = AVAudioFrameCount(max(0, (we - ws) * rate))
                    f.framePosition = AVAudioFramePosition(ws * rate)
                    if count > 0, let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: count),
                       (try? f.read(into: buf, frameCount: count)) != nil, buf.frameLength > 4, let ch = buf.floatChannelData {
                        let n = Int(buf.frameLength)
                        let chans = Int(buf.format.channelCount)
                        let l = Array(UnsafeBufferPointer(start: ch[0], count: n))
                        let r = Array(UnsafeBufferPointer(start: ch[chans > 1 ? 1 : 0], count: n))
                        out = ScratchPrefetch(url: url, start: ws, rate: rate, l: l, r: r)
                    }
                }
                DispatchQueue.main.async { [weak self] in
                    guard let self = self, token == self.scratchPrefetchToken else { return }
                    self.scratchPrefetching = false
                    if let o = out { self.scratchCache = o }
                }
            }
        }
    }

    // Starts scratching at the current position. Resolves true once audio is
    // ready (false when it cannot start: crossfading, nothing loaded, or too
    // close to the start or end of the song).
    @objc(scratchBegin:rejecter:)
    func scratchBegin(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { resolve(false); return }
            guard !self.scratchActive, !self.scratchLoading, !self.isCrossfading, self.rampInFlightTarget == nil,
                  let idx = self.currentIndex, idx >= 0, idx < self.queue.count,
                  self.state == .playing || self.state == .paused || self.state == .ready,
                  let file = self.currentFile, self.ensureScratchNode() else {
                self.debugLog(String(format: "[SCRATCH] begin refused: active=%@ loading=%@ crossfading=%@ state=%@", self.scratchActive ? "y" : "n", self.scratchLoading ? "y" : "n", self.isCrossfading ? "y" : "n", String(describing: self.state)))
                resolve(false); return
            }
            let track = self.queue[idx]
            let fileRate = file.processingFormat.sampleRate
            let totalSec = Double(file.length) / fileRate
            let now = self.currentPositionSeconds()
            // Native-side backstop for the same rule JS applies.
            if now < 1.0 || now > totalSec - 4.0 {
                self.debugLog(String(format: "[SCRATCH] begin refused: position %.2f of %.2f", now, totalSec))
                resolve(false); return
            }
            // A window loaded ahead of time (scratchPrefetch) that covers this spot
            // makes the start instant. A quick flick used to be over before a
            // 30-second window had finished decoding.
            let cached = self.scratchCache
            let useCache: Bool = {
                guard let c = cached, c.url == track.url, abs(c.rate - fileRate) < 1 else { return false }
                let end = c.start + Double(c.l.count) / fileRate
                return now - c.start > 1.5 && end - now > 1.5
            }()
            let windowStart = useCache ? cached!.start : max(0, now - 15)
            let windowEnd = useCache ? (cached!.start + Double(cached!.l.count) / fileRate) : min(totalSec, now + 15)
            self.scratchLoading = true
            DispatchQueue.global(qos: .userInitiated).async { [weak self] in
                var left: UnsafeMutablePointer<Float>? = nil
                var right: UnsafeMutablePointer<Float>? = nil
                var frames = 0
                if useCache, let c = cached {
                    frames = c.l.count
                    let l = UnsafeMutablePointer<Float>.allocate(capacity: frames)
                    let r = UnsafeMutablePointer<Float>.allocate(capacity: frames)
                    c.l.withUnsafeBufferPointer { l.update(from: $0.baseAddress!, count: frames) }
                    c.r.withUnsafeBufferPointer { r.update(from: $0.baseAddress!, count: frames) }
                    left = l; right = r
                } else {
                do {
                    let f = try AVAudioFile(forReading: track.url)
                    let startFrame = AVAudioFramePosition(windowStart * fileRate)
                    let count = AVAudioFrameCount(max(0, (windowEnd - windowStart) * fileRate))
                    f.framePosition = startFrame
                    if let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: count), count > 0 {
                        try f.read(into: buf, frameCount: count)
                        frames = Int(buf.frameLength)
                        if frames > 4, let ch = buf.floatChannelData {
                            let chans = Int(buf.format.channelCount)
                            let l = UnsafeMutablePointer<Float>.allocate(capacity: frames)
                            let r = UnsafeMutablePointer<Float>.allocate(capacity: frames)
                            l.update(from: ch[0], count: frames)
                            r.update(from: ch[chans > 1 ? 1 : 0], count: frames)
                            left = l; right = r
                        }
                    }
                } catch { frames = 0 }
                }
                let leftOut = left, rightOut = right, framesOut = frames
                DispatchQueue.main.async {
                    guard let self = self else { leftOut?.deallocate(); rightOut?.deallocate(); resolve(false); return }
                    self.scratchLoading = false
                    guard let l = leftOut, let r = rightOut, framesOut > 4, !self.isCrossfading,
                          self.currentIndex == idx, let fmt = self.scratchFormat else {
                        leftOut?.deallocate(); rightOut?.deallocate(); resolve(false); return
                    }
                    // Use the position as it is NOW (loading took a moment).
                    let nowAfter = self.currentPositionSeconds()
                    let startPos = (nowAfter - windowStart) * fileRate
                    if startPos < 2 || startPos > Double(framesOut - 2) {
                        self.debugLog(String(format: "[SCRATCH] begin refused: start %.0f outside window of %d", startPos, framesOut))
                        l.deallocate(); r.deallocate(); resolve(false); return
                    }
                    let core = self.scratchCore
                    core.release()
                    core.left = l; core.right = r; core.frames = framesOut
                    core.step = fileRate / fmt.sampleRate
                    core.windowStart = windowStart
                    core.fileRate = fileRate
                    core.limitHi = totalSec - 4.0   // same backstop as above; the app's own limits are stricter
                    core.limitLo = 1.0
                    core.pos = startPos
                    // A song that is playing carries straight on under the finger at its normal
                    // speed (the app then slows it to the finger's speed within a few ms), so there
                    // is no hole of silence at the touch. From pause it starts silent and only
                    // sounds once the disc moves.
                    let carrying = self.state == .playing
                    core.cur = carrying ? 1 : 0
                    core.target = carrying ? 1 : 0
                    core.gain = 0
                    core.gainTarget = 1
                    // The disc's sound comes up and the normal player's goes away along
                    // complementary curves (see below), so the two copies of the song, which are at
                    // the same spot, always add up to one level.
                    core.gainRate = 0.0018
                    core.motion = carrying ? 1 : 0
                    core.keepMotion = false
                    self.scratchForcePlay = false
                    core.level = self.volume * self.currentGainCorrection
                    self.scratchWindowStartSeconds = windowStart
                    self.scratchFileRate = fileRate
                    self.scratchWasPlaying = self.state == .playing
                    self.crossfadeLeadTimer?.invalidate()
                    self.crossfadeLeadTimer = nil
                    if !self.engine.isRunning {
                        self.activateSession()
                        try? self.startEngineFresh()
                    }
                    self.scratchActive = true
                    self.scratchTotalSeconds = totalSec
                    self.startScratchRefillTimer()
                    self.timePitchNode.bypass = true
                    core.active = true
                    // Silence the normal player over ~15ms (the scratch node
                    // fades in over the same time), so there is no click.
                    let startVol = self.activeNode.volume
                    let beginSr = max(8000.0, Double(fmt.sampleRate))
                    let beginTau = 1.0 / (0.0018 * beginSr)   // same time constant as the disc's rise
                    let beginT0 = Date()
                    let beginSteps = 16                         // 64 ms
                    for i in 1...beginSteps {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.004 * Double(i)) { [weak self] in
                            guard let self = self, self.scratchActive else { return }
                            // Worked out from the real elapsed time, so a step that runs late
                            // lands on the right value instead of leaving a dip.
                            let el = Date().timeIntervalSince(beginT0)
                            let down: Float = i == beginSteps ? 0 : Float(exp(-el / beginTau))
                            self.activeNode.volume = startVol * down
                            // Once silent, actually pause the normal player so
                            // nothing of the song can play underneath the scratch.
                            if i == beginSteps, self.scratchWasPlaying { self.activeNode.pause() }
                        }
                    }
                    self.debugLog(String(format: "[SCRATCH] begin at %.2fs window=%.1f-%.1f wasPlaying=%@", nowAfter, windowStart, windowEnd, self.scratchWasPlaying ? "true" : "false"))
                    resolve(true)
                }
            }
        }
    }

    // Keeps the scratch audio ahead of the disc. Only about 30 seconds around
    // the starting point are loaded, so spinning the disc forward (or back)
    // for long used to run off the end of that and go silent until the
    // finger turned around. A timer now checks every 100ms and, when the disc
    // nears an edge of what is loaded, loads a fresh 30-second window centred
    // on where the disc is and swaps it in without a gap.
    private var scratchRefillTimer: Timer?
    private var scratchRefilling = false
    private var scratchTotalSeconds: Double = 0
    private func startScratchRefillTimer() {
        scratchRefillTimer?.invalidate()
        scratchRefillTimer = Timer.scheduledTimer(withTimeInterval: 0.1, repeats: true) { [weak self] _ in self?.checkScratchWindow() }
        if let t = scratchRefillTimer { RunLoop.main.add(t, forMode: .common) }
    }
    private func stopScratchRefillTimer() {
        scratchRefillTimer?.invalidate()
        scratchRefillTimer = nil
        scratchRefilling = false
    }
    private func checkScratchWindow() {
        guard scratchActive, !scratchRefilling, scratchCore.pendL == nil,
              let idx = currentIndex, idx >= 0, idx < queue.count else { return }
        let core = scratchCore
        let rate = scratchFileRate
        guard rate > 0, core.frames > 4 else { return }
        let posSec = core.pos / rate
        let lenSec = Double(core.frames) / rate
        let abs = core.windowStart + posSec
        let movingForward = core.target > 0.05
        let movingBack = core.target < -0.05
        let needForward = movingForward && (lenSec - posSec) < 6 && (core.windowStart + lenSec) < scratchTotalSeconds - 0.05
        let needBack = movingBack && posSec < 6 && core.windowStart > 0.05
        guard needForward || needBack else { return }
        scratchRefilling = true
        let newStart = max(0, abs - 15)
        let newEnd = min(scratchTotalSeconds, abs + 15)
        let url = queue[idx].url
        DispatchQueue.global(qos: .userInitiated).async { [weak self] in
            var left: UnsafeMutablePointer<Float>? = nil
            var right: UnsafeMutablePointer<Float>? = nil
            var frames = 0
            do {
                let f = try AVAudioFile(forReading: url)
                let count = AVAudioFrameCount(max(0, (newEnd - newStart) * rate))
                f.framePosition = AVAudioFramePosition(newStart * rate)
                if let buf = AVAudioPCMBuffer(pcmFormat: f.processingFormat, frameCapacity: count), count > 0 {
                    try f.read(into: buf, frameCount: count)
                    frames = Int(buf.frameLength)
                    if frames > 4, let ch = buf.floatChannelData {
                        let chans = Int(buf.format.channelCount)
                        let l = UnsafeMutablePointer<Float>.allocate(capacity: frames)
                        let r = UnsafeMutablePointer<Float>.allocate(capacity: frames)
                        l.update(from: ch[0], count: frames)
                        r.update(from: ch[chans > 1 ? 1 : 0], count: frames)
                        left = l; right = r
                    }
                }
            } catch { frames = 0 }
            let lo = left, ro = right, fo = frames
            DispatchQueue.main.async {
                guard let self = self else { lo?.deallocate(); ro?.deallocate(); return }
                self.scratchRefilling = false
                guard let l = lo, let r = ro, fo > 4, self.scratchActive, self.currentIndex == idx,
                      self.scratchCore.pendL == nil else { lo?.deallocate(); ro?.deallocate(); return }
                // Where the disc is right now, which is further on than when loading began.
                let c = self.scratchCore
                let absNow = c.windowStart + c.pos / rate
                let newPos = (absNow - newStart) * rate
                if newPos < 2 || newPos > Double(fo - 2) { l.deallocate(); r.deallocate(); return }
                c.pendShift = (newStart - c.windowStart) * rate
                c.pendStart = newStart
                c.pendFrames = fo
                c.pendR = r
                c.pendL = l
                // Old window is freed a moment after the audio thread has let go of it.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.5) { [weak self] in
                    guard let self = self else { return }
                    let rl = self.scratchCore.retiredL, rr = self.scratchCore.retiredR
                    self.scratchCore.retiredL = nil; self.scratchCore.retiredR = nil
                    rl?.deallocate(); rr?.deallocate()
                }
                self.debugLog(String(format: "[SCRATCH] window moved to %.1f-%.1f", newStart, newEnd))
            }
        }
    }

    // Speed of the disc: 1 = normal forward, 0 = held, negative = backward.
    @objc(scratchSetRate:)
    func scratchSetRate(_ rate: NSNumber) {
        scratchCore.target = max(-4, min(4, rate.floatValue))
    }

    // JS says an ease (release/edge) is running: keep the motion gate open
    // even when the smoothed speed passes through zero.
    @objc(scratchPassThrough:)
    func scratchPassThrough(_ on: NSNumber) {
        scratchCore.keepMotion = on.boolValue
    }

    // JS says the scratch that began while paused should play on when it ends.
    @objc(scratchResumePlay)
    func scratchResumePlay() {
        DispatchQueue.main.async { [weak self] in self?.scratchForcePlay = true }
    }

    // Stops scratching and hands the song back to the normal player from where
    // the disc left it. JS has already eased the disc to normal speed when the
    // song carries on, so the hand-over is at 1x: the normal player starts a
    // few ms ahead while the scratch audio is still playing, then the two swap
    // over a short overlap (no gap, no jump). Resolves with the position.
    @objc(scratchEnd:rejecter:)
    func scratchEnd(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.scratchActive else {
                self?.scratchCore.keepMotion = false
                resolve(nil); return
            }
            let core = self.scratchCore
            let carryOn = self.scratchWasPlaying || self.scratchForcePlay
            self.scratchForcePlay = false
            let restoreVol = self.volume * self.currentGainCorrection
            let fileRate = self.scratchFileRate
            if carryOn {
                // Settle the disc to the speed the normal player will run at
                // before the two copies are mixed. The release ease targets
                // 1x, but the smooth speed follower can still be a little
                // behind it — and at a playback speed other than 1x the
                // player itself runs at `playbackRate`. Starting the player
                // while the disc is still at another speed makes the overlap
                // two copies at different pitches/speeds (the remaining
                // hand-over artefact), so wait the few ms it takes (capped).
                let handoverRate = Float(max(0.25, self.playbackRate))
                core.target = handoverRate
                let settleT0 = Date()
                func handOver() {
                    let finalSec = max(0, core.windowStart + core.pos / fileRate)
                    self.scratchActive = false
                    self.stopScratchRefillTimer()
                    // The disc is no longer being held/eased: let the normal
                    // "held still = silence" gate work again.
                    core.keepMotion = false
                    // During the overlap both copies must run at the same
                    // rate. At 1x the player is raw (bypass on); at any other
                    // speed its stretch stays ON, so the player plays at
                    // playbackRate and matches the disc, which was just
                    // settled to that same rate. tickSwap keeps this state
                    // once the disc is silent.
                    self.timePitchNode.bypass = abs(self.playbackRate - 1) < 0.001
                    self.activeNode.volume = 0
                    // A release that is still moving backward must hand the
                    // player over BEHIND the disc, not ahead: over the overlap
                    // the disc keeps moving back while the player moves
                    // forward, so the same positive lead would double the gap.
                    let dir: Double = core.cur < -0.02 ? -1 : 1
                    let lead = self.scratchHandoverLead * dir
                    // Already silent from the line above, so this seek's own
                    // click-free dip is skipped and cannot fight tickSwap.
                    self.seekWithinCurrentTrack(startAtSeconds: finalSec + lead, autoPlay: true)
                    self.activeNode.volume = 0
                    // Until the player is really rendering, positions are read from here: the spot the disc left
                    // the song at (the old reading was from BEFORE the scratch, so the bar jumped).
                    self.frozenPositionSeconds = nil
                    self.lastLivePositionSeconds = finalSec
                    self.lastLivePositionAt = Date()
                    self.lastLiveIsReading = true
                    let sr = max(8000.0, Double(self.scratchFormat?.sampleRate ?? 44100))
                    let gr: Float = 0.002
                    let tau = 1.0 / (Double(gr) * sr)   // time constant of the disc's fade-out, seconds
                    let stepSec = 0.004
                    let steps = 16                         // 64 ms, about 5.6 time constants
                    // The normal player needs a moment before it really sounds (it is started, then
                    // the engine takes a few tens of ms). The disc keeps playing at normal speed
                    // until then and only starts to fade once the player is rendering, so the swap
                    // never passes through a hole. After that both are crossed along complementary
                    // curves, worked out from the real elapsed time (a step that runs late lands on
                    // the right value).
                    let waitT0 = Date()
                    var swapT0: Date? = nil
                    var measured = false
                    func tickSwap() {
                        guard !self.scratchActive else { return }
                        if swapT0 == nil {
                            // "Rendering" used to mean only that the player had been switched on. A player whose first audio
                            // is still being read from the file also renders (silence), so the disc could start fading
                            // into a hole: the small pause heard when a scratch is let go. Now the player must really
                            // have moved 20 ms into the song first; the disc keeps playing at normal speed until then.
                            var rendering = false
                            if self.activeNode.isPlaying, let pt = self.safePlayerTime(self.activeNode), pt.sampleTime >= 0 {
                                let sr0 = pt.sampleRate > 0 ? pt.sampleRate : self.currentFileSampleRate
                                rendering = Double(pt.sampleTime) / max(8000.0, sr0) >= 0.02
                            }
                            // The old 0.2 s timeout fell back to fading the
                            // disc while the player still rendered silence
                            // (a hole at the release). Give the player longer,
                            // and say so when the fallback is used.
                            let waited = Date().timeIntervalSince(waitT0)
                            if rendering || waited > 0.45 {
                                if !rendering {
                                    self.debugLog(String(format: "[SCRATCH] handover: player never rendered within %.0f ms, swapping anyway (disc still sounding)", waited * 1000))
                                }
                                swapT0 = Date()
                                core.gainRate = gr
                                core.gainTarget = 0
                            } else {
                                DispatchQueue.main.asyncAfter(deadline: .now() + 0.002) { tickSwap() }
                                return
                            }
                        }
                        let el = Date().timeIntervalSince(swapT0!)
                        // Measure how far the player really is from the disc (both are still sounding) and
                        // correct the lead for the next release.
                        if !measured, el >= 0.048 {
                            measured = true
                            if let pt = self.safePlayerTime(self.activeNode), pt.sampleTime >= 0 {
                                let sr2 = pt.sampleRate > 0 ? pt.sampleRate : self.currentFileSampleRate
                                let pPlayer = self.segmentStartOffsetSeconds + Double(pt.sampleTime) / sr2
                                let pDisc = core.windowStart + core.pos / fileRate
                                let off = pDisc - pPlayer   // > 0: the player is behind the disc
                                // Small deadband and a bounded step: the old
                                // 0.6 x error could overshoot on a noisy
                                // reading and the lead then drifted release
                                // after release.
                                var applied: Double = 0
                                if abs(off) < 0.4, abs(off) > 0.005 {
                                    applied = max(-0.03, min(0.03, 0.6 * off))
                                    // `lead` is signed by the disc's direction
                                    // at the hand-over; the stored value is a
                                    // forward-direction magnitude, so flip the
                                    // correction when the hand-over was backward.
                                    self.scratchHandoverLead = max(0, min(0.3, self.scratchHandoverLead + applied * dir))
                                }
                                self.debugLog(String(format: "[SCRATCH] handover: player was %.0f ms behind the disc, lead %.0f ms -> %.0f ms (+%.0f ms, dir %+.0f), swap began %.0f ms after the release", off * 1000, lead * 1000, self.scratchHandoverLead * dir * 1000, applied * 1000, dir, swapT0!.timeIntervalSince(waitT0) * 1000))
                            }
                        }
                        let done = el >= stepSec * Double(steps)
                        let up: Float = done ? 1 : Float(1 - exp(-el / tau))
                        self.activeNode.volume = restoreVol * up
                        if done {
                            // The disc is silent: the normal player can have
                            // its time-stretch back (at 1x bypass stays on).
                            self.timePitchNode.bypass = abs(self.playbackRate - 1) < 0.001
                        } else {
                            DispatchQueue.main.asyncAfter(deadline: .now() + stepSec) { tickSwap() }
                        }
                    }
                    tickSwap()
                    DispatchQueue.main.asyncAfter(deadline: .now() + stepSec * Double(steps) + 0.45) { [weak self] in
                        if self?.scratchActive == false { core.release() }
                    }
                    self.debugLog(String(format: "[SCRATCH] end at %.2fs resume=play (handover at rate %.2f -> %.2f, lead %.0f ms)", finalSec, core.cur, handoverRate, lead * 1000))
                    resolve(finalSec)
                }
                func settleAndHandOver() {
                    let off = abs(core.cur - handoverRate)
                    if off > 0.02, Date().timeIntervalSince(settleT0) < 0.12 {
                        DispatchQueue.main.asyncAfter(deadline: .now() + 0.005) { settleAndHandOver() }
                        return
                    }
                    if off > 0.02 {
                        self.debugLog(String(format: "[SCRATCH] handover: disc only reached %.3fx of %.3fx, swapping anyway", core.cur, handoverRate))
                    }
                    handOver()
                }
                settleAndHandOver()
                return
            }
            // Paused and only touched: fade out and stay paused.
            core.target = 0
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.05) { [weak self] in
                guard let self = self, self.scratchActive else { resolve(nil); return }
                let finalSec = max(0, core.windowStart + core.pos / self.scratchFileRate)
                core.gainRate = 0.003
                core.gainTarget = 0
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { [weak self] in
                    guard let self = self, self.scratchActive else { resolve(nil); return }
                    self.scratchActive = false
                    self.stopScratchRefillTimer()
                    core.keepMotion = false
                    self.timePitchNode.bypass = abs(self.playbackRate - 1) < 0.001
                    self.seekWithinCurrentTrack(startAtSeconds: finalSec, autoPlay: false)
                    // Paused: the bar and the lock screen read the spot the disc left it at (not the one from before).
                    self.frozenPositionSeconds = finalSec
                    self.lastLivePositionSeconds = finalSec
                    self.lastLivePositionAt = Date()
                    self.lastLiveIsReading = true
                    self.activeNode.volume = restoreVol
                    if self.engine.isRunning { self.engine.pause(); self.markOutputCold() }   // hardware stopped: the next play is a cold start
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.08) { [weak self] in
                        if self?.scratchActive == false { core.release() }
                    }
                    self.debugLog(String(format: "[SCRATCH] end at %.2fs resume=paused", finalSec))
                    resolve(finalSec)
                }
            }
        }
    }

    @objc(seekTo:resolver:rejecter:)
    func seekTo(_ seconds: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let wasPlaying = state == .playing
        // [SEEK-DEBUG] Temporary — see PlayerScreen.js's matching tag.
        debugLog(String(format: "[SEEK-DEBUG] native seekTo called: seconds=%.3f wasPlaying=%@ currentIndex=%@ isCrossfading=%@", seconds.doubleValue, wasPlaying ? "true" : "false", currentIndex.map(String.init) ?? "nil", isCrossfading ? "true" : "false"))
        // A seek that lands while a crossfade is running, before the app has been
        // told the song changed, was made on the OUTGOING song's bar. Applying it
        // would jump the INCOMING song to that spot (a log showed the previous
        // song coming back at the same bar position). Dropped.
        if isCrossfading && !crossfadeAnnouncedIncoming {
            debugLog("[SEEK-DEBUG] seek ignored: made on the outgoing song during a crossfade")
            resolve(nil)
            return
        }
        seekWithinCurrentTrack(startAtSeconds: seconds.doubleValue, autoPlay: wasPlaying)
        resolve(nil)
    }

    // Same scheduling as loadAndScheduleCurrentTrack but reuses the
    // already-open currentFile instead of reopening it from disk, and
    // does NOT re-fire PlaybackTrackChanged or reset volume — this is a
    // reposition within the SAME track, not a track change, and firing
    // that event here made every single drag tick look like a track
    // change to the JS side. Falls back to the full load path only if
    // there's genuinely no file loaded yet (shouldn't normally happen —
    // seekTo implies something is already current).
    private func seekWithinCurrentTrack(startAtSeconds: Double, autoPlay: Bool) {
        guard let idx = currentIndex, idx >= 0, idx < queue.count, currentFile != nil else {
            loadAndScheduleCurrentTrack(startAtSeconds: startAtSeconds, autoPlay: autoPlay)
            return
        }
        _ = idx
        // Was cancelCrossfadeIfNeeded() here — see settleCrossfadeToIncoming's
        // comment for why that specifically broke seeking during a
        // crossfade (rescheduled the wrong, outgoing file while currentIndex
        // already pointed at the incoming one). Real bug in an earlier
        // version of THIS fix too, caught on review: `file` was captured
        // from currentFile at the top of this function, BEFORE this call —
        // settleCrossfadeToIncoming reassigns self.currentFile to the
        // incoming track's file, but a `let` binding taken before that
        // doesn't retroactively follow the reassignment, so the seek below
        // would have still scheduled the stale outgoing file regardless.
        // currentFile is re-read below, after settling, not captured here.
        settleCrossfadeToIncoming()
        guard let file = currentFile else {
            // Shouldn't happen — settleCrossfadeToIncoming only clears
            // currentFile if there was nothing to hand off to, which
            // implies isCrossfading was already false, which means this
            // guard's currentFile check above would have already caught a
            // genuinely nil currentFile before we ever got here.
            loadAndScheduleCurrentTrack(startAtSeconds: startAtSeconds, autoPlay: autoPlay)
            return
        }
        // A seek changes how much of the track is left, so any lead-in
        // timer armed for the OLD position is now wrong — could fire far
        // too early (seeking backward) or have already fired its window
        // (seeking forward past it). Rescheduled below once the new
        // position is committed.
        crossfadeLeadTimer?.invalidate()
        crossfadeLeadTimer = nil
        if endFadeRampActive {
            endFadeRampActive = false
            cancelActiveRampLocked()
            volume = endFadeRestoreVolume
            activeNode.volume = volume * currentGainCorrection
            debugLog(String(format: "[FADE] seek during the end fade: fade cancelled, volume back to %.3f", volume))
        }
        segmentStartOffsetSeconds = startAtSeconds
        frozenPositionSeconds = nil // a seek moves the origin; never keep the pre-seek snapshot
        // Click-free seek: the cut and the restart used to land on the node at full level, which is the
        // click/static heard when a scrub is released. The node is taken to silence first (only in the plain
        // steady state: nothing else is fading it, no scratch, no cold-start mute), then brought back up
        // over ~40 ms after the new position starts.
        let dipTarget = volume * currentGainCorrection
        let dip = autoPlay && activeNode.isPlaying && rampTimer == nil && !coldMuteHeld && !scratchActive
            && dipTarget > 0.01 && abs(activeNode.volume - dipTarget) < 0.02
        if dip {
            activeNode.volume = 0
            Thread.sleep(forTimeInterval: 0.03)   // the render thread picks the 0 up before the cut
        }
        killDyingNode(); activeNode.stop()
        // Nothing but the active node may be making sound after a seek (a stray node was the second copy of the song).
        for n in [nodeA, nodeB, nodeC] where n !== activeNode { n.stop(); n.volume = 0 }
        playbackToken &+= 1
        let token = playbackToken

        let startFrame = AVAudioFramePosition(startAtSeconds * currentFileSampleRate)
        // Real bug found here: didn't subtract currentTrailingCutSeconds at
        // all — a seek used to always reschedule to the RAW end of the
        // file, silently un-trimming a silence-trimmed track's tail the
        // moment you dragged the progress bar even once. Beyond just
        // playing trailing silence that shouldn't be there, this would
        // have newly contradicted the duration fix above (which now
        // reports the TRIMMED length everywhere) — the schedule and the
        // reported duration need to agree on where the track actually
        // ends, or checkRampWindow's natural-end trigger is right back to
        // being wrong, just via a different path than before.
        let trailingCutFrames = AVAudioFramePosition(currentTrailingCutSeconds * currentFileSampleRate)
        let frameCount = AVAudioFrameCount(max(0, file.length - startFrame - trailingCutFrames))

        if frameCount > 0 {
            scheduleTrimmedSegment(on: activeNode, file: file, startFrame: startFrame, frameCount: frameCount,
                                   headFrames: 0, tailFrames: AVAudioFrameCount(currentTailRampSeconds * currentFileSampleRate)) { [weak self] in
                DispatchQueue.main.async {
                    self?.handlePlaybackCompleted(token: token)
                }
            }
        } else {
            // Same gap, same fix as loadAndScheduleCurrentTrack's matching
            // branch — a seek landing past the trimmed end needs to trigger
            // the natural-completion path directly, since nothing gets
            // scheduled for its own completion handler to ever fire.
            DispatchQueue.main.async { [weak self] in
                self?.handlePlaybackCompleted(token: token)
            }
        }

        if autoPlay {
            if !engine.isRunning {
                try? startEngineFresh()
            }
            activeNode.play()
            setState(.playing)
            scheduleCrossfadeLeadIn()
            if dip {
                let node = activeNode!
                let steps = 10
                for i in 1...steps {
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.004 * Double(i)) { [weak self, weak node] in
                        guard let self = self, let node = node, self.playbackToken == token, self.activeNode === node, self.rampTimer == nil else { return }
                        node.volume = dipTarget * Float(i) / Float(steps)
                    }
                }
                // Safety: whatever happened above, the level is never left low.
                DispatchQueue.main.asyncAfter(deadline: .now() + 0.25) { [weak self, weak node] in
                    guard let self = self, let node = node, self.playbackToken == token, self.activeNode === node, self.rampTimer == nil, !self.isCrossfading else { return }
                    let want = self.volume * self.currentGainCorrection
                    if node.volume < want * 0.99 { node.volume = want }
                }
            }
        } else {
            setState(.ready)
        }
    }

    // Real cause of "in-app pause not reflected on lock screen" found here
    // (two prior rounds looked for a logic bug in pauseInternal/setState/
    // updateNowPlayingInfo itself and correctly found none — the actual
    // gap was never in this file at all). PlaybackService.js's
    // pauseWithRamp() runs the ENTIRE fade-out to silence — up to several
    // seconds, depending on the Skip Ramp / Audio Ramp setting — before it
    // ever calls the real AudioEngine.pause() below. Nothing updates
    // MPNowPlayingInfoPropertyPlaybackRate until that real pause() finally
    // fires, so the lock screen/Control Center keeps showing "playing"
    // for the whole fade — exactly "keeps showing playing" if you check it
    // right after tapping pause, which is the natural thing to do. This
    // lets JS flip just the DISPLAYED rate immediately when a ramp-out
    // starts, without touching the actual engine state (state/activeNode
    // untouched) — the audio keeps fading out normally, the lock screen
    // just stops lying about it while that happens. The real pause() call
    // that follows the fade re-affirms the same info a moment later
    // (harmless), and if playback resumes mid-fade instead, the normal
    // play() → setState(.playing) path overwrites this on its own — no
    // separate "undo" needed.
    @objc(setNowPlayingPaused:resolver:rejecter:)
    func setNowPlayingPaused(_ paused: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        displayedAsPaused = paused.boolValue
        displayedAsPausedAt = Date()
        updateNowPlayingInfo()
        resolve(nil)
    }

    @objc(setVolume:resolver:rejecter:)
    func setVolume(_ vol: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        // Real bug found here (ramp-in glitching against a crossfade/fade
        // already in flight): a native crossfade (whether started by the
        // autonomous lead-in timer near a natural track end, or by a manual
        // skip) drives BOTH nodes' volume itself, on its own Timer
        // (crossfadeFadeTimer in runCrossfade), and does not hand activeNode
        // over to the incoming node until it finishes. Critically, JS has NO
        // way to know an autonomous lead-in crossfade has started — it only
        // ever gets a PlaybackTrackChanged event at the crossfade's halfway
        // point and again on completion — so isTransitionLocked() on the JS
        // side stays false the entire time, and any ordinary JS-triggered
        // action (pause, a song tap, Next/Previous) proceeds thinking
        // nothing is happening. Every one of those goes through setVolume/
        // rampVolume below, which used to write straight to activeNode —
        // still the OUTGOING node for the whole crossfade — with nothing
        // stopping crossfadeFadeTimer first. Two independent timers then
        // wrote to the same node's volume on every tick, each unaware of
        // the other: audible as volume jumping around rather than a clean
        // fade, plus the incoming node kept right on playing/ramping in
        // regardless of whatever JS thought it had just started (e.g. a
        // pause). pauseInternal/seekWithinCurrentTrack already settle an
        // in-progress crossfade before touching activeNode (see
        // settleCrossfadeToIncoming's own comment) — this was the same
        // fix, just missing from the two lowest-level volume entry points
        // every JS ramp/fade actually calls. Settling first here means any
        // JS-driven volume change always lands on one already-consistent
        // node, never a node a crossfade timer is still actively fading.
        // While a native crossfade is running it owns both nodes' volume.
        // JS writes that land mid-crossfade (the "restore to full" or the
        // start-at-zero of a ramp-in it thinks it needs) used to snap the
        // crossfade shut: incoming jumped to full volume for an instant,
        // then JS pulled it to 0 and ramped it back up, which is the
        // full-volume blip at the start of a crossfade. They are now
        // ignored; the crossfade finishes at the level it was started for.
        if isCrossfading {
            resolve(nil)
            return
        }
        // A direct setVolume call always means "I want this volume NOW" —
        // cancel any ramp still in flight so it can't win a race and
        // overwrite this a moment later on its next tick. Resolves the
        // superseded ramp's own promise (not reject) so whatever JS code is
        // still awaiting it doesn't hang.
        cancelActiveRampLocked()
        volume = vol.floatValue
        if volume >= 0.5, let z = lastZeroVolumeAt, Date().timeIntervalSince(z) < 3, state == .playing {
            debugLog(String(format: "[VOL] setVolume(%.2f) %.2fs after a 0 while playing (rampTimer=%@, nodeStartPending=%@)", volume, Date().timeIntervalSince(z), rampTimer == nil ? "none" : "running", nodeStartPlannedAt == nil ? "no" : "yes"))
        }
        if volume < 0.02 {
            lastZeroVolumeAt = Date()
        } else {
            // A real "play at this volume" request: no fade-in is coming,
            // so a cold-start mute (if one is being held) can lift now.
            releaseColdStartMute(after: 0.05)
        }
        // Was `activeNode.volume = volume` — see currentGainCorrection's
        // comment for why that silently discarded Match Volume Between
        // Songs' correction on every single call. `volume` itself stays
        // the plain 0–1 value JS's ramp math expects (getVolume() below is
        // unchanged) — the correction is applied on top only when actually
        // writing to the audio engine.
        activeNode.volume = volume * currentGainCorrection
        resolve(nil)
    }

    @objc(getVolume:rejecter:)
    func getVolume(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(volume)
    }

    // Invalidates whatever ramp (if any) currently owns rampTimer and
    // immediately resolves its promise — shared by setVolume, cancelVolumeRamp,
    // and rampVolume itself (a new ramp starting supersedes the old one the
    // same way a direct setVolume does). Must only be called on the main
    // thread/queue, same as everything else touching activeNode.
    private func cancelActiveRampLocked() {
        rampInFlightTarget = nil
        rampTimer?.invalidate()
        rampTimer = nil
        rampGeneration &+= 1
        if let prevResolve = pendingRampResolve {
            pendingRampResolve = nil
            prevResolve(nil)
        }
    }

    // Replaces JS's old ~25-steps/sec loop of individual setVolume() bridge
    // calls (see PlaybackService.js's fadeVol) with ONE bridge call that
    // drives the whole ramp natively via a single Timer. Two real problems
    // that loop had on-device, especially under any JS-thread/bridge load
    // (a sideloaded/LiveContainer build has no reason to be faster than a
    // normal build here): (1) each step is its own async round-trip, so if
    // the bridge falls behind, steps bunch up or land late — audible as
    // "cuts up and down" / stutter rather than a smooth curve; (2) it's ~25x
    // the bridge traffic of this for the exact same audible result. Running
    // the timer here means the ramp's timing is immune to whatever the JS
    // thread is doing at that moment. Same raised-cosine ("S-curve") easing
    // as before — eases both ends, moves fastest through the middle, reads
    // as smoother than linear because loudness perception is roughly
    // logarithmic, not linear.
    @objc(rampVolume:to:duration:resolver:rejecter:)
    func rampVolume(_ from: NSNumber, to: NSNumber, duration: NSNumber, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        // Same fix, same reasoning as setVolume() above — this is the one
        // that actually matters most in practice, since every JS ramp/fade
        // (pause-out, skip-out, a fresh song's ramp-in) calls THIS, not
        // setVolume, for the actual fade. Settle any in-progress crossfade
        // onto a single node before this ramp starts driving activeNode.
        var fromVal = max(0, min(1, from.floatValue))
        let toVal = max(0, min(1, to.floatValue))
        let dur = max(0, duration.doubleValue)
        if isCrossfading {
            if toVal >= fromVal {
                // A fade-IN (or restore) during a crossfade: the crossfade is
                // already fading the incoming song in, so this is skipped
                // instead of snapping the crossfade shut. See setVolume.
                // BUT the crossfade fades the incoming song up to whatever
                // volume was set when it began. A resume right at a song's end
                // (volume still 0 from the start of its ramp-in, whose ramp
                // had not started yet) therefore crossfaded into silence, and
                // the ramp that should have lifted it was skipped here: the
                // sound stayed off until the volume was set again. Hand the
                // ramp's target to the crossfade instead.
                volume = max(volume, toVal)
                if crossfadeIncomingFile != nil {
                    crossfadeTargetVolume = max(crossfadeTargetVolume, toVal * max(crossfadeIncomingGainCorrection, 0.0001))
                }
                resolve(nil)
                return
            }
            // A fade-OUT (pause, a tap on another song) during a crossfade:
            // finish the crossfade on the incoming song WITHOUT jumping it
            // to full volume, and start the fade-out from the level it was
            // actually at, so there is no blip up before the fade down.
            // (Only when the incoming song has actually started; if it is
            // still loading, the outgoing song is the one audible and the
            // fade-out just starts from where JS said.)
            let incomingStarted = crossfadeIncomingNode != nil && crossfadeIncomingFile != nil
            let liveLevel = (crossfadeIncomingNode?.volume ?? 0) / max(crossfadeIncomingGainCorrection, 0.0001)
            // fadeOutOutgoing: the outgoing song used to be stopped dead here (an audible cut) while the
            // incoming one was caught partway. Now the outgoing one fades away on its own and the incoming
            // one ramps down from where the crossfade had it.
            settleCrossfadeToIncoming(snapToFull: false, fadeOutOutgoing: true)
            if incomingStarted { fromVal = min(fromVal, max(0.0, liveLevel)) }
        }
        cancelActiveRampLocked()

        volume = fromVal
        activeNode.volume = fromVal * currentGainCorrection
        // The fade-in is now genuinely under way and the node has just been
        // written to its start level: only now is it safe to lift a
        // cold-start mute (see coldMuteHeld). The node is at its start level
        // here, so the mute lifts after a short margin, and the ramp itself
        // only begins once the lift is over (the node stays at its start level
        // until then), instead of running underneath a muted mixer.
        let nodeWait: TimeInterval = nodeStartPlannedAt.map { max(0, $0.timeIntervalSinceNow + 0.06) } ?? 0
        let rampStartDelay: TimeInterval = (coldMuteHeld ? (coldLiftDelay + coldLiftStepSec * Double(coldLiftSteps)) : 0) + nodeWait
        releaseColdStartMute(after: coldLiftDelay + nodeWait)

        if dur <= 0.02 {
            volume = toVal
            activeNode.volume = toVal * currentGainCorrection
            resolve(nil)
            return
        }

        rampGeneration &+= 1
        let myGeneration = rampGeneration
        pendingRampResolve = resolve
        rampInFlightTarget = toVal
        var start = Date().addingTimeInterval(rampStartDelay)
        let rampCreatedAt = Date()
        var rampElapsed: TimeInterval = 0
        var lastTickAt = Date()
        // 1/60s tick — smooth without being any more bridge/CPU traffic
        // than a single scheduled Timer regardless of interval; the actual
        // volume math is trivial.
        let timer = Timer(timeInterval: 1.0 / 120.0, repeats: true) { [weak self] t in
            guard let self = self, self.rampGeneration == myGeneration else { t.invalidate(); return }
            let now = Date()
            // A skip while playing asks for the fade-in as soon as JS thinks the song has changed, but the
            // new song is still being opened and analysed (a first-time analysis takes a while). The ramp
            // used to run in that gap, so the song then came in partway up the ramp instead of from
            // silence. Now the ramp stays at its start level until the song is loaded and its own start
            // (gain settle, cold wake) has happened. Capped at 6 s so it can never hang.
            if self.loadIsPending, now.timeIntervalSince(rampCreatedAt) < 6 {
                start = now.addingTimeInterval(0.2)
                lastTickAt = now
                return
            }
            if let planned = self.nodeStartPlannedAt {
                let earliest = planned.addingTimeInterval(0.06)
                if start < earliest { start = earliest }
            }
            guard now >= start else {
                lastTickAt = now
                return
            }
            // Ramp clock. A main-thread stall (app switched away in Low Power Mode) used to make the next
            // tick see the whole stall as elapsed time and snap to the target. Count at most 50 ms per
            // tick instead, so a stall pauses the ramp and it resumes where it was.
            let realDelta = now.timeIntervalSince(lastTickAt)
            lastTickAt = now
            if realDelta > 0.25 {
                debugLog(String(format: "[RAMP] tick stall %.2fs, ramp held", realDelta))
            }
            rampElapsed += min(realDelta, 0.05)
            let progress = max(0.0, min(1.0, dur > 0 ? rampElapsed / dur : 1.0))
            // Loudness is not linear: the old raised-cosine curve spent its last 15 percent or so below
            // what the ear can hear, so every fade-out seemed to end early, and the start of a fade-in
            // seemed to jump. A power curve (the way down is the way up, played backwards) keeps the
            // change even from start to end. Both ends still land exactly on the target.
            let shaped: Float = toVal >= fromVal
                ? Float(pow(progress, 1.8))
                : Float(1 - pow(1 - progress, 1.8))
            let v = fromVal + (toVal - fromVal) * shaped
            self.volume = v
            self.activeNode.volume = v * self.currentGainCorrection
            if progress >= 1.0 {
                t.invalidate()
                if self.rampGeneration == myGeneration {
                    self.rampTimer = nil
                    self.pendingRampResolve = nil
                    self.rampInFlightTarget = nil
                }
                resolve(nil)
            }
        }
        rampTimer = timer
        RunLoop.main.add(timer, forMode: .common)
    }

    // Lets JS cancel a ramp without also forcing a specific final volume
    // (setVolume() does both at once) — not currently called from JS but
    // kept as an explicit escape hatch alongside rampVolume rather than
    // relying only on the implicit cancel-on-next-setVolume behavior.
    @objc(cancelVolumeRamp:rejecter:)
    func cancelVolumeRamp(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        cancelActiveRampLocked()
        resolve(nil)
    }

    // Shared by getProgress and the progress timer — see
    // crossfadeAnnouncedIncoming's declaration and currentPositionSeconds's
    // matching branch for the sync bug this closes: duration needs to
    // switch to describing the incoming track at the exact same moment
    // position does, or the two disagree about which song they're
    // describing for the second half of every crossfade.
    private func currentDurationSeconds() -> Double {
        if isCrossfading, crossfadeAnnouncedIncoming, let file = crossfadeIncomingFile {
            // Now subtracts the incoming track's own trailing cut — see
            // startCrossfade/runCrossfade for why crossfade actually
            // applies Silence Trim now instead of always ignoring it.
            return Double(file.length) / crossfadeIncomingSampleRate - crossfadeIncomingTrailingCutSeconds
        }
        return currentFile.map { Double($0.length) / currentFileSampleRate - currentTrailingCutSeconds }
            ?? (currentIndex.flatMap { queue[safe: $0]?.duration } ?? 0)
    }

    // Build was broken: this @objc attribute previously sat above
    // currentDurationSeconds() instead of here — Swift attaches an
    // attribute to whatever declaration immediately follows it, so it had
    // silently bound to a 0-parameter private helper instead of this
    // method, and getProgress itself had no @objc at all. Moved to the
    // right declaration.
    // ---- Song lengths (for playlist totals and listening hours) ----
    // Reads each file's length from its header, the same way the player opens it, on a
    // background queue so nothing waits. Returns { url: seconds } for the files it could read.
    @objc(getDurations:resolver:rejecter:)
    func getDurations(_ urls: [String], resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.global(qos: .utility).async {
            var out: [String: Double] = [:]
            for u in urls {
                autoreleasepool {
                    var path = u
                    if path.hasPrefix("file://"), let url = URL(string: path) { path = url.path }
                    if !FileManager.default.fileExists(atPath: path),
                       let range = path.range(of: "/Documents/"),
                       let realDocs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask).first {
                        path = realDocs.appendingPathComponent(String(path[range.upperBound...])).path
                    }
                    if let f = try? AVAudioFile(forReading: URL(fileURLWithPath: path)) {
                        let sr = f.processingFormat.sampleRate
                        if sr > 0 { out[u] = Double(f.length) / sr }
                    }
                }
            }
            resolve(out)
        }
    }

    // ---- Import a folder of playlists from anywhere (Files, iCloud, other apps) ----
    private var folderPickerDelegate: FolderPickDelegate?

    private static func topViewController() -> UIViewController? {
        let scenes = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }
        let scene = scenes.first(where: { $0.activationState == .foregroundActive }) ?? scenes.first
        var vc = scene?.windows.first(where: { $0.isKeyWindow })?.rootViewController ?? scene?.windows.first?.rootViewController
        while let presented = vc?.presentedViewController { vc = presented }
        return vc
    }

    // Shows the system folder picker. The chosen folder holds one sub-folder per playlist
    // (root/playlist/song); every song, .lrc and cover picture in them is copied into the
    // app's Documents folder under the same playlist name. A playlist that already exists
    // is added to; a file that is already there (same name and size) is skipped; a lyrics file or
    // picture with the same name but another size replaces the old one.
    // Resolves { playlists, copied, skipped, failed, added }, or null if the picker was cancelled.
    @objc(importFolder:rejecter:)
    func importFolder(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async {
            guard let top = AudioEngine.topViewController() else { reject("NO_UI", "The picker could not be shown.", nil); return }
            let picker = UIDocumentPickerViewController(documentTypes: ["public.folder"], in: .open)
            picker.allowsMultipleSelection = false
            let del = FolderPickDelegate(onPick: { [weak self] url in
                self?.folderPickerDelegate = nil
                guard let url = url else { resolve(NSNull()); return }
                self?.copyFolderIn(url, resolve: resolve)
            })
            self.folderPickerDelegate = del
            picker.delegate = del
            top.present(picker, animated: true, completion: nil)
        }
    }

    // Same picker as importFolder, but it only picks: resolves true (a folder was chosen) or false
    // (cancelled). The copy is started separately (copyPickedFolder), so the app can show its loading
    // card only once the picker is closed and the real work begins.
    private var pickedImportRoot: URL?
    // Sync mode: set by the app just before copyPickedFolder. A song with the same name but another size is replaced in
    // place (not added as "name (2)"), and the result lists every file that is in the chosen folder ("kept").
    private var importMirror = false
    @objc(setImportMirror:resolver:rejecter:)
    func setImportMirror(_ on: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        importMirror = on.boolValue
        resolve(nil)
    }
    @objc(pickImportFolder:rejecter:)
    func pickImportFolder(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async {
            guard let top = AudioEngine.topViewController() else { reject("NO_UI", "The picker could not be shown.", nil); return }
            let picker = UIDocumentPickerViewController(documentTypes: ["public.folder"], in: .open)
            picker.allowsMultipleSelection = false
            // Opens where the last import came from, so syncing the same folder again is a couple of taps.
            if let last = UserDefaults.standard.string(forKey: "syslate.lastImportFolder"), let lastURL = URL(string: last) {
                picker.directoryURL = lastURL
            }
            let del = FolderPickDelegate(onPick: { [weak self] url in
                self?.folderPickerDelegate = nil
                self?.pickedImportRoot = url
                if let u = url { UserDefaults.standard.set(u.absoluteString, forKey: "syslate.lastImportFolder") }
                self?.debugLog("[IMPORT] folder picker closed: " + (url == nil ? "cancelled" : "folder chosen"))
                resolve(url != nil)
            })
            self.folderPickerDelegate = del
            picker.delegate = del
            top.present(picker, animated: true, completion: nil)
        }
    }

    // Copies the folder chosen by pickImportFolder. Resolves like importFolder, or null if none was chosen.
    @objc(copyPickedFolder:rejecter:)
    func copyPickedFolder(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        guard let root = pickedImportRoot else { resolve(NSNull()); return }
        pickedImportRoot = nil
        copyFolderIn(root, resolve: resolve)
    }

    private func copyFolderIn(_ root: URL, resolve: @escaping RCTPromiseResolveBlock) {
        let mirrorOn = importMirror
        importMirror = false
        let scoped = root.startAccessingSecurityScopedResource()
        var bgTask: UIBackgroundTaskIdentifier = .invalid
        bgTask = UIApplication.shared.beginBackgroundTask(withName: "importFolder") {
            UIApplication.shared.endBackgroundTask(bgTask)
            bgTask = .invalid
        }
        DispatchQueue.global(qos: .userInitiated).async {
            let fm = FileManager.default
            defer {
                if scoped { root.stopAccessingSecurityScopedResource() }
                DispatchQueue.main.async {
                    if bgTask != .invalid { UIApplication.shared.endBackgroundTask(bgTask); bgTask = .invalid }
                }
            }
            guard let docs = fm.urls(for: .documentDirectory, in: .userDomainMask).first else { resolve(NSNull()); return }
            // A folder that is already inside the app's own Documents (reachable in Files on a normal install) is the library
            // itself: copying it onto itself would do nothing, and syncing it could only confuse. Say so instead.
            let docsReal = docs.resolvingSymlinksInPath().standardizedFileURL.path
            let rootReal = root.resolvingSymlinksInPath().standardizedFileURL.path
            if rootReal == docsReal || rootReal.hasPrefix(docsReal + "/") {
                resolve(["playlists": [String](), "copied": 0, "skipped": 0, "failed": 0, "added": [String](), "kept": [String](), "inside": true, "incomplete": false])
                return
            }
            let audio: Set<String> = ["flac", "mp3", "m4a", "wav", "aiff", "aac", "alac", "opus", "ogg", "mp4", "wma", "ape", "caf", "m4b"]
            let extras: Set<String> = ["lrc", "jpg", "jpeg", "png", "webp"]
            var copied = 0, skipped = 0, failed = 0
            // A file or folder that could not be read while listing the source. If this is set, `kept` is incomplete, so JS must
            // not offer to remove app songs based on it (a song that is still in the folder would look missing).
            var incomplete = false
            var touched = Set<String>()
            var added: [String] = []   // audio files copied in, as paths under Documents (the app then replaces older copies of the same song)
            var reserved = Set<String>()   // destination paths already taken by a copy in progress
            var kept: [String] = []   // every song, lyrics file and picture of the chosen folder, as paths under Documents
            // Copies run a few at a time (an iCloud file has to be downloaded first, which is mostly
            // waiting), so everything the copies share is only touched inside locked { }.
            let lock = NSLock()
            func locked(_ body: () -> Void) { lock.lock(); body(); lock.unlock() }
            // Folder names the app's library scan ignores: a playlist with one of these names would be invisible.
            let hiddenNames: Set<String> = ["Application Support", "Caches", "Cookies", "Preferences", "Saved Application State", "SystemData", "tmp", "Library"]
            // iCloud keeps a file that is not downloaded as a hidden placeholder: "." + real name + ".icloud".
            // .skipsHiddenFiles used to drop those silently, so the scan looked complete and Sync Folder offered the app
            // copy of the song for removal even though the real song was still in the folder. A placeholder cannot be
            // copied (the bytes are not on the device), but it means the scan must not be used for removals.
            func placeholderRealName(_ name: String) -> String? {
                let prefix = "."
                let suffix = ".icloud"
                guard name.hasPrefix(prefix), name.hasSuffix(suffix), name.count > prefix.count + suffix.count else { return nil }
                let inner = String(name.dropFirst(prefix.count).dropLast(suffix.count))
                return inner.isEmpty ? nil : inner
            }
            func notePlaceholder(_ name: String) {
                guard let real = placeholderRealName(name) else { return }
                let ext = (real as NSString).pathExtension.lowercased()
                if audio.contains(ext) || extras.contains(ext) { locked { incomplete = true } }
            }
            // Ordinary hidden files are skipped by name, which is what .skipsHiddenFiles did. This method's own
            // ".sync_<uuid>" temporary copies are ignored as well.
            func isHiddenName(_ name: String) -> Bool {
                if name.hasPrefix(".") && !name.hasPrefix(".sync_") { notePlaceholder(name) }
                return name.hasPrefix(".")
            }

            func coordinatedCopy(_ src: URL, _ dst: URL) -> Bool {
                var ok = false
                var coordError: NSError?
                NSFileCoordinator().coordinate(readingItemAt: src, options: [], error: &coordError) { readURL in
                    do { try fm.copyItem(at: readURL, to: dst); ok = true } catch { ok = false }
                }
                return ok && coordError == nil
            }
            func fileSize(_ u: URL) -> Int64 {
                let n = (try? fm.attributesOfItem(atPath: u.path)[.size]) as? NSNumber
                return n?.int64Value ?? -1
            }
            // Copies one file into <Documents>/<playlist>/<rel>, never overwriting.
            func copyOne(_ src: URL, playlist rawPlaylist: String, rel: String) {
                let playlist = hiddenNames.contains(rawPlaylist) ? rawPlaylist + " (imported)" : rawPlaylist
                let ext = src.pathExtension.lowercased()
                func docsRel(_ u: URL) -> String? {
                    let docsPath = docs.standardizedFileURL.path
                    let p = u.standardizedFileURL.path
                    return p.hasPrefix(docsPath + "/") ? String(p.dropFirst(docsPath.count + 1)) : nil
                }
                guard audio.contains(ext) || extras.contains(ext) else { if !ext.isEmpty { locked { skipped += 1 } }; return }
                var dst = docs.appendingPathComponent(playlist, isDirectory: true).appendingPathComponent(rel)
                do { try fm.createDirectory(at: dst.deletingLastPathComponent(), withIntermediateDirectories: true, attributes: nil) } catch { locked { failed += 1; if let r = docsRel(dst) { kept.append(r) } }; return }
                let srcSize = fileSize(src)
                var skipThis = false
                var failThis = false
                var replaceInPlace = false   // sync mode: the new file is copied beside the old one and swapped in
                locked {
                    if fm.fileExists(atPath: dst.path) {
                        if fileSize(dst) == srcSize { skipThis = true }
                        else if mirrorOn && audio.contains(ext) { replaceInPlace = true }
                        else if extras.contains(ext) {
                            // A lyrics file or picture with the same name: the newer one replaces the old one.
                            // (A "(2)" copy would never be found: lyrics and covers are matched by the song's name.)
                            do { try fm.removeItem(at: dst) } catch { failThis = true }
                        } else {
                            let stem = dst.deletingPathExtension().lastPathComponent
                            let dir = dst.deletingLastPathComponent()
                            var n = 2
                            var candidate = dir.appendingPathComponent("\(stem) (\(n))").appendingPathExtension(ext)
                            while (fm.fileExists(atPath: candidate.path) || reserved.contains(candidate.path)) && n < 100 {
                                n += 1
                                candidate = dir.appendingPathComponent("\(stem) (\(n))").appendingPathExtension(ext)
                            }
                            dst = candidate
                        }
                    }
                    if !skipThis && !failThis { reserved.insert(dst.path) }
                }
                if skipThis { locked { skipped += 1; if let r = docsRel(dst) { kept.append(r) } }; return }
                if failThis { locked { failed += 1; if let r = docsRel(dst) { kept.append(r) } }; return }
                var ok = false
                if replaceInPlace {
                    // Copied under a hidden name first, so a copy that fails half way never damages the song that is there.
                    let tmp = dst.deletingLastPathComponent().appendingPathComponent(".sync_" + UUID().uuidString).appendingPathExtension(ext)
                    if coordinatedCopy(src, tmp) {
                        do { _ = try fm.replaceItemAt(dst, withItemAt: tmp); ok = true }
                        catch { try? fm.removeItem(at: tmp) }
                    } else { try? fm.removeItem(at: tmp) }
                } else {
                    ok = coordinatedCopy(src, dst)
                    if !ok { try? fm.removeItem(at: dst) }   // a half-written copy must not stay behind (it would later look like another version of the song)
                }
                locked {
                    if ok {
                        if audio.contains(ext) {
                            copied += 1
                            if let r = docsRel(dst) { added.append(r) }
                        }
                        if let r = docsRel(dst) { kept.append(r) }
                        touched.insert(playlist)
                    } else {
                        failed += 1
                        // A file that could not be copied is still in the chosen folder: sync must not treat the copy already in the app as missing.
                        if let r = docsRel(dst) { kept.append(r) }
                    }
                }
            }
            var jobs: [(URL, String, String)] = []   // (file, playlist, path inside the playlist)
            func walk(_ dir: URL, playlist: String) {
                // Hidden entries are NOT skipped by the enumerator: iCloud placeholders are hidden, and dropping them
                // before they can be seen is exactly what made the scan look complete. They are handled by name below.
                guard let en = fm.enumerator(at: dir, includingPropertiesForKeys: [.isDirectoryKey], options: [], errorHandler: { _, _ in
                    // Keep going (other files can still copy), but remember that this scan is not complete.
                    locked { incomplete = true }
                    return true
                }) else {
                    locked { incomplete = true }
                    return
                }
                let base = dir.standardizedFileURL.path
                for case let url as URL in en {
                    let isDir: Bool
                    do { isDir = try url.resourceValues(forKeys: [.isDirectoryKey]).isDirectory ?? false }
                    catch { locked { incomplete = true }; continue }
                    let name = url.lastPathComponent
                    if isHiddenName(name) {
                        if isDir { en.skipDescendants() }   // a hidden folder's contents are left out, as before
                        continue
                    }
                    if isDir { continue }
                    let full = url.standardizedFileURL.path
                    let rel = full.hasPrefix(base + "/") ? String(full.dropFirst(base.count + 1)) : url.lastPathComponent
                    // Safety net in case an enumerator ever reports a file from a hidden folder anyway.
                    if rel.split(separator: "/").contains(where: { $0.hasPrefix(".") }) { continue }
                    jobs.append((url, playlist, rel))
                }
            }

            let children: [URL]
            do {
                // Not .skipsHiddenFiles: see walk() above. Hidden entries are filtered by name so iCloud placeholders
                // can still be recognised.
                children = try fm.contentsOfDirectory(at: root, includingPropertiesForKeys: [.isDirectoryKey], options: [])
            } catch {
                locked { failed += 1; incomplete = true }
                children = []
            }
            for child in children {
                let isDir: Bool
                do { isDir = try child.resourceValues(forKeys: [.isDirectoryKey]).isDirectory ?? false }
                catch { locked { incomplete = true }; continue }
                let name = child.lastPathComponent
                if isHiddenName(name) { continue }
                if isDir {
                    walk(child, playlist: name)
                } else {
                    // Songs loose in the chosen folder go into a playlist named after that folder.
                    jobs.append((child, root.lastPathComponent, name))
                }
            }
            let group = DispatchGroup()
            let slots = DispatchSemaphore(value: 4)
            let copyQueue = DispatchQueue(label: "importFolder.copy", qos: .userInitiated, attributes: .concurrent)
            // Progress for the loading card in Settings: how many of the files found are done (about 100 updates at most).
            let totalJobs = jobs.count
            var doneJobs = 0
            let reportEvery = max(1, totalJobs / 100)
            DispatchQueue.main.async { [weak self] in
                self?.sendEvent(withName: "ImportProgress", body: ["done": 0, "total": totalJobs])
            }
            for job in jobs {
                slots.wait()
                group.enter()
                copyQueue.async {
                    copyOne(job.0, playlist: job.1, rel: job.2)
                    // The count and its dispatch to the main queue happen under the same lock, so the events reach JS in
                    // count order (two files finishing together could otherwise deliver 51 before 50, and the final
                    // "all done" reading before the one under it).
                    locked {
                        doneJobs += 1
                        let doneNow = doneJobs
                        if doneNow % reportEvery == 0 || doneNow == totalJobs {
                            DispatchQueue.main.async { [weak self] in
                                self?.sendEvent(withName: "ImportProgress", body: ["done": doneNow, "total": totalJobs])
                            }
                        }
                    }
                    slots.signal()
                    group.leave()
                }
            }
            group.wait()
            added.sort()
            resolve(["playlists": Array(touched).sorted(), "copied": copied, "skipped": skipped, "failed": failed, "added": added, "kept": kept, "incomplete": incomplete])
        }
    }

    @objc(getProgress:rejecter:)
    func getProgress(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let position = currentPositionSeconds()
        // Was `queue[currentIndex].duration` — but currentIndex is bumped
        // to the INCOMING track the moment a crossfade starts (see advance/
        // startCrossfade), well before the handoff itself completes. For
        // the whole crossfade window, that paired the OUTGOING track's real
        // position (still correct — activeNode hasn't swapped yet) with the
        // INCOMING track's duration, a genuinely inconsistent reading. Since
        // currentFile only gets reassigned at the same moment activeNode/
        // segmentStartOffsetSeconds do (see loadAndScheduleCurrentTrack and
        // runCrossfade's handoff), deriving duration from it instead keeps
        // position and duration always describing the same track.
        let duration = currentDurationSeconds()
        let who = progressTrackIdentity()
        resolve(["position": position, "duration": duration, "buffered": duration, "id": who.id, "qid": who.qid])
    }

    // Which song a position/duration reading describes: the outgoing song
    // until the crossfade's halfway point, then the incoming one. JS drops a
    // reading that does not belong to the song it is showing (a late reading
    // from before a skip used to make the progress bar jump).
    private func progressTrackIdentity() -> (id: String, qid: String) {
        let t: Track? = (isCrossfading && crossfadeAnnouncedIncoming) ? crossfadeIncomingTrack : activeNodeTrack
        return (t?.id ?? "", t?.qid ?? "")
    }

    @objc(getState:rejecter:)
    func getState(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(state.rawValue)
    }

    @objc(setRepeatMode:resolver:rejecter:)
    func setRepeatMode(_ mode: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        repeatMode = RepeatModeValue(rawValue: mode.intValue) ?? .off
        // Re-arm (or disarm) the end-of-track crossfade for the new mode,
        // otherwise toggling loop mid-song wouldn't take effect until the
        // next track started.
        if state == .playing && !isCrossfading { scheduleCrossfadeLeadIn() }
        resolve(nil)
    }

    // MARK: - EQ / normalization / crossfade

    // `bands` is 10 gain values in dB, index-matched to eq.js's BAND_HZ
    // (32Hz..16kHz). A "flat" preset is just all zeros — no special-casing
    // needed, the EQ node stays attached and active either way, it's just
    // a no-op at that point.
    private func applyEQBandShape() {
        // Every call puts each band back on its fixed frequency, width and filter type before setting the gain.
        // This used to happen only when the custom EQ had been used, tracked by a flag; if that flag was ever
        // out of step (an engine rebuild, a route change) a normal preset could be left on the custom EQ's
        // frequencies. Doing it every time is cheap and cannot get out of step.
        eqCustomActive = false
        let eqFrequencies: [Float] = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
        for (i, freq) in eqFrequencies.enumerated() where i < eqNode.bands.count {
            eqNode.bands[i].filterType = .parametric
            eqNode.bands[i].frequency = freq
            eqNode.bands[i].bandwidth = 1.0
            eqNode.bands[i].bypass = false
        }
    }

    private func applyEQBandValues(_ bands: [NSNumber]) {
        applyEQBandShape()
        for (i, gain) in bands.enumerated() where i < eqNode.bands.count {
            eqNode.bands[i].gain = gain.floatValue
        }
    }

    // --- EQ changes that land in the middle of a crossfade -----------------
    // During the overlap both songs are audible, so swapping every band at
    // once is heard as a step. Frequencies, bandwidths and filter types still
    // apply at once (a different band layout has to be in place before the
    // gain curve means anything), but the gains and global gain are morphed
    // over what is left of the fade. A second change reads the gains that are
    // on the node at that moment, so it ramps from there instead of jumping
    // back to the original preset.
    private func eqChangeIsInsideCrossfade() -> Bool {
        if isCrossfading { return true }
        if let ended = crossfadeEndedAt, Date().timeIntervalSince(ended) < 0.3 { return true }
        return false
    }

    private func eqMorphRemainingSeconds() -> Double {
        if isCrossfading, let started = crossfadeStartedAt {
            return max(0, started.addingTimeInterval(crossfadeLengthSeconds).timeIntervalSinceNow)
        }
        if let ended = crossfadeEndedAt {
            return max(0, 0.3 - Date().timeIntervalSince(ended))
        }
        return 0
    }

    private func startEQGainMorph(targetGains: [Float], targetGlobal: Float, applyShape: (() -> Void)? = nil) {
        eqMorphTimer?.invalidate()
        eqMorphTimer = nil
        applyShape?()
        let count = min(eqNode.bands.count, targetGains.count)
        guard count > 0 else { return }
        let startGains = (0..<count).map { eqNode.bands[$0].gain }
        let startGlobal = eqNode.globalGain
        let remaining = eqMorphRemainingSeconds()
        // At least half a second so a change near the very end is still
        // heard as a smooth move, never longer than the crossfade itself.
        let duration = min(max(0.5, crossfadeLengthSeconds), max(0.5, remaining))
        let began = Date()
        let timer = Timer(timeInterval: 1.0 / 60.0, repeats: true) { [weak self] t in
            guard let self = self else { t.invalidate(); return }
            let p = min(1.0, max(0.0, Date().timeIntervalSince(began) / duration))
            let f = Float(p)
            for i in 0..<count {
                self.eqNode.bands[i].gain = startGains[i] + (targetGains[i] - startGains[i]) * f
            }
            self.eqNode.globalGain = startGlobal + (targetGlobal - startGlobal) * f
            if p >= 1.0 {
                t.invalidate()
                if self.eqMorphTimer === t { self.eqMorphTimer = nil }
            }
        }
        eqMorphTimer = timer
        RunLoop.main.add(timer, forMode: .common)
        debugLog(String(format: "[XFADE] EQ morphed over %.2fs (crossfade %.2fs)", duration, crossfadeLengthSeconds))
    }

    @objc(setEQBands:resolver:rejecter:)
    func setEQBands(_ bands: [NSNumber], resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        if eqChangeIsInsideCrossfade() {
            startEQGainMorph(targetGains: bands.map { $0.floatValue },
                             targetGlobal: eqNode.globalGain,
                             applyShape: { [weak self] in guard let self = self else { return }; self.applyEQBandShape() })
        } else {
            applyEQBandValues(bands)
        }
        scheduleLoudnessRefresh()
        resolve(nil)
    }

    // Switching to another EQ: the bands, the pre-amp and the song's loudness gain all change in the same moment.
    // They used to arrive one after the other (bands first, then the pre-amp from a second call, then the song gain
    // about a fifth of a second later), so for a moment the new EQ played with the old pre-amp and the old gain,
    // which was heard as a burst or a dip. The gain is worked out for the new EQ and applied with the EQ itself.
    @objc(setEQBandsWithPreAmp:preAmp:resolver:rejecter:)
    func setEQBandsWithPreAmp(_ bands: [NSNumber], preAmp: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let newGain = min(12, max(-12, preAmp.floatValue))
        if eqChangeIsInsideCrossfade() {
            startEQGainMorph(targetGains: bands.map { $0.floatValue },
                             targetGlobal: newGain,
                             applyShape: { [weak self] in guard let self = self else { return }; self.applyEQBandShape() })
        } else {
            if newGain < eqNode.globalGain { eqNode.globalGain = newGain }   // going quieter: lower the pre-amp first
            applyEQBandValues(bands)
            eqNode.globalGain = newGain
        }
        applyLoudnessForEQNow()
        resolve(nil)
    }

    // Custom (parametric) EQ: every band gets its own frequency (Hz), gain (dB), bandwidth (octaves,
    // JS converts Q to this) and filter type (0 = peak, 1 = low shelf, 2 = high shelf).
    private var eqCustomActive = false
    private func applyEQParametricShape(_ freqs: [NSNumber], bandwidths: [NSNumber], types: [NSNumber]) {
        eqCustomActive = true
        for i in 0..<eqNode.bands.count where i < freqs.count && i < bandwidths.count {
            let band = eqNode.bands[i]
            let t = i < types.count ? types[i].intValue : 0
            band.filterType = t == 1 ? .lowShelf : (t == 2 ? .highShelf : .parametric)
            band.frequency = min(20000, max(20, freqs[i].floatValue))
            band.bandwidth = min(5, max(0.05, bandwidths[i].floatValue))
            band.bypass = false
        }
    }

    private func applyEQParametricValues(_ freqs: [NSNumber], gains: [NSNumber], bandwidths: [NSNumber], types: [NSNumber]) {
        applyEQParametricShape(freqs, bandwidths: bandwidths, types: types)
        for i in 0..<eqNode.bands.count where i < gains.count {
            eqNode.bands[i].gain = min(24, max(-24, gains[i].floatValue))
        }
    }

    @objc(setEQParametric:gains:bandwidths:types:resolver:rejecter:)
    func setEQParametric(_ freqs: [NSNumber], gains: [NSNumber], bandwidths: [NSNumber], types: [NSNumber], resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        if eqChangeIsInsideCrossfade() {
            startEQGainMorph(targetGains: gains.map { min(24, max(-24, $0.floatValue)) },
                             targetGlobal: eqNode.globalGain,
                             applyShape: { [weak self] in guard let self = self else { return }; self.applyEQParametricShape(freqs, bandwidths: bandwidths, types: types) })
        } else {
            applyEQParametricValues(freqs, gains: gains, bandwidths: bandwidths, types: types)
        }
        scheduleLoudnessRefresh()
        resolve(nil)
    }

    @objc(setEQParametricWithPreAmp:gains:bandwidths:types:preAmp:resolver:rejecter:)
    func setEQParametricWithPreAmp(_ freqs: [NSNumber], gains: [NSNumber], bandwidths: [NSNumber], types: [NSNumber], preAmp: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let newGain = min(12, max(-12, preAmp.floatValue))
        if eqChangeIsInsideCrossfade() {
            startEQGainMorph(targetGains: gains.map { min(24, max(-24, $0.floatValue)) },
                             targetGlobal: newGain,
                             applyShape: { [weak self] in guard let self = self else { return }; self.applyEQParametricShape(freqs, bandwidths: bandwidths, types: types) })
        } else {
            if newGain < eqNode.globalGain { eqNode.globalGain = newGain }
            applyEQParametricValues(freqs, gains: gains, bandwidths: bandwidths, types: types)
            eqNode.globalGain = newGain
        }
        applyLoudnessForEQNow()
        resolve(nil)
    }

    // Pre-amp: a single broadband gain stage, in dB, applied on top of the
    // 10 EQ bands rather than as one more band — AVAudioUnitEQ has exactly
    // this built in (`globalGain`), separate from its per-band filters, so
    // this doesn't need its own mixer node. Clamped to ±12dB: wide enough
    // to compensate for a quiet library or pull back a hot one, but a
    // preset already pushing several bands toward +6dB plus a +12dB
    // pre-amp on top risks clipping before it ever reaches
    // normalizerNode — ±12 keeps that combination survivable rather than
    // trying to guard against every possible band+preamp combination.
    @objc(setPreAmp:resolver:rejecter:)
    func setPreAmp(_ db: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let target = min(12, max(-12, db.floatValue))
        if eqChangeIsInsideCrossfade() {
            startEQGainMorph(targetGains: eqNode.bands.map { $0.gain }, targetGlobal: target)
        } else {
            eqNode.globalGain = target
        }
        scheduleLoudnessRefresh()
        resolve(nil)
    }

    // MARK: Spatial (width and balance)
    //
    // Width widens or narrows the stereo image (100% = the recording as it is,
    // 0% = mono, 200% = twice as wide), Balance moves it left or right (0 =
    // centre). Both are done by a small effect of our own between the
    // normalizer and the main mixer. It is only put into the signal path the
    // first time a setting leaves its default, so people who never touch these
    // have exactly the graph they had before.
    private var spatialUnit: SpatialAudioUnit? = nil
    private var spatialInstalling = false
    private var spatialWidth: Float = 1
    private var spatialBalance: Float = 0

    // MARK: - Visualizer
    // Eight loudness readings (low to high pitch) of what is playing, sent to JS about 45
    // times a second for the song-list visualizer. It is a small tap on the main mixer and
    // exists only while the visualizer is switched on (JS turns it on and off).
    private var vizOn = false
    // Picture in Picture draws the same readings itself, so the tap stays while either one wants it.
    private var pipVizOn = false
    private var vizLatest: [Double] = []
    private var vizLatestAt: TimeInterval = 0
    private var vizLastSent: TimeInterval = 0
    // About 3 GB of memory or less: the older phones this app still runs on. Fewer visualizer updates there (25 a second
    // instead of 50) so the JS side has less to chew on while the audio is playing.
    static let isLowEndDevice: Bool = ProcessInfo.processInfo.physicalMemory < UInt64(3.5 * 1024 * 1024 * 1024)
    private var vizMinInterval: TimeInterval { AudioEngine.isLowEndDevice ? 0.04 : 0.02 }
    private var vizWin: [Double] = []
    // The same ten octave bands the EQ uses (32 Hz to 16 kHz), so the visualizer and the EQ speak the same
    // scale: log frequency across, dB (log amplitude) up.
    private let vizFreqs: [Double] = [32, 64, 125, 250, 500, 1000, 2000, 4000, 8000, 16000]
    // 4096 samples (about 93 ms) per reading. The old 1024-sample window (23 ms) could not resolve the low
    // bands at all (its bins were 43 Hz wide), so bass was smeared and unreliable. A ring buffer keeps the
    // last 4096 samples and a new reading is made on every tap callback.
    private let vizWinSize = 4096
    private var vizRing = [Float](repeating: 0, count: 4096)
    private var vizRingPos = 0
    private var vizFilled = 0

    @objc(setVisualizerEnabled:)
    func setVisualizerEnabled(_ on: NSNumber) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            let want = on.boolValue
            self.vizOn = want
            if !want { if !self.pipVizOn { self.engine.mainMixerNode.removeTap(onBus: 0) }; return }
            self.installVizTap()   // removes the old tap first, so a repeated "on" is safe: the tap is put in fresh
        }
    }

    // The physical orientation of the phone, independent of the app's fixed
    // portrait interface. JS reads this before opening the Player (to pick the
    // open animation) and keeps listening for changes (so the Player can draw
    // its content rotated). Flat/unknown/upside-down are ignored; the last
    // stable value is returned instead.
    @objc(getDeviceOrientation:rejecter:)
    func getDeviceOrientation(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        // Do the setup and the read on the main thread: that is where UIKit
        // reports a meaningful orientation right after notifications start.
        DispatchQueue.main.async {
            self.beginDeviceOrientationTrackingIfNeeded()
            if let current = AudioEngine.stableOrientationName(UIDevice.current.orientation) {
                self.lastStableDeviceOrientation = current
            }
            resolve(self.lastStableDeviceOrientation)
        }
    }

    private func setPipVisualizer(_ on: Bool) {
        if on == pipVizOn { return }
        pipVizOn = on
        if vizOn { return }   // the app's own visualizer already has the tap in
        if on { installVizTap() } else { engine.mainMixerNode.removeTap(onBus: 0) }
    }

    private func installVizTap() {
        let mixer = engine.mainMixerNode
        mixer.removeTap(onBus: 0)
        mixer.installTap(onBus: 0, bufferSize: 1024, format: nil) { [weak self] buffer, _ in
            self?.vizProcess(buffer)
        }
    }

    private func vizProcess(_ buffer: AVAudioPCMBuffer) {
        guard let ch = buffer.floatChannelData else { return }
        let n = Int(buffer.frameLength)
        if n < 64 { return }
        let N = vizWinSize
        if vizWin.count != N {
            vizWin = (0..<N).map { 0.5 - 0.5 * cos(2.0 * Double.pi * Double($0) / Double(N - 1)) }
        }
        let left = ch[0]
        let right: UnsafeMutablePointer<Float>? = buffer.format.channelCount > 1 ? ch[1] : nil
        for i in 0..<n {
            var v = left[i]
            if let r = right { v = 0.5 * (v + r[i]) }
            vizRing[vizRingPos] = v
            vizRingPos = (vizRingPos + 1) & (N - 1)
        }
        vizFilled = min(N, vizFilled + n)
        let now = ProcessInfo.processInfo.systemUptime
        if now - vizLastSent < vizMinInterval || vizFilled < N { return }
        let sr = buffer.format.sampleRate
        var levels = [Double]()
        levels.reserveCapacity(vizFreqs.count)
        for (bandIndex, f) in vizFreqs.enumerated() {
            let w = 2.0 * Double.pi * f / sr
            let coeff = 2.0 * cos(w)
            var s1 = 0.0
            var s2 = 0.0
            var idx = vizRingPos   // the oldest sample
            for i in 0..<N {
                let s0 = Double(vizRing[idx]) * vizWin[i] + coeff * s1 - s2
                s2 = s1
                s1 = s0
                idx = (idx + 1) & (N - 1)
            }
            let power = s1 * s1 + s2 * s2 - coeff * s1 * s2
            let amp = 4.0 / Double(N) * sqrt(max(0.0, power))   // x2 for the window, x2 for one-sided
            // Music carries about 3 dB less per bin for every octave up, so a 3 dB per octave tilt makes a
            // typical song read level across the bands instead of sloping off to the right.
            let db = 20.0 * log10(amp + 1e-7) + 3.0 * Double(bandIndex)
            levels.append(min(1.0, max(0.0, (db + 66.0) / 54.0)))
        }
        vizLastSent = now
        DispatchQueue.main.async { [weak self] in
            guard let self = self, self.vizOn || self.pipVizOn else { return }
            self.vizLatest = levels
            self.vizLatestAt = ProcessInfo.processInfo.systemUptime
            if self.vizOn { self.sendEvent(withName: "VizLevels", body: ["l": levels]) }
        }
    }

    @objc(setSpatial:balance:)
    func setSpatial(_ width: NSNumber, balance: NSNumber) {
        DispatchQueue.main.async { [weak self] in
            guard let self = self else { return }
            self.spatialWidth = min(2, max(0, width.floatValue))
            self.spatialBalance = min(1, max(-1, balance.floatValue))
            self.spatialUnit?.targetWidth = self.spatialWidth
            self.spatialUnit?.targetBalance = self.spatialBalance
            let neutral = abs(self.spatialWidth - 1) < 0.001 && abs(self.spatialBalance) < 0.001
            if self.spatialUnit == nil && !neutral { self.installSpatialUnit() }
        }
    }

    private var spatialAV: AVAudioUnit? = nil
    // Set when the effect failed its own check: Width and Balance then do nothing
    // for the rest of the session instead of leaving the song silent.
    private var spatialUnavailable = false

    private func installSpatialUnit() {
        if spatialInstalling || spatialUnit != nil || spatialUnavailable { return }
        spatialInstalling = true
        let desc = AudioComponentDescription(componentType: kAudioUnitType_Effect,
                                             componentSubType: 0x73707264,        // 'sprd'
                                             componentManufacturer: 0x53795331,   // 'SyS1'
                                             componentFlags: 0, componentFlagsMask: 0)
        if !spatialUnitRegistered {
            AUAudioUnit.registerSubclass(SpatialAudioUnit.self, as: desc, name: "SySlate: Spatial", version: 1)
            spatialUnitRegistered = true
        }
        AVAudioUnit.instantiate(with: desc, options: []) { [weak self] avUnit, error in
            DispatchQueue.main.async {
                guard let self = self else { return }
                self.spatialInstalling = false
                guard let avUnit = avUnit, let au = avUnit.auAudioUnit as? SpatialAudioUnit else {
                    self.debugLog("[SPATIAL] could not create the effect: \(String(describing: error))")
                    self.spatialUnavailable = true
                    return
                }
                // Use the format of the signal it is placed into, on both sides,
                // instead of letting the engine negotiate from a fixed default.
                let fmt = self.normalizerNode.outputFormat(forBus: 0)
                guard fmt.sampleRate > 0, fmt.channelCount == 2 else {
                    self.debugLog("[SPATIAL] not added: unexpected signal format \(fmt)")
                    self.spatialUnavailable = true
                    return
                }
                do {
                    try au.inputBusses[0].setFormat(fmt)
                    try au.outputBusses[0].setFormat(fmt)
                } catch {
                    self.debugLog("[SPATIAL] could not set the effect format: \(error)")
                }
                au.targetWidth = self.spatialWidth
                au.targetBalance = self.spatialBalance
                // Rewiring the signal path while the engine is running left the song
                // silent until the next pause and play (the effect itself rendered
                // fine). So the engine is paused for the change and started again,
                // the way every other graph change in the app is made. The output is
                // eased to silence first (and the pause waits for that), so stopping
                // the engine mid-song does not click.
                let rewire: () -> Void = { [weak self] in
                    guard let self = self else { return }
                    let wasRunning = self.engine.isRunning
                    let nodeWasPlaying = self.activeNode?.isPlaying ?? false
                    if wasRunning { self.engine.pause() }
                    self.engine.attach(avUnit)
                    self.engine.disconnectNodeOutput(self.normalizerNode)
                    self.engine.connect(self.normalizerNode, to: avUnit, format: fmt)
                    self.engine.connect(avUnit, to: self.engine.mainMixerNode, format: fmt)
                    if wasRunning {
                        self.engine.prepare()
                        do { try self.engine.start() } catch { self.debugLog("[SPATIAL] could not restart the engine after adding the effect: \(error)") }
                        if nodeWasPlaying, let n = self.activeNode, !n.isPlaying { n.play() }
                        self.debugLog("[SPATIAL] engine restarted for the change: running=\(self.engine.isRunning) nodePlaying=\(self.activeNode?.isPlaying ?? false)")
                    }
                }
                if self.engine.isRunning && !self.coldMuteHeld {
                    self.softMute(holdFor: 0.35)
                    DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { rewire() }
                } else {
                    rewire()
                }
                self.spatialUnit = au
                self.spatialAV = avUnit
                self.debugLog("[SPATIAL] effect added to the signal path (\(Int(fmt.sampleRate)) Hz, \(fmt.channelCount) ch)")
                for delay in [0.8, 3.0, 8.0] {
                    DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in self?.verifySpatialUnit() }
                }
            }
        }
    }

    // Self-check after the effect is added: if the engine is running but never
    // asked it for sound, or it reported errors, take it out again so the song
    // is never left silent because of it. What it saw is logged either way.
    private var spatialVerifyWaits = 0
    private func verifySpatialUnit() {
        guard let au = spatialUnit else { return }
        // The engine is stopped whenever the song is paused, so there is nothing
        // to judge yet: look again every 5 s (up to an hour) until it runs.
        if !engine.isRunning && au.renderCalls == 0 && spatialVerifyWaits < 720 {
            spatialVerifyWaits += 1
            DispatchQueue.main.asyncAfter(deadline: .now() + 5) { [weak self] in self?.verifySpatialUnit() }
            return
        }
        debugLog("[SPATIAL] check: engineRunning=\(engine.isRunning) renders=\(au.renderCalls) errors=\(au.renderErrors) lastStatus=\(au.lastStatus) largestSlice=\(au.maxFramesSeen)")
        if au.renderErrors > 0 || (engine.isRunning && au.renderCalls == 0) {
            removeSpatialUnit()
        }
    }

    private func removeSpatialUnit() {
        guard let av = spatialAV else { return }
        let rewire: () -> Void = { [weak self] in
            guard let self = self else { return }
            let wasRunning = self.engine.isRunning
            let nodeWasPlaying = self.activeNode?.isPlaying ?? false
            if wasRunning { self.engine.pause() }
            self.engine.disconnectNodeOutput(self.normalizerNode)
            self.engine.disconnectNodeOutput(av)
            self.engine.detach(av)
            self.engine.connect(self.normalizerNode, to: self.engine.mainMixerNode, format: nil)
            if wasRunning {
                self.engine.prepare()
                do { try self.engine.start() } catch { self.debugLog("[SPATIAL] could not restart the engine after removing the effect: \(error)") }
                if nodeWasPlaying, let n = self.activeNode, !n.isPlaying { n.play() }
            }
        }
        if engine.isRunning && !coldMuteHeld {
            softMute(holdFor: 0.35)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.06) { rewire() }
        } else {
            rewire()
        }
        spatialUnit = nil
        spatialAV = nil
        spatialUnavailable = true
        debugLog("[SPATIAL] effect removed again (it was not working); Width and Balance are off until the app is restarted")
    }

    // Toggling .bypass on an AVAudioUnitEffect while audio is actively
    // flowing through it is a well-known click/pop source — the unit's
    // internal DSP state (the Dynamics Processor's attack/release envelope
    // history) gets abruptly cut in or out of the signal path mid-stream,
    // which is exactly what "pops like plugging in an audio device"
    // describes. Ducking preMixNode (shared downstream of both player
    // nodes) briefly around the toggle means the discontinuity happens
    // while the signal is silent instead of live.
    private var normToggleToken: UInt64 = 0
    private var normToggleBaseVol: Float? = nil

    private func duckedNormalizerBypassFlip(_ bypassed: Bool) {
        // Widened from 15ms/40ms — the pop was specifically reported on the
        // OFF direction (normalizer active → bypassed), which makes sense:
        // turning bypass ON abruptly discards whatever gain reduction the
        // Dynamics Processor was actively applying at that instant, a
        // bigger signal discontinuity than the OFF→ON direction (which
        // starts the DSP fresh at zero reduction). The original duck
        // window was probably just too short to fully mask that specific
        // case. This is a width increase, not a fix for a specific
        // diagnosed cause — couldn't confirm the exact mechanism without
        // device audio to inspect.
        // A gentle dip: ease down, switch while quiet, ease back up. Short
        // linear ramps were themselves audible as a click-like "reverse pop".
        // Shorter than before (110/40/160): the dip only has to hide the switch,
        // which is a step in the signal, so it needs to be near silent at that
        // one moment and no longer.
        let duckMs = 70.0
        let settleMs = 20.0
        let riseMs = 110.0
        normToggleToken &+= 1
        let token = normToggleToken
        let startVol = normToggleBaseVol ?? preMixNode.outputVolume
        normToggleBaseVol = startVol
        let steps = 16
        for i in 0...steps {
            let delay = duckMs * Double(i) / Double(steps) / 1000.0
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self = self, token == self.normToggleToken else { return }
                let t = Double(i) / Double(steps)
                self.preMixNode.outputVolume = startVol * Float(0.5 * (1 + cos(t * Double.pi)))
            }
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + duckMs / 1000.0) { [weak self] in
            guard let self = self, token == self.normToggleToken else { return }
            self.normalizerNode.bypass = bypassed
        }
        for i in 0...steps {
            let delay = (duckMs + settleMs) / 1000.0 + (riseMs * Double(i) / Double(steps) / 1000.0)
            DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
                guard let self = self, token == self.normToggleToken else { return }
                let t = Double(i) / Double(steps)
                self.preMixNode.outputVolume = startVol * Float(0.5 * (1 - cos(t * Double.pi)))
                if i == steps { self.normToggleBaseVol = nil }
            }
        }
    }

    // Volume Normalization on/off. The compressor's settings are slid between
    // "off" (threshold +20 dB, head room 40 dB: nothing is touched) and "on"
    // (-12 dB, 5 dB) over about 0.3 s, so the sound changes smoothly and there is
    // no step to click. The unit's bypass switch is only used once per session,
    // the first time the feature is turned on (while the sound is ducked, as
    // before); after that the unit stays in the path and is simply neutral.
    private var normMix: Float = 0
    private var normRampToken: UInt64 = 0

    private func applyNormalizerMix(_ m: Float) {
        normMix = m
        let unit = normalizerNode.audioUnit
        AudioUnitSetParameter(unit, kDynamicsProcessorParam_Threshold, kAudioUnitScope_Global, 0, 20.0 + (AudioEngine.normThresholdOn - 20.0) * m, 0)
        AudioUnitSetParameter(unit, kDynamicsProcessorParam_HeadRoom, kAudioUnitScope_Global, 0, 40.0 + (AudioEngine.normHeadRoomOn - 40.0) * m, 0)
        AudioUnitSetParameter(unit, kDynamicsProcessorParam_OverallGain, kAudioUnitScope_Global, 0, AudioEngine.normMakeupOn * m, 0)
    }

    // "On" settings of Volume Normalization. This used to be threshold -12 dB / head room
    // 5 dB with NO make-up gain: it only shaved the loudest peaks a little and nothing
    // quiet was ever raised, so it was hard to hear any effect. Now it starts earlier
    // (-18 dB), squeezes harder (head room 6 dB is about 3:1) and adds back +4 dB, so
    // loud parts come down, quiet parts come up, and the song as a whole stays near the
    // same level. Peaks end up below about -8 dBFS, so nothing clips.
    private static let normThresholdOn: Float = -18.0
    private static let normHeadRoomOn: Float = 6.0
    private static let normMakeupOn: Float = 4.0

    // Reads how many dB the compressor is taking off right now (0 = doing nothing), into the
    // debug log, so it can be checked that Volume Normalization really is working.
    private func logNormalizerActivity(after delay: Double) {
        DispatchQueue.main.asyncAfter(deadline: .now() + delay) { [weak self] in
            guard let self = self, self.normMix > 0.99, !self.normalizerNode.bypass else { return }
            var amount: AudioUnitParameterValue = 0
            let err = AudioUnitGetParameter(self.normalizerNode.audioUnit, kDynamicsProcessorParam_CompressionAmount, kAudioUnitScope_Global, 0, &amount)
            self.debugLog(String(format: "[NORM] compressor is taking off %.1f dB right now (err=%d, playing=%@)", amount, Int(err), self.state == .playing ? "yes" : "no"))
        }
    }

    private func rampNormalizerMix(to target: Float, token: UInt64) {
        let from = normMix
        let steps = 24
        for i in 1...steps {
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.012 * Double(i)) { [weak self] in
                guard let self = self, token == self.normRampToken else { return }
                let x = Float(i) / Float(steps)
                let e = x * x * (3 - 2 * x)
                self.applyNormalizerMix(from + (target - from) * e)
            }
        }
        if target > 0.99 { for d in [1.0, 4.0, 10.0] { logNormalizerActivity(after: 0.012 * Double(steps) + d) } }
    }

    private func toggleNormalizerBypass(_ bypassed: Bool) {
        normRampToken &+= 1
        let token = normRampToken
        if normalizerNode.bypass {
            if bypassed { return }   // already off, nothing in the path
            // First time on: bring the unit into the path while it is neutral.
            applyNormalizerMix(0)
            duckedNormalizerBypassFlip(false)
            DispatchQueue.main.asyncAfter(deadline: .now() + 0.26) { [weak self] in
                guard let self = self, token == self.normRampToken else { return }
                self.rampNormalizerMix(to: 1, token: token)
            }
            return
        }
        rampNormalizerMix(to: bypassed ? 0 : 1, token: token)
    }

    // A crossfade setting changed while a song is already playing. Further
    // than 6 s before the end there is still time to apply the new rule now:
    // re-arm the lead-in (crossfade on) or replace it with the ordinary end
    // fade (crossfade off / zero length). Closer than that the transition
    // that is already armed is left exactly as it is, so switching a setting
    // can never start a second fade on top of the one about to run.
    private func rearmBoundaryAfterCrossfadeSettings(_ what: String) {
        guard state == .playing, !isCrossfading, !scratchActive, currentFile != nil,
              let idx = currentIndex, idx >= 0, idx < queue.count else {
            debugLog("[XFADE] \(what): no live track loaded, nothing re-armed")
            return
        }
        _ = idx
        let remaining = endFadeRemainingWall()
        guard remaining >= 6.0 else {
            debugLog(String(format: "[XFADE] %@: %.2fs left (< 6.0 s), kept the transition already armed", what, remaining))
            return
        }
        if crossfadeEnabled && crossfadeDurationEndOfTrackSeconds > 0.05 {
            scheduleCrossfadeLeadIn()
            debugLog(String(format: "[XFADE] %@: applied, crossfade lead-in re-armed with %.2fs left", what, remaining))
        } else {
            // scheduleCrossfadeLeadIn() is the only path that arms both, so
            // cancel its timer explicitly before handing the boundary back
            // to the end fade. A crossfade and an end fade must never both
            // be live.
            crossfadeLeadTimer?.invalidate()
            crossfadeLeadTimer = nil
            scheduleEndFade()
            debugLog(String(format: "[XFADE] %@: applied, crossfade off, end fade re-armed with %.2fs left", what, remaining))
        }
    }

    @objc(setCrossfadeEnabled:resolver:rejecter:)
    func setCrossfadeEnabled(_ enabled: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let old = crossfadeEnabled
        crossfadeEnabled = enabled.boolValue
        if old != crossfadeEnabled { rearmBoundaryAfterCrossfadeSettings("crossfade enabled changed") }
        resolve(nil)
    }

    @objc(setCrossfadeDuration:resolver:rejecter:)
    func setCrossfadeDuration(_ seconds: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        crossfadeDurationSkipSeconds = max(0, seconds.doubleValue)
        resolve(nil)
    }

    @objc(setCrossfadeDurationEndOfTrack:resolver:rejecter:)
    func setCrossfadeDurationEndOfTrack(_ seconds: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        let v = max(0, seconds.doubleValue)
        let changed = abs(v - crossfadeDurationEndOfTrackSeconds) > 0.001
        crossfadeDurationEndOfTrackSeconds = v
        if changed { rearmBoundaryAfterCrossfadeSettings("end-of-track crossfade duration changed") }
        resolve(nil)
    }

    // Renamed on the JS side to make clear this is the per-track dynamics
    // compressor (WITHIN a track), as distinct from setBetweenTrackNormEnabled
    // below (loudness matching ACROSS tracks) — see PreferencesContext.js.
    @objc(setWithinTrackNormEnabled:resolver:rejecter:)
    func setWithinTrackNormEnabled(_ enabled: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        toggleNormalizerBypass(!enabled.boolValue)
        resolve(nil)
    }

    @objc(setBetweenTrackNormEnabled:resolver:rejecter:)
    func setBetweenTrackNormEnabled(_ enabled: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        betweenTrackNormEnabled = enabled.boolValue
        resolve(nil)
    }

    @objc(setSilenceTrimEnabled:resolver:rejecter:)
    func setSilenceTrimEnabled(_ enabled: NSNumber, resolver resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        silenceTrimEnabled = enabled.boolValue
        if !enabled.boolValue { currentTailIsNaturalFade = false }
        resolve(nil)
    }
}

private extension Array {
    subscript(safe index: Int) -> Element? {
        indices.contains(index) ? self[index] : nil
    }
}


// Shared state between the main thread and the scratch render callback.
// Plain stored values: the audio thread only reads them (and writes pos /
// cur / gain), the main thread sets them before flipping `active`.
final class ScratchCore {
    var active = false
    var left: UnsafeMutablePointer<Float>?
    var right: UnsafeMutablePointer<Float>?
    var frames = 0
    var pos: Double = 0
    var step: Double = 1
    var cur: Float = 0
    var target: Float = 0
    var gain: Float = 0
    var gainTarget: Float = 0
    var gainRate: Float = 0.0035
    var motion: Float = 0
    // Set while a release/edge ease is running: the speed may cross zero on
    // its way from backward to forward, and that is not "held still", so the
    // silence gate must stay open through it (no stall/click).
    var keepMotion = false
    var level: Float = 1
    // Absolute song time (seconds) of the first frame in `left`/`right`.
    var windowStart: Double = 0
    // The disc cannot go below limitLo or past limitHi (song time, seconds):
    // the audio slows to a stop just before, instead of running into the end
    // of what is loaded. (The app's own limits are stricter: these are a backstop.)
    var limitHi: Double = .greatestFiniteMagnitude
    var limitLo: Double = 0
    var fileRate: Double = 44100
    // A replacement window prepared off the audio thread. The audio thread
    // swaps it in at the start of its next render, shifting `pos` by
    // `pendShift` frames so the sound carries on without a gap.
    var pendL: UnsafeMutablePointer<Float>?
    var pendR: UnsafeMutablePointer<Float>?
    var pendFrames = 0
    var pendShift: Double = 0
    var pendStart: Double = 0
    var retiredL: UnsafeMutablePointer<Float>?
    var retiredR: UnsafeMutablePointer<Float>?

    func release() {
        active = false
        let l = left, r = right
        let pl = pendL, pr = pendR, rl = retiredL, rr = retiredR
        left = nil
        right = nil
        pendL = nil; pendR = nil; pendFrames = 0
        retiredL = nil; retiredR = nil
        frames = 0
        // Freed a moment later so a render pass already in flight finishes.
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) {
            l?.deallocate()
            r?.deallocate()
            pl?.deallocate(); pr?.deallocate()
            rl?.deallocate(); rr?.deallocate()
        }
    }
}

// MARK: - Spatial effect (stereo width and balance)

private var spatialUnitRegistered = false
private let spatialErrUninitialized: OSStatus = -10867   // kAudioUnitErr_Uninitialized

// Peak limiter that sits at the very end of the signal path (inside the spatial unit, right before
// the main mixer). The EQ bands plus the pre-amp can push loud songs far past full scale, and
// nothing downstream of them held the level, so the output was hard-clipped (flat-topped waves,
// heard as loud crackly distortion). This looks 64 samples (1.4 ms) ahead, so the gain is already
// down when a peak arrives, and lets go slowly (about 45 ms) so bass notes do not pump. Below the
// ceiling (-1 dBFS) it changes nothing but delays the sound by 1.4 ms.
private final class LookaheadLimiter {
    private let size = 128            // ring size, a power of two
    private let mask = 127
    private let look = 64             // look-ahead and attack window, in samples
    private let ceiling: Float = 0.891
    private let release: Float = 0.0005
    private let delL: UnsafeMutablePointer<Float>
    private let delR: UnsafeMutablePointer<Float>
    private let needHist: UnsafeMutablePointer<Float>
    private let minHist: UnsafeMutablePointer<Float>
    private var idx = 0
    private var gain: Float = 1
    private var quietRun = 1000       // samples in a row that needed no reduction

    init() {
        delL = UnsafeMutablePointer<Float>.allocate(capacity: 128)
        delR = UnsafeMutablePointer<Float>.allocate(capacity: 128)
        needHist = UnsafeMutablePointer<Float>.allocate(capacity: 128)
        minHist = UnsafeMutablePointer<Float>.allocate(capacity: 128)
        reset()
    }

    deinit {
        delL.deallocate(); delR.deallocate(); needHist.deallocate(); minHist.deallocate()
    }

    func reset() {
        for i in 0..<size { delL[i] = 0; delR[i] = 0; needHist[i] = 1; minHist[i] = 1 }
        idx = 0
        gain = 1
        quietRun = 1000
    }

    func process(_ l: UnsafeMutablePointer<Float>, _ r: UnsafeMutablePointer<Float>, frames: Int) {
        let look = self.look
        let mask = self.mask
        for i in 0..<frames {
            let x = l[i]
            let y = r[i]
            let p = max(abs(x), abs(y))
            let need: Float = p > ceiling ? ceiling / p : 1
            idx = (idx + 1) & mask
            delL[idx] = x
            delR[idx] = y
            needHist[idx] = need
            if need < 1 { quietRun = 0 } else if quietRun < 100000 { quietRun += 1 }
            if quietRun >= 2 * look && gain >= 1 {
                // Nothing to limit now or in the last 128 samples: just the delay.
                minHist[idx] = 1
            } else {
                var m: Float = 1
                for j in 0..<look {
                    let v = needHist[(idx - j) & mask]
                    if v < m { m = v }
                }
                minHist[idx] = m
                var sum: Float = 0
                for j in 0..<look { sum += minHist[(idx - j) & mask] }
                let g = sum / Float(look)
                if g < gain { gain = g } else {
                    gain += (g - gain) * release
                    if gain > 0.99999 { gain = 1 }
                }
            }
            let d = (idx - (look - 1)) & mask
            var outL = delL[d] * gain
            var outR = delR[d] * gain
            if outL > 0.9999 { outL = 0.9999 } else if outL < -0.9999 { outL = -0.9999 }
            if outR > 0.9999 { outR = 0.9999 } else if outR < -0.9999 { outR = -0.9999 }
            l[i] = outL
            r[i] = outR
        }
    }
}

// Mid/side width plus left-right balance, in place on the stereo signal.
// Width scales the side (L minus R) part: 0 = mono, 1 = unchanged, 2 = twice as
// wide. Balance turns one side down: negative = left, positive = right. Both
// move toward their targets a little each sample so a slider never clicks.
// The input is pulled into a buffer of the unit's own (the pattern Apple's
// audio unit examples use) rather than into the host's output buffers.
private final class SpatialAudioUnit: AUAudioUnit {
    private var inputBusArray: AUAudioUnitBusArray!
    private var outputBusArray: AUAudioUnitBusArray!
    private var inputBuffer: AVAudioPCMBuffer?
    private let limiter = LookaheadLimiter()

    override func reset() {
        limiter.reset()
        super.reset()
    }
    var targetWidth: Float = 1
    var targetBalance: Float = 0
    private var curWidth: Float = 1
    private var curGainL: Float = 1
    private var curGainR: Float = 1
    // What the unit has seen, for the self-check and the log.
    var renderCalls: Int = 0
    var renderErrors: Int = 0
    var maxFramesSeen: Int = 0
    var lastStatus: Int32 = 0

    override init(componentDescription: AudioComponentDescription, options: AudioComponentInstantiationOptions = []) throws {
        try super.init(componentDescription: componentDescription, options: options)
        let format = AVAudioFormat(standardFormatWithSampleRate: 44100, channels: 2)!
        let inBus = try AUAudioUnitBus(format: format)
        let outBus = try AUAudioUnitBus(format: format)
        inputBusArray = AUAudioUnitBusArray(audioUnit: self, busType: .input, busses: [inBus])
        outputBusArray = AUAudioUnitBusArray(audioUnit: self, busType: .output, busses: [outBus])
        self.maximumFramesToRender = 8192
    }

    override var inputBusses: AUAudioUnitBusArray { return inputBusArray }
    override var outputBusses: AUAudioUnitBusArray { return outputBusArray }

    override func allocateRenderResources() throws {
        try super.allocateRenderResources()
        inputBuffer = AVAudioPCMBuffer(pcmFormat: inputBusses[0].format, frameCapacity: maximumFramesToRender)
        limiter.reset()
    }

    override func deallocateRenderResources() {
        super.deallocateRenderResources()
        inputBuffer = nil
    }

    override var internalRenderBlock: AUInternalRenderBlock {
        return { [unowned self] actionFlags, timestamp, frameCount, outputBusNumber, outputData, realtimeEventListHead, pullInputBlock in
            self.renderCalls &+= 1
            let n = Int(frameCount)
            if n > self.maxFramesSeen { self.maxFramesSeen = n }
            guard let pull = pullInputBlock, let inBuf = self.inputBuffer, frameCount <= inBuf.frameCapacity else {
                self.renderErrors &+= 1
                self.lastStatus = spatialErrUninitialized
                return spatialErrUninitialized
            }
            let bytes = frameCount * inBuf.format.streamDescription.pointee.mBytesPerFrame
            let inList = inBuf.mutableAudioBufferList
            let inABL = UnsafeMutableAudioBufferListPointer(inList)
            for i in 0..<inABL.count { inABL[i].mDataByteSize = bytes }
            let status = pull(actionFlags, timestamp, frameCount, 0, inList)
            if status != noErr {
                self.renderErrors &+= 1
                self.lastStatus = status
                return status
            }
            let outABL = UnsafeMutableAudioBufferListPointer(outputData)
            guard inABL.count >= 2, outABL.count >= 2,
                  let il = inABL[0].mData?.assumingMemoryBound(to: Float.self),
                  let ir = inABL[1].mData?.assumingMemoryBound(to: Float.self) else {
                // Not the layout this processes: pass the sound through untouched.
                for i in 0..<min(inABL.count, outABL.count) {
                    if outABL[i].mData == nil { outABL[i].mData = inABL[i].mData }
                    else if let src = inABL[i].mData, let dst = outABL[i].mData, dst != src { memcpy(dst, src, Int(bytes)) }
                    outABL[i].mDataByteSize = bytes
                }
                return noErr
            }
            for i in 0..<2 {
                if outABL[i].mData == nil { outABL[i].mData = inABL[i].mData }
                outABL[i].mDataByteSize = bytes
            }
            guard let ol = outABL[0].mData?.assumingMemoryBound(to: Float.self),
                  let orr = outABL[1].mData?.assumingMemoryBound(to: Float.self) else { return noErr }
            let tw = self.targetWidth
            let tb = self.targetBalance
            let tgl: Float = tb > 0 ? 1 - tb : 1
            let tgr: Float = tb < 0 ? 1 + tb : 1
            // Default settings: hand the sound on exactly as it came in.
            if tw == 1 && tb == 0 && self.curWidth == 1 && self.curGainL == 1 && self.curGainR == 1 {
                if ol != il { memcpy(ol, il, n * MemoryLayout<Float>.size) }
                if orr != ir { memcpy(orr, ir, n * MemoryLayout<Float>.size) }
                self.limiter.process(ol, orr, frames: n)
                return noErr
            }
            var w = self.curWidth
            var gl = self.curGainL
            var gr = self.curGainR
            let k: Float = 0.002
            for i in 0..<n {
                w += (tw - w) * k
                gl += (tgl - gl) * k
                gr += (tgr - gr) * k
                let l = il[i]
                let r = ir[i]
                let mid = (l + r) * 0.5
                let side = (l - r) * 0.5 * w
                ol[i] = (mid + side) * gl
                orr[i] = (mid - side) * gr
            }
            // The smoothing only ever gets close to the target; land on it exactly
            // so the default settings can use the exact pass-through above.
            if abs(tw - w) < 0.00002 { w = tw }
            if abs(tgl - gl) < 0.00002 { gl = tgl }
            if abs(tgr - gr) < 0.00002 { gr = tgr }
            self.curWidth = w
            self.curGainL = gl
            self.curGainR = gr
            self.limiter.process(ol, orr, frames: n)
            return noErr
        }
    }
}

// Receives the folder chosen in the system picker (see importFolder).
private final class FolderPickDelegate: NSObject, UIDocumentPickerDelegate {
    private var onPick: ((URL?) -> Void)?
    init(onPick: @escaping (URL?) -> Void) { self.onPick = onPick }
    func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
        let cb = onPick; onPick = nil
        cb?(urls.first)
    }
    func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
        let cb = onPick; onPick = nil
        cb?(nil)
    }
}

// MARK: - Siri & Shortcuts (App Intents, see SiriIntents.swift)

extension AudioEngine {
    /// The running engine, for the intents. Weak: it is never kept alive by this.
    static weak var siriInstance: AudioEngine?

    /// Receives the on/off choices from Settings > Siri & Shortcuts as JSON and keeps them where an intent can read
    /// them even when the app's JavaScript is not running. Only switches, nothing about the library or playback.
    @objc(setSiriSettings:)
    func setSiriSettings(_ json: String) {
        UserDefaults.standard.set(json, forKey: SiriSettings.defaultsKey)
        if #available(iOS 16.0, *) { SySlateShortcuts.updateAppShortcutParameters() }
    }

    /// Runs one playback command from an intent. It is queued first (JavaScript carries it out through the same paths
    /// the lock screen buttons use, so cold launches cannot drop it) and the event only pokes a running JS side.
    static func runSiriCommand(_ command: String) -> String {
        let id = SiriPendingStore.enqueue(["action": command])
        if let engine = siriInstance {
            DispatchQueue.main.async { engine.sendEvent(withName: "SiriCommand", body: nil) }
        }
        return id
    }

    // MARK: Library commands (play a song or playlist by name, queue, shuffle)

    /// Receives the song and playlist names from the app (a compact JSON index, see utils/siri.js and SiriBridge.js) and
    /// keeps them in a file inside the app's own storage, so an intent can match what was said even when the app's
    /// JavaScript is not running. An empty string deletes it. Called only while Siri is on.
    @objc(setSiriLibrary:)
    func setSiriLibrary(_ json: String) {
        SiriLibraryStore.save(json)
        if #available(iOS 16.0, *) { SySlateShortcuts.updateAppShortcutParameters() }
    }

    /// Hands a resolved library command (ids, never spoken text) to the JavaScript side. It is queued first, so it is not
    /// lost if the JavaScript is not up yet; the event only tells a running app to pick it up now.
    static func runSiriAction(_ json: String) -> String? {
        guard let data = json.data(using: .utf8),
              let obj = try? JSONSerialization.jsonObject(with: data),
              let cmd = obj as? [String: Any] else { return nil }
        let id = SiriPendingStore.enqueue(cmd)
        if let engine = siriInstance {
            DispatchQueue.main.async { engine.sendEvent(withName: "SiriCommand", body: nil) }
        }
        return id
    }

    /// The JavaScript side asks for the chosen alternate app icon, or nil for the default icon.
    @objc(getAppIcon:rejecter:)
    func getAppIcon(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async { resolve(UIApplication.shared.alternateIconName) }
    }

    /// An empty name puts the original icon back. iOS shows its own "icon changed" alert.
    @objc(setAppIcon:resolver:rejecter:)
    func setAppIcon(_ name: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async {
            let app = UIApplication.shared
            guard app.supportsAlternateIcons else {
                reject("E_ICON", "This install cannot change its icon.", nil)
                return
            }
            app.setAlternateIconName(name.isEmpty ? nil : name) { error in
                if let error = error { reject("E_ICON", error.localizedDescription, error) } else { resolve(nil) }
            }
        }
    }

    // MARK: - Picture in Picture (see PipController.swift)

    private func pip() -> PipController {
        if let existing = pipController { return existing }
        let made = PipController { [weak self] message in self?.debugLog(message) }
        made.now = { [weak self] in self?.pipNow() }
        made.wantsLevels = { [weak self] on in self?.setPipVisualizer(on) }
        made.levels = { [weak self] in
            guard let self = self, ProcessInfo.processInfo.systemUptime - self.vizLatestAt < 0.25 else { return [] }
            return self.vizLatest
        }
        made.setPlaying = { [weak self] play in self?.handleRemotePlayPause(wantsPlay: play) }
        made.stateChanged = { [weak self] armed, active, error in
            if !armed { self?.restorePipSessionIfOwned() }
            self?.sendEvent(withName: "PipState", body: ["armed": armed, "active": active, "error": error ?? ""])
        }
        pipController = made
        return made
    }

    // The song and spot the window shows: the same ones as the in-app display, including the halfway switch of a crossfade.
    private func pipNow() -> PipNow? {
        let who = progressTrackIdentity()
        if who.id.isEmpty { return nil }
        let track = queue.first(where: { $0.id == who.id && ($0.qid ?? "") == who.qid }) ?? activeNodeTrack
        return PipNow(id: who.id,
                      title: track?.title ?? "",
                      artist: artistOverrideById[who.id] ?? track?.artist ?? "",
                      artwork: track?.artwork ?? artworkOverrideById[who.id],
                      position: currentPositionSeconds(),
                      playing: displayedAsPaused.map { !$0 } ?? (state == .playing))
    }

    @objc(pipStart:rejecter:)
    func pipStart(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async {
            // Picture in Picture needs an active, non-mixable playback session. At launch the session was set to
            // mix with other apps until a song starts, so make it exclusive here too (even before the first Play).
            let session = AVAudioSession.sharedInstance()
            let changedCategory = session.category != .playback || session.categoryOptions.contains(.mixWithOthers)
            do {
                if changedCategory {
                    try session.setCategory(.playback, mode: .default, options: [])
                    self.debugLog("[SESSION] PiP: taking the sound from other apps now")
                }
                try session.setActive(true)
                if changedCategory { self.pipSessionOwned = true }
                self.debugLog("[PIP] audio session ready category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue)")
            } catch {
                self.debugLog("[PIP] audio session setup failed: \(error.localizedDescription)")
                if changedCategory {
                    do {
                        try session.setCategory(.playback, mode: .default, options: [.mixWithOthers])
                        self.debugLog("[SESSION] PiP setup failed: back to mixing with other apps")
                    } catch let restoreError {
                        self.debugLog("[SESSION] PiP setup failed and category restore failed: \(restoreError.localizedDescription)")
                    }
                }
            }
            let ok = self.pip().arm()
            if !ok { self.restorePipSessionIfOwned() }
            resolve(ok)
        }
    }

    @objc(pipStop:rejecter:)
    func pipStop(_ resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async {
            self.pipController?.disarm()
            self.restorePipSessionIfOwned()
            resolve(true)
        }
    }

    @objc(pipSetOptions:resolver:rejecter:)
    func pipSetOptions(_ options: NSDictionary, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async { self.pip().setOptions(options); resolve(true) }
    }

    @objc(pipSetSongs:resolver:rejecter:)
    func pipSetSongs(_ songs: NSArray, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async { self.pip().setSongs(songs); resolve(true) }
    }

    /// The JavaScript side asks for the waiting command (and clears it only after running it) when it starts, when it
    /// is poked, and on waking.
    @objc(takeSiriPending:rejecter:)
    func takeSiriPending(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(SiriPendingStore.peek())
    }

    /// Everything the [SIRI] trace file has recorded since the last drain (see SiriIntents.swift), for the debug log.
    @objc(takeSiriTrace:rejecter:)
    func takeSiriTrace(_ resolve: RCTPromiseResolveBlock, rejecter reject: RCTPromiseRejectBlock) {
        resolve(SiriTrace.take())
    }

    /// Removes a command after JavaScript has reported how it went.
    @objc(ackSiriPending:result:resolver:rejecter:)
    func ackSiriPending(_ id: String, result: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        SiriPendingStore.ack(id, result: result)
        resolve(nil)
    }

    /// Carries out a queued transport command through the normal remote-control path, now that JS is listening.
    @objc(runSiriPlayback:resolver:rejecter:)
    func runSiriPlayback(_ command: String, resolver resolve: @escaping RCTPromiseResolveBlock, rejecter reject: @escaping RCTPromiseRejectBlock) {
        DispatchQueue.main.async {
            self.handleSiriCommand(command)
            resolve(nil)
        }
    }

    private func handleSiriCommand(_ command: String) {
        SiriTrace.write("remote transport \(command) command received")
        switch command {
        case "play": handleRemotePlayPause(wantsPlay: true)
        case "pause": handleRemotePlayPause(wantsPlay: false)
        case "next": sendEvent(withName: "RemoteNext", body: nil)
        case "previous": sendEvent(withName: "RemotePrevious", body: nil)
        default: break
        }
    }
}
