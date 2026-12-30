import Foundation
import Observation

/// The connection to one Mac and everything it has told us.
@MainActor @Observable
final class Hub {
    enum Link: Equatable { case connecting, connected, offline(String) }

    struct Failure: LocalizedError {
        let errorDescription: String?
        static let offline = Failure(errorDescription: "Not connected")
    }

    /// A message typed here that the Mac hasn't confirmed. Sent again after a
    /// dropped connection; its uuid keeps it from arriving twice.
    struct Outgoing: Identifiable, Codable {
        let uuid: String
        let session: String
        let text: String
        let photos: [Photo]
        var error: String?
        var id: String { uuid }
    }

    let id: UUID
    private(set) var account: Account?
    /// Signed out, or the Mac said its name
    @ObservationIgnored var changed: () -> Void = {}
    /// The session list arrived
    @ObservationIgnored var listed: () -> Void = {}
    private(set) var link = Link.connecting
    private(set) var sections: [Section] = []
    private(set) var sessions: [String: Session] = [:]
    private(set) var transcripts: [String: Transcript] = [:]
    private(set) var queues: [String: [Queued]] = [:]
    private(set) var outbox: [Outgoing] = [] { didSet { saveOutbox() } }
    /// A turn ended in a session that isn't open
    var banner: Incoming?
    /// A session to go to, from a notification, a search result or a new one
    var wanted: Destination?

    struct Destination: Equatable {
        let session: String
        /// The message to show there
        var message: String?
    }

    @ObservationIgnored private var socket: URLSessionWebSocketTask?
    @ObservationIgnored private var running: Task<Void, Never>?
    @ObservationIgnored private var replies: [Int: CheckedContinuation<Incoming, Error>] = [:]
    @ObservationIgnored private var nextRef = 1
    /// Sessions on screen, newest last. SwiftUI can show a screen again before
    /// it reports the first one gone, so the same session can be here twice.
    @ObservationIgnored private var viewing: [String] = []
    var onScreen: String? { viewing.last }
    @ObservationIgnored private var sending = false

    // MARK: Connecting

    init(_ account: Account? = nil) {
        self.account = account
        id = account?.id ?? UUID()
        outbox = loadOutbox()
    }

    /// The person's choice: also has the Mac stop sending notifications here.
    func leave() async {
        _ = try? await ask("push", "", ["when": "off"])
        signOut()
    }

    private func signOut() {
        disconnect()
        account = nil
        sections = []
        sessions = [:]
        transcripts = [:]
        queues = [:]
        outbox = []
        viewing = []
        try? FileManager.default.removeItem(at: outboxFile)
        changed()
    }

    func connect() {
        guard let account, running == nil else { return }
        running = Task { [weak self] in
            var wait = 0.5
            while !Task.isCancelled {
                let started = Date()
                guard let problem = await self?.run(account) else { return }
                if Task.isCancelled { return }
                self?.lost(problem)
                if Date().timeIntervalSince(started) > 20 { wait = 0.5 }
                try? await Task.sleep(for: .seconds(wait))
                wait = min(wait * 2, 15)
            }
        }
    }

    /// Also on going to the background: iOS would cut it off anyway.
    func disconnect() {
        running?.cancel()
        running = nil
        socket?.cancel(with: .goingAway, reason: nil)
        socket = nil
        link = .connecting
        failReplies()
    }

    /// Returns what ended the connection, or nil if this device was signed out.
    private func run(_ account: Account) async -> String? {
        if case .offline = link {} else { link = .connecting }
        var request = URLRequest(url: account.socket, timeoutInterval: 10)
        request.setValue("AgentHub-iOS", forHTTPHeaderField: "User-Agent")
        let socket = URLSession.shared.webSocketTask(with: request)
        socket.maximumMessageSize = 64 << 20
        self.socket = socket
        socket.resume()
        // The Mac pings, but only our own ping notices a network that went away
        let pinging = Task {
            while !Task.isCancelled {
                try? await Task.sleep(for: .seconds(15))
                if Task.isCancelled { return }
                let answered = await withTaskGroup(of: Bool.self) { group in
                    group.addTask { await withCheckedContinuation { c in socket.sendPing { c.resume(returning: $0 == nil) } } }
                    group.addTask { try? await Task.sleep(for: .seconds(8)); return false }
                    let first = await group.next() ?? false
                    if !first { socket.cancel(with: .abnormalClosure, reason: nil) }
                    group.cancelAll()
                    return first
                }
                if !answered { return }
            }
        }
        defer { pinging.cancel() }
        do {
            try await socket.send(.string(encode(["type": "auth", "token": account.token])))
            while true {
                let data: Data
                switch try await socket.receive() {
                case .string(let text): data = Data(text.utf8)
                case .data(let d): data = d
                @unknown default: continue
                }
                // Off the main thread: a page of a conversation takes a while to read
                guard let message = await Task.detached(operation: { try? Incoming.decoder.decode(Incoming.self, from: data) }).value
                else { continue }
                if Task.isCancelled { return "" }
                if message.type == "signed_out" {
                    running = nil
                    signOut()
                    return nil
                }
                receive(message)
            }
        } catch {
            return (error as? URLError)?.code == .cancelled ? "" : error.localizedDescription
        }
    }

