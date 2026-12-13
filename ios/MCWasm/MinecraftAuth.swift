import Foundation

/// Microsoft device-code sign-in -> Xbox Live -> XSTS -> Minecraft services, plus the
/// Java Edition entitlement check. Same JSON contract as server.mjs, so js/auth.js is unchanged.
/// The Azure app ID comes from Info.plist key MCWASMClientID (set at build time). The app must be
/// approved by Mojang for the Minecraft API (https://aka.ms/mce-reviewappid) or login returns 403.
actor MinecraftAuth {
	private struct Pending { let deviceCode: String; let expires: Date }
	private var sessions: [String: Pending] = [:]

	private var clientID: String {
		let v = (Bundle.main.object(forInfoDictionaryKey: "MCWASMClientID") as? String ?? "").trimmingCharacters(in: .whitespaces)
		return v.hasPrefix("$(") ? "" : v
	}

	func handle(path: String, method: String, body: Data) async -> [String: Any] {
		if path == "/auth/status" { return ["available": !clientID.isEmpty] }
		guard !clientID.isEmpty else { return ["error": "Sign-in is off: this build has no Azure app ID (MCWASMClientID)."] }
		do {
			switch (path, method) {
			case ("/auth/device/start", "POST"): return try await start()
			case ("/auth/device/poll", "POST"):
				let sid = ((try? JSONSerialization.jsonObject(with: body)) as? [String: Any])?["sid"] as? String ?? ""
				return try await poll(sid: sid)
			default: return ["error": "unknown auth route"]
			}
		} catch {
			return ["error": error.localizedDescription]
		}
	}

	private func start() async throws -> [String: Any] {
		let (status, r) = try await postForm("https://login.microsoftonline.com/consumers/oauth2/v2.0/devicecode",
		                                     ["client_id": clientID, "scope": "XboxLive.signin offline_access"])
		guard status == 200, let deviceCode = r["device_code"] as? String else {
			return ["error": r["error_description"] as? String ?? "device code request failed (\(status))"]
		}
		let sid = UUID().uuidString
		let expiresIn = (r["expires_in"] as? NSNumber)?.doubleValue ?? 900
		sessions[sid] = Pending(deviceCode: deviceCode, expires: Date().addingTimeInterval(expiresIn))
		return [
			"sid": sid,
			"user_code": r["user_code"] ?? "",
			"verification_uri": r["verification_uri"] ?? "https://www.microsoft.com/link",
			"message": r["message"] ?? "",
			"interval": r["interval"] ?? 5
		]
	}

	private func poll(sid: String) async throws -> [String: Any] {
		guard let p = sessions[sid], p.expires > Date() else { return ["error": "Sign-in expired, start again"] }
		let (_, t) = try await postForm("https://login.microsoftonline.com/consumers/oauth2/v2.0/token", [
			"grant_type": "urn:ietf:params:oauth:grant-type:device_code", "client_id": clientID, "device_code": p.deviceCode
		])
		if let err = t["error"] as? String {
			if err == "authorization_pending" { return ["pending": true] }
			if err == "slow_down" { return ["pending": true, "slowDown": true] }
			sessions[sid] = nil
			return ["error": t["error_description"] as? String ?? err]
		}
		sessions[sid] = nil
		guard let msToken = t["access_token"] as? String else { return ["error": "No Microsoft access token"] }
		return try await minecraftLogin(msToken)
	}

	private func minecraftLogin(_ msToken: String) async throws -> [String: Any] {
		let (s1, xbl) = try await postJSON("https://user.auth.xboxlive.com/user/authenticate", [
			"Properties": ["AuthMethod": "RPS", "SiteName": "user.auth.xboxlive.com", "RpsTicket": "d=\(msToken)"],
			"RelyingParty": "http://auth.xboxlive.com", "TokenType": "JWT"
		])
		guard s1 == 200, let xblToken = xbl["Token"] as? String,
		      let claims = xbl["DisplayClaims"] as? [String: Any], let xui = claims["xui"] as? [[String: Any]],
		      let uhs = xui.first?["uhs"] as? String else { return ["error": "Xbox Live auth failed (\(s1))"] }

		let (s2, xsts) = try await postJSON("https://xsts.auth.xboxlive.com/xsts/authorize", [
			"Properties": ["SandboxId": "RETAIL", "UserTokens": [xblToken]],
			"RelyingParty": "rp://api.minecraftservices.com/", "TokenType": "JWT"
		])
		guard s2 == 200, let xstsToken = xsts["Token"] as? String else {
			return ["error": "XSTS failed (\(s2), XErr \(xsts["XErr"] ?? "?"))"]
		}

		let (s3, mc) = try await postJSON("https://api.minecraftservices.com/authentication/login_with_xbox",
		                                  ["identityToken": "XBL3.0 x=\(uhs);\(xstsToken)"])
		if s3 == 403 { return ["error": "Minecraft services refused this Azure app (403). New apps must be approved by Mojang: https://aka.ms/mce-reviewappid"] }
		guard s3 == 200, let mcToken = mc["access_token"] as? String else { return ["error": "Minecraft login failed (\(s3))"] }

		let (_, ent) = try await getJSON("https://api.minecraftservices.com/entitlements/mcstore", token: mcToken)
		let items = ent["items"] as? [[String: Any]] ?? []
		let ownsJava = items.contains { item in
			let name = item["name"] as? String ?? ""
			return name == "game_minecraft" || name == "product_minecraft"
		}

		let (s4, prof) = try await getJSON("https://api.minecraftservices.com/minecraft/profile", token: mcToken)
		guard s4 == 200, let id = prof["id"] as? String, let name = prof["name"] as? String else {
			return ["ownsJava": ownsJava, "name": NSNull(), "uuid": NSNull(), "accessToken": mcToken, "note": "Account has no Java Edition profile"]
		}
		return ["ownsJava": ownsJava, "name": name, "uuid": dashed(id), "accessToken": mcToken]
	}

	// MARK: helpers

	private func dashed(_ id: String) -> String {
		guard id.count == 32 else { return id }
		let c = Array(id)
		return [0..<8, 8..<12, 12..<16, 16..<20, 20..<32].map { String(c[$0]) }.joined(separator: "-")
	}

	private func formEncode(_ s: String) -> String {
		var allowed = CharacterSet.alphanumerics
		allowed.insert(charactersIn: "-._~")
		return s.addingPercentEncoding(withAllowedCharacters: allowed) ?? s
	}

	private func postForm(_ url: String, _ form: [String: String]) async throws -> (Int, [String: Any]) {
		var req = URLRequest(url: URL(string: url)!)
		req.httpMethod = "POST"
		req.setValue("application/x-www-form-urlencoded", forHTTPHeaderField: "Content-Type")
		req.httpBody = Data(form.map { "\(formEncode($0.key))=\(formEncode($0.value))" }.joined(separator: "&").utf8)
		return try await send(req)
	}

	private func postJSON(_ url: String, _ body: [String: Any]) async throws -> (Int, [String: Any]) {
		var req = URLRequest(url: URL(string: url)!)
		req.httpMethod = "POST"
		req.setValue("application/json", forHTTPHeaderField: "Content-Type")
		req.setValue("application/json", forHTTPHeaderField: "Accept")
		req.httpBody = try JSONSerialization.data(withJSONObject: body)
		return try await send(req)
	}

	private func getJSON(_ url: String, token: String) async throws -> (Int, [String: Any]) {
		var req = URLRequest(url: URL(string: url)!)
		req.setValue("Bearer \(token)", forHTTPHeaderField: "Authorization")
		return try await send(req)
	}

	private func send(_ req: URLRequest) async throws -> (Int, [String: Any]) {
		let (data, resp) = try await URLSession.shared.data(for: req)
		let status = (resp as? HTTPURLResponse)?.statusCode ?? 0
		let json = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
		return (status, json)
	}
}
