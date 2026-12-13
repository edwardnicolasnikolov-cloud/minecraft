import Foundation
import Security

/// Signed-in account (Minecraft token + Microsoft refresh token) kept in the iOS Keychain,
/// readable only while the device is unlocked and never synced off the device.
enum AccountStore {
	private static let service = "mcwasm.account"

	static func load() -> [String: Any]? {
		let query: [String: Any] = [
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: service,
			kSecAttrAccount as String: "default",
			kSecReturnData as String: true,
			kSecMatchLimit as String: kSecMatchLimitOne
		]
		var out: CFTypeRef?
		guard SecItemCopyMatching(query as CFDictionary, &out) == errSecSuccess, let data = out as? Data else { return nil }
		return (try? JSONSerialization.jsonObject(with: data)) as? [String: Any]
	}

	static func save(_ account: [String: Any]) {
		guard let data = try? JSONSerialization.data(withJSONObject: account) else { return }
		clear()
		let item: [String: Any] = [
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: service,
			kSecAttrAccount as String: "default",
			kSecAttrAccessible as String: kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
			kSecValueData as String: data
		]
		SecItemAdd(item as CFDictionary, nil)
	}

	static func clear() {
		let query: [String: Any] = [
			kSecClass as String: kSecClassGenericPassword,
			kSecAttrService as String: service,
			kSecAttrAccount as String: "default"
		]
		SecItemDelete(query as CFDictionary)
	}

	/// What the web launcher sees (no refresh token).
	static func publicAccount() -> [String: Any] {
		guard let a = load() else { return ["signedIn": false] }
		return [
			"signedIn": true,
			"name": a["name"] ?? NSNull(),
			"uuid": a["uuid"] ?? NSNull(),
			"ownsJava": a["ownsJava"] as? Bool ?? false,
			"accessToken": a["accessToken"] ?? NSNull(),
			"expiresAt": a["expiresAt"] ?? 0
		]
	}

	static var ownsJava: Bool { (load()?["ownsJava"] as? Bool) ?? false }
}
