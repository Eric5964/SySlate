import Foundation
import AVFoundation
import AVKit
import CoreImage
import CoreMedia
import CoreVideo
import UIKit

// Picture in Picture for the lyrics and / or the cover. The window is a sample buffer display layer that this class
// draws itself, so it keeps working while the app is in the background and the JavaScript side is idle: the position
// and the song come straight from the engine (see AudioEngine.pipNow), and JS only hands over the lyrics, cover path
// and colors of the songs around the current one. Everything here runs on the main thread.
// It starts only when asked (never by itself on leaving the app) and never touches playback or the audio session,
// except that the window's own play / pause button does what the lock screen's does.

struct PipNow {
    let id: String
    let title: String
    let artist: String
    let artwork: String?
    let position: Double
    let playing: Bool
}

final class PipController: NSObject, AVPictureInPictureControllerDelegate, AVPictureInPictureSampleBufferPlaybackDelegate {
    var now: (() -> PipNow?)?
    var setPlaying: ((Bool) -> Void)?
    var stateChanged: ((Bool, String?) -> Void)?
    private let log: (String) -> Void

    private enum Mode: String { case lyrics, cover, both }
    private struct Line { let time: Double; let text: String; let isRow: Bool }
    private struct Song { let title: String; let artist: String; let cover: String?; let offset: Double; let lines: [Line] }
    private struct Row { let index: Int; let text: String; let top: CGFloat; let height: CGFloat
        var mid: CGFloat { return top + height / 2 }
        var bottom: CGFloat { return top + height } }

    private var songs: [String: Song] = [:]
    private var songsVersion = 0
    private var mode: Mode = .lyrics
    private var bgColor = UIColor.black
    private var litColor = UIColor.white
    private var dimColor = UIColor(white: 1, alpha: 0.55)
    private var coverUnderEffect = "dim"   // none, dim, blur, both
    private var optionsVersion = 0

    private var controller: AVPictureInPictureController?
    private var displayLayer: AVSampleBufferDisplayLayer?
    private var timebase: CMTimebase?
    private var hostView: UIView?
    private var timer: DispatchSourceTimer?
    private var startAttempts = 0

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

    init(log: @escaping (String) -> Void) {
        self.log = log
        super.init()
    }

    // MARK: - From JavaScript

