import Foundation
import Network

/// Minimal HTTP/1.1 server on 127.0.0.1 that serves:
///   /                  the bundled web launcher (index.html, js, css, lwjgl/...)
///   /user/<path>       files from the .minecraft folder the user picked (read-only)
///   /user-list/...     folder status and installed versions
///   /auth/...          Microsoft -> Xbox Live -> Minecraft sign-in (no CORS limits natively)
/// A loopback http origin is a secure context, so IndexedDB (CheerpJ's /files/) persists.
/// CheerpJ reads /app/ files with HTTP Range requests, which this server supports.
final class LocalServer {
	static let port: UInt16 = 47801 // fixed: the web origin (and its IndexedDB) must stay the same between launches

	private let queue = DispatchQueue(label: "mcwasm.server", qos: .userInitiated, attributes: .concurrent)
	private var listener: NWListener?
	private let lock = NSLock()
	private var _userRoot: URL?
	private let webRoot: URL
	let auth = MinecraftAuth()
	let installer = Installer()
	/// Launcher-managed game folder (Documents/minecraft, also visible in the Files app).
	let managedRoot: URL
	/// The user's own EaglercraftX build (imported, never bundled): Documents/eaglercraft/client.html
	let eaglerRoot: URL
	/// Called (on the server queue) when the launcher switches back from an imported folder.
	var onUseManaged: (() -> Void)?

	init(webRoot: URL) {
		self.webRoot = webRoot.standardizedFileURL
		let docs = FileManager.default.urls(for: .documentDirectory, in: .userDomainMask)[0]
		managedRoot = docs.appendingPathComponent("minecraft", isDirectory: true).standardizedFileURL
		try? FileManager.default.createDirectory(at: managedRoot, withIntermediateDirectories: true)
		eaglerRoot = docs.appendingPathComponent("eaglercraft", isDirectory: true).standardizedFileURL
		try? FileManager.default.createDirectory(at: eaglerRoot, withIntermediateDirectories: true)
	}

	var eaglerFile: URL { eaglerRoot.appendingPathComponent("client.html") }

	func eaglerStatus() -> [String: Any] {
		guard let attrs = try? FileManager.default.attributesOfItem(atPath: eaglerFile.path),
		      let size = attrs[.size] as? NSNumber else { return ["installed": false] }
		let name = UserDefaults.standard.string(forKey: "mcwasm.eaglerName") ?? "client.html"
		let date = (attrs[.modificationDate] as? Date)?.timeIntervalSince1970 ?? 0
		return ["installed": true, "size": size.int64Value, "importedAt": date * 1000, "name": name]
	}

	/// The imported folder if one is picked, otherwise the launcher's own game folder.
	var activeRoot: URL { userRoot ?? managedRoot }

	private func useManaged() {
		userRoot = nil
		onUseManaged?()
	}

	var userRoot: URL? {
		get { lock.lock(); defer { lock.unlock() }; return _userRoot }
		set { lock.lock(); _userRoot = newValue?.standardizedFileURL; lock.unlock() }
	}

	var baseURL: URL { URL(string: "http://127.0.0.1:\(LocalServer.port)/")! }

	// MARK: lifecycle

	func ensureRunning() {
		lock.lock()
		let running = listener != nil
		lock.unlock()
		if running { return }
		do {
			let params = NWParameters.tcp
			params.allowLocalEndpointReuse = true
			params.requiredLocalEndpoint = NWEndpoint.hostPort(host: "127.0.0.1", port: NWEndpoint.Port(rawValue: LocalServer.port)!)
			let l = try NWListener(using: params)
			l.newConnectionHandler = { [weak self] conn in self?.accept(conn) }
			l.stateUpdateHandler = { [weak self] state in
				switch state {
				case .failed, .cancelled:
					self?.lock.lock(); self?.listener = nil; self?.lock.unlock()
				default: break
				}
			}
			l.start(queue: queue)
			lock.lock(); listener = l; lock.unlock()
		} catch {
			NSLog("mc-wasm: server failed to start: \(error)")
		}
	}

	// MARK: connections

	private func accept(_ conn: NWConnection) {
		conn.start(queue: queue)
		receive(conn, buffer: Data())
	}

	private func receive(_ conn: NWConnection, buffer: Data) {
		conn.receive(minimumIncompleteLength: 1, maximumLength: 256 * 1024) { [weak self] data, _, isComplete, error in
			guard let self else { conn.cancel(); return }
			var buf = buffer
			if let data { buf.append(data) }
			if let req = HTTPRequest(parsing: buf) {
				self.route(req) { resp in self.send(resp, method: req.method, on: conn) }
			} else if isComplete || error != nil || buf.count > 4 * 1024 * 1024 {
				conn.cancel()
			} else {
				self.receive(conn, buffer: buf)
			}
		}
	}

