import PhotosUI
import SwiftUI

struct ChatView: View {
    @Environment(Hub.self) private var hub
    let id: String
    /// A message to show from a search
    @Binding var message: String?
    @State private var jump = 0
    @State private var atEnd = true
    @State private var nearTop = false
    @State private var loadingEarlier = false

    private var transcript: Transcript { hub.transcripts[id] ?? Transcript() }
    private var session: Session? { hub.sessions[id] }
    private var outgoing: [Hub.Outgoing] { hub.outbox.filter { $0.session == id } }

    var body: some View {
        Group {
            // The scroll view starts at the end of what it has when it appears,
            // so it waits for the first page
            if transcript.loading { ProgressView().frame(maxWidth: .infinity, maxHeight: .infinity) } else { messages }
        }
        .safeAreaInset(edge: .bottom, spacing: 0) { Composer(id: id) }
        .background(Theme.background)
        .navigationBarTitleDisplayMode(.inline)
        .toolbar {
            ToolbarItem(placement: .principal) {
                VStack(spacing: 0) {
                    Text(session?.name ?? "").font(.subheadline.bold()).lineLimit(1)
                    Text(subtitle).font(.caption2).foregroundStyle(.secondary).lineLimit(1)
                }
            }
        }
        .onAppear { hub.open(id) }
        .onDisappear { hub.close(id) }
        .sheet(isPresented: Binding(get: { message != nil && !transcript.loading }, set: { if !$0 { message = nil } })) {
            if let message { AroundView(session: id, uuid: message).environment(hub).tint(Theme.blue).preferredColorScheme(.dark) }
        }
    }

    private var messages: some View {
        // Not lazy: with every height known, nothing shifts while scrolling.
        // Pages keep the number of entries down.
        ChatScroll(top: transcript.entries.first?.id, jump: jump, atEnd: $atEnd, nearTop: $nearTop, content: VStack(alignment: .leading, spacing: 14) {
            if transcript.more { ProgressView().frame(maxWidth: .infinity).padding(8) }
            ForEach(transcript.entries) { entry in
                EntryView(session: id, entry: entry).equatable()
            }
            if session?.busy == true, transcript.entries.last?.activity?.open != true { Working() }
            ForEach(hub.queues[id] ?? []) { QueuedView(session: id, message: $0) }
            ForEach(outgoing) { OutgoingView(message: $0) }
        }
        .padding(.horizontal, 14).padding(.vertical, 10)
        .environment(hub).tint(Theme.blue))
        .ignoresSafeArea(.container, edges: .top)
        .onChange(of: nearTop) { if nearTop { loadEarlier() } }
        // Sending goes to the end, wherever one was reading
        .onChange(of: outgoing.count) { old, new in if new > old { jump += 1 } }
        .overlay(alignment: .bottomTrailing) {
            if !atEnd {
                Button { jump += 1 } label: {
                    Image(systemName: "chevron.down").font(.body.bold()).padding(11).background(.regularMaterial, in: .circle)
                }
                .padding(12).accessibilityLabel("Newest")
            }
        }
        .overlay {
            if transcript.entries.isEmpty, outgoing.isEmpty { ContentUnavailableView(transcript.problem ?? "Nothing Here Yet", systemImage: "bubble.left") }
        }
    }

    private var subtitle: String {
        if hub.link != .connected { return "Reconnecting…" }
        guard let s = session else { return "" }
        let state = s.busy ? "Working" : s.running ? "Ready" : "Stopped"
        return s.contextTokens.map { "\(state) · \($0 / 1000)k context" } ?? state
    }

    private func loadEarlier() {
        guard transcript.more, !loadingEarlier else { return }
        loadingEarlier = true
        Task {
            // Still near the top after a page of short entries: get another
            while nearTop, transcript.more, hub.link == .connected {
                let first = transcript.entries.first?.id
                await hub.loadEarlier(id)
                // Until the page has been laid out
                try? await Task.sleep(for: .milliseconds(120))
                if transcript.entries.first?.id == first { break }
            }
            loadingEarlier = false
        }
    }
}

struct Working: View {
    var body: some View {
        HStack(spacing: 8) { Dot(color: Theme.blue, pulsing: true); Text("Working…") }
            .font(.footnote).foregroundStyle(.secondary)
    }
}

struct EntryView: View, Equatable {
    let session: String
    let entry: Entry

    nonisolated static func == (a: EntryView, b: EntryView) -> Bool { a.session == b.session && a.entry == b.entry }

