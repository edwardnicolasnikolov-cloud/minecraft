import Foundation
import CryptoKit

/// Downloads a Minecraft version from Mojang's official servers into the app's own game folder,
/// like the official launcher: version JSON, client.jar, libraries, asset index + objects.
/// Every file is checked against the SHA-1 Mojang publishes. Same logic as lib/installer.mjs.
/// LocalServer only starts an install for an account with a verified Java Edition entitlement.
actor Installer {
	static let manifestURL = URL(string: "https://piston-meta.mojang.com/mc/game/version_manifest_v2.json")!
	static let librariesBase = "https://libraries.minecraft.net/"
	static let resourcesBase = "https://resources.download.minecraft.net/"

	private(set) var state: [String: Any] = ["state": "idle"]
	private var running = false

	private var cacheURL: URL {
		FileManager.default.urls(for: .cachesDirectory, in: .userDomainMask)[0].appendingPathComponent("version_manifest_v2.json")
	}

	// MARK: manifest

	func manifest() async throws -> [String: Any] {
		let fm = FileManager.default
		if let attrs = try? fm.attributesOfItem(atPath: cacheURL.path), let mod = attrs[.modificationDate] as? Date,
		   Date().timeIntervalSince(mod) < 3600, let data = try? Data(contentsOf: cacheURL),
		   let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
			return obj
		}
		do {
			let (data, resp) = try await URLSession.shared.data(from: Installer.manifestURL)
			guard (resp as? HTTPURLResponse)?.statusCode == 200,
			      let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] else { throw InstallError("Bad manifest response") }
			try? data.write(to: cacheURL, options: .atomic)
			return obj
		} catch {
			if let data = try? Data(contentsOf: cacheURL), let obj = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] {
				return obj // offline: last known list
			}
			throw error
		}
	}

	// MARK: install

	func start(id: String, root: URL, skipSounds: Bool) async -> [String: Any] {
		if running { return ["error": "Already installing \(state["id"] ?? "")"] }
		let entry: [String: Any]
		do {
			let versions = try await manifest()["versions"] as? [[String: Any]] ?? []
			guard let e = versions.first(where: { $0["id"] as? String == id }) else { return ["error": "Unknown version \(id)"] }
			entry = e
		} catch {
			return ["error": "Could not reach Mojang: \(error.localizedDescription)"]
		}
		running = true
		state = ["state": "running", "id": id, "phase": "starting", "done": 0, "total": 0, "bytes": 0, "totalBytes": 0]
		Task {
			do {
				try await self.install(entry: entry, root: root, skipSounds: skipSounds)
				self.finish(["state": "done", "phase": "done"])
			} catch {
				self.finish(["state": "error", "error": error.localizedDescription])
			}
		}
		return ["ok": true]
	}

	private func finish(_ patch: [String: Any]) {
		running = false
		state.merge(patch) { _, new in new }
	}

	private func update(_ patch: [String: Any]) {
		state.merge(patch) { _, new in new }
	}

	struct FileJob: Sendable { let path: String; let url: String; let sha1: String?; let size: Int? }

	private func install(entry: [String: Any], root: URL, skipSounds: Bool) async throws {
		guard let id = entry["id"] as? String, let urlString = entry["url"] as? String, let url = URL(string: urlString) else {
			throw InstallError("Bad manifest entry")
		}
		update(["phase": "metadata"])
		let jsonData = try await Installer.fetch(url)
		if let expected = entry["sha1"] as? String, Installer.sha1(jsonData) != expected { throw InstallError("Version JSON for \(id) failed its checksum") }
		guard let version = (try? JSONSerialization.jsonObject(with: jsonData)) as? [String: Any] else { throw InstallError("Bad version JSON") }

		var jobs: [FileJob] = []
		guard let downloads = version["downloads"] as? [String: Any], let client = downloads["client"] as? [String: Any],
		      let clientURL = client["url"] as? String else { throw InstallError("\(id) has no client download") }
		jobs.append(FileJob(path: "versions/\(id)/\(id).jar", url: clientURL, sha1: client["sha1"] as? String, size: client["size"] as? Int))
		jobs.append(contentsOf: Installer.libraryJobs(version))

		if let assetIndex = version["assetIndex"] as? [String: Any], (version["assets"] as? String) != "pre-1.6",
		   let indexId = assetIndex["id"] as? String, let indexURLString = assetIndex["url"] as? String, let indexURL = URL(string: indexURLString) {
			update(["phase": "asset index"])
			let indexData = try await Installer.fetch(indexURL)
			if let expected = assetIndex["sha1"] as? String, Installer.sha1(indexData) != expected { throw InstallError("Asset index failed its checksum") }
			try Installer.writeAtomic(indexData, to: root.appendingPathComponent("assets/indexes/\(indexId).json"))
			let index = (try? JSONSerialization.jsonObject(with: indexData)) as? [String: Any] ?? [:]
			var seen = Set<String>()
			for (name, value) in (index["objects"] as? [String: Any] ?? [:]) {
				guard let obj = value as? [String: Any], let hash = obj["hash"] as? String, hash.count == 40 else { continue }
				if skipSounds && name.hasSuffix(".ogg") { continue }
				if !seen.insert(hash).inserted { continue }
				let rel = "\(hash.prefix(2))/\(hash)"
				jobs.append(FileJob(path: "assets/objects/\(rel)", url: Installer.resourcesBase + rel, sha1: hash, size: obj["size"] as? Int))
			}
		}

		update(["phase": "files", "total": jobs.count, "totalBytes": jobs.reduce(0) { $0 + ($1.size ?? 0) }])

		// Up to 8 downloads at a time.
		let fileJobs = jobs
		try await withThrowingTaskGroup(of: Int.self) { group in
			var next = 0, inFlight = 0, done = 0, bytes = 0
			while next < fileJobs.count || inFlight > 0 {
				while inFlight < 8 && next < fileJobs.count {
					let job = fileJobs[next]
					next += 1
					inFlight += 1
					group.addTask {
						try await Installer.download(job.url, sha1: job.sha1, size: job.size, to: root.appendingPathComponent(job.path))
						return job.size ?? 0
					}
				}
				if let size = try await group.next() {
					inFlight -= 1
					done += 1
					bytes += size
					await self.update(["done": done, "bytes": bytes])
				}
			}
		}

		// Written last: the version JSON's presence marks the version as installed.
		try Installer.writeAtomic(jsonData, to: root.appendingPathComponent("versions/\(id)/\(id).json"))
	}

	// MARK: helpers (static: usable from child tasks)

	private static func fetch(_ url: URL) async throws -> Data {
		let (data, resp) = try await URLSession.shared.data(from: url)
		let code = (resp as? HTTPURLResponse)?.statusCode ?? 0
		guard code == 200 else { throw InstallError("HTTP \(code) for \(url.lastPathComponent)") }
		return data
	}

	private static func download(_ urlString: String, sha1: String?, size: Int?, to dest: URL) async throws {
		if let existing = try? Data(contentsOf: dest), size == nil || existing.count == size,
		   sha1 == nil || Installer.sha1(existing) == sha1 { return }
		guard let url = URL(string: urlString) else { throw InstallError("Bad URL \(urlString)") }
		var lastError: Error = InstallError("download failed")
		for _ in 0..<3 {
			do {
				let data = try await fetch(url)
				if let sha1, Installer.sha1(data) != sha1 { throw InstallError("Checksum mismatch for \(dest.lastPathComponent)") }
				try writeAtomic(data, to: dest)
				return
			} catch {
				lastError = error
			}
		}
		throw lastError
	}

	static func sha1(_ data: Data) -> String {
		Insecure.SHA1.hash(data: data).map { String(format: "%02x", $0) }.joined()
	}

	static func writeAtomic(_ data: Data, to url: URL) throws {
		try FileManager.default.createDirectory(at: url.deletingLastPathComponent(), withIntermediateDirectories: true)
		try data.write(to: url, options: .atomic)
	}

	/// Same filtering as libraryDownloads() in lib/installer.mjs and buildPlan() in js/version.js.
	static func libraryJobs(_ version: [String: Any]) -> [FileJob] {
		var out: [FileJob] = []
		var seen = Set<String>()
		for case let lib as [String: Any] in (version["libraries"] as? [Any] ?? []) {
			guard let name = lib["name"] as? String else { continue }
			if !rulesAllow(lib["rules"] as? [[String: Any]]) { continue }
			let parts = name.split(separator: ":").map(String.init)
			guard parts.count >= 3 else { continue }
			let classifier = parts.count > 3 ? parts[3] : nil
			if let c = classifier, c.hasPrefix("natives-") { continue }
			let artifact = (lib["downloads"] as? [String: Any])?["artifact"] as? [String: Any]
			if lib["natives"] != nil && artifact == nil { continue }
			if name.hasPrefix("org.lwjgl.lwjgl:") { continue } // replaced by bundled LWJGL 2.9.3 + Wasm natives
			let file = "\(parts[1])-\(parts[2])\(classifier.map { "-\($0)" } ?? "").jar"
			let mavenPath = "\(parts[0].replacingOccurrences(of: ".", with: "/"))/\(parts[1])/\(parts[2])/\(file)"
			let path = artifact?["path"] as? String ?? mavenPath
			if !seen.insert(path).inserted { continue }
			let base = lib["url"] as? String ?? librariesBase
			out.append(FileJob(path: "libraries/\(path)", url: artifact?["url"] as? String ?? base + path,
			                   sha1: artifact?["sha1"] as? String, size: artifact?["size"] as? Int))
		}
		return out
	}

	/// CheerpJ emulates Linux x86, so rules are evaluated for that platform.
	static func rulesAllow(_ rules: [[String: Any]]?) -> Bool {
		guard let rules, !rules.isEmpty else { return true }
		var allowed = false
		for rule in rules {
			var matches = true
			if let os = rule["os"] as? [String: Any] {
				if let n = os["name"] as? String, n != "linux" { matches = false }
				if let a = os["arch"] as? String, a != "x86" { matches = false }
			}
			if let features = rule["features"] as? [String: Any], features.values.contains(where: { ($0 as? Bool) == true }) { matches = false }
			if matches { allowed = (rule["action"] as? String) == "allow" }
		}
		return allowed
	}

	static func listInstalled(root: URL) -> [String] {
		let dir = root.appendingPathComponent("versions", isDirectory: true)
		let names = (try? FileManager.default.contentsOfDirectory(atPath: dir.path)) ?? []
		return names.filter { FileManager.default.fileExists(atPath: dir.appendingPathComponent("\($0)/\($0).json").path) }.sorted()
	}
}

struct InstallError: LocalizedError {
	let message: String
	init(_ message: String) { self.message = message }
	var errorDescription: String? { message }
}
