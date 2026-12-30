import SwiftUI

struct SessionsView: View {
    @Environment(Macs.self) private var macs
    @Environment(Hub.self) private var hub
    @Binding var selected: String?
    @State private var search = ""
    /// Sections folded or unfolded here; the rest are as on the Mac
    @AppStorage("folds") private var folds = "{}"
    @State private var renaming: Session?
    @State private var name = ""
    @State private var problem: String?
    @State private var creating = false
    @State private var adding = false
    @AppStorage(AppDelegate.setting) private var notifications = "off"
    @Environment(\.chooseNotifications) private var choose

    var body: some View {
        List(selection: $selected) {
            if macs.hubs.count > 1 {
                Picker("Mac", selection: Binding(get: { hub.id }, set: { id in macs.hubs.first { $0.id == id }.map(macs.show) })) {
                    ForEach(macs.hubs, id: \.id) { Text($0.account?.title ?? "Mac").tag($0.id) }
                }
                .pickerStyle(.segmented).labelsHidden()
                .listRowBackground(Color.clear).listRowInsets(EdgeInsets()).listRowSeparator(.hidden)
            }
            if let trouble { Label(trouble, systemImage: "wifi.slash").font(.footnote).foregroundStyle(.secondary).listRowBackground(Color.clear) }
            if search.isEmpty {
                ForEach(hub.sections) { section in
                    SwiftUI.Section {
                        if !isFolded(section) {
                            ForEach(section.sessions, id: \.self) { id in
                                // The same session can be in two sections
                                if let s = hub.sessions[id] { row(s).id(section.id + id) }
                            }
                        }
                    } header: { header(section) }
                }
            } else {
                ForEach(found) { row($0) }
                MessageHits(search: search)
            }
        }
        .listStyle(.sidebar)
        .scrollContentBackground(.hidden)
        .background(Theme.background)
        .searchable(text: $search, prompt: "Sessions and messages")
        .navigationTitle(hub.account?.title ?? "Agent Hub")
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            Button("New Session", systemImage: "square.and.pencil") { creating = true }.disabled(hub.link != .connected)
            Menu {
                Picker("Notifications", systemImage: "bell", selection: $notifications) {
                    Text("Off").tag("off")
                    Text("When Away From My Mac").tag("away")
                    Text("Always").tag("always")
                }
                .pickerStyle(.menu)
                Button("Add Another Mac", systemImage: "plus") { adding = true }
                Button("Sign Out of \(hub.account?.title ?? "This Mac")", systemImage: "rectangle.portrait.and.arrow.right", role: .destructive) { selected = nil; Task { await hub.leave() } }
            } label: { Image(systemName: "ellipsis.circle") }
        }
        .overlay {
            if hub.sessions.isEmpty {
                if hub.link == .connected { ContentUnavailableView("No Sessions", systemImage: "tray") }
                else if hub.link == .connecting { ProgressView() }
            } 
        }
        .sheet(isPresented: $creating) { NewSessionView().environment(hub).tint(Theme.blue).preferredColorScheme(.dark) }
        .sheet(isPresented: $adding) { PairView(another: true).environment(macs).tint(Theme.blue).preferredColorScheme(.dark) }
        .onChange(of: notifications) {
            Task {
                guard let why = await choose(notifications) else { return }
                problem = why
                notifications = "off"
            }
        }
        .alert("Rename", isPresented: Binding(get: { renaming != nil }, set: { if !$0 { renaming = nil } })) {
            TextField("Name", text: $name)
            Button("Cancel", role: .cancel) {}
            Button("Rename") { if let s = renaming { act("rename", s, ["name": name]) } }
        }
        .alert("Couldn't do that", isPresented: Binding(get: { problem != nil }, set: { if !$0 { problem = nil } })) {} message: { Text(problem ?? "") }
    }

    private var trouble: String? {
        if case .offline = hub.link { return "Can't reach your Mac. Trying again…" }
        return nil
    }

    private var found: [Session] {
        hub.sessions.values
            .filter { $0.name.localizedCaseInsensitiveContains(search) || ($0.subtitle ?? "").localizedCaseInsensitiveContains(search) }
            .sorted { ($0.running ? 0 : 1, $0.name) < ($1.running ? 0 : 1, $1.name) }
    }

    private var stored: [String: Bool] { (try? JSONDecoder().decode([String: Bool].self, from: Data(folds.utf8))) ?? [:] }

    private func isFolded(_ s: Section) -> Bool { stored[s.id] ?? s.collapsed }

    private func header(_ section: Section) -> some View {
        let folded = isFolded(section)
        return Button {
            var all = stored
            all[section.id] = !folded
            withAnimation { folds = String(decoding: (try? JSONEncoder().encode(all)) ?? Data("{}".utf8), as: UTF8.self) }
        } label: {
            HStack(spacing: 6) {
                Image(systemName: "chevron.right").font(.caption2.bold()).rotationEffect(.degrees(folded ? 0 : 90))
                Text(section.title)
                Spacer()
                if folded, section.sessions.contains(where: { hub.sessions[$0]?.busy == true }) { Dot(color: Theme.blue, pulsing: true) }
                Text("\(section.sessions.count)").foregroundStyle(Color(white: 0.42))
            }
            .font(.subheadline.weight(.semibold)).foregroundStyle(Color(white: 0.62)).contentShape(.rect)
        }
        .buttonStyle(.plain).textCase(nil)
    }

    private func row(_ s: Session) -> some View {
        SessionRow(session: s)
            .tag(s.id)
            .selectionDisabled(!s.chat)
            .listRowBackground(selected == s.id ? Theme.border : Theme.raised)
            .swipeActions(edge: .trailing) {
                if s.later == nil {
                    Button("Later", systemImage: "clock") { act("later", s, ["later": ["at": Int(Date().timeIntervalSince1970 * 1000)]]) }.tint(Theme.yellow)
                } else {
                    Button("Bring Back", systemImage: "arrow.uturn.up") { act("later", s, ["later": NSNull()]) }.tint(Theme.blue)
                }
                if s.running, s.chat { Button("Stop", systemImage: "stop.fill") { act("stop", s) }.tint(.gray) }
            }
            .contextMenu {
                Button("Rename", systemImage: "pencil") { name = s.name; renaming = s }
                if s.running, s.chat { Button("Stop", systemImage: "stop") { act("stop", s) } }
                else if s.chat { Button("Start", systemImage: "play") { act("start", s) } }
            }
    }

    private func act(_ type: String, _ s: Session, _ more: [String: Any] = [:]) {
        Task {
            do { try await hub.ask(type, s.id, more) } catch { problem = error.localizedDescription }
        }
    }
}

struct Dot: View {
    var color: Color
    var pulsing = false

    var body: some View {
        Circle().fill(color).frame(width: 8, height: 8)
            .phaseAnimator(pulsing ? [1.0, 0.3] : [1.0]) { $0.opacity($1) } animation: { _ in .easeInOut(duration: 0.8) }
    }
}

struct SessionRow: View {
    let session: Session

    var body: some View {
        HStack(spacing: 10) {
            Dot(color: session.busy ? Theme.blue : session.running ? Theme.green : Theme.border, pulsing: session.busy)
                .accessibilityLabel(session.busy ? "Working" : session.running ? "Running" : "Stopped")
            VStack(alignment: .leading, spacing: 2) {
                Text(session.name).lineLimit(1)
                if let line = session.later?.note ?? session.subtitle, !line.isEmpty {
                    Text(line).font(.footnote).foregroundStyle(.secondary).lineLimit(1)
                }
            }
            Spacer(minLength: 0)
            if !session.chat { Image(systemName: "terminal").font(.footnote).foregroundStyle(.tertiary) }
            if let due = session.later?.due { Text(due).font(.caption).foregroundStyle(Theme.yellow) }
        }
        .padding(.vertical, 2).opacity(session.chat ? 1 : 0.55)
    }
}