    var body: some View {
        switch entry.kind {
        case .user:
            Bubble(text: entry.text, date: entry.date) { pictures }
        case .assistant:
            VStack(alignment: .leading, spacing: 8) {
                MarkdownView(entry.text).textSelection(.enabled)
                pictures
            }
            .contextMenu { Button("Copy", systemImage: "doc.on.doc") { UIPasteboard.general.string = entry.text } }
        case .activity:
            if let a = entry.activity { ActivityView(session: session, id: entry.id, activity: a) }
        case .notice:
            MarkdownView(entry.text).font(.footnote).foregroundStyle(.secondary)
        case .error:
            Label { Text(entry.text).textSelection(.enabled) } icon: { Image(systemName: "exclamationmark.triangle") }
                .font(.footnote).foregroundStyle(.red)
        case .summary:
            DisclosureGroup("Compaction summary") {
                Text(entry.text).font(.footnote).foregroundStyle(.secondary).textSelection(.enabled).padding(.top, 6)
            }
            .font(.footnote).tint(.secondary)
        }
    }

    @ViewBuilder private var pictures: some View {
        ForEach(0..<entry.images, id: \.self) { RemoteImage(session: session, entry: entry.id, index: $0) }
    }
}

struct Bubble<Extra: View>: View {
    let text: String
    var date: Date?
    var faded = false
    @ViewBuilder var extra: Extra

    var body: some View {
        VStack(alignment: .trailing, spacing: 3) {
            VStack(alignment: .leading, spacing: 8) {
                extra
                if !text.isEmpty { Text(text).textSelection(.enabled) }
            }
            .padding(.horizontal, 13).padding(.vertical, 9)
            .background(Theme.bubble.opacity(faded ? 0.5 : 1), in: .rect(cornerRadii: .init(topLeading: 16, bottomLeading: 16, bottomTrailing: 4, topTrailing: 16)))
            if let date { Text(date, format: stamp(date)).font(.caption2).foregroundStyle(.tertiary) }
        }
        .frame(maxWidth: .infinity, alignment: .trailing).padding(.leading, 44)
    }

    private func stamp(_ date: Date) -> Date.FormatStyle {
        Calendar.current.isDateInToday(date) ? .dateTime.hour().minute() : .dateTime.month().day().hour().minute()
    }
}

struct ActivityView: View {
    @Environment(Hub.self) private var hub
    let session: String
    let id: Int
    let activity: Activity
    @State private var shown = false

    var body: some View {
        Button { shown = true } label: {
            HStack(spacing: 8) {
                if activity.open { Dot(color: Theme.blue, pulsing: true) } else { Image(systemName: "chevron.right").font(.caption2) }
                VStack(alignment: .leading, spacing: 1) {
                    Text(activity.summary)
                    if activity.open { Text(activity.latest).foregroundStyle(.tertiary).lineLimit(1) }
                }
            }
            .font(.footnote).foregroundStyle(activity.errors > 0 ? Theme.yellow : .secondary)
            .frame(maxWidth: .infinity, alignment: .leading).padding(.horizontal, 11).padding(.vertical, 8)
            .background(Theme.raised, in: .rect(cornerRadius: 9))
        }
        .buttonStyle(.plain)
        .sheet(isPresented: $shown) { StepsView(session: session, id: id, activity: activity).environment(hub) }
    }
}

struct StepsView: View {
    @Environment(Hub.self) private var hub
    @Environment(\.dismiss) private var dismiss
    let session: String
    let id: Int
    let activity: Activity
    @State private var steps: [Step]?
    @State private var problem: String?

    var body: some View {
        NavigationStack {
            List {
                if let problem { Text(problem).foregroundStyle(.secondary) }
                ForEach(Array((steps ?? []).enumerated()), id: \.offset) { _, step in
                    DisclosureGroup {
                        ForEach([step.input, step.output].compactMap { $0 }.filter { !$0.isEmpty }, id: \.self) { CodeView(code: $0) }
                    } label: {
                        Text(step.title).font(.subheadline).lineLimit(2)
                            .foregroundStyle(step.error == true ? Theme.yellow : .primary)
                            .padding(.leading, step.subagent == true ? 14 : 0)
                    }
                }
            }
            .overlay { if steps == nil, problem == nil { ProgressView() } }
            .navigationTitle(activity.summary).navigationBarTitleDisplayMode(.inline)
            .toolbar { Button("Done") { dismiss() } }
            // Again whenever a step is added
            .task(id: "\(activity.calls)-\(activity.errors)-\(activity.open)") {
                do { steps = try await hub.ask("steps", session, ["entry": id]).steps } catch { problem = steps == nil ? error.localizedDescription : nil }
            }
        }
        .presentationDetents([.medium, .large])
    }
}

struct RemoteImage: View {
    @Environment(Hub.self) private var hub
    let session: String
    let entry: Int
    let index: Int
    @State private var image: UIImage?

    private static let cache = NSCache<NSString, UIImage>()

    var body: some View {
        Group {
            if let image { Image(uiImage: image).resizable().scaledToFit() } else { Theme.border.overlay { Image(systemName: "photo") } }
        }
        // The same space before and after it loads
        .frame(width: 220, height: 165).clipShape(.rect(cornerRadius: 10))
        .task {
            let key = "\(session)/\(entry)/\(index)" as NSString
            if let hit = Self.cache.object(forKey: key) { image = hit; return }
            guard let data = try? await hub.ask("image", session, ["entry": entry, "index": index]).data,
                  let loaded = await UIImage(data: data)?.byPreparingThumbnail(ofSize: .init(width: 900, height: 900)) else { return }
            Self.cache.setObject(loaded, forKey: key)
            image = loaded
        }
    }
}

