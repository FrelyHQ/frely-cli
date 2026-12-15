// Frely Desktop Helper: shows one screen of this Mac to the owner's phone as H.264 and plays back the owner's taps and typing on it.
//
// It is a separate program so that macOS grants Screen Recording and Accessibility to it alone, never to frely or Ego Lite.
// frely-cli starts it with `open` and talks to it over a private Unix socket that frely-cli created; the first message must carry
// the one-time token that frely-cli passed in the environment. The helper never listens on a network port and never records:
// frames exist only between the encoder and the socket.
//
// While a takeover runs, the menu bar shows a red "Frely" item whose menu stops it. Locking the screen, switching user,
// losing the socket, the token check failing, or frely-cli saying stop all end the takeover and quit the helper.

import AppKit
import ApplicationServices
import CoreMedia
import Foundation
import ScreenCaptureKit
import VideoToolbox

// MARK: - Wire format (both directions): 4-byte big-endian length, then 1 byte kind, then the payload.
//   kind 1: UTF-8 JSON message.
//   kind 2 (helper → frely-cli only): one H.264 access unit: 1 byte flags (bit 0 = key frame), 8 bytes big-endian
//           presentation time in microseconds, then Annex B NAL units (SPS and PPS come before every key frame).

enum Kind: UInt8 { case json = 1, video = 2 }
let maxIncoming = 64 * 1024

final class Wire {
  private let fd: Int32
  private let writeQueue = DispatchQueue(label: "frely.desktop.write")
  private var buffer = Data()
  var onMessage: ((Kind, Data) -> Void)?
  var onClose: (() -> Void)?
  private var source: DispatchSourceRead?
  private var closed = false
  /// Bytes handed to the socket but not yet written; video is dropped (and a key frame requested) when this grows.
  private(set) var pending = 0

  init(fd: Int32) {
    self.fd = fd
    var on: Int32 = 1
    setsockopt(fd, SOL_SOCKET, SO_NOSIGPIPE, &on, socklen_t(MemoryLayout<Int32>.size))
  }

  func start() {
    let source = DispatchSource.makeReadSource(fileDescriptor: fd, queue: .main)
    source.setEventHandler { [weak self] in self?.readAvailable() }
    source.resume()
    self.source = source
  }

  private func readAvailable() {
    var chunk = [UInt8](repeating: 0, count: 16 * 1024)
    let n = read(fd, &chunk, chunk.count)
    if n <= 0 { close(); return }
    buffer.append(contentsOf: chunk[0..<n])
    while buffer.count >= 5 {
      let length = Int(buffer[buffer.startIndex]) << 24 | Int(buffer[buffer.startIndex + 1]) << 16 | Int(buffer[buffer.startIndex + 2]) << 8 | Int(buffer[buffer.startIndex + 3])
      if length < 1 || length > maxIncoming { close(); return }
      guard buffer.count >= 4 + length else { break }
      let kindByte = buffer[buffer.startIndex + 4]
      let payload = buffer.subdata(in: (buffer.startIndex + 5)..<(buffer.startIndex + 4 + length))
      buffer.removeSubrange(buffer.startIndex..<(buffer.startIndex + 4 + length))
      guard let kind = Kind(rawValue: kindByte), kind == .json else { close(); return }
      onMessage?(kind, payload)
    }
  }

  func send(_ kind: Kind, _ payload: Data) {
    var frame = Data(capacity: payload.count + 5)
    let length = UInt32(payload.count + 1)
    frame.append(contentsOf: [UInt8(length >> 24), UInt8((length >> 16) & 0xff), UInt8((length >> 8) & 0xff), UInt8(length & 0xff), kind.rawValue])
    frame.append(payload)
    pending += frame.count
    writeQueue.async { [weak self] in
      guard let self else { return }
      var offset = 0
      frame.withUnsafeBytes { raw in
        while offset < raw.count {
          let n = write(self.fd, raw.baseAddress! + offset, raw.count - offset)
          if n <= 0 { if errno == EINTR { continue }; break }
          offset += n
        }
      }
      DispatchQueue.main.async {
        self.pending -= frame.count
        if offset < frame.count { self.close() }
      }
    }
  }

