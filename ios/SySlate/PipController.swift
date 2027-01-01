import Foundation
import AVFoundation
import AVKit
import CoreImage
import UIKit

// Picture in Picture for the lyrics and / or the cover. The window is a video call PiP
// (AVPictureInPictureVideoCallViewController) whose content is a UIImageView this class redraws itself, so it keeps
// working while the app is in the background and the JavaScript side is idle: the position and the song come straight
// from the engine (see AudioEngine.pipNow), and JS only hands over the lyrics, cover path and colors of the songs
// around the current one. Everything here runs on the main thread.
// The Player's PiP button is a toggle. Arming creates the controller and its hidden source view and keeps them in the
// window while the toggle stays on; when the app goes to the background iOS opens the window by itself
// (canStartPictureInPictureAutomaticallyFromInline). Coming back to the app closes the window but stays armed, so
// leaving again opens it again. Turning the toggle off tears everything down. It never touches playback or the audio
// session (AudioEngine does). The window has no play or pause button (video call PiP has none); the system's own close
// button is the only control, and closing with it while away turns the toggle off.

struct PipNow {
    let id: String
    let title: String
    let artist: String
    let artwork: String?
    let position: Double
    let playing: Bool
}

final class PipController: NSObject, AVPictureInPictureControllerDelegate {
    var now: (() -> PipNow?)?
    var setPlaying: ((Bool) -> Void)?
    // armed (the button toggle), active (the window is open), error message when something failed.
    var stateChanged: ((Bool, Bool, String?) -> Void)?
    private let log: (String) -> Void

    private enum Mode: String { case lyrics, cover, both, simple }
    private struct Line { let time: Double; let text: String; let isRow: Bool }
    private struct Song { let cover: String?; let offset: Double; let lines: [Line] }
    private struct Row { let index: Int; let text: String; let top: CGFloat; let height: CGFloat }

    private var songs: [String: Song] = [:]
    private var songsVersion = 0
    private var mode: Mode = .lyrics
    private var bgColor = UIColor.black
    private var surfaceColor = UIColor(white: 0.06, alpha: 1)
    private var litColor = UIColor.white
    private var dimColor = UIColor(white: 1, alpha: 0.55)
    private var coverUnderEffect = "dim"   // none, dim, blur, both
    private var showCover = true
    private var coverShape = "rounded"
    private var coverPoints: CGFloat = 372
    private var playerTopPad: CGFloat = 50
    private var lyricFontSize: CGFloat = 24
    private var lyricLineHeight: CGFloat = 34
    private var lyricMargin: CGFloat = 7
    private var lyricPadH: CGFloat = 6
    private var optionsVersion = 0

    // Visualizer bars. The engine's tap runs only while frames are being drawn (see startTimer / stopTimer).
    var wantsLevels: ((Bool) -> Void)?
    var levels: (() -> [Double])?
    private var showViz = false
    private var vizShown = [CGFloat](repeating: 0, count: 8)
    private var lastVizAt = Date.distantPast

    private var armed = false
    private var controller: AVPictureInPictureController?
    private var videoCallVC: AVPictureInPictureVideoCallViewController?
    private var imageView: UIImageView?   // the still background: color and cover, or the Simplified text
    private var stage: PipStage?          // lays the background, bars and lyric rows out in the window
    private var sourceView: UIView?
    private var timer: DispatchSourceTimer?
    private var timerInterval: Double = 0
    private var willStartSeen = false
    private var awaitingStart = false
    private var stoppingForForeground = false
    private var restoreRequested = false
    private var backgroundCheck: DispatchWorkItem?
    private var backgroundRetry: DispatchWorkItem?
    private var backgroundAttempts = 0
    private let backgroundAttemptLimit = 4
    private var lastArmedNotified: Bool?

    private var covers: [String: UIImage] = [:]
    private var blurredCovers: [String: UIImage] = [:]
    private var missingCovers: [String: Date] = [:]
    private static let ciContext = CIContext(options: nil)
    private var rows: [Row] = []
    private var rowsKey = ""
    private var scroll: CGFloat = 0
    private var glideFrom: CGFloat = 0
    private var glideTo: CGFloat = 0
    private var glideStart: Date?
    private var lastFrameKey = ""
    private var lastFrameAt = Date.distantPast
    private var lastPlaying: Bool?
    private var lastNow: PipNow?

    private let glideSeconds = 0.3
    private let outputSide: CGFloat = 900   // pixels; square, drawn at this resolution then shown by the image view

