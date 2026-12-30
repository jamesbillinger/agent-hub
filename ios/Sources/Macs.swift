import Foundation
import Observation

/// The Macs this device is paired with. All stay connected while the app is
/// open; one is shown.
@MainActor @Observable
final class Macs {
    private(set) var hubs: [Hub] = []
    private(set) var shown: UUID? { didSet { UserDefaults.standard.set(shown?.uuidString, forKey: "mac") } }
    /// From a tapped notification, which doesn't say which Mac it came from:
    /// waits for the one that has this session
    @ObservationIgnored private var looking: String?
    @ObservationIgnored private var active = false

    var hub: Hub? { hubs.first { $0.id == shown } }

    init(_ accounts: [Account] = Account.load()) {
        for account in accounts { append(account) }
        let last = UserDefaults.standard.string(forKey: "mac").flatMap(UUID.init)
        shown = hubs.first { $0.id == last }?.id ?? hubs.first?.id
    }

    @discardableResult
    private func append(_ account: Account) -> Hub {
        let hub = Hub(account)
        hub.changed = { [weak self, weak hub] in
            guard let self, let hub else { return }
            if hub.account == nil { self.remove(hub) } else { self.save() }
        }
        hub.listed = { [weak self, weak hub] in
            guard let self, let hub, let id = self.looking, hub.sessions[id] != nil else { return }
            self.go(to: id, on: hub)
        }
        hubs.append(hub)
        return hub
    }

    private func save() { Account.save(hubs.compactMap(\.account)) }

    /// Pairing again with a Mac replaces what was there for it.
    func add(_ account: Account) {
        for old in hubs where old.account?.server == account.server {
            old.disconnect()
            hubs.removeAll { $0 === old }
        }
        let hub = append(account)
        save()
        show(hub)
        if active { hub.connect() }
    }

    private func remove(_ hub: Hub) {
        hubs.removeAll { $0 === hub }
        save()
        if shown == hub.id { shown = hubs.first?.id }
    }

    func show(_ hub: Hub) {
        guard shown != hub.id else { return }
        self.hub?.closeAll()
        shown = hub.id
    }

    func go(to session: String, message: String? = nil, on hub: Hub) {
        looking = nil
        show(hub)
        hub.wanted = .init(session: session, message: message)
    }

    func find(_ session: String) {
        looking = session
        if let hub = hubs.first(where: { $0.sessions[session] != nil }) { go(to: session, on: hub) }
    }

    func connect() {
        active = true
        for hub in hubs { hub.connect() }
    }

    func disconnect() {
        active = false
        for hub in hubs { hub.disconnect() }
    }

    func notify(_ when: String, token: Data?) {
        Hub.register(when, token: token)
        for hub in hubs { hub.sendRegistration() }
    }
}