  func sendJSON(_ object: [String: Any]) {
    guard let data = try? JSONSerialization.data(withJSONObject: object) else { return }
    send(.json, data)
  }

  func close() {
    if closed { return }
    closed = true
    source?.cancel()
    Darwin.close(fd)
    onClose?()
  }
}

// MARK: - Settings the phone can change while watching.

struct StreamSettings {
  var maxWidth = 1280
  var fps = 10
  var bitrate = 200_000

  mutating func apply(_ json: [String: Any]) {
    if let w = json["maxWidth"] as? Int { maxWidth = min(max(w, 320), 1920) }
    if let f = json["fps"] as? Int { fps = min(max(f, 1), 30) }
    if let b = json["bitrate"] as? Int { bitrate = min(max(b, 50_000), 4_000_000) }
  }
}

// MARK: - The test screen: a virtual display that holds only the helper's own test window.

/// Borderless windows refuse key status by default; the test window has to take typing.
final class TestWindow: NSWindow {
  override var canBecomeKey: Bool { true }
  override var canBecomeMain: Bool { true }
}

/// The helper never becomes the active app (it must not take the owner's keyboard), so its text view has to act on the first click.
final class TestTextView: NSTextView {
  override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

final class TestScreen {
  let display: CGVirtualDisplay
  let window: NSWindow
  let field: NSTextView

  init?() {
    let descriptor = CGVirtualDisplayDescriptor()
    descriptor.queue = .main
    descriptor.name = "Frely Test Screen"
    descriptor.maxPixelsWide = 1280
    descriptor.maxPixelsHigh = 800
    descriptor.sizeInMillimeters = CGSize(width: 300, height: 190)
    descriptor.vendorID = 0xF4E1
    descriptor.productID = 1
    descriptor.serialNum = 1
    guard let display = CGVirtualDisplay(descriptor: descriptor) else { return nil }
    let settings = CGVirtualDisplaySettings()
    settings.hiDPI = 0
    settings.modes = [CGVirtualDisplayMode(width: 1280, height: 800, refreshRate: 30)]
    guard display.apply(settings) else { return nil }
    self.display = display
    // Wait for AppKit to see the new screen, then put the test window on it.
    var screen: NSScreen?
    for _ in 0..<50 {
      screen = NSScreen.screens.first { ($0.deviceDescription[NSDeviceDescriptionKey("NSScreenNumber")] as? NSNumber)?.uint32Value == display.displayID }
      if screen != nil { break }
      RunLoop.main.run(until: Date().addingTimeInterval(0.05))
    }
    guard let screen else { return nil }
    window = TestWindow(contentRect: screen.frame, styleMask: [.borderless], backing: .buffered, defer: false, screen: screen)
    window.setFrame(screen.frame, display: true)
    window.backgroundColor = .white
    let scroll = NSScrollView(frame: window.contentView!.bounds.insetBy(dx: 40, dy: 40))
    scroll.hasVerticalScroller = true
    scroll.autoresizingMask = [.width, .height]
    let field = TestTextView(frame: NSRect(origin: .zero, size: scroll.contentSize))
    field.minSize = NSSize(width: 0, height: scroll.contentSize.height)
    field.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
    field.isVerticallyResizable = true
    field.autoresizingMask = [.width]
    field.textContainer?.widthTracksTextView = true
    scroll.documentView = field
    self.field = field
    field.font = .systemFont(ofSize: 22)
    field.string = "Frely 测试屏\n\n点这里输入文字。下面是用来测滚动的长文本。\n\n" + (1...200).map { "第 \($0) 行：The quick brown fox jumps over the lazy dog. 敏捷的棕色狐狸跳过了懒狗。" }.joined(separator: "\n")
    window.contentView!.addSubview(scroll)
    window.makeKeyAndOrderFront(nil)
    window.makeFirstResponder(field)
  }