    init(log: @escaping (String) -> Void) {
        self.log = log
        super.init()
        let center = NotificationCenter.default
        center.addObserver(self, selector: #selector(appWillResignActive), name: UIApplication.willResignActiveNotification, object: nil)
        center.addObserver(self, selector: #selector(appDidEnterBackground), name: UIApplication.didEnterBackgroundNotification, object: nil)
        center.addObserver(self, selector: #selector(appDidBecomeActive), name: UIApplication.didBecomeActiveNotification, object: nil)
    }

    deinit {
        NotificationCenter.default.removeObserver(self)
        timer?.cancel()
        backgroundCheck?.cancel()
        backgroundRetry?.cancel()
    }

    // MARK: - From JavaScript

    func setOptions(_ options: NSDictionary) {
        if let raw = options["mode"] as? String, let m = Mode(rawValue: raw) { mode = m }
        if let c = PipController.color(options["bg"]) { bgColor = c }
        if let c = PipController.color(options["surface"]) { surfaceColor = c }
        if let c = PipController.color(options["lit"]) { litColor = c }
        if let c = PipController.color(options["dim"]) { dimColor = c }
        if let effect = options["coverUnderEffect"] as? String { coverUnderEffect = effect.lowercased() }
        if let v = options["showCover"] as? NSNumber { showCover = v.boolValue }
        if let shape = options["coverShape"] as? String { coverShape = shape.lowercased() }
        if let v = options["cover"] as? NSNumber, v.doubleValue > 40 { coverPoints = CGFloat(v.doubleValue) }
        if let v = options["topPad"] as? NSNumber { playerTopPad = CGFloat(v.doubleValue) }
        if let v = options["lyricsFs"] as? NSNumber, v.doubleValue > 4 { lyricFontSize = CGFloat(v.doubleValue) }
        if let v = options["lyricsLh"] as? NSNumber, v.doubleValue > 4 { lyricLineHeight = CGFloat(v.doubleValue) }
        if let v = options["lyricsMargin"] as? NSNumber { lyricMargin = CGFloat(v.doubleValue) }
        if let v = options["lyricsPadH"] as? NSNumber { lyricPadH = max(0, CGFloat(v.doubleValue)) }
        if let v = options["viz"] as? NSNumber { showViz = v.boolValue }
        optionsVersion += 1
        lastFrameKey = ""
        applyShape()
        if timer != nil { wantsLevels?(showViz) }
        // The controller stays alive while armed, so keep its backing colors in step with a theme change.
        videoCallVC?.view.backgroundColor = bgColor
        stage?.backgroundColor = bgColor
        tick()
    }

    func setSongs(_ list: NSArray) {
        var next: [String: Song] = [:]
        for case let item as NSDictionary in list {
            guard let id = item["id"] as? String else { continue }
            var lines: [Line] = []
            if let raw = item["lines"] as? NSArray {
                for case let l as NSDictionary in raw {
                    lines.append(Line(time: (l["t"] as? NSNumber)?.doubleValue ?? 0,
                                      text: l["x"] as? String ?? "",
                                      isRow: (l["r"] as? NSNumber)?.boolValue ?? false))
                }
            }
            next[id] = Song(cover: item["cover"] as? String,
                            offset: (item["offset"] as? NSNumber)?.doubleValue ?? 0,
                            lines: lines)
        }
        songs = next
        songsVersion += 1
        missingCovers = [:]
        lastFrameKey = ""
        tick()
    }

    // Simplified is a wide, short window (3:1); everything else is square.
    private func applyShape() {
        let simple = mode == .simple
        videoCallVC?.preferredContentSize = CGSize(width: 600, height: simple ? 200 : 600)
        stage?.setCanvas(CGSize(width: outputSide, height: simple ? outputSide / 3 : outputSide), fill: !simple)
    }

    // MARK: - Arm and disarm

    var isActive: Bool { return controller?.isPictureInPictureActive ?? false }

    private func notifyState(error: String? = nil) {
        lastArmedNotified = armed
        stateChanged?(armed, isActive, error)
    }

    // The toggle's on position. Creates the controller and source view now; the window itself only opens when
    // the app goes to the background.
    func arm() -> Bool {
        if armed, controller != nil { return true }
        armed = false
        teardown()
        guard AVPictureInPictureController.isPictureInPictureSupported() else {
            log("[PIP] not supported on this device")
            notifyState(error: "This device does not support Picture in Picture.")
            return false
        }
        guard let window = keyWindow() else {
            log("[PIP] no window to host the source view")
            notifyState(error: "Couldn't open Picture in Picture.")
            return false
        }

        // Square video call window; the image view fills it with what the Player draws.
        let contentVC = AVPictureInPictureVideoCallViewController()
        contentVC.preferredContentSize = CGSize(width: 600, height: mode == .simple ? 200 : 600)
        contentVC.view.frame = CGRect(x: 0, y: 0, width: 600, height: 600)
        contentVC.view.backgroundColor = bgColor
        let stage = PipStage(frame: contentVC.view.bounds)
        stage.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        stage.backgroundColor = bgColor
        contentVC.view.addSubview(stage)
        let image = stage.picture

        // Transparent source view over the Player's cover (no visible box). iOS uses it as the anchor for the
        // PiP window and needs it in the window hierarchy before PiP can open.
        let cover = max(40, coverPoints)
        let safe = window.safeAreaInsets
        let winW = window.bounds.width
        let winH = window.bounds.height
        let topBarH: CGFloat = 44
        let infoH: CGFloat = 156
        let controlsH: CGFloat = 84 + safe.bottom + 10
        let middleH = max(0, winH - playerTopPad - topBarH)
        let free = max(0, middleH - (20 + cover) - infoH - controlsH)
        let coverTop = min(max(safe.top, playerTopPad + topBarH + free / 4 + 20), max(0, winH - cover))
        let src = UIView(frame: CGRect(x: (winW - cover) / 2, y: coverTop, width: cover, height: cover))
        src.backgroundColor = .clear
        src.isOpaque = false
        src.isUserInteractionEnabled = false
        src.accessibilityIdentifier = "SySlatePiPHost"
        window.addSubview(src)

        let source = AVPictureInPictureController.ContentSource(activeVideoCallSourceView: src,
                                                                contentViewController: contentVC)
        let pip = AVPictureInPictureController(contentSource: source)
        pip.delegate = self
        // Kept armed in the foreground: iOS starts the window itself when the app leaves the screen.
        pip.canStartPictureInPictureAutomaticallyFromInline = true

        controller = pip
        videoCallVC = contentVC
        imageView = image
        self.stage = stage
        sourceView = src
        armed = true
        applyShape()

        lastFrameKey = ""
        lastPlaying = nil
        lastNow = nil
        willStartSeen = false
        awaitingStart = false
        stoppingForForeground = false
        restoreRequested = false
        tick()
        let session = AVAudioSession.sharedInstance()
        log("[PIP] armed: mode=\(mode.rawValue) effect=\(coverUnderEffect) cover=\(Int(cover)) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue) supported=\(AVPictureInPictureController.isPictureInPictureSupported())")
        log("[PIP] controller created: possible=\(pip.isPictureInPicturePossible) active=\(pip.isPictureInPictureActive) sourceFrame=\(src.frame) preferred=\(contentVC.preferredContentSize)")
        notifyState()
        if UIApplication.shared.applicationState == .background { beginBackgroundAttempts() }
        return true
    }

    // The toggle's off position: closes an open window and disarms.
    func disarm() {
        let wasOn = armed || isActive
        armed = false
        cancelBackgroundAttempts()
        teardown()
        if wasOn { notifyState() }
    }

    // Nothing is drawn while armed in the foreground, so the last frame is old. Draw the current one as the app
    // starts to leave, before iOS shows the window; otherwise it opened on an earlier lyric line.
    @objc private func appWillResignActive() {
        guard armed, controller != nil else { return }
        redrawNow()
        startTimer(interval: 1.0 / 60)
    }

    // A fresh frame with the lyrics already in place (no glide from where they were last drawn).
    private func redrawNow() {
        rowsKey = ""
        glideStart = nil
        lastFrameKey = ""
        tick()
    }

    @objc private func appDidEnterBackground() {
        guard armed, controller != nil else { return }
        startTimer(interval: 1.0 / 60)
        tick()
        beginBackgroundAttempts()
    }

    @objc private func appDidBecomeActive() {
        cancelBackgroundAttempts()
        // Keeps JS in step if an event sent while it was suspended was missed (for example, the close button).
        if lastArmedNotified != nil { notifyState() }
        guard armed, let pip = controller else { return }
        if restoreRequested {
            log("[PIP] app active after the restore button")
            return
        }
        if pip.isPictureInPictureActive || willStartSeen || awaitingStart {
            stoppingForForeground = true
            log("[PIP] app active: closing the PiP window, toggle stays on (active=\(pip.isPictureInPictureActive) willStart=\(willStartSeen) awaiting=\(awaitingStart))")
            pip.stopPictureInPicture()
        }
        // Always: a start that iOS dropped silently never sends "closed", which left the timer running.
        stopTimer()
    }

    private func cancelBackgroundAttempts() {
        backgroundRetry?.cancel()
        backgroundRetry = nil
        backgroundCheck?.cancel()
        backgroundCheck = nil
        backgroundAttempts = 0
    }

    // Leaving the app opens the window. Automatic PiP is asked for too, but a video call content source can
    // ignore that, so call startPictureInPicture() ourselves a few times (an early call can be dropped silently).
    private func beginBackgroundAttempts() {
        guard armed, let pip = controller, UIApplication.shared.applicationState == .background else { return }
        backgroundRetry?.cancel()
        backgroundRetry = nil
        backgroundCheck?.cancel()
        backgroundAttempts = 0
        let session = AVAudioSession.sharedInstance()
        log("[PIP] app backgrounded: active=\(pip.isPictureInPictureActive) possible=\(pip.isPictureInPicturePossible) willStart=\(willStartSeen) sourceInWindow=\(sourceView?.window != nil) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue)")
        scheduleBackgroundStart(after: 1.0)
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, self.armed, let pip = self.controller else { return }
            guard UIApplication.shared.applicationState == .background else { return }
            if pip.isPictureInPictureActive || self.willStartSeen { return }
            let session = AVAudioSession.sharedInstance()
            self.log("[PIP] did not open after leaving the app: possible=\(pip.isPictureInPicturePossible) active=\(pip.isPictureInPictureActive) willStart=\(self.willStartSeen) awaiting=\(self.awaitingStart) attempts=\(self.backgroundAttempts) sourceInWindow=\(self.sourceView?.window != nil) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue)")
            self.cancelBackgroundAttempts()
            self.armed = false
            self.teardown()
            self.notifyState(error: "Couldn't open Picture in Picture. Play a song, then try again.")
        }
        backgroundCheck = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.8, execute: work)
    }

    private func scheduleBackgroundStart(after delay: Double) {
        backgroundRetry?.cancel()
        let work = DispatchWorkItem { [weak self] in self?.backgroundStartAttempt() }
        backgroundRetry = work
        DispatchQueue.main.asyncAfter(deadline: .now() + delay, execute: work)
    }

    private func backgroundStartAttempt() {
        backgroundRetry = nil
        guard armed, let pip = controller, UIApplication.shared.applicationState == .background else { return }
        if pip.isPictureInPictureActive || willStartSeen { return }
        guard backgroundAttempts < backgroundAttemptLimit else { return }
        backgroundAttempts += 1
        let attempt = backgroundAttempts
        let possible = pip.isPictureInPicturePossible
        awaitingStart = true
        log("[PIP] background start call #\(attempt): possible=\(possible)")
        pip.startPictureInPicture()
        if attempt < backgroundAttemptLimit, armed, backgroundRetry == nil {
            scheduleBackgroundStart(after: 0.4)
        }
    }

    private func stopTimer() {
        wantsLevels?(false)
        timer?.cancel()
        timer = nil
        timerInterval = 0
    }

    private func teardown() {
        stopTimer()
        cancelBackgroundAttempts()
        // Stop a start that is still pending, not just a window that is already open, otherwise iOS can
        // finish opening it after this controller has let go.
        let pip = controller
        controller = nil
        pip?.delegate = nil
        if awaitingStart || (pip?.isPictureInPictureActive ?? false) {
            pip?.stopPictureInPicture()
        }
        awaitingStart = false
        willStartSeen = false
        stoppingForForeground = false
        restoreRequested = false
        stage?.removeFromSuperview()
        stage = nil
        imageView = nil
        videoCallVC = nil
        sourceView?.removeFromSuperview()
        sourceView = nil
        covers = [:]
        blurredCovers = [:]
        missingCovers = [:]
        rows = []
        rowsKey = ""
        glideStart = nil
        lastFrameKey = ""
        lastNow = nil
        lastPlaying = nil
    }

    private func startTimer(interval: Double) {
        wantsLevels?(showViz)
        if timer != nil, abs(timerInterval - interval) < 0.001 { return }
        timer?.cancel()
        let step = max(1_000_000, Int(interval * 1_000_000_000))
        let source = DispatchSource.makeTimerSource(queue: .main)
        source.schedule(deadline: .now() + (interval > 0.2 ? interval : 0.05),
                        repeating: .nanoseconds(step),
                        leeway: .milliseconds(interval > 0.2 ? 100 : 1))
        source.setEventHandler { [weak self] in self?.tick() }
        source.resume()
        timer = source
        timerInterval = interval
    }

    // MARK: - Frames

    private func tick() {
        guard imageView != nil else { return }
        // Layer moves must land at once: Core Animation's own easing on top of the glide would smear it.
        CATransaction.begin()
        CATransaction.setDisableActions(true)
        defer { CATransaction.commit() }
        // While a song is loading the engine names none: the last frame's song stays up.
        guard let n = now?() ?? lastNow else {
            if lastFrameKey.isEmpty { renderEmpty(); lastFrameKey = "empty" }
            return
        }
        lastNow = n
        lastPlaying = n.playing

        let side = outputSide
        let song = songs[n.id]
        if mode == .simple {
            let text = simpleText(n, song)
            let key = "simple|\(optionsVersion)|\(text.main)|\(text.next)"
            if key == lastFrameKey && Date().timeIntervalSince(lastFrameAt) < 1 { return }
            lastFrameKey = key
            lastFrameAt = Date()
            stage?.clearRows()
            stage?.setBars([], color: litColor)
            imageView?.image = renderSimple(text)
            return
        }
        let hasLyrics = mode != .cover && (song?.lines.contains { !$0.text.isEmpty } ?? false)
        let coverURI = song?.cover ?? n.artwork

        var activeLine = -1
        if hasLyrics, let song = song {
            let at = n.position + song.offset
            var raw = -1
            for (i, line) in song.lines.enumerated() {
                if line.time <= at { raw = i } else { break }
            }
            if raw >= 0 && song.lines[raw].text.isEmpty && !song.lines[raw].isRow { activeLine = -3 } else { activeLine = raw }

            let key = "\(n.id)|\(songsVersion)|\(optionsVersion)|\(Int(side))"
            if key != rowsKey {
                let sameSong = rowsKey.hasPrefix("\(n.id)|")
                rowsKey = key
                buildRows(song.lines, side: side)
                stage?.clearRows()
                let target = scrollTarget(for: activeLine, raw: raw, side: side)
                if !sameSong { glideStart = nil; scroll = target }
                glideTo = target
                if glideStart == nil { scroll = target }
            }
            let target = scrollTarget(for: activeLine, raw: raw, side: side)
            if abs(target - (glideStart == nil ? scroll : glideTo)) > 0.5 {
                if abs(target - scroll) > side {
                    glideStart = nil
                    scroll = target
                } else {
                    glideFrom = scroll
                    glideStart = Date()
                }
                glideTo = target
            }
        } else {
            rowsKey = ""
            glideStart = nil
            stage?.clearRows()
        }
        if let start = glideStart {
            let t = min(1, max(0, CGFloat(Date().timeIntervalSince(start) / glideSeconds)))
            let eased = t * t * (3 - 2 * t)
            scroll = glideFrom + (glideTo - glideFrom) * eased
            if t >= 1 { glideStart = nil; scroll = glideTo }
        }

        let lyrics = hasLyrics
        let drawCover = showCover && (mode == .cover || !lyrics || mode == .both)
        let underLyrics = lyrics && showCover && mode == .both
        let useBlur = underLyrics && (coverUnderEffect == "blur" || coverUnderEffect == "both")
        let useDim = underLyrics && (coverUnderEffect == "dim" || coverUnderEffect == "both")
        let baseCover = loadCover(coverURI)
        let coverImage: UIImage?
        if useBlur {
            let blurKey = "\(coverURI ?? "")|\(Int(coverPoints))"
            coverImage = blurredCover(baseCover, key: blurKey) ?? baseCover
        } else {
            coverImage = baseCover
        }

        if showViz {
            stepViz()
            stage?.setBars(vizShown, color: litColor)
        } else {
            stage?.setBars([], color: litColor)
        }
        if lyrics {
            showRows(side: side, activeLine: activeLine)
        }

        // The background is only redrawn when it changes; once a second otherwise, but never in the middle of a glide.
        let key = "\(n.id)|\(songsVersion)|\(optionsVersion)|\(drawCover)|\(coverImage != nil)|\(underLyrics && useDim)|\(Int(side))|\(coverURI ?? "")"
        if key == lastFrameKey && (glideStart != nil || Date().timeIntervalSince(lastFrameAt) < 1) { return }
        lastFrameKey = key
        lastFrameAt = Date()
        imageView?.image = render(side: side, cover: coverImage, drawCover: drawCover, dim: underLyrics && useDim)
    }

    // Eases the bars toward the engine's readings (quick up, slower down), the same speeds as in the app.
    private func stepViz() {
        let now = Date()
        let dt = min(0.1, max(0.001, now.timeIntervalSince(lastVizAt)))
        lastVizAt = now
        let up = CGFloat(1 - exp(-dt / 0.03)), down = CGFloat(1 - exp(-dt / 0.16))
        let bands = (lastPlaying ?? false) ? (levels?() ?? []) : []
        for i in 0..<vizShown.count {
            var want: CGFloat = 0
            if bands.count > 1 {
                let pos = Double(i) / Double(vizShown.count - 1) * Double(bands.count - 1)
                let a = Int(pos), b = min(bands.count - 1, a + 1)
                let f = pos - Double(a)
                want = CGFloat(bands[a] * (1 - f) + bands[b] * f)
            }
            vizShown[i] += (want - vizShown[i]) * (want > vizShown[i] ? up : down)
        }
    }

    // Simplified: the current line large, the next one small underneath. Title and artist when there are no lyrics.
    private func simpleText(_ n: PipNow, _ song: Song?) -> (main: String, next: String) {
        guard let song = song, song.lines.contains(where: { !$0.text.isEmpty }) else { return (n.title, n.artist) }
        let at = n.position + song.offset
        var raw = -1
        for (i, line) in song.lines.enumerated() {
            if line.time <= at { raw = i } else { break }
        }
        let next = song.lines.dropFirst(raw + 1).first(where: { !$0.text.isEmpty })?.text ?? ""
        if raw < 0 { return ("\u{266a}", next) }
        let line = song.lines[raw]
        if !line.text.isEmpty { return (line.text, next) }
        if line.isRow { return ("\u{266a}", next) }
        // A short breath between lines: the last line stays up.
        return (song.lines.prefix(raw).last(where: { !$0.text.isEmpty })?.text ?? "\u{266a}", next)
    }

    private func renderSimple(_ text: (main: String, next: String)) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let size = CGSize(width: outputSide, height: outputSide / 3)
        let width = size.width - 40
        return UIGraphicsImageRenderer(size: size, format: format).image { rctx in
            rctx.cgContext.setFillColor(bgColor.cgColor)
            rctx.cgContext.fill(CGRect(origin: .zero, size: size))
            let paragraph = NSMutableParagraphStyle()
            paragraph.alignment = .center
            paragraph.lineBreakMode = .byWordWrapping
            let nextHeight: CGFloat = text.next.isEmpty ? 0 : 54
            let gap: CGFloat = text.next.isEmpty ? 0 : 14
            let mainRoom: CGFloat = 276 - nextHeight - gap
            var fontSize: CGFloat = 76
            var attrs: [NSAttributedString.Key: Any] = [:]
            var height: CGFloat = 0
            repeat {
                attrs = [.font: UIFont.systemFont(ofSize: fontSize, weight: .heavy), .foregroundColor: litColor, .paragraphStyle: paragraph]
                height = (text.main as NSString).boundingRect(with: CGSize(width: width, height: 10000),
                                                              options: [.usesLineFragmentOrigin], attributes: attrs, context: nil).height
                fontSize -= 4
            } while height > mainRoom && fontSize >= 36
            let drawn = min(ceil(height), mainRoom)
            // The middle of the whole block (current and next line) sits in the middle of the strip.
            let top = (size.height - drawn - gap - nextHeight) / 2
            (text.main as NSString).draw(with: CGRect(x: 20, y: top, width: width, height: drawn + 2),
                                         options: [.usesLineFragmentOrigin, .truncatesLastVisibleLine], attributes: attrs, context: nil)
            if !text.next.isEmpty {
                let one = NSMutableParagraphStyle()
                one.alignment = .center
                one.lineBreakMode = .byTruncatingTail
                (text.next as NSString).draw(in: CGRect(x: 20, y: top + drawn + gap, width: width, height: nextHeight), withAttributes: [
                    .font: UIFont.systemFont(ofSize: 42, weight: .semibold), .foregroundColor: dimColor, .paragraphStyle: one,
                ])
            }
        }
    }