    private func lost(_ problem: String) {
        link = .offline(problem)
        socket = nil
        failReplies()
    }

    private func failReplies() {
        let waiting = replies
        replies = [:]
        for c in waiting.values { c.resume(throwing: Failure.offline) }
    }

    // MARK: Receiving

    private func receive(_ m: Incoming) {
        switch m.type {
        case "hello":
            link = .connected
            if let name = m.host, account?.name != name {
                account?.name = name
                changed()
            }
            if let onScreen { request(onScreen) }
            flushOutbox()
            sendRegistration()
        case "sessions":
            sections = m.sections ?? []
            sessions = Dictionary((m.sessions ?? []).map { ($0.id, $0) }, uniquingKeysWith: { a, _ in a })
            listed()
        case "status":
            guard let id = m.session else { return }
            sessions[id]?.running = m.running ?? false
            sessions[id]?.busy = m.busy ?? false
        case "transcript":
            guard let id = m.session else { return }
            transcripts[id, default: Transcript()].open(m.entries ?? [], more: m.more ?? false)
            sessions[id]?.running = m.running ?? false
            sessions[id]?.busy = m.busy ?? false
        case "entries":
            if let id = m.session { transcripts[id]?.apply(m.entries ?? []) }
        case "queue":
            if let id = m.session { queues[id] = m.messages }
        case "turn_ended":
            if m.session != onScreen { banner = m }
        case "reply":
            guard let ref = m.ref, let c = replies.removeValue(forKey: ref) else { return }
            if case .message(let text) = m.error { c.resume(throwing: Failure(errorDescription: text)) } else { c.resume(returning: m) }
        default: break
        }
    }

    // MARK: Asking

    private func encode(_ body: [String: Any]) -> String {
        String(decoding: (try? JSONSerialization.data(withJSONObject: body)) ?? Data(), as: UTF8.self)
    }

    /// Send without waiting for an answer.
    private func post(_ body: [String: Any]) {
        guard let socket, link == .connected else { return }
        let text = encode(body)
        Task { try? await socket.send(.string(text)) }
    }

    @discardableResult
    func ask(_ type: String, _ session: String = "", _ more: [String: Any] = [:]) async throws -> Incoming {
        guard let socket, link == .connected else { throw Failure.offline }
        let ref = nextRef
        nextRef += 1
        let text = encode(more.merging(["type": type, "session": session, "ref": ref]) { $1 })
        return try await withCheckedThrowingContinuation { c in
            replies[ref] = c
            Task {
                do { try await socket.send(.string(text)) } catch {
                    replies.removeValue(forKey: ref)?.resume(throwing: error)
                }
            }
        }
    }

    // MARK: Sessions

    func open(_ session: String) {
        let before = onScreen
        viewing.append(session)
        guard before != session else { return }
        if let before { post(["type": "close", "session": before]) }
        if banner?.session == session { banner = nil }
        if transcripts[session] == nil { transcripts[session] = Transcript() }
        request(session)
    }

    func close(_ session: String) {
        guard let i = viewing.firstIndex(of: session) else { return }
        let before = onScreen
        viewing.remove(at: i)
        guard before == session, onScreen != session else { return }
        post(["type": "close", "session": session])
        if let onScreen { request(onScreen) }
    }

    /// Another Mac is shown now.
    func closeAll() {
        if let onScreen { post(["type": "close", "session": onScreen]) }
        viewing = []
    }

    /// Without a connection this waits for the next "hello".
    private func request(_ session: String) {
        guard link == .connected else { return }
        Task {
            do { try await ask("open", session) } catch {
                if link == .connected { transcripts[session]?.fail(error.localizedDescription) }
            }
        }
    }