	private func send(_ resp: HTTPResponse, method: String, on conn: NWConnection) {
		var head = "HTTP/1.1 \(resp.status) \(HTTPResponse.reason(resp.status))\r\n"
		var headers = resp.headers
		headers["Content-Length"] = String(resp.body.count)
		headers["Connection"] = "close"
		headers["Cache-Control"] = headers["Cache-Control"] ?? "no-cache"
		for (k, v) in headers { head += "\(k): \(v)\r\n" }
		head += "\r\n"
		var out = Data(head.utf8)
		if method != "HEAD" { out.append(resp.body) }
		conn.send(content: out, completion: .contentProcessed { _ in conn.cancel() })
	}

	// MARK: routing

	private func route(_ req: HTTPRequest, reply: @escaping (HTTPResponse) -> Void) {
		let path = req.path
		if path.hasPrefix("/auth/") {
			Task {
				let json = await self.auth.handle(path: path, method: req.method, body: req.body)
				reply(.json(json))
			}
			return
		}
		if path.hasPrefix("/launcher/") {
			Task { reply(await self.launcherRoute(req)) }
			return
		}
		switch path {
		case "/user-list/status":
			let imported = userRoot != nil
			reply(.json(["name": imported ? (userRoot?.lastPathComponent ?? "folder") : "App storage", "imported": imported, "native": true]))
			return
		case "/user-list/versions":
			reply(.json(["versions": Installer.listInstalled(root: activeRoot), "root": userRoot != nil ? "imported" : "managed"]))
			return
		case "/user-list/use-managed":
			useManaged()
			reply(.json(["ok": true]))
			return
		default: break
		}
		if path == "/eagler/status" {
			reply(.json(eaglerStatus()))
			return
		}
		if path == "/eagler/remove" && req.method == "POST" {
			try? FileManager.default.removeItem(at: eaglerFile)
			reply(.json(eaglerStatus()))
			return
		}
		if path.hasPrefix("/eagler/") {
			reply(serveFile(root: eaglerRoot, relative: String(path.dropFirst("/eagler/".count)), rangeHeader: req.headers["range"]))
			return
		}
		if path.hasPrefix("/user/") {
			reply(serveFile(root: activeRoot, relative: String(path.dropFirst("/user/".count)), rangeHeader: req.headers["range"]))
			return
		}
		var rel = String(path.dropFirst())
		if rel.isEmpty || rel.hasSuffix("/") { rel += "index.html" }
		reply(serveFile(root: webRoot, relative: rel, rangeHeader: req.headers["range"]))
	}

	private func launcherRoute(_ req: HTTPRequest) async -> HTTPResponse {
		switch (req.path, req.method) {
		case ("/launcher/account", _):
			return .json(AccountStore.publicAccount())
		case ("/launcher/installed", _):
			return .json(["versions": Installer.listInstalled(root: activeRoot), "root": userRoot != nil ? "imported" : "managed"])
		case ("/launcher/progress", _):
			return .json(await installer.state)
		case ("/launcher/manifest", _):
			do {
				return .json(try await installer.manifest())
			} catch {
				return .json(["error": "Could not reach Mojang: \(error.localizedDescription)"], status: 502)
			}
		case ("/launcher/install", "POST"):
			// Downloading the game is only offered to an account with a verified Java Edition entitlement.
			guard AccountStore.ownsJava else {
				return .json(["error": "Sign in with a Microsoft account that owns Minecraft: Java Edition to download the game."], status: 403)
			}
			let body = ((try? JSONSerialization.jsonObject(with: req.body)) as? [String: Any]) ?? [:]
			guard let id = body["id"] as? String else { return .json(["error": "missing id"], status: 400) }
			useManaged()
			let result = await installer.start(id: id, root: managedRoot, skipSounds: body["skipSounds"] as? Bool ?? true)
			return .json(result, status: result["error"] == nil ? 200 : 409)
		default:
			return .json(["error": "unknown launcher route"], status: 404)
		}
	}

