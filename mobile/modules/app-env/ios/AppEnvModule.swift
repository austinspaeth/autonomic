import ExpoModulesCore
import QuickLook
import UIKit

/**
 * Reports whether the running build uses a StoreKit *sandbox* receipt.
 *
 * TestFlight and Xcode/dev installs carry an `appStoreReceiptURL` whose last
 * path component is `sandboxReceipt`; App Store installs carry `receipt`. A
 * TestFlight build and the promoted App Store build are the *same binary*, so
 * this runtime receipt check is the only reliable way to tell them apart — a
 * build-time flag would leak into production. JS uses this to let TestFlight
 * testers past the subscription paywall while real App Store customers still
 * hit it (see src/store/iap.ts).
 */
public class AppEnvModule: Module {
  /// The open save dialog's delegate. UIDocumentPickerViewController holds its
  /// delegate weakly, so something has to keep it alive until it answers.
  private var saveDelegate: SaveFileDelegate?
  private var previewSource: FilePreviewSource?

  public func definition() -> ModuleDefinition {
    Name("AppEnv")

    Constants([
      "isSandboxReceipt": AppEnvModule.isSandboxReceipt()
    ])

    // The Android twin of this module answers two more questions, both of them
    // about what R8 did to the release build. Neither exists here — nothing
    // renames a Swift or ObjC class in an App Store build, and there is no
    // second process resolving our classes by name — so these are stubs that
    // keep ONE JS interface across the two platforms rather than making every
    // caller branch on `Platform.OS`.
    //
    // Nothing is missing, so nothing is disabled.
    Function("missingClasses") { (_: [String]) -> [String] in [] }

    // Crash recording. Deliberately NOT `NSSetUncaughtExceptionHandler`: that
    // catches ObjC exceptions, and almost nothing that kills an iOS build is
    // one — a Swift trap, a force-unwrap, a JSI abort and a watchdog kill are
    // all signals, which it never sees. MetricKit is the system's own record
    // of those, delivered on the launch after (see CrashLog.swift). The
    // subscriber is started from the AppDelegate; this call connects it to the
    // event below so a delivery after the launch-time drain is drained too.
    Events("onCrashLog", "onFoldState")
    OnCreate {
      CrashLog.shared.onWrite = { [weak self] in
        DispatchQueue.main.async { self?.sendEvent("onCrashLog", [:]) }
      }
      // Folding iPhone posture (FoldState.swift). The event carries nothing:
      // JS re-reads the whole snapshot, so a missed or coalesced event can
      // never leave it holding half an answer.
      DispatchQueue.main.async { [weak self] in
        MainActor.assumeIsolated {
          FoldState.shared.onChange = { self?.sendEvent("onFoldState", [:]) }
        }
      }
    }
    AsyncFunction("foldState") { () -> [String: Any] in
      MainActor.assumeIsolated { FoldState.shared.snapshot() }
    }.runOnQueue(.main)
    Function("installCrashHandler") { () -> Bool in CrashLog.shared.start() }
    Function("takeCrashLog") { () -> String in CrashLog.take() }

    // Background time for a pacing refresh (src/store/pacingBackground.ts). A
    // HealthKit background-delivery launch gets a few seconds before iOS
    // suspends it, and a health read plus a budget build can outlast that. The
    // expiration handler ends the task itself, so a JS side that never answers
    // cannot get the app killed for overrunning.
    AsyncFunction("beginBackgroundTask") { (name: String) -> Int in
      var task: UIBackgroundTaskIdentifier = .invalid
      task = UIApplication.shared.beginBackgroundTask(withName: name) {
        UIApplication.shared.endBackgroundTask(task)
        task = .invalid
      }
      return task.rawValue
    }.runOnQueue(.main)

    AsyncFunction("endBackgroundTask") { (raw: Int) in
      let task = UIBackgroundTaskIdentifier(rawValue: raw)
      if task != .invalid { UIApplication.shared.endBackgroundTask(task) }
    }.runOnQueue(.main)

    // "Download" for a file the app made (the Autonomic Report PDF). iOS has
    // no Downloads folder an app can write into; the system's own save dialog
    // is the document picker in EXPORT mode, which lets the user name the copy
    // and choose any folder in Files (On My iPhone, iCloud Drive, a provider).
    // The share sheet's "Save to Files" reaches the same place, but a Download
    // button that opens a share sheet is two buttons doing one thing.
    //
    // Resolves "saved", "canceled", "busy" (one already open), "unavailable"
    // (nothing to present from) or "failed". Never rejects: the caller reports
    // the outcome inside its own sheet.
    AsyncFunction("saveFileAs") { (path: String, name: String, _: String, promise: Promise) in
      if self.saveDelegate != nil { promise.resolve("busy"); return }
      let src = path.hasPrefix("file://") ? URL(string: path) : URL(fileURLWithPath: path)
      guard let src, FileManager.default.fileExists(atPath: src.path) else { promise.resolve("failed"); return }
      // Exported under the name the user should see, from a temporary copy so
      // the stored report keeps its own name.
      let dir = FileManager.default.temporaryDirectory.appendingPathComponent("save-as", isDirectory: true)
      let tmp = dir.appendingPathComponent(name)
      do {
        try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
        try? FileManager.default.removeItem(at: tmp)
        try FileManager.default.copyItem(at: src, to: tmp)
      } catch {
        promise.resolve("failed"); return
      }
      guard let top = self.appContext?.utilities?.currentViewController() else {
        try? FileManager.default.removeItem(at: tmp)
        promise.resolve("unavailable"); return
      }
      let picker = UIDocumentPickerViewController(forExporting: [tmp], asCopy: true)
      let delegate = SaveFileDelegate()
      delegate.done = { [weak self] outcome in
        try? FileManager.default.removeItem(at: tmp)
        self?.saveDelegate = nil
        promise.resolve(outcome)
      }
      self.saveDelegate = delegate
      picker.delegate = delegate
      top.present(picker, animated: true)
    }.runOnQueue(.main)

    // "View" for a file the app made: the system's own viewer (Quick Look, the
    // same one Files and Mail use), full screen, with its zoom, markup and
    // share. Resolves "opened", "unavailable" (nothing to present from) or
    // "failed", never rejects.
    AsyncFunction("openFile") { (path: String, _: String, promise: Promise) in
      let url = path.hasPrefix("file://") ? URL(string: path) : URL(fileURLWithPath: path)
      guard let url, FileManager.default.fileExists(atPath: url.path) else { promise.resolve("failed"); return }
      guard let top = self.appContext?.utilities?.currentViewController() else { promise.resolve("unavailable"); return }
      let source = FilePreviewSource(url: url)
      source.closed = { [weak self] in self?.previewSource = nil }
      self.previewSource = source
      let ql = QLPreviewController()
      ql.dataSource = source
      ql.delegate = source
      top.present(ql, animated: true)
      promise.resolve("opened")
    }.runOnQueue(.main)
  }

  private static func isSandboxReceipt() -> Bool {
    guard let url = Bundle.main.appStoreReceiptURL else { return false }
    return url.lastPathComponent == "sandboxReceipt"
  }
}

/// Answers the save dialog exactly once, whichever way it closes.
final class SaveFileDelegate: NSObject, UIDocumentPickerDelegate {
  var done: ((String) -> Void)?

  func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
    finish("saved")
  }

  func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {
    finish("canceled")
  }

  private func finish(_ outcome: String) {
    let cb = done
    done = nil
    cb?(outcome)
  }
}

/// One file for Quick Look, held until the viewer closes.
final class FilePreviewSource: NSObject, QLPreviewControllerDataSource, QLPreviewControllerDelegate {
  let url: URL
  var closed: (() -> Void)?
  init(url: URL) { self.url = url }
  func numberOfPreviewItems(in controller: QLPreviewController) -> Int { 1 }
  func previewController(_ controller: QLPreviewController, previewItemAt index: Int) -> QLPreviewItem { url as NSURL }
  func previewControllerDidDismiss(_ controller: QLPreviewController) { closed?(); closed = nil }
}
