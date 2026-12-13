import SwiftUI

@main
struct MCWasmApp: App {
	private let server: LocalServer

	init() {
		// The web launcher (index.html, js, css, lwjgl/) is bundled as the "web" folder reference.
		guard let webRoot = Bundle.main.url(forResource: "web", withExtension: nil) else {
			fatalError("web/ folder missing from the app bundle: run scripts/build-ipa.sh or the GitHub workflow")
		}
		server = LocalServer(webRoot: webRoot)
		server.ensureRunning()
	}

	var body: some Scene {
		WindowGroup {
			WebContainer(server: server)
				.ignoresSafeArea()
				.background(Color.black)
				.statusBarHidden(true)
				.persistentSystemOverlays(.hidden)
		}
	}
}

struct WebContainer: UIViewControllerRepresentable {
	let server: LocalServer
	func makeUIViewController(context: Context) -> WebViewController { WebViewController(server: server) }
	func updateUIViewController(_ uiViewController: WebViewController, context: Context) {}
}
