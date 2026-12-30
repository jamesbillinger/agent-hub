import SwiftUI

/// What the app on the Mac sends; see src-tauri/src/client_api.rs.

struct Session: Codable, Identifiable, Hashable {
    let id: String
    var name: String
    var subtitle: String?
    var folder: String?
    /// False for terminal sessions, which can only be listed here
    var chat: Bool
    var running: Bool
    var busy: Bool
    var later: Later?
    var contextTokens: Int?

    struct Later: Codable, Hashable {
        var due: String?
        var note: String?

        init(from decoder: Decoder) throws {
            let c = try decoder.container(keyedBy: CodingKeys.self)
            due = try? c.decodeIfPresent(String.self, forKey: .due)
            note = try? c.decodeIfPresent(String.self, forKey: .note)
        }
    }
}

struct Section: Codable, Identifiable {
    let id: String
    let title: String
    let collapsed: Bool
    let sessions: [String]
}

struct Entry: Codable, Identifiable, Equatable {
    enum Kind: String, Codable { case user, assistant, activity, notice, error, summary }

    let id: Int
    let kind: Kind
    var at: Double?
    var text: String
    var uuid: String?
    var images: Int
    var activity: Activity?

    var date: Date? { at.map { Date(timeIntervalSince1970: $0 / 1000) } }

    init(from decoder: Decoder) throws {
        let c = try decoder.container(keyedBy: CodingKeys.self)
        id = try c.decode(Int.self, forKey: .id)
        // A kind added on the Mac later still shows its text
        kind = (try? c.decode(Kind.self, forKey: .kind)) ?? .notice
        at = try c.decodeIfPresent(Double.self, forKey: .at)
        text = try c.decodeIfPresent(String.self, forKey: .text) ?? ""
        uuid = try c.decodeIfPresent(String.self, forKey: .uuid)
        images = try c.decodeIfPresent(Int.self, forKey: .images) ?? 0
        activity = try c.decodeIfPresent(Activity.self, forKey: .activity)
    }
}

struct Activity: Codable, Equatable {
    var open: Bool
    var calls: Int
    var errors: Int
    var files: Int
    var subagents: Int
    var latest: String
    var until: Double?

    var summary: String {
        var parts: [String] = []
        if calls > 0 { parts.append(count(calls, "step")) }
        if subagents > 0 { parts.append(count(subagents, "subagent")) }
        if files > 0 { parts.append(count(files, "file") + " edited") }
        if errors > 0 { parts.append(count(errors, "error")) }
        return parts.joined(separator: " · ")
    }

    private func count(_ n: Int, _ word: String) -> String { "\(n) \(word)\(n == 1 ? "" : "s")" }
}

struct Step: Codable {
    let title: String
    var input: String?
    var output: String?
    var error: Bool?
    var subagent: Bool?
}

struct Queued: Codable, Identifiable {
    let uuid: String
    var text: String?
    var images: Int
    var id: String { uuid }
}

struct Hit: Codable, Identifiable {
    let session: String
    let name: String
    let uuid: String
    let user: Bool
    let at: Double
    /// With <mark> around what matched
    let text: String
    var id: String { session + uuid }

    var marked: AttributedString {
        var out = AttributedString()
        for (i, part) in text.components(separatedBy: "<mark>").enumerated() {
            let halves = part.components(separatedBy: "</mark>")
            if i > 0, halves.count > 1 {
                var match = AttributedString(halves[0])
                match.foregroundColor = Theme.yellow
                match.inlinePresentationIntent = .stronglyEmphasized
                out += match + AttributedString(halves[1...].joined())
            } else {
                out += AttributedString(halves.joined())
            }
        }
        return out
    }
}

struct Photo: Codable, Hashable {
    let mediaType: String
    let data: Data
}

/// Every message from the Mac, with only the fields its type uses.
struct Incoming: Decodable {
    let type: String
    var ref: Int?
    var error: ErrorField?
    var session: String?
    var host: String?
    var version: String?
    var api: Int?
    var sections: [Section]?
    var sessions: [Session]?
    var entries: [Entry]?
    var more: Bool?
    var running: Bool?
    var busy: Bool?
    var messages: [Queued]?
    var steps: [Step]?
    var data: Data?
    var name: String?
    var text: String?
    var entry: Int?
    var places: [String]?
    var hits: [Hit]?
    var configured: Bool?

    /// A message in replies, a flag when a turn ends
    enum ErrorField: Decodable {
        case message(String), flag(Bool)

        init(from decoder: Decoder) throws {
            let c = try decoder.singleValueContainer()
            if let flag = try? c.decode(Bool.self) { self = .flag(flag) } else { self = .message(try c.decode(String.self)) }
        }
    }

    static let decoder: JSONDecoder = {
        let d = JSONDecoder()
        d.keyDecodingStrategy = .convertFromSnakeCase
        return d
    }()
}