  var displayID: CGDirectDisplayID { display.displayID }
  var text: String { field.string }
}

// MARK: - Input from the phone. Coordinates are 0...1 across the captured screen.

final class InputPlayer {
  let bounds: CGRect
  /// In test mode every event goes only to this process (the test window); otherwise to the whole session.
  let targetPid: pid_t?
  /// In test mode, the test window: events sent straight to this process name it so AppKit routes them there.
  var targetWindow: Int = 0
  weak var testWindow: NSWindow?
  private var lastPoint: CGPoint?

  init(bounds: CGRect, targetPid: pid_t?) {
    self.bounds = bounds
    self.targetPid = targetPid
  }

  private func post(_ event: CGEvent?) {
    guard let event else { return }
    if let targetPid {
      if targetWindow != 0 {
        event.setIntegerValueField(.mouseEventWindowUnderMousePointer, value: Int64(targetWindow))
        event.setIntegerValueField(.mouseEventWindowUnderMousePointerThatCanHandleThisEvent, value: Int64(targetWindow))
      }
      // macOS does not deliver clicks or scrolls posted to a background app, and the helper must stay in the background so
      // the owner keeps their keyboard. On the test screen these go to the test window through AppKit instead.
      if let window = testWindow, deliverToTestWindow(event, window) { return }
      event.postToPid(targetPid)
    } else { event.post(tap: .cghidEventTap) }
  }

  /// Delivers a click or scroll straight to the test window. Returns false for events that postToPid already delivers.
  private func deliverToTestWindow(_ event: CGEvent, _ window: NSWindow) -> Bool {
    let types: [CGEventType] = [.leftMouseDown, .leftMouseUp, .rightMouseDown, .rightMouseUp, .scrollWheel]
    guard types.contains(event.type) else { return false }
    // CGEvent points are global with a top-left origin; AppKit's are bottom-left on the main display.
    let mainHeight = CGDisplayBounds(CGMainDisplayID()).height
    let screenPoint = NSPoint(x: event.location.x, y: mainHeight - event.location.y)
    let local = window.convertPoint(fromScreen: screenPoint)
    if event.type == .scrollWheel {
      guard let ns = NSEvent(cgEvent: event),
            let hit = window.contentView?.hitTest(local) else { return true }
      (hit.enclosingScrollView ?? hit as? NSScrollView)?.scrollWheel(with: ns)
      return true
    }
    let type: NSEvent.EventType
    switch event.type {
    case .leftMouseDown: type = .leftMouseDown
    case .leftMouseUp: type = .leftMouseUp
    case .rightMouseDown: type = .rightMouseDown
    default: type = .rightMouseUp
    }
    let clicks = Int(event.getIntegerValueField(.mouseEventClickState))
    if let ns = NSEvent.mouseEvent(with: type, location: local, modifierFlags: [], timestamp: ProcessInfo.processInfo.systemUptime,
                                   windowNumber: window.windowNumber, context: nil, eventNumber: 0,
                                   clickCount: max(clicks, 1), pressure: type == .leftMouseDown || type == .rightMouseDown ? 1 : 0) {
      window.sendEvent(ns)
    }
    return true
  }

  private func point(_ json: [String: Any]) -> CGPoint? {
    guard let x = json["x"] as? Double, let y = json["y"] as? Double, x.isFinite, y.isFinite else { return nil }
    // Clamped, so no event can land outside the screen being shared.
    let cx = min(max(x, 0), 1), cy = min(max(y, 0), 1)
    return CGPoint(x: bounds.minX + cx * (bounds.width - 1), y: bounds.minY + cy * (bounds.height - 1))
  }