    private func renderEmpty() {
        stage?.clearRows()
        stage?.setBars([], color: litColor)
        let side = outputSide
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format)
        imageView?.image = renderer.image { rctx in
            rctx.cgContext.setFillColor(bgColor.cgColor)
            rctx.cgContext.fill(CGRect(x: 0, y: 0, width: side, height: side))
        }
    }

    private func pixelScale(_ side: CGFloat) -> CGFloat {
        return side / max(1, coverPoints)
    }

    private func buildRows(_ lines: [Line], side: CGFloat) {
        let scale = pixelScale(side)
        let fs = lyricFontSize * scale
        let lh = lyricLineHeight * scale
        let margin = lyricMargin * scale
        let padH = lyricPadH * scale
        let font = UIFont.systemFont(ofSize: fs, weight: .heavy)
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        paragraph.minimumLineHeight = lh
        paragraph.maximumLineHeight = lh
        paragraph.lineBreakMode = .byWordWrapping
        let attrs: [NSAttributedString.Key: Any] = [.font: font, .paragraphStyle: paragraph]
        let textWidth = max(1, side - 2 * padH)
        // Padding top/bottom is half the box (the Player's contentContainer padding simplifies to COVER / 2).
        var cursor = side / 2
        var out: [Row] = []
        for (i, line) in lines.enumerated() where line.isRow {
            let top = cursor + margin
            var height = lh
            if !line.text.isEmpty {
                let box = (line.text as NSString).boundingRect(with: CGSize(width: textWidth, height: 10000),
                                                              options: [.usesLineFragmentOrigin, .usesFontLeading],
                                                              attributes: attrs, context: nil)
                let count = max(1, Int(ceil(box.height / lh - 0.01)))
                height = CGFloat(count) * lh
            }
            out.append(Row(index: i, text: line.text, top: top, height: height))
            cursor = top + height + margin
        }
        rows = out
    }

    private func scrollTarget(for activeLine: Int, raw: Int, side: CGFloat) -> CGFloat {
        let lh = lyricLineHeight * pixelScale(side)
        let middle = side / 2
        if activeLine == -3 {
            let prev = rows.last(where: { $0.index < raw && !$0.text.isEmpty })
            let next = rows.first(where: { $0.index > raw && !$0.text.isEmpty })
            let target: CGFloat
            if let p = prev, let n = next { target = (p.top + p.height + n.top) / 2 }
            else if let p = prev { target = p.top + lh / 2 }
            else if let n = next { target = n.top + lh / 2 }
            else { return 0 }
            return max(0, target - middle)
        }
        if activeLine < 0 { return 0 }
        guard let row = rows.first(where: { $0.index == activeLine }) else { return 0 }
        return max(0, row.top + lh / 2 - middle)
    }

    private func render(side: CGFloat, cover: UIImage?, drawCover: Bool, dim: Bool) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = true
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format)
        return renderer.image { rctx in
            let ctx = rctx.cgContext
            let full = CGRect(x: 0, y: 0, width: side, height: side)
            ctx.setFillColor(bgColor.cgColor)
            ctx.fill(full)
            if drawCover {
                // Edge to edge: iOS already rounds the PiP window. The Player's cover shape on top of that left
                // big dark corners.
                ctx.setFillColor(surfaceColor.cgColor)
                ctx.fill(full)
                if let cover = cover {
                    drawAspectFill(cover, in: full)
                }
                if dim {
                    ctx.setFillColor(UIColor(white: 0, alpha: 0.5).cgColor)
                    ctx.fill(full)
                }
            }
        }
    }

    // Each lyric row is drawn once and then only moved, which keeps the glide smooth.
    private func showRows(side: CGFloat, activeLine: Int) {
        let scale = pixelScale(side)
        let padH = lyricPadH * scale
        let pad = ceil(8 * scale)
        let textWidth = max(1, side - 2 * padH)
        // Rows up to half a window away are drawn ahead, so none appears late.
        let near = rows.filter { !$0.text.isEmpty && $0.top + $0.height - scroll > -side / 2 && $0.top - scroll < side * 1.5 }
        let items = near.map { row in
            (id: row.index,
             frame: CGRect(x: padH - pad, y: row.top - pad, width: textWidth + 2 * pad, height: row.height + 4 + 2 * pad),
             lit: row.index == activeLine)
        }
        // Same top / bottom fade as the Player: 160 px (at most 40% of the box) at each edge.
        let fadePts = min(160, max(12, coverPoints * 0.4))
        stage?.setRows(items, scroll: scroll, fade: min(0.5, fadePts / max(1, coverPoints))) { [weak self] id, lit, size in
            guard let self = self, let row = self.rows.first(where: { $0.index == id }) else { return nil }
            return self.renderRow(row.text, lit: lit, size: size, pad: pad, scale: scale)
        }
    }

    private func renderRow(_ text: String, lit: Bool, size: CGSize, pad: CGFloat, scale: CGFloat) -> CGImage? {
        let lh = lyricLineHeight * scale
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        paragraph.minimumLineHeight = lh
        paragraph.maximumLineHeight = lh
        paragraph.lineBreakMode = .byWordWrapping
        let attrs: [NSAttributedString.Key: Any] = [
            .font: UIFont.systemFont(ofSize: lyricFontSize * scale, weight: .heavy),
            .foregroundColor: lit ? litColor : dimColor,
            .paragraphStyle: paragraph,
        ]
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        return UIGraphicsImageRenderer(size: size, format: format).image { rctx in
            rctx.cgContext.setShadow(offset: .zero, blur: 4 * scale, color: bgColor.cgColor)
            (text as NSString).draw(with: CGRect(x: pad, y: pad, width: size.width - 2 * pad, height: size.height - 2 * pad),
                                    options: [.usesLineFragmentOrigin, .usesFontLeading], attributes: attrs, context: nil)
        }.cgImage
    }

    private func drawAspectFill(_ image: UIImage, in rect: CGRect) {
        guard image.size.width > 0, image.size.height > 0 else { return }
        let scale = max(rect.width / image.size.width, rect.height / image.size.height)
        let w = image.size.width * scale
        let h = image.size.height * scale
        image.draw(in: CGRect(x: rect.midX - w / 2, y: rect.midY - h / 2, width: w, height: h))
    }

    // Decoded once and shrunk to a manageable size; a file that is not there yet is tried again a little later.
    private func loadCover(_ uri: String?) -> UIImage? {
        guard let uri = uri, !uri.isEmpty else { return nil }
        if let hit = covers[uri] { return hit }
        if let at = missingCovers[uri], Date().timeIntervalSince(at) < 2 { return nil }
        var image: UIImage?
        if uri.hasPrefix("data:") {
            if let comma = uri.firstIndex(of: ","), let data = Data(base64Encoded: String(uri[uri.index(after: comma)...])) {
                image = UIImage(data: data)
            }
        } else {
            let path = uri.hasPrefix("file://") ? String(uri.dropFirst(7)) : uri
            image = UIImage(contentsOfFile: path) ?? UIImage(contentsOfFile: path.removingPercentEncoding ?? path)
        }
        guard let full = image, full.size.width > 0, full.size.height > 0 else {
            missingCovers[uri] = Date()
            return nil
        }
        let scale = min(1, 720 / max(full.size.width, full.size.height))
        let size = CGSize(width: full.size.width * scale, height: full.size.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let small = UIGraphicsImageRenderer(size: size, format: format).image { _ in
            full.draw(in: CGRect(origin: .zero, size: size))
        }
        if covers.count >= 4 { covers.removeAll() }
        covers[uri] = small
        return small
    }

    // Blurred once per cover (Core Image), cached; the render loop reuses it. The radius is the Player's 24 pt
    // blur radius expressed at the size of the cached image.
    private func blurredCover(_ image: UIImage?, key: String?) -> UIImage? {
        guard let image = image, let key = key, !key.isEmpty else { return image }
        if let hit = blurredCovers[key] { return hit }
        guard let cg = image.cgImage, let filter = CIFilter(name: "CIGaussianBlur") else { return image }
        let input = CIImage(cgImage: cg)
        let side = max(image.size.width, image.size.height)
        let radius = max(1.0, min(120.0, 24.0 * Double(side / max(1, coverPoints))))
        filter.setValue(input.clampedToExtent(), forKey: kCIInputImageKey)
        filter.setValue(radius, forKey: kCIInputRadiusKey)
        guard let output = filter.outputImage?.cropped(to: input.extent),
              let outCG = PipController.ciContext.createCGImage(output, from: input.extent) else {
            return image
        }
        let blurred = UIImage(cgImage: outCG, scale: image.scale, orientation: image.imageOrientation)
        if blurredCovers.count >= 4 { blurredCovers.removeAll() }
        blurredCovers[key] = blurred
        return blurred
    }

    private func keyWindow() -> UIWindow? {
        let windows = UIApplication.shared.connectedScenes.compactMap { $0 as? UIWindowScene }.flatMap { $0.windows }
        return windows.first(where: { $0.isKeyWindow }) ?? windows.first ?? UIApplication.shared.windows.first
    }

    // "#rgb", "#rrggbb", "#rrggbbaa", "rgb()" and "rgba()", which is what the theme colors are written as.
    private static func color(_ value: Any?) -> UIColor? {
        guard var s = (value as? String)?.trimmingCharacters(in: .whitespaces).lowercased(), !s.isEmpty else { return nil }
        if s.hasPrefix("rgb") {
            let parts = s.drop(while: { $0 != "(" }).dropFirst().prefix(while: { $0 != ")" })
                .split(separator: ",").compactMap { Double($0.trimmingCharacters(in: .whitespaces)) }
            guard parts.count >= 3 else { return nil }
            return UIColor(red: CGFloat(parts[0] / 255), green: CGFloat(parts[1] / 255), blue: CGFloat(parts[2] / 255),
                           alpha: CGFloat(parts.count > 3 ? parts[3] : 1))
        }
        guard s.hasPrefix("#") else { return nil }
        s.removeFirst()
        if s.count == 3 { s = s.map { "\($0)\($0)" }.joined() }
        if s.count == 6 { s += "ff" }
        guard s.count == 8, let v = UInt64(s, radix: 16) else { return nil }
        return UIColor(red: CGFloat((v >> 24) & 0xff) / 255, green: CGFloat((v >> 16) & 0xff) / 255,
                       blue: CGFloat((v >> 8) & 0xff) / 255, alpha: CGFloat(v & 0xff) / 255)
    }

    // MARK: - AVPictureInPictureControllerDelegate

    func pictureInPictureControllerWillStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        awaitingStart = true
        willStartSeen = true
        stoppingForForeground = false
        backgroundRetry?.cancel()
        backgroundRetry = nil
        log("[PIP] will start")
    }

    func pictureInPictureControllerDidStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        awaitingStart = false
        willStartSeen = false
        cancelBackgroundAttempts()
        log("[PIP] open")
        notifyState()
        // Only when really back in the app: "inactive" is also the moment of leaving it.
        if UIApplication.shared.applicationState == .active {
            stoppingForForeground = true
            log("[PIP] open while app active: closing the window, toggle stays on")
            controller?.stopPictureInPicture()
        } else {
            stoppingForForeground = false
            startTimer(interval: 1.0 / 60)
        }
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        let e = error as NSError
        let session = AVAudioSession.sharedInstance()
        log("[PIP] failed to start: \(e.localizedDescription) (\(e.domain) \(e.code)) possible=\(pictureInPictureController.isPictureInPicturePossible) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue) appState=\(UIApplication.shared.applicationState.rawValue) attempts=\(backgroundAttempts)")
        awaitingStart = false
        willStartSeen = false
        stoppingForForeground = false
        // A quick swipe out and back can cancel a start in progress; do not turn the toggle off or complain.
        if UIApplication.shared.applicationState != .background {
            cancelBackgroundAttempts()
            log("[PIP] start failed while app active: keeping toggle on")
            notifyState()
            return
        }
        // While away, try the remaining starts before giving up on the toggle.
        if armed, backgroundAttempts < backgroundAttemptLimit {
            log("[PIP] failed while away; trying again")
            if backgroundRetry == nil { scheduleBackgroundStart(after: 0.4) }
            return
        }
        cancelBackgroundAttempts()
        armed = false
        teardown()
        notifyState(error: "Couldn't open Picture in Picture. Play a song, then try again.")
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        awaitingStart = false
        willStartSeen = false
        cancelBackgroundAttempts()
        let stoppedForForeground = stoppingForForeground
        let wasRestore = restoreRequested
        stoppingForForeground = false
        restoreRequested = false
        log("[PIP] closed (armed=\(armed) appState=\(UIApplication.shared.applicationState.rawValue) foregroundStop=\(stoppedForForeground) restore=\(wasRestore))")
        if !armed {
            teardown()
            notifyState()
            return
        }
        if stoppedForForeground || wasRestore || UIApplication.shared.applicationState != .background {
            log("[PIP] closed on return to the app; toggle stays on")
            stopTimer()
            notifyState()
            return
        }
        // The system's close button while the app is away turns the toggle off.
        log("[PIP] closed while app is away; toggling off")
        armed = false
        teardown()
        notifyState()
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void) {
        restoreRequested = true
        log("[PIP] restore button tapped")
        completionHandler(true)
    }
}