    func setOptions(_ options: NSDictionary) {
        if let raw = options["mode"] as? String, let m = Mode(rawValue: raw) { mode = m }
        if let c = PipController.color(options["bg"]) { bgColor = c }
        if let c = PipController.color(options["lit"]) { litColor = c }
        if let c = PipController.color(options["dim"]) { dimColor = c }
        if let effect = options["coverUnderEffect"] as? String { coverUnderEffect = effect.lowercased() }
        optionsVersion += 1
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
            next[id] = Song(title: item["title"] as? String ?? "",
                            artist: item["artist"] as? String ?? "",
                            cover: item["cover"] as? String,
                            offset: (item["offset"] as? NSNumber)?.doubleValue ?? 0,
                            lines: lines)
        }
        songs = next
        songsVersion += 1
        missingCovers = [:]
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
            log("[PIP] no window to host the layer")
            stateChanged?(false, "Couldn't open Picture in Picture.")
            return false
        }
        let size = canvasSize()
        let width: CGFloat = 64
        let height = width * size.height / size.width
        // Small visible source view in front, over the Player's PiP button area.
        // iOS may refuse to start PiP from a view that is hidden behind the app.
        let margin: CGFloat = 10
        let host = UIView(frame: CGRect(x: window.bounds.width - width - margin,
                                        y: window.safeAreaInsets.top + 4,
                                        width: width, height: height))
        host.backgroundColor = .black
        host.isUserInteractionEnabled = false
        host.clipsToBounds = true
        host.layer.cornerRadius = 8
        host.accessibilityIdentifier = "SySlatePiPHost"
        let layer = AVSampleBufferDisplayLayer()
        layer.frame = host.bounds
        layer.videoGravity = .resizeAspect
        layer.backgroundColor = UIColor.black.cgColor
        // A host-clock timebase at rate 1 (the sample-buffer layer does not
        // render frames without one, which is what the update-35 proof added).
        var tb: CMTimebase?
        let tbStatus = CMTimebaseCreateWithSourceClock(allocator: kCFAllocatorDefault,
                                                        sourceClock: CMClockGetHostTimeClock(),
                                                        timebaseOut: &tb)
        if tbStatus == noErr, let tb = tb {
            CMTimebaseSetTime(tb, time: CMClockGetTime(CMClockGetHostTimeClock()))
            CMTimebaseSetRate(tb, rate: 1.0)
            layer.controlTimebase = tb
            timebase = tb
        } else {
            log("[PIP] timebase failed status=\(tbStatus)")
        }
        host.layer.addSublayer(layer)
        window.addSubview(host)
        hostView = host
        displayLayer = layer

        let source = AVPictureInPictureController.ContentSource(sampleBufferDisplayLayer: layer, playbackDelegate: self)
        let pip = AVPictureInPictureController(contentSource: source)
        pip.delegate = self
        pip.canStartPictureInPictureAutomaticallyFromInline = false
        pip.requiresLinearPlayback = true
        controller = pip

        lastFrameKey = ""
        lastPlaying = nil
        startAttempts = 0
        tick()
        startTimer()
        let session = AVAudioSession.sharedInstance()
        log("[PIP] start requested mode=\(mode.rawValue) effect=\(coverUnderEffect) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue) supported=\(AVPictureInPictureController.isPictureInPictureSupported())")
        log("[PIP] controller created: possible=\(pip.isPictureInPicturePossible) active=\(pip.isPictureInPictureActive) layerStatus=\(layer.status.rawValue) layerReady=\(layer.isReadyForMoreMediaData) hostFrame=\(host.frame) timebase=\(layer.controlTimebase != nil)")
        tryStart()
        return true
    }

    func stop() {
        if isActive {
            controller?.stopPictureInPicture()
        } else {
            teardown()
            stateChanged?(false, nil)
        }
    }

    private func tryStart() {
        guard let pip = controller, !pip.isPictureInPictureActive else { return }
        let session = AVAudioSession.sharedInstance()
        let layer = displayLayer
        let possible = pip.isPictureInPicturePossible
        startAttempts += 1
        log("[PIP] tryStart \(startAttempts): possible=\(possible) active=\(pip.isPictureInPictureActive) layerStatus=\(layer?.status.rawValue ?? -1) layerReady=\(layer?.isReadyForMoreMediaData ?? false) layerError=\(String(describing: layer?.error)) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue)")
        if possible {
            log("[PIP] calling startPictureInPicture()")
            pip.startPictureInPicture()
            return
        }
        if startAttempts >= 20 {
            log("[PIP] gave up: never became possible after \(startAttempts) attempts (layer status \(layer?.status.rawValue ?? -1) error=\(String(describing: layer?.error)))")
            teardown()
            stateChanged?(false, "Couldn't open Picture in Picture. Play a song, then try again.")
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
        controller?.delegate = nil
        controller = nil
        hostView?.removeFromSuperview()
        hostView = nil
        displayLayer = nil
        timebase = nil
        covers = [:]
        blurredCovers = [:]
        missingCovers = [:]
        rows = []
        rowsKey = ""
        glideStart = nil
        lastFrameKey = ""
    }

    private func startTimer() {
        let source = DispatchSource.makeTimerSource(queue: .main)
        source.schedule(deadline: .now() + 0.05, repeating: .milliseconds(33), leeway: .milliseconds(8))
        source.setEventHandler { [weak self] in self?.tick() }
        source.resume()
        timer = source
    }

    // MARK: - Frames

    private func canvasSize() -> CGSize {
        return mode == .lyrics ? CGSize(width: 960, height: 540) : CGSize(width: 720, height: 720)
    }

    private var lyricFont: UIFont { return UIFont.systemFont(ofSize: mode == .lyrics ? 60 : 52, weight: .heavy) }

    private func tick() {
        guard displayLayer != nil else { return }
        // While a song is loading the engine names none: the last frame's song stays up.
        guard let n = now?() ?? lastNow else {
            if lastFrameKey.isEmpty { enqueue { _ in }; lastFrameKey = "empty" }
            return
        }
        lastNow = n
        if lastPlaying != n.playing {
            lastPlaying = n.playing
            controller?.invalidatePlaybackState()
        }
        let song = songs[n.id]
        let size = canvasSize()
        let hasLyrics = mode != .cover && (song?.lines.contains { !$0.text.isEmpty } ?? false)
        var lit = -1
        if hasLyrics, let song = song {
            let at = n.position + song.offset
            for (i, line) in song.lines.enumerated() {
                if line.time <= at { lit = i } else { break }
            }
            let key = "\(n.id)|\(songsVersion)|\(optionsVersion)"
            if key != rowsKey {
                let sameSong = rowsKey.hasPrefix("\(n.id)|")
                rowsKey = key
                buildRows(song.lines, width: size.width - 80)
                let target = scrollTarget(for: lit)
                if !sameSong { glideStart = nil; scroll = target }
                glideTo = target
                if glideStart == nil { scroll = target }
            }
            let target = scrollTarget(for: lit)
            if abs(target - (glideStart == nil ? scroll : glideTo)) > 0.5 {
                if abs(target - scroll) > size.height {   // a seek: be there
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
        var gliding = false
        if let start = glideStart {
            let t = min(1, Date().timeIntervalSince(start) / glideSeconds)
            let eased = CGFloat(t * t * (3 - 2 * t))
            scroll = glideFrom + (glideTo - glideFrom) * eased
            gliding = true
            if t >= 1 { glideStart = nil; scroll = glideTo }
        }
        let coverURI = song?.cover ?? n.artwork
        let baseCover = loadCover(coverURI)
        // Blur and dim belong to lyrics over the cover only, not to the Cover window or a song without lyrics.
        let cover = (mode == .both && hasLyrics && (coverUnderEffect == "blur" || coverUnderEffect == "both"))
            ? blurredCover(baseCover, key: coverURI)
            : baseCover
        let key = "\(n.id)|\(songsVersion)|\(optionsVersion)|\(lit)|\(cover != nil)"
        // Redrawn on a change, while a line is moving, and once a second so the window never goes stale.
        if key == lastFrameKey && !gliding && Date().timeIntervalSince(lastFrameAt) < 1 { return }
        let title = (song?.title.isEmpty == false ? song?.title : nil) ?? n.title
        let artist = (song?.artist.isEmpty == false ? song?.artist : nil) ?? n.artist
        lastFrameKey = key
        lastFrameAt = Date()
        enqueue { context in
            self.draw(context, size: size, title: title, artist: artist, cover: cover, lyrics: hasLyrics, lit: lit)
        }
    }

    private func buildRows(_ lines: [Line], width: CGFloat) {
        let font = lyricFont
        let spacing = font.pointSize * 0.45
        var y: CGFloat = 0
        var out: [Row] = []
        for (i, line) in lines.enumerated() where line.isRow || !line.text.isEmpty {
            var height = font.lineHeight
            if !line.text.isEmpty {
                let box = (line.text as NSString).boundingRect(with: CGSize(width: width, height: 2000),
                                                              options: [.usesLineFragmentOrigin, .usesFontLeading],
                                                              attributes: [.font: font], context: nil)
                height = max(height, ceil(box.height))
            }
            out.append(Row(index: i, text: line.text, top: y, height: height))
            y += height + spacing
        }
        rows = out
    }

    // The row position that belongs in the middle of the window: the lit line, halfway between two lines when none
    // is lit, and half a row above the first line before it starts. The same resting places as in the app.
    private func scrollTarget(for lit: Int) -> CGFloat {
        guard let first = rows.first else { return 0 }
        let halfRow = lyricFont.lineHeight * 0.75
        if lit < 0 { return first.mid - halfRow }
        if let row = rows.first(where: { $0.index == lit }) { return row.mid }
        let prev = rows.last(where: { $0.index < lit })
        let next = rows.first(where: { $0.index > lit })
        if let p = prev, let n = next { return (p.bottom + n.top) / 2 }
        if let p = prev { return p.mid + halfRow }
        return (next?.mid ?? first.mid) - halfRow
    }

    private func draw(_ context: CGContext, size: CGSize, title: String, artist: String, cover: UIImage?, lyrics: Bool, lit: Int) {
        let full = CGRect(origin: .zero, size: size)
        bgColor.setFill()
        context.fill(full)
        switch mode {
        case .cover:
            if let cover = cover { fill(cover, in: full, context: context) }
            else { drawNames(title, artist, in: full, color: litColor, sub: dimColor) }
        case .lyrics:
            if lyrics { drawRows(size: size, lit: lit, litColor: litColor, dimColor: dimColor, context: context) }
            else { drawCard(cover, title, artist, size: size, context: context) }
        case .both:
            if let cover = cover {
                fill(cover, in: full, context: context)
            }
            let dimsCover = lyrics && cover != nil && (coverUnderEffect == "dim" || coverUnderEffect == "both")
            if dimsCover {
                // Same 50% dim as the in-app cover under lyrics / visualizer.
                UIColor(white: 0, alpha: 0.5).setFill()
                context.fill(full)
            }
            if lyrics {
                // Over a picture the theme's own colors are only used when they are light enough to read.
                let over = cover != nil
                let top = over && PipController.brightness(litColor) < 0.45 ? UIColor.white : litColor
                drawRows(size: size, lit: lit, litColor: top, dimColor: over ? UIColor(white: 1, alpha: 0.6) : dimColor, context: context)
            } else if cover != nil {
                let band = CGRect(x: 0, y: size.height - 150, width: size.width, height: 150)
                UIColor(white: 0, alpha: 0.62).setFill()
                context.fill(band)
                drawNames(title, artist, in: band, color: .white, sub: UIColor(white: 1, alpha: 0.7))
            } else {
                drawNames(title, artist, in: full, color: litColor, sub: dimColor)
            }
        }
    }

    private func drawRows(size: CGSize, lit: Int, litColor: UIColor, dimColor: UIColor, context: CGContext) {
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        let middle = size.height / 2
        for row in rows where !row.text.isEmpty {
            let y = middle + row.top - scroll
            if y > size.height || y + row.height < 0 { continue }
            let distance = abs(row.mid - scroll)
            let fade = max(0, min(1, 1 - (distance - size.height * 0.22) / (size.height * 0.26)))
            if fade <= 0.01 { continue }
            var color = row.index == lit ? litColor : dimColor
            var alpha: CGFloat = 1
            color.getRed(nil, green: nil, blue: nil, alpha: &alpha)
            color = color.withAlphaComponent(alpha * fade)
            (row.text as NSString).draw(with: CGRect(x: 40, y: y, width: size.width - 80, height: row.height + 4),
                                        options: [.usesLineFragmentOrigin, .usesFontLeading],
                                        attributes: [.font: lyricFont, .foregroundColor: color, .paragraphStyle: paragraph],
                                        context: nil)
        }
    }

    // No lyrics for this song: the cover with the names under it.
    private func drawCard(_ cover: UIImage?, _ title: String, _ artist: String, size: CGSize, context: CGContext) {
        guard let cover = cover else {
            drawNames(title, artist, in: CGRect(origin: .zero, size: size), color: litColor, sub: dimColor)
            return
        }
        let side = size.height * 0.64
        fill(cover, in: CGRect(x: (size.width - side) / 2, y: size.height * 0.07, width: side, height: side), context: context)
        drawNames(title, artist, in: CGRect(x: 0, y: size.height * 0.73, width: size.width, height: size.height * 0.25), color: litColor, sub: dimColor)
    }

    private func drawNames(_ title: String, _ artist: String, in rect: CGRect, color: UIColor, sub: UIColor) {
        let paragraph = NSMutableParagraphStyle()
        paragraph.alignment = .center
        paragraph.lineBreakMode = .byTruncatingTail
        let titleFont = UIFont.systemFont(ofSize: 46, weight: .bold)
        let artistFont = UIFont.systemFont(ofSize: 36, weight: .regular)
        let block = titleFont.lineHeight + 8 + artistFont.lineHeight
        let y = rect.midY - block / 2
        (title as NSString).draw(in: CGRect(x: rect.minX + 30, y: y, width: rect.width - 60, height: titleFont.lineHeight),
                                 withAttributes: [.font: titleFont, .foregroundColor: color, .paragraphStyle: paragraph])
        (artist as NSString).draw(in: CGRect(x: rect.minX + 30, y: y + titleFont.lineHeight + 8, width: rect.width - 60, height: artistFont.lineHeight),
                                  withAttributes: [.font: artistFont, .foregroundColor: sub, .paragraphStyle: paragraph])
    }

    private func fill(_ image: UIImage, in rect: CGRect, context: CGContext) {
        guard image.size.width > 0, image.size.height > 0 else { return }
        let scale = max(rect.width / image.size.width, rect.height / image.size.height)
        let w = image.size.width * scale
        let h = image.size.height * scale
        context.saveGState()
        context.clip(to: rect)
        image.draw(in: CGRect(x: rect.midX - w / 2, y: rect.midY - h / 2, width: w, height: h))
        context.restoreGState()
    }

    // Decoded once and shrunk to the window's size; a file that is not there yet is tried again a little later.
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

    private func enqueue(_ paint: (CGContext) -> Void) {
        guard let layer = displayLayer else { return }
        let size = canvasSize()
        let width = Int(size.width)
        let height = Int(size.height)
        let attributes: [CFString: Any] = [kCVPixelBufferIOSurfacePropertiesKey: [:] as CFDictionary]
        var pixelBuffer: CVPixelBuffer?
        guard CVPixelBufferCreate(kCFAllocatorDefault, width, height, kCVPixelFormatType_32BGRA, attributes as CFDictionary, &pixelBuffer) == kCVReturnSuccess,
              let buffer = pixelBuffer else { return }
        CVPixelBufferLockBaseAddress(buffer, [])
        if let base = CVPixelBufferGetBaseAddress(buffer),
           let context = CGContext(data: base, width: width, height: height, bitsPerComponent: 8,
                                   bytesPerRow: CVPixelBufferGetBytesPerRow(buffer), space: CGColorSpaceCreateDeviceRGB(),
                                   bitmapInfo: CGImageAlphaInfo.premultipliedFirst.rawValue | CGBitmapInfo.byteOrder32Little.rawValue) {
            context.translateBy(x: 0, y: CGFloat(height))
            context.scaleBy(x: 1, y: -1)
            UIGraphicsPushContext(context)
            UIColor.black.setFill()
            context.fill(CGRect(x: 0, y: 0, width: width, height: height))
            paint(context)
            UIGraphicsPopContext()
        }
        CVPixelBufferUnlockBaseAddress(buffer, [])

        var description: CMVideoFormatDescription?
        guard CMVideoFormatDescriptionCreateForImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: buffer, formatDescriptionOut: &description) == noErr,
              let format = description else { return }
        var timing = CMSampleTimingInfo(duration: .invalid, presentationTimeStamp: CMClockGetTime(CMClockGetHostTimeClock()), decodeTimeStamp: .invalid)
        var sample: CMSampleBuffer?
        guard CMSampleBufferCreateReadyWithImageBuffer(allocator: kCFAllocatorDefault, imageBuffer: buffer, formatDescription: format,
                                                       sampleTiming: &timing, sampleBufferOut: &sample) == noErr,
              let ready = sample else { return }
        if let list = CMSampleBufferGetSampleAttachmentsArray(ready, createIfNecessary: true), CFArrayGetCount(list) > 0 {
            let first = unsafeBitCast(CFArrayGetValueAtIndex(list, 0), to: CFMutableDictionary.self)
            CFDictionarySetValue(first, Unmanaged.passUnretained(kCMSampleAttachmentKey_DisplayImmediately).toOpaque(),
                                 Unmanaged.passUnretained(kCFBooleanTrue).toOpaque())
        }
        // Going to the background can leave the layer failed; a flush brings it back.
        if layer.status == .failed { layer.flush() }
        if layer.isReadyForMoreMediaData { layer.enqueue(ready) }
        else { layer.flush(); lastFrameKey = "" }
    }

    // Blurred once per cover (Core Image), cached; the render loop reuses it.
    private func blurredCover(_ image: UIImage?, key: String?) -> UIImage? {
        guard let image = image, let key = key, !key.isEmpty else { return image }
        if let hit = blurredCovers[key] { return hit }
        guard let cg = image.cgImage, let filter = CIFilter(name: "CIGaussianBlur") else { return image }
        let input = CIImage(cgImage: cg)
        filter.setValue(input.clampedToExtent(), forKey: kCIInputImageKey)
        filter.setValue(24.0, forKey: kCIInputRadiusKey)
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

    private static func brightness(_ color: UIColor) -> CGFloat {
        var r: CGFloat = 0, g: CGFloat = 0, b: CGFloat = 0, a: CGFloat = 0
        color.getRed(&r, green: &g, blue: &b, alpha: &a)
        return 0.299 * r + 0.587 * g + 0.114 * b
    }

    // MARK: - AVPictureInPictureControllerDelegate

    func pictureInPictureControllerWillStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        log("[PIP] will start")
    }

    func pictureInPictureControllerDidStartPictureInPicture(_ pictureInPictureController: AVPictureInPictureController) {
        log("[PIP] open")
        stateChanged?(true, nil)
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, failedToStartPictureInPictureWithError error: Error) {
        let e = error as NSError
        let session = AVAudioSession.sharedInstance()
        log("[PIP] failed to start: \(e.localizedDescription) (\(e.domain) \(e.code)) layerStatus=\(displayLayer?.status.rawValue ?? -1) category=\(session.category.rawValue) options=\(session.categoryOptions.rawValue)")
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

    // MARK: - AVPictureInPictureSampleBufferPlaybackDelegate

    // No time range: the window shows no progress bar or seek buttons.
    func pictureInPictureControllerTimeRangeForPlayback(_ pictureInPictureController: AVPictureInPictureController) -> CMTimeRange {
        return CMTimeRange(start: .negativeInfinity, duration: .positiveInfinity)
    }

    func pictureInPictureControllerIsPlaybackPaused(_ pictureInPictureController: AVPictureInPictureController) -> Bool {
        return !(now?()?.playing ?? false)
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, setPlaying playing: Bool) {
        setPlaying?(playing)
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, didTransitionToRenderSize newRenderSize: CMVideoDimensions) {
        lastFrameKey = ""
    }

    func pictureInPictureController(_ pictureInPictureController: AVPictureInPictureController, skipByInterval skipInterval: CMTime, completion completionHandler: @escaping () -> Void) {
        completionHandler()
    }
}