struct QueuedView: View {
    @Environment(Hub.self) private var hub
    let session: String
    let message: Queued

    var body: some View {
        VStack(alignment: .trailing, spacing: 3) {
            Bubble(text: message.text ?? "", faded: true) {
                if message.images > 0 { Label("\(message.images)", systemImage: "photo") }
            }
            HStack(spacing: 10) {
                Text("Queued: Claude reads it after this step")
                Button("Remove") { Task { try? await hub.ask("unqueue", session, ["uuid": message.uuid]) } }
            }
            .font(.caption2).foregroundStyle(.secondary)
        }
    }
}

struct OutgoingView: View {
    @Environment(Hub.self) private var hub
    let message: Hub.Outgoing

    var body: some View {
        VStack(alignment: .trailing, spacing: 3) {
            Bubble(text: message.text, faded: true) {
                if !message.photos.isEmpty { Label("\(message.photos.count)", systemImage: "photo") }
            }
            HStack(spacing: 10) {
                if let error = message.error {
                    Text(error).foregroundStyle(.red)
                    Button("Try Again") { hub.retry(message) }
                    Button("Discard") { hub.discard(message) }
                } else {
                    Text(hub.link == .connected ? "Sending…" : "Sent once your Mac is reachable")
                }
            }
            .font(.caption2).foregroundStyle(.secondary)
        }
    }
}

struct Composer: View {
    @Environment(Hub.self) private var hub
    let id: String
    @AppStorage private var draft: String
    @State private var picked: [PhotosPickerItem] = []
    @State private var photos: [Photo] = []
    @FocusState private var focused: Bool

    init(id: String) {
        self.id = id
        _draft = AppStorage(wrappedValue: "", "draft." + id)
    }

    private var empty: Bool { draft.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty && photos.isEmpty }

    var body: some View {
        VStack(alignment: .leading, spacing: 8) {
            if !photos.isEmpty {
                HStack {
                    ForEach(photos, id: \.self) { photo in
                        if let image = UIImage(data: photo.data) {
                            Image(uiImage: image).resizable().scaledToFill().frame(width: 56, height: 56).clipShape(.rect(cornerRadius: 8))
                                .overlay(alignment: .topTrailing) {
                                    Button { photos.removeAll { $0 == photo } } label: { Image(systemName: "xmark.circle.fill").symbolRenderingMode(.palette).foregroundStyle(.white, .black) }
                                        .offset(x: 5, y: -5).accessibilityLabel("Remove photo")
                                }
                        }
                    }
                }
            }
            HStack(alignment: .bottom, spacing: 10) {
                PhotosPicker(selection: $picked, maxSelectionCount: 4, matching: .images) { Image(systemName: "photo").font(.title3) }
                    .padding(.bottom, 7).accessibilityLabel("Add photos")
                TextField("Message", text: $draft, axis: .vertical).lineLimit(1...7).focused($focused)
                    .padding(.horizontal, 12).padding(.vertical, 8).background(Theme.code, in: .rect(cornerRadius: 18))
                if hub.sessions[id]?.busy == true, empty {
                    Button { Task { try? await hub.ask("interrupt", id) } } label: { Image(systemName: "stop.circle.fill").font(.title) }
                        .foregroundStyle(Theme.yellow).accessibilityLabel("Interrupt")
                } else {
                    Button(action: send) { Image(systemName: "arrow.up.circle.fill").font(.title) }.disabled(empty).accessibilityLabel("Send")
                }
            }
        }
        .padding(.horizontal, 12).padding(.vertical, 8).background(.bar)
        .onChange(of: picked) {
            let items = picked
            guard !items.isEmpty else { return }
            picked = []
            Task {
                for item in items {
                    if let data = try? await item.loadTransferable(type: Data.self), let photo = Self.shrink(data) { photos.append(photo) }
                }
            }
        }
    }

    private func send() {
        hub.send(draft.trimmingCharacters(in: .whitespacesAndNewlines), photos: photos, to: id)
        draft = ""
        photos = []
    }

    /// Claude scales anything larger down anyway.
    private static func shrink(_ data: Data) -> Photo? {
        guard let image = UIImage(data: data) else { return nil }
        let scale = min(1, 1568 / max(image.size.width, image.size.height))
        let size = CGSize(width: image.size.width * scale, height: image.size.height * scale)
        let format = UIGraphicsImageRendererFormat()
        format.scale = 1
        let jpeg = UIGraphicsImageRenderer(size: size, format: format).jpegData(withCompressionQuality: 0.85) { _ in image.draw(in: .init(origin: .zero, size: size)) }
        return Photo(mediaType: "image/jpeg", data: jpeg)
    }
}
