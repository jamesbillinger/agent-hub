import SwiftUI

/// The Markdown Claude writes, as blocks to lay out one under the other.
enum Block: Equatable {
    case text(String)
    case heading(Int, String)
    case code(String, language: String)
    case item(marker: String, depth: Int, String)
    case quote(String)
    case table([[String]])
    case rule

    static func parse(_ source: String) -> [Block] {
        var blocks: [Block] = []
        var paragraph: [String] = []
        let lines = source.replacingOccurrences(of: "\r\n", with: "\n").components(separatedBy: "\n")
        var i = 0

        func flush() {
            if !paragraph.isEmpty { blocks.append(.text(paragraph.joined(separator: "\n"))) }
            paragraph = []
        }

        while i < lines.count {
            let line = lines[i]
            let trimmed = line.trimmingCharacters(in: .whitespaces)
            i += 1
            if let fence = ["```", "~~~"].first(where: trimmed.hasPrefix) {
                flush()
                let ticks = trimmed.prefix { $0 == fence.first }
                var code: [String] = []
                while i < lines.count, !lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(ticks) {
                    code.append(lines[i])
                    i += 1
                }
                i += 1
                blocks.append(.code(code.joined(separator: "\n"), language: String(trimmed.dropFirst(ticks.count))))
            } else if trimmed.isEmpty {
                flush()
            } else if let m = trimmed.wholeMatch(of: /(#{1,6})\s+(.+?)\s*#*/) {
                flush()
                blocks.append(.heading(m.1.count, String(m.2)))
            } else if trimmed.wholeMatch(of: /(-\s*){3,}|(\*\s*){3,}|(_\s*){3,}/) != nil {
                flush()
                blocks.append(.rule)
            } else if trimmed.hasPrefix("|"), i < lines.count, lines[i].wholeMatch(of: /\s*\|?[\s:|-]*-[\s:|-]*/) != nil {
                flush()
                var rows = [cells(trimmed)]
                i += 1
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces).hasPrefix("|") {
                    rows.append(cells(lines[i].trimmingCharacters(in: .whitespaces)))
                    i += 1
                }
                let width = rows.map(\.count).max() ?? 0
                blocks.append(.table(rows.map { $0 + Array(repeating: "", count: width - $0.count) }))
            } else if let m = line.wholeMatch(of: /(\s*)([-*+]|\d{1,3}[.)])\s+(.*)/) {
                flush()
                let marker = m.2.first!.isNumber ? String(m.2) : "•"
                blocks.append(.item(marker: marker, depth: min(m.1.count / 2, 4), String(m.3)))
            } else if trimmed.hasPrefix(">") {
                flush()
                var quote = [String(trimmed.dropFirst()).trimmingCharacters(in: .whitespaces)]
                while i < lines.count, lines[i].trimmingCharacters(in: .whitespaces).hasPrefix(">") {
                    quote.append(lines[i].trimmingCharacters(in: .whitespaces).dropFirst().trimmingCharacters(in: .whitespaces))
                    i += 1
                }
                blocks.append(.quote(quote.joined(separator: "\n")))
            } else if line.hasPrefix(" "), paragraph.isEmpty, case .item(let marker, let depth, let text)? = blocks.last,
                      !lines[max(0, i - 2)].trimmingCharacters(in: .whitespaces).isEmpty {
                // A list item running over several lines
                blocks[blocks.count - 1] = .item(marker: marker, depth: depth, text + "\n" + trimmed)
            } else {
                paragraph.append(trimmed)
            }
        }
        flush()
        return blocks
    }

    private static func cells(_ row: String) -> [String] {
        var row = row.replacingOccurrences(of: "\\|", with: "\u{1}")
        if row.hasPrefix("|") { row.removeFirst() }
        if row.hasSuffix("|") { row.removeLast() }
        return row.components(separatedBy: "|").map {
            $0.trimmingCharacters(in: .whitespaces).replacingOccurrences(of: "\u{1}", with: "|")
        }
    }

    static func inline(_ text: String) -> AttributedString {
        let options = AttributedString.MarkdownParsingOptions(interpretedSyntax: .inlineOnlyPreservingWhitespace)
        guard var out = try? AttributedString(markdown: text, options: options) else { return AttributedString(text) }
        for run in out.runs where run.inlinePresentationIntent?.contains(.code) == true {
            out[run.range].backgroundColor = Theme.code
        }
        // Only web links open; a path to a file on the Mac goes nowhere here
        for run in out.runs {
            if let url = run.link, !["https", "http", "mailto"].contains(url.scheme?.lowercased() ?? "") { out[run.range].link = nil }
        }
        return out
    }
}