  func play(_ json: [String: Any]) {
    switch json["type"] as? String {
    case "move":
      guard let p = point(json) else { return }
      lastPoint = p
      post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
    case "click":
      guard let p = point(json) else { return }
      lastPoint = p
      let right = (json["button"] as? String) == "right"
      let count = min(max(json["count"] as? Int ?? 1, 1), 3)
      let (down, up, button): (CGEventType, CGEventType, CGMouseButton) = right ? (.rightMouseDown, .rightMouseUp, .right) : (.leftMouseDown, .leftMouseUp, .left)
      post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: button))
      for click in 1...count {
        for type in [down, up] {
          let event = CGEvent(mouseEventSource: nil, mouseType: type, mouseCursorPosition: p, mouseButton: button)
          event?.setIntegerValueField(.mouseEventClickState, value: Int64(click))
          post(event)
        }
      }
    case "scroll":
      if let p = point(json), p != lastPoint {
        lastPoint = p
        post(CGEvent(mouseEventSource: nil, mouseType: .mouseMoved, mouseCursorPosition: p, mouseButton: .left))
      }
      let dy = Int32(clamping: Int((json["dy"] as? Double ?? 0).rounded()))
      let dx = Int32(clamping: Int((json["dx"] as? Double ?? 0).rounded()))
      let event = CGEvent(scrollWheelEvent2Source: nil, units: .pixel, wheelCount: 2, wheel1: -max(min(dy, 2000), -2000), wheel2: -max(min(dx, 2000), -2000), wheel3: 0)
      if let p = lastPoint { event?.location = p }
      post(event)
    case "text":
      guard let text = json["text"] as? String, !text.isEmpty, text.count <= 500 else { return }
      // Sent in small pieces: one keyboard event carries at most 20 UTF-16 units.
      var units = Array(text.utf16)
      while !units.isEmpty {
        let piece = Array(units.prefix(20))
        units.removeFirst(piece.count)
        for down in [true, false] {
          let event = CGEvent(keyboardEventSource: nil, virtualKey: 0, keyDown: down)
          event?.keyboardSetUnicodeString(stringLength: piece.count, unicodeString: piece)
          post(event)
        }
      }
    case "key":
      let keys: [String: CGKeyCode] = ["Backspace": 51, "Enter": 36, "Tab": 48, "Escape": 53, "ArrowLeft": 123, "ArrowRight": 124, "ArrowDown": 125, "ArrowUp": 126, "Delete": 117, "Home": 115, "End": 119, "PageUp": 116, "PageDown": 121, "Space": 49]
      guard let name = json["key"] as? String, let code = keys[name] else { return }
      for down in [true, false] { post(CGEvent(keyboardEventSource: nil, virtualKey: code, keyDown: down)) }
    default:
      return
    }
  }
}

// MARK: - Capture and encode.

final class Streamer: NSObject, SCStreamOutput, SCStreamDelegate {
  private let wire: Wire
  private let display: SCDisplay
  private var settings: StreamSettings
  private var stream: SCStream?
  private var session: VTCompressionSession?
  private var encodeSize = CGSize.zero
  private var forceKey = true
  private var started = ContinuousClock.now
  private let encodeQueue = DispatchQueue(label: "frely.desktop.encode")
  var onFailure: ((String) -> Void)?
  /// Above this many unsent bytes, frames are skipped until the socket drains, then a key frame restarts the picture.
  private let backlogLimit = 256 * 1024

  init(wire: Wire, display: SCDisplay, settings: StreamSettings) {
    self.wire = wire
    self.display = display
    self.settings = settings
  }

  private func size(for settings: StreamSettings) -> CGSize {
    let width = min(settings.maxWidth, display.width)
    let scale = Double(width) / Double(display.width)
    // H.264 wants even sizes.
    return CGSize(width: Double(width / 2 * 2), height: Double(Int((Double(display.height) * scale).rounded()) / 2 * 2))
  }

  private func configuration() -> SCStreamConfiguration {
    let config = SCStreamConfiguration()
    encodeSize = size(for: settings)
    config.width = Int(encodeSize.width)
    config.height = Int(encodeSize.height)
    config.minimumFrameInterval = CMTime(value: 1, timescale: CMTimeScale(settings.fps))
    config.pixelFormat = kCVPixelFormatType_420YpCbCr8BiPlanarVideoRange
    config.showsCursor = true
    config.queueDepth = 3
    config.capturesAudio = false
    return config
  }

