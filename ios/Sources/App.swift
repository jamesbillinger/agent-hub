import SwiftUI
import UserNotifications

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

/// Notifications: iOS hands out the token and the taps through here.
final class AppDelegate: NSObject, UIApplicationDelegate, UNUserNotificationCenterDelegate {
    let macs = Macs()
    static let setting = "notifications"
    private var when: String { UserDefaults.standard.string(forKey: Self.setting) ?? "off" }

    func application(_ app: UIApplication, didFinishLaunchingWithOptions options: [UIApplication.LaunchOptionsKey: Any]? = nil) -> Bool {
        UNUserNotificationCenter.current().delegate = self
        if when != "off" { app.registerForRemoteNotifications() }
        return true
    }

    /// Returns a problem to show, if any.
    func choose(_ when: String) async -> String? {
        if when == "off" {
            macs.notify("off", token: nil)
            return nil
        }
        guard (try? await UNUserNotificationCenter.current().requestAuthorization(options: [.alert, .sound])) == true else {
            return "Notifications are turned off for Agent Hub in the Settings app."
        }
        UIApplication.shared.registerForRemoteNotifications()
        return nil
    }

    func application(_ app: UIApplication, didRegisterForRemoteNotificationsWithDeviceToken token: Data) {
        macs.notify(when, token: token)
    }

    func application(_ app: UIApplication, didFailToRegisterForRemoteNotificationsWithError error: Error) {
        print("push registration failed: \(error.localizedDescription)")
    }

    func userNotificationCenter(_ center: UNUserNotificationCenter, didReceive response: UNNotificationResponse) async {
        guard let session = response.notification.request.content.userInfo["session"] as? String else { return }
        await MainActor.run { macs.find(session) }
    }

    /// While the app is open its own banner says it.
    func userNotificationCenter(_ center: UNUserNotificationCenter, willPresent notification: UNNotification) async -> UNNotificationPresentationOptions { [] }
}

@main
struct AgentHubApp: App {
    @UIApplicationDelegateAdaptor private var delegate: AppDelegate
    private var macs: Macs { delegate.macs }
    @Environment(\.scenePhase) private var phase

    var body: some Scene {
        WindowGroup {
            Group {
                if let hub = macs.hub { MainView().environment(hub) } else { PairView() }
            }
            .environment(macs)
            .environment(\.chooseNotifications, delegate.choose)
            .tint(Theme.blue)
            .preferredColorScheme(.dark)
        }
        .onChange(of: phase, initial: true) {
            switch phase {
            case .active: macs.connect()
            case .background: macs.disconnect()
            default: break
            }
        }
    }
}

extension EnvironmentValues {
    @Entry var chooseNotifications: @MainActor (String) async -> String? = { _ in nil }
}

struct PairView: View {
    @Environment(Macs.self) private var macs
    @Environment(\.dismiss) private var dismiss
    /// Shown over a Mac that is already there
    var another = false
    @State private var address = ""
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
                            // The iPad's keypad covers the button
                            .onChange(of: code) { if !usePIN, pairing != nil, code.count == 6, !working { next() } }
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
            .navigationTitle(another ? "Add a Mac" : "Agent Hub")
            .toolbar { if another { ToolbarItem(placement: .cancellationAction) { Button("Cancel") { dismiss() } } } }
        }
    }

    private func done(_ account: Account) {
        macs.add(account)
        if another { dismiss() }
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
                    done(try await p.signIn(pin: code))
                } else if let pairing {
                    done(try await p.pair(id: pairing, code: code))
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
    @Environment(Macs.self) private var macs
    @Environment(Hub.self) private var hub
    @SceneStorage("session") private var selected: String?
    @State private var message: String?
    @Environment(\.horizontalSizeClass) private var width

    var body: some View {
        NavigationSplitView {
            SessionsView(selected: $selected)
        } detail: {
            if let selected {
                ChatView(id: selected, message: $message).id(selected)
            } else {
                ContentUnavailableView("No Session Open", systemImage: "bubble.left.and.text.bubble.right")
            }
        }
        .overlay(alignment: .top) { banner }
        .animation(.snappy, value: told?.banner?.session)
        // Before `wanted`, which may name a session on the Mac now shown
        .onChange(of: hub.id) { selected = nil }
        .onChange(of: hub.wanted, initial: true) {
            guard let to = hub.wanted else { return }
            hub.wanted = nil
            message = to.message
            selected = to.session
        }
    }

    /// The Mac with something to announce
    private var told: Hub? { macs.hubs.first { $0.banner != nil } }

    @ViewBuilder private var banner: some View {
        if let from = told, let b = from.banner, let session = b.session {
            Button {
                from.banner = nil
                macs.go(to: session, on: from)
            } label: {
                VStack(alignment: .leading, spacing: 2) {
                    Text((b.name ?? "Session") + (from.id == hub.id ? "" : " · \(from.account?.title ?? "")")).font(.subheadline.bold()).lineLimit(1)
                    Text(b.text ?? "").font(.footnote).foregroundStyle(.secondary).lineLimit(2)
                }
                .frame(maxWidth: .infinity, alignment: .leading).padding(12)
                .background(.regularMaterial, in: .rect(cornerRadius: 14))
            }
            .buttonStyle(.plain).padding(.horizontal, 10).frame(maxWidth: 520)
            .transition(.move(edge: .top).combined(with: .opacity))
            .task(id: session + (b.text ?? "")) {
                try? await Task.sleep(for: .seconds(4))
                if !Task.isCancelled { from.banner = nil }
            }
            .gesture(DragGesture(minimumDistance: 8).onEnded { if $0.translation.height < 0 { from.banner = nil } })
        }
    }
}
