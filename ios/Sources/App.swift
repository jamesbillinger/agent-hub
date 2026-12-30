import SwiftUI

/// The desktop's colors (src/styles.css).
enum Theme {
    static let background = Color(white: 0.10)
    static let raised = Color(white: 0.148)
    static let code = Color(white: 0.17)
    static let border = Color(white: 0.24)
    static let bubble = Color(red: 0x0e / 255, green: 0x63 / 255, blue: 0x9c / 255)
    static let green = Color(red: 0x4e / 255, green: 0xc9 / 255, blue: 0xb0 / 255)
    static let blue = Color(red: 0x4e / 255, green: 0x9e / 255, blue: 0xc9 / 255)
    static let yellow = Color(red: 0xc9 / 255, green: 0xa0 / 255, blue: 0x4e / 255)
}

@main
struct AgentHubApp: App {
    @State private var hub = Hub()
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            Group {
                if hub.account == nil { PairView() } else { MainView() }
            }
            .environment(hub)
            .tint(Theme.blue)
            .preferredColorScheme(.dark)
        }
        .onChange(of: phase, initial: true) {
            switch phase {
            case .active: hub.connect()
            case .background: hub.disconnect()
            default: break
            }
        }
    }
}

struct PairView: View {
    @Environment(Hub.self) private var hub
    @AppStorage("server") private var address = ""
    @State private var pairing: String?
    @State private var code = ""
    @State private var usePIN = false
    @State private var problem: String?
    @State private var working = false

    var body: some View {
        NavigationStack {
            Form {
                SwiftUI.Section {
                    TextField("Address of your Mac", text: $address)
                        .textInputAutocapitalization(.never).autocorrectionDisabled().keyboardType(.URL)
                        .disabled(pairing != nil)
                } footer: {
                    Text("The same address you use for Agent Hub in a browser.")
                }
                if pairing != nil || usePIN {
                    SwiftUI.Section {
                        TextField(usePIN ? "PIN" : "Code", text: $code).keyboardType(.numberPad).textContentType(.oneTimeCode)
                            .font(.title2.monospacedDigit())
                    } footer: {
                        Text(usePIN ? "The PIN from Settings in Agent Hub on your Mac." : "Agent Hub on your Mac is showing a six-digit code.")
                    }
                }
                if let problem { Text(problem).foregroundStyle(.red) }
                SwiftUI.Section {
                    Button(action: next) {
                        HStack {
                            Text(pairing != nil || usePIN ? "Connect" : "Show a Code on My Mac")
                            if working { Spacer(); ProgressView() }
                        }
                    }
                    .disabled(working || address.isEmpty || ((pairing != nil || usePIN) && code.isEmpty))
                    if pairing == nil {
                        Button(usePIN ? "Use a Code Instead" : "Use a PIN Instead") { usePIN.toggle(); code = ""; problem = nil }
                    } else {
                        Button("Start Over") { pairing = nil; code = ""; problem = nil }
                    }
                }
            }
            .navigationTitle("Agent Hub")
        }
    }

    private func next() {
        guard let server = Account.server(from: address) else { problem = "That isn't an address."; return }
        working = true
        problem = nil
        Task {
            defer { working = false }
            do {
                let p = Pairing(server: server)
                let code = code.trimmingCharacters(in: .whitespaces)
                if usePIN {
                    hub.signIn(try await p.signIn(pin: code))
                } else if let pairing {
                    hub.signIn(try await p.pair(id: pairing, code: code))
                } else {
                    pairing = try await p.requestCode()
                }
            } catch {
                problem = error.localizedDescription
            }
        }
    }
}

struct MainView: View {
    @Environment(Hub.self) private var hub
    @SceneStorage("session") private var selected: String?
    @Environment(\.horizontalSizeClass) private var width

    var body: some View {
        NavigationSplitView {
            SessionsView(selected: $selected)
        } detail: {
            if let selected {
                ChatView(id: selected).id(selected)
            } else {
                ContentUnavailableView("No Session Open", systemImage: "bubble.left.and.text.bubble.right")
            }
        }
        .overlay(alignment: .top) { banner }
        .animation(.snappy, value: hub.banner?.session)
    }

    @ViewBuilder private var banner: some View {
        if let b = hub.banner, let session = b.session {
            Button {
                hub.banner = nil
                selected = session
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text(b.name ?? "Session").font(.subheadline.bold()).lineLimit(1)
                    Text(b.text ?? "").font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                .background(.regularMaterial, in: .rect(cornerRadius: 14))
            }
            .buttonStyle(.plain).padding(.horizontal, 10).frame(maxWidth: 520)
            .transition(.move(edge: .top).combined(with: .opacity))
            .task(id: session + (b.text ?? "")) {
                try? await Task.sleep(for: .seconds(4))
                if !Task.isCancelled { hub.banner = nil }
            }
            .gesture(DragGesture(minimumDistance: 8).onEnded { if $0.translation.height < 0 { hub.banner = nil } })
        }
    }
}