  func start() async throws {
    let filter = SCContentFilter(display: display, excludingWindows: [])
    let stream = SCStream(filter: filter, configuration: configuration(), delegate: self)
    try stream.addStreamOutput(self, type: .screen, sampleHandlerQueue: encodeQueue)
    try await stream.startCapture()
    self.stream = stream
    encodeQueue.sync { self.makeEncoder() }
    started = .now
    wire.sendJSON(["type": "started", "width": Int(encodeSize.width), "height": Int(encodeSize.height), "codec": "avc1.42E01F", "fps": settings.fps, "bitrate": settings.bitrate])
  }

  func update(_ json: [String: Any]) {
    var next = settings
    next.apply(json)
    let sizeChanged = size(for: next) != size(for: settings) || next.fps != settings.fps
    settings = next
    if sizeChanged {
      stream?.updateConfiguration(configuration()) { _ in }
      encodeQueue.async { self.makeEncoder() }
      wire.sendJSON(["type": "resized", "width": Int(encodeSize.width), "height": Int(encodeSize.height)])
    } else {
      encodeQueue.async { self.applyRate() }
    }
  }

  func requestKeyFrame() { encodeQueue.async { self.forceKey = true } }

  func stop() {
    stream?.stopCapture { _ in }
    stream = nil
    encodeQueue.sync {
      if let session { VTCompressionSessionInvalidate(session) }
      session = nil
    }
  }