	private func serveFile(root: URL, relative: String, rangeHeader: String?) -> HTTPResponse {
		let parts = relative.split(separator: "/").map(String.init)
		if parts.contains("..") || parts.contains(".") { return .text(403, "forbidden") }
		let url = root.appendingPathComponent(parts.joined(separator: "/")).standardizedFileURL
		guard url.path.hasPrefix(root.path) else { return .text(403, "forbidden") }

		var isDir: ObjCBool = false
		guard FileManager.default.fileExists(atPath: url.path, isDirectory: &isDir), !isDir.boolValue else {
			return .text(404, "not found")
		}
		guard let size = (try? FileManager.default.attributesOfItem(atPath: url.path)[.size] as? NSNumber)?.int64Value,
		      let fh = try? FileHandle(forReadingFrom: url) else {
			return .text(500, "cannot read file (if it is in iCloud Drive, set the folder to Keep Downloaded)")
		}
		defer { try? fh.close() }

		var headers = ["Content-Type": HTTPResponse.mime(for: url.pathExtension), "Accept-Ranges": "bytes"]
		if let range = rangeHeader.flatMap({ HTTPRequest.parseRange($0, size: size) }) {
			guard range.lowerBound <= range.upperBound, range.upperBound < size else {
				return HTTPResponse(status: 416, headers: ["Content-Range": "bytes */\(size)"], body: Data())
			}
			do {
				try fh.seek(toOffset: UInt64(range.lowerBound))
				let data = try fh.read(upToCount: Int(range.upperBound - range.lowerBound + 1)) ?? Data()
				headers["Content-Range"] = "bytes \(range.lowerBound)-\(range.upperBound)/\(size)"
				return HTTPResponse(status: 206, headers: headers, body: data)
			} catch {
				return .text(500, "read failed")
			}
		}
		let data = (try? fh.readToEnd()) ?? Data()
		return HTTPResponse(status: 200, headers: headers, body: data)
	}
}

// MARK: - HTTP parsing

struct HTTPRequest {
	let method: String
	let path: String
	let headers: [String: String] // lowercased keys
	let body: Data

	/// Returns nil until the full request (headers + Content-Length body) is in `data`.
	init?(parsing data: Data) {
		guard let headerEnd = data.range(of: Data("\r\n\r\n".utf8)) else { return nil }
		guard let head = String(data: data.subdata(in: data.startIndex..<headerEnd.lowerBound), encoding: .utf8) else { return nil }
		var lines = head.components(separatedBy: "\r\n")
		let requestLine = lines.removeFirst().split(separator: " ")
		guard requestLine.count >= 2 else { return nil }
		var h: [String: String] = [:]
		for line in lines {
			guard let colon = line.firstIndex(of: ":") else { continue }
			h[line[..<colon].trimmingCharacters(in: .whitespaces).lowercased()] = line[line.index(after: colon)...].trimmingCharacters(in: .whitespaces)
		}
		let bodyStart = headerEnd.upperBound
		let length = Int(h["content-length"] ?? "0") ?? 0
		guard data.count - (bodyStart - data.startIndex) >= length else { return nil }

		method = String(requestLine[0]).uppercased()
		let target = String(requestLine[1])
		let rawPath = target.split(separator: "?", maxSplits: 1).first.map(String.init) ?? "/"
		path = rawPath.removingPercentEncoding ?? rawPath
		headers = h
		body = data.subdata(in: bodyStart..<(bodyStart + length))
	}

	static func parseRange(_ header: String, size: Int64) -> ClosedRange<Int64>? {
		guard header.hasPrefix("bytes="), !header.contains(",") else { return nil }
		let spec = header.dropFirst("bytes=".count).split(separator: "-", omittingEmptySubsequences: false)
		guard spec.count == 2 else { return nil }
		guard size > 0 else { return nil }
		if spec[0].isEmpty, let suffix = Int64(spec[1]) {
			return max(0, size - suffix)...(size - 1)
		}
		guard let start = Int64(spec[0]) else { return nil }
		let end = spec[1].isEmpty ? size - 1 : min(Int64(spec[1]) ?? (size - 1), size - 1)
		return start...max(start, end) // invalid (start >= size) is rejected by the caller
	}
}

struct HTTPResponse {
	var status: Int
	var headers: [String: String]
	var body: Data

	static func text(_ status: Int, _ s: String) -> HTTPResponse {
		HTTPResponse(status: status, headers: ["Content-Type": "text/plain; charset=utf-8"], body: Data(s.utf8))
	}

	static func json(_ obj: [String: Any], status: Int = 200) -> HTTPResponse {
		let data = (try? JSONSerialization.data(withJSONObject: obj)) ?? Data("{}".utf8)
		return HTTPResponse(status: status, headers: ["Content-Type": "application/json", "Cache-Control": "no-store"], body: data)
	}

	static func mime(for ext: String) -> String {
		switch ext.lowercased() {
		case "html": return "text/html; charset=utf-8"
		case "js", "mjs": return "text/javascript; charset=utf-8"
		case "css": return "text/css; charset=utf-8"
		case "json": return "application/json"
		case "wasm": return "application/wasm"
		case "jar": return "application/java-archive"
		case "png": return "image/png"
		case "svg": return "image/svg+xml"
		default: return "application/octet-stream"
		}
	}

	static func reason(_ status: Int) -> String {
		switch status {
		case 200: return "OK"
		case 206: return "Partial Content"
		case 403: return "Forbidden"
		case 404: return "Not Found"
		case 400: return "Bad Request"
		case 409: return "Conflict"
		case 416: return "Range Not Satisfiable"
		case 502: return "Bad Gateway"
		default: return status >= 500 ? "Internal Server Error" : "Status"
		}
	}
}
