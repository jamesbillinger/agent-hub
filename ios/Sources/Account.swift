import Foundation
import Security
import UIKit

/// A Mac this device is paired with. Kept in the keychain.
struct Account: Codable, Equatable {
    var id = UUID()
    var server: URL
    var token: String
    /// What the Mac calls itself, once it has said so
    var name: String?

    var title: String { name ?? server.host() ?? "Mac" }

    private static func query(_ item: String) -> [String: Any] {
        [
            kSecClass as String: kSecClassGenericPassword,
            kSecAttrService as String: "agent-hub",
            kSecAttrAccount as String: item,
        ]
    }

    private static func read(_ item: String) -> Data? {
        var q = query(item)
        q[kSecReturnData as String] = true
        var out: CFTypeRef?
        return SecItemCopyMatching(q as CFDictionary, &out) == errSecSuccess ? out as? Data : nil
    }

    static func load() -> [Account] {
        if let data = read("macs") { return (try? JSONDecoder().decode([Account].self, from: data)) ?? [] }
        return read("account").flatMap(single).map { [$0] } ?? []
    }

    /// From before there could be several
    static func single(_ data: Data) -> Account? {
        struct Old: Decodable { let server: URL, token: String }
        return (try? JSONDecoder().decode(Old.self, from: data)).map { Account(server: $0.server, token: $0.token) }
    }

    static func save(_ accounts: [Account]) {
        SecItemDelete(query("account") as CFDictionary)
        SecItemDelete(query("macs") as CFDictionary)
        guard !accounts.isEmpty, let data = try? JSONEncoder().encode(accounts) else { return }
        var q = query("macs")
        q[kSecValueData as String] = data
        q[kSecAttrAccessible as String] = kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly
        SecItemAdd(q as CFDictionary, nil)
    }

    var socket: URL {
        var c = URLComponents(url: server, resolvingAgainstBaseURL: false)!
        c.scheme = c.scheme == "http" ? "ws" : "wss"
        c.path = "/api/ws/client"
        return c.url!
    }

    /// What someone types for an address: `mac.example.com`, `10.0.0.5:3847`.
    static func server(from typed: String) -> URL? {
        var text = typed.trimmingCharacters(in: .whitespacesAndNewlines)
        if text.isEmpty { return nil }
        if !text.contains("://") {
            let host = text.prefix { $0 != ":" && $0 != "/" }
            let local = host == "localhost" || host.hasSuffix(".local") || !host.contains(".")
                || host.allSatisfy { $0.isNumber || $0 == "." }
            text = (local ? "http://" : "https://") + text
        }
        guard var c = URLComponents(string: text), c.scheme == "http" || c.scheme == "https", c.host?.isEmpty == false else { return nil }
        c.path = ""
        c.query = nil
        c.fragment = nil
        return c.url
    }
}

struct Pairing {
    let server: URL

    struct Failure: LocalizedError {
        let errorDescription: String?
    }

    @MainActor private static var deviceName: String { UIDevice.current.name }

    /// Has the Mac show a code; returns the id to send back with it.
    func requestCode() async throws -> String {
        let reply = try await post("request-pairing", ["device_name": Self.deviceName])
        guard let id = reply["pairing_id"] as? String else { throw Failure(errorDescription: "That isn't Agent Hub.") }
        return id
    }

    func pair(id: String, code: String) async throws -> Account {
        try account(try await post("pair", ["pairing_id": id, "code": code, "device_name": Self.deviceName]))
    }

    func signIn(pin: String) async throws -> Account {
        try account(try await post("pin-login", ["pin": pin, "device_name": Self.deviceName]))
    }

    private func account(_ reply: [String: Any]) throws -> Account {
        guard let token = reply["token"] as? String else { throw Failure(errorDescription: "No token in the reply.") }
        return Account(server: server, token: token)
    }

    private func post(_ path: String, _ body: [String: String]) async throws -> [String: Any] {
        var request = URLRequest(url: server.appending(path: "api/auth/\(path)"), timeoutInterval: 12)
        request.httpMethod = "POST"
        request.setValue("application/json", forHTTPHeaderField: "Content-Type")
        request.httpBody = try JSONEncoder().encode(body)
        let (data, response) = try await URLSession.shared.data(for: request)
        let reply = (try? JSONSerialization.jsonObject(with: data)) as? [String: Any] ?? [:]
        guard (response as? HTTPURLResponse)?.statusCode == 200 else {
            throw Failure(errorDescription: reply["message"] as? String ?? "The Mac refused that.")
        }
        return reply
    }
}