  private func makeEncoder() {
    if let session { VTCompressionSessionInvalidate(session) }
    session = nil
    var created: VTCompressionSession?
    let spec = [kVTVideoEncoderSpecification_EnableLowLatencyRateControl: true] as CFDictionary
    let status = VTCompressionSessionCreate(allocator: nil, width: Int32(encodeSize.width), height: Int32(encodeSize.height), codecType: kCMVideoCodecType_H264,
                                            encoderSpecification: spec, imageBufferAttributes: nil, compressedDataAllocator: nil, outputCallback: nil, refcon: nil,
                                            compressionSessionOut: &created)
    guard status == noErr, let created else { DispatchQueue.main.async { self.onFailure?("encoder_unavailable") }; return }
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_RealTime, value: kCFBooleanTrue)
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_AllowFrameReordering, value: kCFBooleanFalse)
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_ProfileLevel, value: kVTProfileLevel_H264_ConstrainedBaseline_AutoLevel)
    // Key frames come on request (a new viewer, a skipped frame), plus one a minute so a lost frame cannot spoil the picture for long.
    VTSessionSetProperty(created, key: kVTCompressionPropertyKey_MaxKeyFrameIntervalDuration, value: 60 as CFNumber)
    session = created
    applyRate()
    forceKey = true
  }

  private func applyRate() {
    guard let session else { return }
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_AverageBitRate, value: settings.bitrate as CFNumber)
    // Never more than 1.5 times the target in any one second.
    let limit = [Double(settings.bitrate) * 1.5 / 8, 1.0] as CFArray
    VTSessionSetProperty(session, key: kVTCompressionPropertyKey_DataRateLimits, value: limit)
  }

  // SCStreamOutput, on encodeQueue.
  func stream(_ stream: SCStream, didOutputSampleBuffer sampleBuffer: CMSampleBuffer, of type: SCStreamOutputType) {
    guard type == .screen, sampleBuffer.isValid, let session else { return }
    // Only complete frames carry pixels; idle frames mean nothing changed, so nothing is sent.
    guard let attachments = CMSampleBufferGetSampleAttachmentsArray(sampleBuffer, createIfNecessary: false) as? [[SCStreamFrameInfo: Any]],
          let raw = attachments.first?[.status] as? Int, SCFrameStatus(rawValue: raw) == .complete,
          let pixels = CMSampleBufferGetImageBuffer(sampleBuffer) else { return }
    var backlog = 0
    DispatchQueue.main.sync { backlog = wire.pending }
    if backlog > backlogLimit { forceKey = true; return }
    let pts = CMTime(value: CMTimeValue(started.duration(to: .now).components.seconds * 1_000_000 + started.duration(to: .now).components.attoseconds / 1_000_000_000_000), timescale: 1_000_000)
    let properties: CFDictionary? = forceKey ? [kVTEncodeFrameOptionKey_ForceKeyFrame: true] as CFDictionary : nil
    forceKey = false
    VTCompressionSessionEncodeFrame(session, imageBuffer: pixels, presentationTimeStamp: pts, duration: .invalid, frameProperties: properties, infoFlagsOut: nil) { [weak self] status, _, encoded in
      guard let self, status == noErr, let encoded else { return }
      self.send(encoded)
    }
  }

  func stream(_ stream: SCStream, didStopWithError error: Error) {
    DispatchQueue.main.async { self.onFailure?("capture_stopped") }
  }

  private func send(_ sample: CMSampleBuffer) {
    guard let block = CMSampleBufferGetDataBuffer(sample) else { return }
    let attachments = CMSampleBufferGetSampleAttachmentsArray(sample, createIfNecessary: false) as? [[CFString: Any]]
    let isKey = (attachments?.first?[kCMSampleAttachmentKey_NotSync] as? Bool) != true
    var out = Data()
    out.append(isKey ? 1 : 0)
    let micros = UInt64(max(0, CMTimeGetSeconds(sample.presentationTimeStamp) * 1_000_000))
    for shift in stride(from: 56, through: 0, by: -8) { out.append(UInt8((micros >> UInt64(shift)) & 0xff)) }
    let startCode: [UInt8] = [0, 0, 0, 1]
    if isKey, let format = CMSampleBufferGetFormatDescription(sample) {
      var count = 0
      CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: 0, parameterSetPointerOut: nil, parameterSetSizeOut: nil, parameterSetCountOut: &count, nalUnitHeaderLengthOut: nil)
      for index in 0..<count {
        var pointer: UnsafePointer<UInt8>?
        var size = 0
        if CMVideoFormatDescriptionGetH264ParameterSetAtIndex(format, parameterSetIndex: index, parameterSetPointerOut: &pointer, parameterSetSizeOut: &size, parameterSetCountOut: nil, nalUnitHeaderLengthOut: nil) == noErr, let pointer {
          out.append(contentsOf: startCode)
          out.append(pointer, count: size)
        }
      }
    }
    // The encoder writes 4-byte lengths before each NAL unit; the phone's decoder wants start codes.
    var length = 0
    var pointer: UnsafeMutablePointer<CChar>?
    guard CMBlockBufferGetDataPointer(block, atOffset: 0, lengthAtOffsetOut: nil, totalLengthOut: &length, dataPointerOut: &pointer) == noErr, let pointer else { return }
    let bytes = UnsafeRawPointer(pointer).assumingMemoryBound(to: UInt8.self)
    var offset = 0
    while offset + 4 <= length {
      let nalLength = Int(bytes[offset]) << 24 | Int(bytes[offset + 1]) << 16 | Int(bytes[offset + 2]) << 8 | Int(bytes[offset + 3])
      offset += 4
      guard nalLength > 0, offset + nalLength <= length else { break }
      out.append(contentsOf: startCode)
      out.append(bytes + offset, count: nalLength)
      offset += nalLength
    }
    DispatchQueue.main.async { self.wire.send(.video, out) }
  }
}

// MARK: - The takeover itself.

final class Takeover: NSObject {
  private let wire: Wire
  private let token: String
  private var verified = false
  private var testScreen: TestScreen?
  private var streamer: Streamer?
  private var input: InputPlayer?
  private var statusItem: NSStatusItem?
  private var ended = false

  init(wire: Wire, token: String) {
    self.wire = wire
    self.token = token
  }

