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

    private enum Mode: String { case lyrics, cover, both }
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

    private var armed = false
    private var controller: AVPictureInPictureController?
    private var videoCallVC: AVPictureInPictureVideoCallViewController?
    private var imageView: UIImageView?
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
        optionsVersion += 1
        lastFrameKey = ""
        // The controller stays alive while armed, so keep its backing colors in step with a theme change.
        videoCallVC?.view.backgroundColor = bgColor
        imageView?.backgroundColor = bgColor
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
        contentVC.preferredContentSize = CGSize(width: 600, height: 600)
        contentVC.view.frame = CGRect(x: 0, y: 0, width: 600, height: 600)
        contentVC.view.backgroundColor = bgColor
        let image = UIImageView(frame: contentVC.view.bounds)
        image.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        image.contentMode = .scaleAspectFill
        image.clipsToBounds = true
        image.backgroundColor = bgColor
        contentVC.view.addSubview(image)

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
        sourceView = src
        armed = true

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

    @objc private func appDidEnterBackground() {
        guard armed, controller != nil else { return }
        startTimer(interval: 0.0333)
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
        imageView?.removeFromSuperview()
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
        if timer != nil, abs(timerInterval - interval) < 0.001 { return }
        timer?.cancel()
        let ms = max(1, Int(interval * 1000))
        let source = DispatchSource.makeTimerSource(queue: .main)
        source.schedule(deadline: .now() + (interval > 0.2 ? interval : 0.05),
                        repeating: .milliseconds(ms),
                        leeway: .milliseconds(interval > 0.2 ? 100 : 8))
        source.setEventHandler { [weak self] in self?.tick() }
        source.resume()
        timer = source
        timerInterval = interval
    }

    // MARK: - Frames

    private func tick() {
        guard imageView != nil else { return }
        // While a song is loading the engine names none: the last frame's song stays up.
        guard let n = now?() ?? lastNow else {
            if lastFrameKey.isEmpty { renderEmpty(); lastFrameKey = "empty" }
            return
        }
        lastNow = n
        lastPlaying = n.playing

        let side = outputSide
        let song = songs[n.id]
        let hasLyrics = mode != .cover && (song?.lines.contains { !$0.text.isEmpty } ?? false)
        let coverURI = song?.cover ?? n.artwork

        var activeLine = -1
        var gliding = false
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
        }
        if let start = glideStart {
            let t = min(1, max(0, CGFloat(Date().timeIntervalSince(start) / glideSeconds)))
            let eased = t * t * (3 - 2 * t)
            scroll = glideFrom + (glideTo - glideFrom) * eased
            gliding = true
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

        let key = "\(n.id)|\(songsVersion)|\(optionsVersion)|\(activeLine)|\(drawCover)|\(coverImage != nil)|\(lyrics)|\(Int(side))"
        // Redrawn on a change, while a line is moving, and once a second so the window never goes stale.
        if key == lastFrameKey && !gliding && Date().timeIntervalSince(lastFrameAt) < 1 { return }
        lastFrameKey = key
        lastFrameAt = Date()
        let image = render(side: side, cover: coverImage, drawCover: drawCover, underLyrics: underLyrics, useDim: useDim,
                           lyrics: lyrics, activeLine: activeLine, scroll: scroll)
        imageView?.image = image
    }

    private func renderEmpty() {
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

    private func render(side: CGFloat, cover: UIImage?, drawCover: Bool, underLyrics: Bool, useDim: Bool,
                        lyrics: Bool, activeLine: Int, scroll: CGFloat) -> UIImage {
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
                ctx.saveGState()
                let radius: CGFloat = coverShape == "square" ? 0 : (side * 0.22).rounded()
                ctx.addPath(UIBezierPath(roundedRect: full, cornerRadius: radius).cgPath)
                ctx.clip()
                ctx.setFillColor(surfaceColor.cgColor)
                ctx.fill(full)
                if let cover = cover {
                    drawAspectFill(cover, in: full)
                }
                if underLyrics && useDim {
                    ctx.setFillColor(UIColor(white: 0, alpha: 0.5).cgColor)
                    ctx.fill(full)
                }
                ctx.restoreGState()
            }
            if lyrics {
                let lyricImage = renderLyrics(side: side, activeLine: activeLine, scroll: scroll)
                lyricImage.draw(in: full)
            }
        }
    }

    private func renderLyrics(side: CGFloat, activeLine: Int, scroll: CGFloat) -> UIImage {
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        format.opaque = false
        let renderer = UIGraphicsImageRenderer(size: CGSize(width: side, height: side), format: format)
        return renderer.image { rctx in
            let ctx = rctx.cgContext
            let scale = pixelScale(side)
            let fs = lyricFontSize * scale
            let lh = lyricLineHeight * scale
            let padH = lyricPadH * scale
            let font = UIFont.systemFont(ofSize: fs, weight: .heavy)
            let paragraph = NSMutableParagraphStyle()
            paragraph.alignment = .center
            paragraph.minimumLineHeight = lh
            paragraph.maximumLineHeight = lh
            paragraph.lineBreakMode = .byWordWrapping
            let textWidth = max(1, side - 2 * padH)
            for row in rows where !row.text.isEmpty {
                let y = row.top - scroll
                if y > side || y + row.height < 0 { continue }
                let color = row.index == activeLine ? litColor : dimColor
                let attrs: [NSAttributedString.Key: Any] = [
                    .font: font,
                    .foregroundColor: color,
                    .paragraphStyle: paragraph,
                ]
                ctx.saveGState()
                ctx.setShadow(offset: .zero, blur: 4 * scale, color: bgColor.cgColor)
                (row.text as NSString).draw(with: CGRect(x: padH, y: y, width: textWidth, height: row.height + 4),
                                            options: [.usesLineFragmentOrigin, .usesFontLeading],
                                            attributes: attrs,
                                            context: nil)
                ctx.restoreGState()
            }
            // Same top / bottom fade as the Player's LyricsFadeMask: a smootherstep alpha gradient, 160 px (at most
            // 40% of the box) at each edge, applied to the text only with a destination-in pass.
            let fadePts = min(160, max(12, coverPoints * 0.4))
            let f = min(0.5, fadePts / max(1, coverPoints))
            var smooth: [CGFloat] = []
            for i in 0...12 {
                let t = CGFloat(i) / 12
                smooth.append(t * t * t * (t * (6 * t - 15) + 10))
            }
            var locations: [CGFloat] = []
            var alphas: [CGFloat] = []
            for i in 0...12 {
                locations.append(f * CGFloat(i) / 12)
                alphas.append(smooth[i])
            }
            for i in 0...12 {
                locations.append(1 - f + f * CGFloat(i) / 12)
                alphas.append(smooth[12 - i])
            }
            let space = CGColorSpaceCreateDeviceRGB()
            let colors: [CGColor] = alphas.compactMap { CGColor(colorSpace: space, components: [1, 1, 1, $0]) }
            if colors.count == alphas.count, let gradient = CGGradient(colorsSpace: space, colors: colors as CFArray, locations: locations) {
                ctx.saveGState()
                ctx.setBlendMode(.destinationIn)
                ctx.drawLinearGradient(gradient, start: CGPoint(x: 0, y: 0), end: CGPoint(x: 0, y: side), options: [])
                ctx.restoreGState()
            }
        }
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
            startTimer(interval: 0.0333)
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
