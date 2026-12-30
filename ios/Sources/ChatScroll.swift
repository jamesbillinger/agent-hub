import SwiftUI

/// The scroll view of a conversation. SwiftUI's own loses its place when a page
/// arrives above while it is still moving; this one moves the offset in the same
/// layout pass in which the height changes, so nothing on screen shifts.
struct ChatScroll<Content: View>: UIViewControllerRepresentable {
    /// Id of the first entry: when it changes, the growth is above
    let top: Int?
    /// Goes to the end whenever this changes
    let jump: Int
    @Binding var atEnd: Bool
    @Binding var nearTop: Bool
    let content: Content

    func makeUIViewController(context: Context) -> ChatScrollController<Content> { ChatScrollController(content: content) }

    func updateUIViewController(_ c: ChatScrollController<Content>, context: Context) {
        c.report = { end, near in
            // Layout can be in the middle of an update
            DispatchQueue.main.async {
                if atEnd != end { atEnd = end }
                if nearTop != near { nearTop = near }
            }
        }
        c.update(content, top: top, jump: jump)
    }
}

final class ChatScrollController<Content: View>: UIViewController, UIScrollViewDelegate {
    var report: ((_ atEnd: Bool, _ nearTop: Bool) -> Void)?
    private let scroll = LayoutScrollView()
    private let host: UIHostingController<Content>
    private var top: Int?
    private var jump: Int?
    private var grewAbove = false
    /// Stay at the end as things are added there
    private var following = true
    private var height: CGFloat = 0
    private var last: (Bool, Bool)?

    init(content: Content) {
        host = UIHostingController(rootView: content)
        super.init(nibName: nil, bundle: nil)
    }

    required init?(coder: NSCoder) { fatalError() }

    override func viewDidLoad() {
        super.viewDidLoad()
        scroll.delegate = self
        scroll.alwaysBounceVertical = true
        scroll.keyboardDismissMode = .interactive
        scroll.onLayout = { [weak self] in self?.settle() }
        scroll.frame = view.bounds
        scroll.autoresizingMask = [.flexibleWidth, .flexibleHeight]
        view.addSubview(scroll)

        // The scroll view's own insets keep clear of the title bar
        host.safeAreaRegions = []
        host.sizingOptions = .intrinsicContentSize
        host.view.backgroundColor = .clear
        host.view.translatesAutoresizingMaskIntoConstraints = false
        addChild(host)
        scroll.addSubview(host.view)
        NSLayoutConstraint.activate([
            host.view.topAnchor.constraint(equalTo: scroll.contentLayoutGuide.topAnchor),
            host.view.bottomAnchor.constraint(equalTo: scroll.contentLayoutGuide.bottomAnchor),
            host.view.leadingAnchor.constraint(equalTo: scroll.contentLayoutGuide.leadingAnchor),
            host.view.trailingAnchor.constraint(equalTo: scroll.contentLayoutGuide.trailingAnchor),
            host.view.widthAnchor.constraint(equalTo: scroll.frameLayoutGuide.widthAnchor),
        ])
        host.didMove(toParent: self)
    }

    func update(_ content: Content, top: Int?, jump: Int) {
        if let before = self.top, let top, top < before { grewAbove = true }
        self.top = top
        host.rootView = content
        if let before = self.jump, before != jump {
            following = true
            scroll.setContentOffset(CGPoint(x: 0, y: end), animated: true)
        }
        self.jump = jump
    }

    /// What a finger scrolling away does
    func leaveEnd() { following = false }

    private var end: CGFloat {
        let insets = scroll.adjustedContentInset
        return max(-insets.top, scroll.contentSize.height + insets.bottom - scroll.bounds.height)
    }

    private func settle() {
        let now = scroll.contentSize.height
        let grown = now - height
        if grown != 0, height > 0, grewAbove, !following {
            scroll.contentOffset.y += grown
        } else if following, !scroll.isTracking, !scroll.isDecelerating, abs(scroll.contentOffset.y - end) > 0.5 {
            scroll.contentOffset.y = end
        }
        if grown != 0 { grewAbove = false }
        height = now
        tell()
    }

    private func tell() {
        guard height > 0 else { return }
        let state = (end - scroll.contentOffset.y < 60, scroll.contentOffset.y + scroll.adjustedContentInset.top < 900)
        if last == nil || last! != state {
            last = state
            report?(state.0, state.1)
        }
    }

    func scrollViewDidScroll(_ s: UIScrollView) {
        // Only a finger decides to leave the end or return to it
        if s.isTracking || s.isDecelerating { following = end - s.contentOffset.y < 60 }
        tell()
    }
}

private final class LayoutScrollView: UIScrollView {
    var onLayout: (() -> Void)?

    override func layoutSubviews() {
        super.layoutSubviews()
        onLayout?()
    }
}
