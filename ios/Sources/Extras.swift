import SwiftUI

/// Start a chat in a folder on the Mac.
struct NewSessionView: View {
    @Environment(Hub.self) private var hub
    @Environment(\.dismiss) private var dismiss
    @State private var places: [String]?
    @State private var directory = ""
    @State private var name = ""
    @State private var problem: String?
    @State private var working = false

    private var shown: [String] {
        let typed = directory.trimmingCharacters(in: .whitespaces)
        return (places ?? []).filter { typed.isEmpty || $0 == typed || $0.localizedCaseInsensitiveContains(typed) }
    }

    var body: some View {
        NavigationStack {
            Form {
                SwiftUI.Section {
                    TextField("Folder", text: $directory).textInputAutocapitalization(.never).autocorrectionDisabled()
                    TextField("Name (optional)", text: $name)
                } footer: {
                    if let problem { Text(problem).foregroundStyle(.red) }
                }
                SwiftUI.Section("Folders in use") {
                    if places == nil { ProgressView() }
                    ForEach(shown, id: \.self) { place in
                        Button { directory = place } label: {
                            HStack {
                                VStack(alignment: .leading, spacing: 1) {
                                    Text(place.split(separator: "/").last.map(String.init) ?? place).foregroundStyle(.primary)
                                    Text(place).font(.caption).foregroundStyle(.secondary).lineLimit(1).truncationMode(.head)
                                }
                                Spacer()
                                if place == directory { Image(systemName: "checkmark") }
                            }
                            .contentShape(.rect)
                        }
                        .buttonStyle(.plain)
                    }
                }
            }
            .navigationTitle("New Session").navigationBarTitleDisplayMode(.inline)
            .toolbar {
                ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } }
                ToolbarItem(placement: .confirmationAction) { Button("Create", action: create).disabled(directory.isEmpty || working) }
            }
            .task {
                do { places = try await hub.ask("places").places } catch { places = []; problem = error.localizedDescription }
            }
        }
    }

    private func create() {
        working = true
        Task {
            defer { working = false }
            do {
                let made = try await hub.ask("new", "", ["directory": directory, "name": name])
                if let id = made.session { hub.wanted = .init(session: id) }
                dismiss()
            } catch { problem = error.localizedDescription }
        }
    }
}

/// What was said that matches, under the sessions that match by name.
struct MessageHits: View {
    @Environment(Hub.self) private var hub
    let search: String
    @State private var hits: [Hit] = []
    @State private var searching = false

    var body: some View {
        SwiftUI.Section {
            ForEach(hits) { hit in
                Button { hub.wanted = .init(session: hit.session, message: hit.uuid) } label: {
                    VStack(alignment: .leading, spacing: 3) {
                        HStack {
                            Text(hit.name).font(.footnote.bold()).lineLimit(1)
                            Spacer()
                            Text(Date(timeIntervalSince1970: hit.at / 1000), format: .dateTime.month().day()).font(.caption2).foregroundStyle(.tertiary)
                        }
                        Text(hit.marked).font(.footnote).foregroundStyle(.secondary).lineLimit(3)
                    }
                    .contentShape(.rect)
                }
                .buttonStyle(.plain).listRowBackground(Theme.raised)
            }
        } header: {
            HStack {
                Text(searching ? "Searching messages…" : hits.isEmpty ? "No messages found" : "Messages").textCase(nil)
            }
        }
        .task(id: search) {
            guard search.count > 2 else { hits = []; return }
            searching = true
            // Until typing pauses
            try? await Task.sleep(for: .milliseconds(300))
            if Task.isCancelled { return }
            let found = try? await hub.ask("search", "", ["text": search]).hits
            if Task.isCancelled { return }
            hits = found ?? []
            searching = false
        }
    }
}

/// The part of a conversation around one message.
struct AroundView: View {
    @Environment(Hub.self) private var hub
    @Environment(\.dismiss) private var dismiss
    let session: String
    let uuid: String
    @State private var entries: [Entry]?
    @State private var target: Int?
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            ScrollViewReader { proxy in
                ScrollView {
                    VStack(alignment: .leading, spacing: 14) {
                        ForEach(entries ?? []) { entry in
                            EntryView(session: session, entry: entry).id(entry.id)
                                .padding(8)
                                .background(entry.id == target ? Theme.yellow.opacity(0.14) : .clear, in: .rect(cornerRadius: 10))
                        }
                    }
                    .padding(8)
                }
                .onChange(of: target) { if let target { proxy.scrollTo(target, anchor: .center) } }
            }
            .background(Theme.background)
            .overlay {
                if let problem { ContentUnavailableView(problem, systemImage: "magnifyingglass") } else if entries == nil { ProgressView() }
            }
            .navigationTitle("Found Message").navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
            .task {
                do {
                    let found = try await hub.ask("around", session, ["uuid": uuid])
                    entries = found.entries
                    await Task.yield()
                    target = found.entry
                } catch { problem = error.localizedDescription }
            }
        }
    }
}
