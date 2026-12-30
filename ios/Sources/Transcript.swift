import Foundation

/// One open conversation: the entries so far, oldest first.
struct Transcript {
    private(set) var entries: [Entry] = []
    var more = false
    /// Nothing has arrived yet
    private(set) var loading = true
    /// Why it couldn't be opened
    private(set) var problem: String?

    mutating func fail(_ why: String) {
        problem = why
        loading = false
    }

    /// The newest page, sent when the session is opened. After a dropped
    /// connection, earlier pages already here are kept if the two join up.
    mutating func open(_ page: [Entry], more: Bool) {
        let joins = page.first.map { first in entries.contains { $0.id == first.id } } ?? false
        if joins, let first = page.first {
            entries.removeAll { $0.id >= first.id }
            entries += page
        } else {
            entries = page
            self.more = more
        }
        loading = false
        problem = nil
    }

    /// Entries that are new, or replace one with the same id.
    mutating func apply(_ changed: [Entry]) {
        for entry in changed {
            let i = position(of: entry.id)
            if i < entries.count, entries[i].id == entry.id {
                entries[i] = entry
            } else if i == 0, more {
                // Older than anything here: it comes with its page
            } else {
                entries.insert(entry, at: i)
            }
        }
    }

    mutating func prepend(_ page: [Entry], more: Bool) {
        let first = entries.first?.id ?? .max
        entries.insert(contentsOf: page.filter { $0.id < first }, at: 0)
        self.more = more
    }

    private func position(of id: Int) -> Int {
        // Nearly always the last one
        var i = entries.count
        while i > 0, entries[i - 1].id >= id { i -= 1 }
        return i
    }
}
