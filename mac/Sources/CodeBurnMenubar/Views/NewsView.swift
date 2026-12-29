import SwiftUI

/// The message for everyone, until somebody follows or closes it: a strip with
/// its picture, or a line without one.
struct NewsView: View {
    let news: News
    let picture: NSImage?
    @AppStorage(News.closedKey) private var closed = ""
    @AppStorage("codeburn.newsShown") private var shown = ""

    var body: some View {
        Group {
            if let picture { strip(picture) } else { line }
        }
        .onAppear {
            guard !news.isIn(shown) else { return }
            shown += " \(news.id)"
            count("shown")
        }
    }

    private var line: some View {
        NoticeLine(text: [news.title, news.text].compactMap { $0.map(said) }.joined(separator: " ")) {
            Button(said(news.button), action: open)
                .font(.system(size: 12, weight: .medium))
                .buttonStyle(TextButtonStyle())
                .fixedSize()
            Button { finish("closed") } label: {
                Image(systemName: "xmark").font(.system(size: 9, weight: .semibold))
            }
            .buttonStyle(SquareButtonStyle(size: 22))
            .help(L("Close"))
            .accessibilityLabel(L("Close"))
        }
        .padding(.horizontal, 12)
        .padding(.bottom, 8)
    }

    private func strip(_ picture: NSImage) -> some View {
        OfferStrip(title: said(news.title), note: news.text.map(said), button: said(news.button), act: open, close: { finish("closed") }) {
            Image(nsImage: picture)
                .resizable()
                .interpolation(.high)
                .scaledToFill()
                .frame(width: 148, height: 83.25)
                .clipShape(RoundedRectangle(cornerRadius: 7))
                .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(PopoverColor.edge, lineWidth: 0.5))
                .padding(.top, 34)
                .padding(.trailing, 16)
                .accessibilityHidden(true)
        }
        // The picture, with the room above and below it.
        .frame(minHeight: 34 + 83.25 + 16)
        .fixedSize(horizontal: false, vertical: true)
    }

    private func said(_ words: [String: String]) -> String {
        News.said(words, in: L10n.active.bundleURL.deletingPathExtension().lastPathComponent)
    }

    private func open() {
        NSWorkspace.shared.open(news.url)
        finish("clicked")
    }

    private func finish(_ step: String) {
        closed += " \(news.id)"
        count(step)
    }

    private func count(_ step: String) {
        Telemetry.shared.track("news", .object(["id": .string(news.id), "step": .string(step)]))
    }
}
