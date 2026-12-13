import UIKit
import WebKit
import UniformTypeIdentifiers

/// Hosts the launcher in a full-screen WKWebView. WebAssembly runs inside WebKit's own process,
/// which is allowed to JIT, so no JIT workaround is needed for a sideloaded build.
final class WebViewController: UIViewController, WKScriptMessageHandler, WKUIDelegate, WKNavigationDelegate, UIDocumentPickerDelegate {
	private let server: LocalServer
	private var webView: WKWebView!
	private var scopedFolder: URL?
	private enum PickerPurpose { case gameFolder, eaglerBuild }
	private var pickerPurpose = PickerPurpose.gameFolder
	private static let bookmarkKey = "mcwasm.folderBookmark"

	init(server: LocalServer) {
		self.server = server
		super.init(nibName: nil, bundle: nil)
	}

	required init?(coder: NSCoder) { fatalError("not used") }

	override func loadView() {
		let config = WKWebViewConfiguration()
		config.userContentController.add(WeakScriptHandler(self), name: "native")
		config.allowsInlineMediaPlayback = true
		config.mediaTypesRequiringUserActionForPlayback = []
		config.preferences.javaScriptCanOpenWindowsAutomatically = true
		config.websiteDataStore = .default() // persistent: keeps CheerpJ's /files/ (worlds, cached jars)

		webView = WKWebView(frame: .zero, configuration: config)
		webView.uiDelegate = self
		webView.navigationDelegate = self
		webView.isOpaque = false
		webView.backgroundColor = .black
		webView.scrollView.bounces = false
		if #available(iOS 16.4, *) {
			webView.isInspectable = true // debug from Safari on a Mac: Develop > [device] > mc-wasm
		}
		view = webView
	}

	override func viewDidLoad() {
		super.viewDidLoad()
		restoreFolder()
		server.onUseManaged = { [weak self] in
			DispatchQueue.main.async { self?.forgetFolder() }
		}
		server.ensureRunning()
		NotificationCenter.default.addObserver(self, selector: #selector(becameActive), name: UIApplication.didBecomeActiveNotification, object: nil)
		// Give the listener a moment to bind on first launch.
		DispatchQueue.main.asyncAfter(deadline: .now() + 0.3) { [weak self] in
			guard let self else { return }
			self.webView.load(URLRequest(url: self.server.baseURL))
		}
	}

	@objc private func becameActive() {
		server.ensureRunning() // iOS may tear down sockets while the app is suspended
		UIApplication.shared.isIdleTimerDisabled = true
	}

	override var prefersStatusBarHidden: Bool { true }
	override var prefersHomeIndicatorAutoHidden: Bool { true }
	override var preferredScreenEdgesDeferringSystemGestures: UIRectEdge { .all }

	// MARK: JS bridge: window.webkit.messageHandlers.native.postMessage({cmd: "pickFolder"})

	func userContentController(_ userContentController: WKUserContentController, didReceive message: WKScriptMessage) {
		guard let body = message.body as? [String: Any], let cmd = body["cmd"] as? String else { return }
		switch cmd {
		case "pickFolder": presentFolderPicker()
		case "pickEagler": presentEaglerPicker()
		case "reload": webView.reload()
		default: break
		}
	}

	private func presentEaglerPicker() {
		// asCopy: iOS hands us a private copy of the file, so no security-scoped access is needed.
		let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.html], asCopy: true)
		picker.delegate = self
		picker.allowsMultipleSelection = false
		pickerPurpose = .eaglerBuild
		present(picker, animated: true)
	}

	private func importEagler(from url: URL) {
		let dest = server.eaglerFile
		let result: [String: Any]
		do {
			let fm = FileManager.default
			try fm.createDirectory(at: server.eaglerRoot, withIntermediateDirectories: true)
			let tmp = dest.appendingPathExtension("part")
			try? fm.removeItem(at: tmp)
			try fm.copyItem(at: url, to: tmp)
			var head = ""
			if let fh = try? FileHandle(forReadingFrom: tmp) {
				head = String(decoding: (try? fh.read(upToCount: 4096)) ?? Data(), as: UTF8.self)
				try? fh.close()
			}
			guard head.range(of: "<html", options: .caseInsensitive) != nil || head.range(of: "<!doctype html", options: .caseInsensitive) != nil else {
				try? fm.removeItem(at: tmp)
				throw InstallError("That is not an HTML file. Import the single-file offline build (EaglercraftX_1.8_Offline_*.html).")
			}
			try? fm.removeItem(at: dest)
			try fm.moveItem(at: tmp, to: dest)
			UserDefaults.standard.set(url.lastPathComponent, forKey: "mcwasm.eaglerName")
			result = server.eaglerStatus()
		} catch {
			result = ["error": error.localizedDescription]
		}
		let json = (try? String(data: JSONSerialization.data(withJSONObject: [result]), encoding: .utf8)) ?? "[{}]"
		webView.evaluateJavaScript("window.__nativeEaglerImported && window.__nativeEaglerImported(...\(json))", completionHandler: nil)
	}

	private func presentFolderPicker() {
		pickerPurpose = .gameFolder
		let picker = UIDocumentPickerViewController(forOpeningContentTypes: [UTType.folder])
		picker.delegate = self
		picker.allowsMultipleSelection = false
		present(picker, animated: true)
	}

	func documentPicker(_ controller: UIDocumentPickerViewController, didPickDocumentsAt urls: [URL]) {
		guard let url = urls.first else { return }
		if pickerPurpose == .eaglerBuild { return importEagler(from: url) }
		useFolder(url)
		if let bookmark = try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
			UserDefaults.standard.set(bookmark, forKey: Self.bookmarkKey)
		}
		notifyWeb(folderName: url.lastPathComponent)
	}

	func documentPickerWasCancelled(_ controller: UIDocumentPickerViewController) {}

	private func useFolder(_ url: URL) {
		scopedFolder?.stopAccessingSecurityScopedResource()
		_ = url.startAccessingSecurityScopedResource() // held for the app's lifetime
		scopedFolder = url
		server.userRoot = url
	}

	private func forgetFolder() {
		scopedFolder?.stopAccessingSecurityScopedResource()
		scopedFolder = nil
		UserDefaults.standard.removeObject(forKey: Self.bookmarkKey)
	}

	private func restoreFolder() {
		guard let data = UserDefaults.standard.data(forKey: Self.bookmarkKey) else { return }
		var stale = false
		guard let url = try? URL(resolvingBookmarkData: data, options: [], relativeTo: nil, bookmarkDataIsStale: &stale) else { return }
		useFolder(url)
		if stale, let fresh = try? url.bookmarkData(options: [], includingResourceValuesForKeys: nil, relativeTo: nil) {
			UserDefaults.standard.set(fresh, forKey: Self.bookmarkKey)
		}
	}

	private func notifyWeb(folderName: String) {
		let arg = (try? String(data: JSONSerialization.data(withJSONObject: [folderName]), encoding: .utf8)) ?? "[\"folder\"]"
		webView.evaluateJavaScript("window.__nativeFolderPicked && window.__nativeFolderPicked(...\(arg))", completionHandler: nil)
	}

	// MARK: links (Microsoft sign-in page etc.) open in Safari, the launcher stays in the app

	func webView(_ webView: WKWebView, createWebViewWith configuration: WKWebViewConfiguration, for navigationAction: WKNavigationAction, windowFeatures: WKWindowFeatures) -> WKWebView? {
		if let url = navigationAction.request.url { UIApplication.shared.open(url) }
		return nil
	}

	func webView(_ webView: WKWebView, decidePolicyFor navigationAction: WKNavigationAction, decisionHandler: @escaping (WKNavigationActionPolicy) -> Void) {
		if let url = navigationAction.request.url, navigationAction.targetFrame?.isMainFrame == true,
		   url.host != "127.0.0.1", url.scheme == "http" || url.scheme == "https" {
			UIApplication.shared.open(url)
			return decisionHandler(.cancel)
		}
		decisionHandler(.allow)
	}

	func webViewWebContentProcessDidTerminate(_ webView: WKWebView) {
		// iOS killed the page (usually memory). Reload the launcher instead of showing a blank screen.
		webView.load(URLRequest(url: server.baseURL))
	}
}

/// WKUserContentController retains its handlers; this breaks the cycle with the view controller.
private final class WeakScriptHandler: NSObject, WKScriptMessageHandler {
	weak var target: WKScriptMessageHandler?
	init(_ target: WKScriptMessageHandler) {
		self.target = target
		super.init()
	}
	func userContentController(_ c: WKUserContentController, didReceive m: WKScriptMessage) {
		target?.userContentController(c, didReceive: m)
	}
}
