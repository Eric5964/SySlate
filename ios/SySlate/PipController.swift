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
// It starts only when asked (never by itself on leaving the app) and never touches playback or the audio session.
// The window has no play or pause button (video call PiP has none); the system's own close button is the only control.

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
    var stateChanged: ((Bool, String?) -> Void)?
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

    private var controller: AVPictureInPictureController?
    private var videoCallVC: AVPictureInPictureVideoCallViewController?
    private var imageView: UIImageView?
    private var sourceView: UIView?
    private var timer: DispatchSourceTimer?
    private var startAttempts = 0
    private var startRequested = false
    private var startedAt = Date.distantPast
    private var openTimeout: DispatchWorkItem?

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
    }

    // MARK: - Start and stop

    var isActive: Bool { return controller?.isPictureInPictureActive ?? false }

    func start() -> Bool {
        if isActive { return true }
        teardown()
        guard AVPictureInPictureController.isPictureInPictureSupported() else {
            log("[PIP] not supported on this device")
            stateChanged?(false, "This device does not support Picture in Picture.")
            return false
        }
        guard let window = keyWindow() else {
            log("[PIP] no window to host the source view")
            stateChanged?(false, "Couldn't open Picture in Picture.")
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
        // PiP window and needs it in the window hierarchy before startPictureInPicture() can succeed.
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
        pip.canStartPictureInPictureAutomaticallyFromInline = false

        controller = pip
        videoCallVC = contentVC
        imageView = image
        sourceView = src

        lastFrameKey = ""
        lastPlaying = nil
        lastNow = nil
        startAttempts = 0
        startRequested = false
        startedAt = Date()
        tick()
        startTimer()
        scheduleOpenTimeout()
        let session = AVAudioSession.sharedInstance()
        log("[PIP] start requested mode=\(mode.rawValue) effect=\(coverUnderEffect) cover=\(Int(cover)) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue) supported=\(AVPictureInPictureController.isPictureInPictureSupported())")
        log("[PIP] controller created: possible=\(pip.isPictureInPicturePossible) active=\(pip.isPictureInPictureActive) sourceFrame=\(src.frame) preferred=\(contentVC.preferredContentSize)")
        tryStart()
        return true
    }

    func stop() {
        if isActive {
            controller?.stopPictureInPicture()
        } else {
            controller?.stopPictureInPicture()
            teardown()
            stateChanged?(false, nil)
        }
    }

    private func scheduleOpenTimeout() {
        openTimeout?.cancel()
        let work = DispatchWorkItem { [weak self] in
            guard let self = self, let pip = self.controller else { return }
            if pip.isPictureInPictureActive { return }
            let session = AVAudioSession.sharedInstance()
            let why = "possible=\(pip.isPictureInPicturePossible) active=\(pip.isPictureInPictureActive) attempts=\(self.startAttempts) requested=\(self.startRequested) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue)"
            self.log("[PIP] did not open within 3 s: \(why)")
            self.teardown()
            self.stateChanged?(false, "Couldn't open Picture in Picture within 3 seconds. Play a song, then try again.")
        }
        openTimeout = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 3.0, execute: work)
    }

    private func tryStart() {
        guard let pip = controller, !pip.isPictureInPictureActive else { return }
        if startRequested { return }
        if Date().timeIntervalSince(startedAt) >= 3.0 { return }
        startAttempts += 1
        let session = AVAudioSession.sharedInstance()
        let possible = pip.isPictureInPicturePossible
        log("[PIP] tryStart \(startAttempts): possible=\(possible) active=\(pip.isPictureInPictureActive) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue)")
        // After about 2 s of "not possible" it is called anyway, once: either it opens, or iOS answers
        // with an error that says why.
        if possible || startAttempts >= 10 {
            startRequested = true
            log("[PIP] calling startPictureInPicture() possible=\(possible)")
            pip.startPictureInPicture()
            return
        }
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.2) { [weak self, weak pip] in
            guard let self = self, let current = self.controller, current === pip else { return }
            self.tryStart()
        }
    }

    private func teardown() {
        timer?.cancel()
        timer = nil
        openTimeout?.cancel()
        openTimeout = nil
        controller?.delegate = nil
        controller = nil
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
        startRequested = false
        lastNow = nil
        lastPlaying = nil
    }

    private func startTimer() {
        let source = DispatchSource.makeTimerSource(queue: .main)
        source.schedule(deadline: .now() + 0.05, repeating: .milliseconds(33), leeway: .milliseconds(8))
        source.setEventHandler { [weak self] in self?.tick() }
        source.resume()
        timer = source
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
        log("[PIP] will start")
    }

    func pictureInPictureControllerDidStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        openTimeout?.cancel()
        openTimeout = nil
        log("[PIP] open")
        stateChanged?(true, nil)
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        let e = error as NSError
        let session = AVAudioSession.sharedInstance()
        log("[PIP] failed to start: \(e.localizedDescription) (\(e.domain) \(e.code)) possible=\(pictureInPictureController.isPictureInPicturePossible) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue)")
        teardown()
        stateChanged?(false, "Couldn't open Picture in Picture. Play a song, then try again.")
    }

    func pictureInPictureControllerDidStopPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        log("[PIP] closed")
        teardown()
        stateChanged?(false, nil)
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, restoreUserInterfaceForPictureInPictureStopWithCompletionHandler completionHandler: @escaping (Bool) -> Void) {
        completionHandler(true)
    }
}