// The window's contents, laid out on a fixed size canvas and scaled to whatever size iOS gives the window:
// a still background, the visualizer bars, and the lyric rows under a soft top and bottom fade.
final class PipStage: UIView {
    let picture = UIImageView()
    private let canvas = UIView()
    private var fillsWindow = true
    private let bars: [CALayer] = (0..<8).map { _ in CALayer() }
    private let lyrics = CALayer()
    private let host = CALayer()
    private let fadeMask = CAGradientLayer()
    private var rowLayers: [Int: (layer: CALayer, lit: Bool)] = [:]
    private var fadeShare: CGFloat = -1

    override init(frame: CGRect) {
        super.init(frame: frame)
        clipsToBounds = true
        addSubview(canvas)
        canvas.addSubview(picture)
        for bar in bars {
            bar.isHidden = true
            canvas.layer.addSublayer(bar)
        }
        lyrics.addSublayer(host)
        lyrics.mask = fadeMask
        canvas.layer.addSublayer(lyrics)
    }

    required init?(coder: NSCoder) { fatalError("not used") }

    func setCanvas(_ size: CGSize, fill: Bool) {
        fillsWindow = fill
        canvas.bounds = CGRect(origin: .zero, size: size)
        picture.frame = canvas.bounds
        lyrics.frame = canvas.bounds
        fadeMask.frame = canvas.bounds
        setNeedsLayout()
        layoutIfNeeded()
    }