  func run() {
    wire.onMessage = { [weak self] _, data in self?.handle(data) }
    wire.onClose = { [weak self] in self?.end("socket_closed") }
    wire.start()
    for name in ["com.apple.screenIsLocked", "com.apple.screensaver.didstart"] {
      DistributedNotificationCenter.default().addObserver(forName: Notification.Name(name), object: nil, queue: .main) { [weak self] _ in self?.end("screen_locked") }
    }
    NSWorkspace.shared.notificationCenter.addObserver(forName: NSWorkspace.sessionDidResignActiveNotification, object: nil, queue: .main) { [weak self] _ in self?.end("session_inactive") }
    // The token must arrive at once; anything else on the socket first ends the helper.
    DispatchQueue.main.asyncAfter(deadline: .now() + 10) { [weak self] in if self?.verified == false { self?.end("no_hello") } }
  }

  private func handle(_ data: Data) {
    guard let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any], let type = json["type"] as? String else { end("bad_message"); return }
    if !verified {
      guard type == "hello", let given = json["token"] as? String, constantTimeEqual(given, token) else { end("bad_token"); return }
      verified = true
      Task { await self.describe() }
      return
    }
    switch type {
    case "start": Task { await self.start(json) }
    case "settings": streamer?.update(json)
    case "keyframe": streamer?.requestKeyFrame()
    case "input": if let event = json["input"] as? [String: Any] { input?.play(event) }
    case "stop": end("stopped_by_owner")
    default: end("bad_message")
    }
  }

  private func describe() async {
    let screenCapture = CGPreflightScreenCaptureAccess()
    let accessibility = AXIsProcessTrusted()
    var displays: [[String: Any]] = []
    if screenCapture, let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true) {
      displays = content.displays.map { ["id": Int($0.displayID), "width": $0.width, "height": $0.height, "main": CGDisplayIsMain($0.displayID) != 0] }
    }
    let found = displays
    await MainActor.run {
      wire.sendJSON(["type": "ready", "screenCapture": screenCapture, "accessibility": accessibility, "displays": found])
    }
  }

  @MainActor private func start(_ json: [String: Any]) async {
    guard streamer == nil else { return }
    guard CGPreflightScreenCaptureAccess() else { wire.sendJSON(["type": "error", "code": "screen_capture_not_allowed"]); return }
    var settings = StreamSettings()
    settings.apply(json)
    let test = (json["display"] as? String) == "test"
    var displayID: CGDirectDisplayID
    if test {
      guard let screen = TestScreen() else { wire.sendJSON(["type": "error", "code": "test_screen_unavailable"]); return }
      testScreen = screen
      displayID = screen.displayID
      // Let the new screen settle before ScreenCaptureKit lists it.
      try? await Task.sleep(nanoseconds: 500_000_000)
    } else if let id = json["display"] as? Int {
      displayID = CGDirectDisplayID(id)
    } else {
      displayID = CGMainDisplayID()
    }
    guard let content = try? await SCShareableContent.excludingDesktopWindows(false, onScreenWindowsOnly: true),
          let display = content.displays.first(where: { $0.displayID == displayID }) else {
      wire.sendJSON(["type": "error", "code": "display_not_found"]); return
    }
    input = AXIsProcessTrusted() ? InputPlayer(bounds: CGDisplayBounds(displayID), targetPid: test ? getpid() : nil) : nil
    if test, let window = testScreen?.window { input?.targetWindow = window.windowNumber; input?.testWindow = window }
    let streamer = Streamer(wire: wire, display: display, settings: settings)
    streamer.onFailure = { [weak self] reason in self?.end(reason) }
    self.streamer = streamer
    do { try await streamer.start() } catch { end("capture_refused"); return }
    showIndicator(test: test)
    if input == nil { wire.sendJSON(["type": "warning", "code": "input_not_allowed"]) }
  }

  private func showIndicator(test: Bool) {
    let item = NSStatusBar.system.statusItem(withLength: NSStatusItem.variableLength)
    item.button?.attributedTitle = NSAttributedString(string: "● Frely", attributes: [.foregroundColor: NSColor.systemRed, .font: NSFont.menuBarFont(ofSize: 0)])
    item.button?.toolTip = test ? "手机正在接管 Frely 测试屏" : "手机正在接管这台 Mac 的屏幕"
    let menu = NSMenu()
    let label = NSMenuItem(title: test ? "手机正在接管测试屏" : "手机正在接管屏幕", action: nil, keyEquivalent: "")
    label.isEnabled = false
    menu.addItem(label)
    let stop = NSMenuItem(title: "停止接管", action: #selector(stopFromMenu), keyEquivalent: "")
    stop.target = self
    menu.addItem(stop)
    item.menu = menu
    statusItem = item
  }

  @objc private func stopFromMenu() { end("stopped_on_mac") }

  /// Ends everything, tells frely-cli why when it still can, and quits: a helper never outlives its takeover.
  func end(_ reason: String) {
    if ended { return }
    ended = true
    input = nil
    streamer?.stop()
    streamer = nil
    if let statusItem { NSStatusBar.system.removeStatusItem(statusItem) }
    wire.sendJSON(["type": "ended", "reason": reason])
    DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) {
      self.wire.close()
      self.testScreen = nil
      exit(0)
    }
  }
}

