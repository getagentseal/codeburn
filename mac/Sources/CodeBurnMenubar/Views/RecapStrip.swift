import SwiftUI

/// How far the one offer of the recap got.
enum RecapOffer: String {
    case new, shown, done

    static let key = "codeburn.recapOffer"
}

/// The offer: a film of the year, with two of its posters looking out from
/// behind the lower edge. They show an invented person.
struct RecapStrip: View {
    /// Nil is a recap of the last 30 days.
    let year: Int?
    @AppStorage(RecapOffer.key) private var offer = RecapOffer.new
    @State private var isOpening = false
    @State private var hasFailed = false

    var body: some View {
        OfferStrip(
            title: year.map { L("Your %@ is ready", String($0)) } ?? L("Your recap is ready"),
            note: hasFailed ? L("It didn't open. Try again.") : year == nil ? L("A short film of your last 30 days") : L("A short film of your year"),
            isFault: hasFailed,
            button: isOpening ? L("Opening…") : L("Replay recap"), icon: "play.fill", isBusy: isOpening,
            act: play,
            close: {
                if !isOpening { Self.count("closed") }
                offer = .done
            }
        ) {
            ZStack(alignment: .topTrailing) {
                card("city").rotationEffect(.degrees(-7)).offset(x: -96, y: 38)
                card("posters").rotationEffect(.degrees(5)).offset(x: -38, y: 28)
            }
        }
        .lineLimit(1)
        .frame(height: 112)
        .onAppear {
            guard offer == .new else { return }
            offer = .shown
            Self.count("shown")
        }
    }

    static func poster(_ name: String) -> NSImage? {
        Bundle.module.url(forResource: "recap-\(name)", withExtension: "jpg").flatMap(NSImage.init(contentsOf:))
    }

    private func card(_ name: String) -> some View {
        Image(nsImage: Self.poster(name) ?? NSImage())
            .resizable()
            .interpolation(.high)
            .frame(width: 74, height: 92.5)
            .clipShape(RoundedRectangle(cornerRadius: 7))
            .overlay(RoundedRectangle(cornerRadius: 7).strokeBorder(PopoverColor.edge, lineWidth: 0.5))
            .shadow(color: .black.opacity(0.18), radius: 4, y: 3)
            .accessibilityHidden(true)
    }

    private func play() {
        Self.count("clicked")
        hasFailed = false
        isOpening = true
        Task {
            let didOpen = await RecapLauncher.open { Self.count("built") }
            isOpening = false
            hasFailed = !didOpen
            if didOpen { offer = .done }
        }
    }

    private static func count(_ step: String) {
        Telemetry.shared.track("recap", .object(["step": .string(step)]))
    }
}