    override func layoutSubviews() {
        super.layoutSubviews()
        let size = canvas.bounds.size
        guard size.width > 0, size.height > 0 else { return }
        let x = bounds.width / size.width, y = bounds.height / size.height
        let s = fillsWindow ? max(x, y) : min(x, y)
        canvas.transform = CGAffineTransform(scaleX: s, y: s)
        canvas.center = CGPoint(x: bounds.midX, y: bounds.midY)
    }

    // Empty levels hide the bars.
    func setBars(_ levels: [CGFloat], color: UIColor) {
        let side = canvas.bounds.width
        let gap = side / 180
        let width = (side - gap * CGFloat(bars.count - 1)) / CGFloat(bars.count)
        for (i, bar) in bars.enumerated() {
            bar.isHidden = i >= levels.count
            if bar.isHidden { continue }
            let height = side * (0.06 + levels[i] * 0.84)
            bar.backgroundColor = color.withAlphaComponent(0.37).cgColor
            bar.frame = CGRect(x: CGFloat(i) * (width + gap), y: canvas.bounds.height - height, width: width, height: height)
        }
    }

    func setRows(_ items: [(id: Int, frame: CGRect, lit: Bool)], scroll: CGFloat, fade: CGFloat,
                 draw: (Int, Bool, CGSize) -> CGImage?) {
        if fade != fadeShare {
            fadeShare = fade
            var locations: [NSNumber] = []
            var colors: [CGColor] = []
            func smooth(_ t: CGFloat) -> CGFloat { return t * t * t * (t * (6 * t - 15) + 10) }
            for i in 0...12 {
                locations.append(NSNumber(value: Double(fade * CGFloat(i) / 12)))
                colors.append(UIColor(white: 0, alpha: smooth(CGFloat(i) / 12)).cgColor)
            }
            for i in 0...12 {
                locations.append(NSNumber(value: Double(1 - fade + fade * CGFloat(i) / 12)))
                colors.append(UIColor(white: 0, alpha: smooth(1 - CGFloat(i) / 12)).cgColor)
            }
            fadeMask.colors = colors
            fadeMask.locations = locations
        }
        let keep = Set(items.map { $0.id })
        for (id, entry) in rowLayers where !keep.contains(id) {
            entry.layer.removeFromSuperlayer()
            rowLayers[id] = nil
        }
        for item in items {
            if let entry = rowLayers[item.id], entry.lit == item.lit { continue }
            let layer = rowLayers[item.id]?.layer ?? CALayer()
            layer.frame = item.frame
            layer.contents = draw(item.id, item.lit, item.frame.size)
            if layer.superlayer == nil { host.addSublayer(layer) }
            rowLayers[item.id] = (layer, item.lit)
        }
        host.frame = CGRect(x: 0, y: -scroll, width: canvas.bounds.width, height: canvas.bounds.height)
    }

    func clearRows() {
        for entry in rowLayers.values { entry.layer.removeFromSuperlayer() }
        rowLayers = [:]
    }
}