struct MarkdownView: View {
    let blocks: [Block]

    init(_ source: String) { blocks = MarkdownCache.blocks(source) }

    var body: some View {
        VStack(alignment: .leading, spacing: 9) {
            ForEach(Array(blocks.enumerated()), id: \.offset) { _, block in
                view(block)
            }
        }
        .frame(maxWidth: .infinity, alignment: .leading)
    }

    @ViewBuilder private func view(_ block: Block) -> some View {
        switch block {
        case .text(let text):
            Text(Block.inline(text)).fixedSize(horizontal: false, vertical: true)
        case .heading(let level, let text):
            Text(Block.inline(text)).font(level == 1 ? .title3 : level == 2 ? .headline : .subheadline).bold().padding(.top, 4)
        case .code(let code, _):
            CodeView(code: code)
        case .item(let marker, let depth, let text):
            HStack(alignment: .firstTextBaseline, spacing: 7) {
                Text(marker).foregroundStyle(.secondary)
                Text(Block.inline(text)).fixedSize(horizontal: false, vertical: true)
            }
            .padding(.leading, CGFloat(depth) * 16)
        case .quote(let text):
            Text(Block.inline(text)).foregroundStyle(.secondary).padding(.leading, 11)
                .overlay(alignment: .leading) { Capsule().fill(Theme.border).frame(width: 3) }
        case .table(let rows):
            ScrollView(.horizontal, showsIndicators: false) {
                Grid(alignment: .topLeading, horizontalSpacing: 14, verticalSpacing: 7) {
                    ForEach(Array(rows.enumerated()), id: \.offset) { n, row in
                        GridRow {
                            ForEach(Array(row.enumerated()), id: \.offset) { _, cell in
                                Text(Block.inline(cell)).fontWeight(n == 0 ? .semibold : .regular)
                                    .frame(maxWidth: 240, alignment: .leading)
                            }
                        }
                        if n == 0 { Divider() }
                    }
                }
                .font(.footnote).padding(10)
            }
            .background(Theme.raised, in: .rect(cornerRadius: 8))
        case .rule:
            Divider()
        }
    }
}

struct CodeView: View {
    let code: String
    @State private var copied = false

    var body: some View {
        ScrollView(.horizontal, showsIndicators: false) {
            Text(code).font(.system(.footnote, design: .monospaced)).fixedSize().padding(10)
        }
        .frame(maxWidth: .infinity, alignment: .leading)
        .background(Theme.code, in: .rect(cornerRadius: 8))
        .overlay(alignment: .topTrailing) {
            Button {
                UIPasteboard.general.string = code
                copied = true
                Task { try? await Task.sleep(for: .seconds(1.5)); copied = false }
            } label: {
                Image(systemName: copied ? "checkmark" : "doc.on.doc").font(.caption).padding(8).background(Theme.code, in: .rect(cornerRadius: 8))
            }
            .foregroundStyle(.secondary).accessibilityLabel("Copy code")
        }
    }
}

/// Parsed once per text: a list redraws far more often than its text changes.
@MainActor enum MarkdownCache {
    private final class Box { let blocks: [Block]; init(_ b: [Block]) { blocks = b } }
    private static let cache: NSCache<NSString, Box> = { let c = NSCache<NSString, Box>(); c.countLimit = 1500; return c }()

    static func blocks(_ source: String) -> [Block] {
        if let hit = cache.object(forKey: source as NSString) { return hit.blocks }
        let blocks = Block.parse(source)
        cache.setObject(Box(blocks), forKey: source as NSString)
        return blocks
    }
}
