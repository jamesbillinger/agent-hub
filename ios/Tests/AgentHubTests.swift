import SwiftUI
import XCTest
@testable import AgentHub

final class AgentHubTests: XCTestCase {
    private func entries(_ json: String) throws -> [Entry] {
        try Incoming.decoder.decode(Incoming.self, from: Data(#"{"type":"entries","entries":\#(json)}"#.utf8)).entries!
    }

    private func entry(_ id: Int, _ text: String = "") throws -> Entry {
        try entries(#"[{"id":\#(id),"kind":"assistant","text":"\#(text)"}]"#)[0]
    }

    func testTranscriptReplacesAppendsAndPages() throws {
        var t = Transcript()
        t.open(try [entry(10, "a"), entry(12, "b")], more: true)
        t.apply(try [entry(12, "b2"), entry(15, "c")])
        XCTAssertEqual(t.entries.map(\.text), ["a", "b2", "c"])
        // Older than the page we have: left for its own page
        t.apply(try [entry(3, "old")])
        XCTAssertEqual(t.entries.count, 3)
        t.prepend(try [entry(3, "old"), entry(10, "dup")], more: false)
        XCTAssertEqual(t.entries.map(\.id), [3, 10, 12, 15])
        XCTAssertFalse(t.more)
    }

    func testReopeningKeepsEarlierPagesOnlyIfTheyJoin() throws {
        var t = Transcript()
        t.open(try [entry(1), entry(2), entry(3)], more: false)
        t.open(try [entry(3, "new"), entry(4)], more: true)
        XCTAssertEqual(t.entries.map(\.id), [1, 2, 3, 4])
        XCTAssertFalse(t.more)
        t.open(try [entry(90), entry(91)], more: true)
        XCTAssertEqual(t.entries.map(\.id), [90, 91])
        XCTAssertTrue(t.more)
    }

    @MainActor func testAScreenShownTwiceStaysOpen() {
        let hub = Hub()
        hub.open("a")
        hub.open("a")
        hub.close("a")
        XCTAssertEqual(hub.onScreen, "a")
        hub.open("b")
        hub.close("a")
        XCTAssertEqual(hub.onScreen, "b")
        hub.close("b")
        XCTAssertNil(hub.onScreen)
    }

    @MainActor func testSeveralMacs() throws {
        let one = Account(server: URL(string: "https://one.example.com")!, token: "1")
        let macs = Macs([one, Account(server: URL(string: "https://two.example.com")!, token: "2")])
        defer { for hub in macs.hubs { hub.disconnect() }; Account.save([]); UserDefaults.standard.removeObject(forKey: "mac") }
        let (first, second) = (macs.hubs[0], macs.hubs[1])
        macs.show(first)
        first.open("a")
        macs.go(to: "b", on: second)
        XCTAssertNil(first.onScreen)
        XCTAssertTrue(macs.hub === second && second.wanted?.session == "b")
        // Paired again: same Mac, new token
        macs.add(Account(server: one.server, token: "3"))
        XCTAssertEqual(macs.hubs.map { $0.account?.token }, ["2", "3"])
        XCTAssertEqual(macs.hub?.account?.token, "3")
        XCTAssertEqual(Account.load().map(\.token), ["2", "3"])
    }

    @MainActor func testSigningDecidesThePushService() {
        func profile(_ kind: String) -> Data {
            Data([0x30, 0x82, 0xff]) + Data("<plist version=\"1.0\"><dict><key>Entitlements</key><dict><key>aps-environment</key><string>\(kind)</string></dict></dict></plist>".utf8) + Data([0xa0, 0xff])
        }
        XCTAssertTrue(Hub.isDevelopment(profile: profile("development")))
        XCTAssertFalse(Hub.isDevelopment(profile: profile("production")))
        XCTAssertFalse(Hub.isDevelopment(profile: Data()))
    }

    func testTheSingleMacFromBeforeIsKept() throws {
        let old = Data(#"{"server":"https:\/\/one.example.com","token":"t"}"#.utf8)
        XCTAssertEqual(Account.single(old)?.token, "t")
    }

    func testUnknownKindsAndFieldsStillDecode() throws {
        let e = try entries(#"[{"id":1,"kind":"hologram","text":"hi","sparkle":3},{"id":3,"kind":"activity","activity":{"open":true,"calls":2,"errors":1,"files":1,"subagents":0,"tools":{"Bash":2},"latest":"Bash: ls"}}]"#)
        XCTAssertEqual(e[0].kind, .notice)
        XCTAssertEqual(e[1].activity?.summary, "2 steps · 1 file edited · 1 error")
        let end = try Incoming.decoder.decode(Incoming.self, from: Data(#"{"type":"turn_ended","error":false,"session":"s"}"#.utf8))
        guard case .flag(false)? = end.error else { return XCTFail() }
    }

    func testMarkdownBlocks() {
        let blocks = Block.parse("""
        # Title
        One
        two

        - first
          still first
          - nested
        2. second

        | A | B |
        |---|:-:|
        | x \\| y |

        ```swift
        let a = 1

        # not a heading
        ```
        > said
        > more
        ---
        end
        """)
        XCTAssertEqual(blocks, [
            .heading(1, "Title"), .text("One\ntwo"),
            .item(marker: "•", depth: 0, "first\nstill first"), .item(marker: "•", depth: 1, "nested"), .item(marker: "2.", depth: 0, "second"),
            .table([["A", "B"], ["x | y", ""]]),
            .code("let a = 1\n\n# not a heading", language: "swift"),
            .quote("said\nmore"), .rule, .text("end"),
        ])
        XCTAssertEqual(Block.parse("```\nunclosed"), [.code("unclosed", language: "")])
    }

    func testLinksToFilesOnTheMacAreNotLinks() {
        XCTAssertNil(Block.inline("[a](/Users/x/a.md)").runs.compactMap(\.link).first)
        XCTAssertNotNil(Block.inline("[a](https://example.com)").runs.compactMap(\.link).first)
    }

    func testAddresses() {
        let url = { Account.server(from: $0)?.absoluteString }
        XCTAssertEqual(url("hub.example.com"), "https://hub.example.com")
        XCTAssertEqual(url(" 10.0.0.5:3847 "), "http://10.0.0.5:3847")
        XCTAssertEqual(url("studio.local:3847"), "http://studio.local:3847")
        XCTAssertEqual(url("https://hub.example.com/path?x=1"), "https://hub.example.com")
        XCTAssertNil(url("ftp://x"))
        XCTAssertNil(url("  "))
        XCTAssertEqual(Account(server: URL(string: "https://h.example.com")!, token: "t").socket.absoluteString, "wss://h.example.com/api/ws/client")
    }

    @MainActor func testScrollKeepsItsPlace() throws {
        func rows(_ ids: ClosedRange<Int>) -> some View {
            VStack(spacing: 0) { ForEach(Array(ids), id: \.self) { Color.red.frame(height: CGFloat(50 + $0 % 7)) } }
        }
        func height(_ ids: ClosedRange<Int>) -> CGFloat { ids.reduce(0) { $0 + CGFloat(50 + $1 % 7) } }

        let c = ChatScrollController(content: rows(100...150))
        // SwiftUI only renders in a window that belongs to a scene
        let scene = try XCTUnwrap(UIApplication.shared.connectedScenes.first as? UIWindowScene)
        let window = UIWindow(windowScene: scene)
        window.frame = CGRect(x: 0, y: 0, width: 300, height: 600)
        window.rootViewController = c
        window.isHidden = false
        let scroll = try XCTUnwrap(c.view.subviews.first as? UIScrollView)
        let settle = { (ids: ClosedRange<Int>) in
            let deadline = Date(timeIntervalSinceNow: 3)
            while abs(scroll.contentSize.height - height(ids)) > 1, Date() < deadline { RunLoop.main.run(until: Date(timeIntervalSinceNow: 0.02)) }
            XCTAssertEqual(scroll.contentSize.height, height(ids), accuracy: 1)
        }
        c.update(rows(100...150), top: 100, jump: 0)
        window.layoutIfNeeded()
        settle(100...150)
        let end = { scroll.contentSize.height + scroll.adjustedContentInset.bottom - 600 }
        XCTAssertEqual(scroll.contentOffset.y, end(), accuracy: 1, "opens at the end")

        c.update(rows(100...160), top: 100, jump: 0)
        settle(100...160)
        XCTAssertEqual(scroll.contentOffset.y, end(), accuracy: 1, "follows what is added")

        c.leaveEnd()
        scroll.contentOffset.y = 400
        c.update(rows(100...170), top: 100, jump: 0)
        settle(100...170)
        XCTAssertEqual(scroll.contentOffset.y, 400, accuracy: 1, "reading: growth below doesn't move it")

        c.update(rows(60...170), top: 60, jump: 0)
        settle(60...170)
        XCTAssertEqual(scroll.contentOffset.y, 400 + height(60...99), accuracy: 1, "reading: a page above doesn't either")
    }
}