func constantTimeEqual(_ a: String, _ b: String) -> Bool {
  let x = Array(a.utf8), y = Array(b.utf8)
  guard x.count == y.count, !x.isEmpty else { return false }
  var diff: UInt8 = 0
  for i in 0..<x.count { diff |= x[i] ^ y[i] }
  return diff == 0
}

// MARK: - Entry.

let environment = ProcessInfo.processInfo.environment
let arguments = CommandLine.arguments
let app = NSApplication.shared
app.setActivationPolicy(.accessory)

if arguments.contains("--request-permissions") {
  // Run by the owner's choice. One macOS prompt at a time, and only for a permission that is still off.
  // Accessibility first: its grant shows up at once, so the helper can wait for it.
  // Screen Recording last: macOS applies it only after the helper restarts and offers "Quit & Reopen" itself.
  func askScreenRecording() {
    if !CGPreflightScreenCaptureAccess() { _ = CGRequestScreenCaptureAccess() }
    DispatchQueue.main.asyncAfter(deadline: .now() + 2) { exit(0) }
  }
  if AXIsProcessTrusted() {
    askScreenRecording()
  } else {
    _ = AXIsProcessTrustedWithOptions([kAXTrustedCheckOptionPrompt.takeUnretainedValue(): true] as CFDictionary)
    let giveUp = Date().addingTimeInterval(180)
    Timer.scheduledTimer(withTimeInterval: 1, repeats: true) { timer in
      if AXIsProcessTrusted() { timer.invalidate(); askScreenRecording() }
      else if Date() > giveUp { timer.invalidate(); exit(0) }
    }
  }
  app.run()
}

guard let path = environment["FRELY_DESKTOP_SOCKET"], let token = environment["FRELY_DESKTOP_TOKEN"], !token.isEmpty, path.utf8.count < 104 else {
  FileHandle.standardError.write("Frely Desktop Helper is started by frely-cli.\n".data(using: .utf8)!)
  exit(64)
}
let fd = socket(AF_UNIX, SOCK_STREAM, 0)
var address = sockaddr_un()
address.sun_family = sa_family_t(AF_UNIX)
withUnsafeMutableBytes(of: &address.sun_path) { raw in
  let bytes = Array(path.utf8)
  for (i, b) in bytes.enumerated() { raw[i] = b }
}
let connected = withUnsafePointer(to: &address) {
  $0.withMemoryRebound(to: sockaddr.self, capacity: 1) { connect(fd, $0, socklen_t(MemoryLayout<sockaddr_un>.size)) }
}
guard fd >= 0, connected == 0 else { exit(69) }
let wire = Wire(fd: fd)
let takeover = Takeover(wire: wire, token: token)
takeover.run()
wire.sendJSON(["type": "hello", "version": 1])
app.run()