    func loadEarlier(_ session: String) async {
        guard let t = transcripts[session], t.more, let first = t.entries.first else { return }
        guard let page = try? await ask("earlier", session, ["before": first.id]) else { return }
        // Reopened while waiting: the page no longer joins on
        guard transcripts[session]?.entries.first?.id == first.id else { return }
        transcripts[session]?.prepend(page.entries ?? [], more: page.more ?? false)
    }

    // MARK: Notifications

    /// Told to every Mac on every connection: the token can change at any time.
    /// "Off" too, since it may have been chosen without a connection.
    private static var registration: [String: Any]? =
        UserDefaults.standard.string(forKey: AppDelegate.setting) ?? "off" == "off" ? ["type": "push", "when": "off"] : nil

    static func register(_ when: String, token: Data?) {
        if when == "off" {
            registration = ["type": "push", "when": "off"]
        } else if let token {
            let team = (Bundle.main.object(forInfoDictionaryKey: "AppIdentifierPrefix") as? String ?? "").trimmingCharacters(in: ["."])
            registration = [
                "type": "push", "when": when, "token": token.map { String(format: "%02x", $0) }.joined(),
                "topic": Bundle.main.bundleIdentifier ?? "", "team": team, "sandbox": usesTestService,
            ]
        }
    }

    /// Which of Apple's services the token is for depends on how the app was
    /// signed, not on how it was built. The App Store takes the profile out.
    static let usesTestService: Bool = {
        #if targetEnvironment(simulator)
        return true
        #else
        guard let file = Bundle.main.url(forResource: "embedded", withExtension: "mobileprovision"),
              let data = try? Data(contentsOf: file) else { return false }
        return isDevelopment(profile: data)
        #endif
    }()

    static func isDevelopment(profile: Data) -> Bool {
        // A property list inside a signature
        guard let start = profile.range(of: Data("<plist".utf8)), let end = profile.range(of: Data("</plist>".utf8)),
              let list = try? PropertyListSerialization.propertyList(from: profile[start.lowerBound..<end.upperBound], format: nil) as? [String: Any]
        else { return false }
        return (list["Entitlements"] as? [String: Any])?["aps-environment"] as? String == "development"
    }

    func sendRegistration() {
        if let registration = Hub.registration { post(registration) }
    }

    // MARK: Sending

    func send(_ text: String, photos: [Photo], to session: String) {
        outbox.append(Outgoing(uuid: UUID().uuidString.lowercased(), session: session, text: text, photos: photos))
        flushOutbox()
    }

    func retry(_ message: Outgoing) {
        guard let i = outbox.firstIndex(where: { $0.uuid == message.uuid }) else { return }
        outbox[i].error = nil
        flushOutbox()
    }

    func discard(_ message: Outgoing) {
        outbox.removeAll { $0.uuid == message.uuid }
    }

    /// One at a time, so they arrive in the order they were typed.
    private func flushOutbox() {
        guard !sending else { return }
        sending = true
        Task {
            defer { sending = false }
            while let next = outbox.first(where: { $0.error == nil }) {
                let photos = next.photos.map { ["media_type": $0.mediaType, "data": $0.data.base64EncodedString()] }
                do {
                    try await ask("send", next.session, ["uuid": next.uuid, "text": next.text, "images": photos])
                    outbox.removeAll { $0.uuid == next.uuid }
                } catch {
                    // Not connected: it goes out on reconnecting
                    guard link == .connected, error as? Failure != nil, error.localizedDescription != Failure.offline.localizedDescription else { return }
                    if let i = outbox.firstIndex(where: { $0.uuid == next.uuid }) { outbox[i].error = error.localizedDescription }
                }
            }
        }
    }

    private var outboxFile: URL { URL.applicationSupportDirectory.appending(path: "outbox-\(id.uuidString).json") }

    private func loadOutbox() -> [Outgoing] {
        guard let data = try? Data(contentsOf: outboxFile) else { return [] }
        return (try? JSONDecoder().decode([Outgoing].self, from: data)) ?? []
    }

    private func saveOutbox() {
        try? FileManager.default.createDirectory(at: .applicationSupportDirectory, withIntermediateDirectories: true)
        try? JSONEncoder().encode(outbox).write(to: outboxFile, options: [.atomic, .completeFileProtectionUntilFirstUserAuthentication])
    }
}
