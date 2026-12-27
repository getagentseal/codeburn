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
        VStack(alignment: .leading, spacing: 0) {
            Text(year.map { L("Your %@ is ready", String($0)) } ?? L("Your recap is ready"))
                .font(.system(size: 15, weight: .semibold))
                .accessibilityAddTraits(.isHeader)
            Text(hasFailed ? L("It didn't open. Try again.") : year == nil ? L("A short film of your last 30 days") : L("A short film of your year"))
                .font(.system(size: 12))
                .foregroundStyle(hasFailed ? PopoverColor.bad : PopoverColor.sub)
            Spacer(minLength: 8)
            Button(action: play) {
                HStack(spacing: 6) {
                    Image(systemName: "play.fill").font(.system(size: 9))
                    Text(isOpening ? L("Opening…") : L("Replay recap"))
                }
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(PopoverColor.tile)
                .padding(.horizontal, 11)
                .frame(height: 28)
                .background(RoundedRectangle(cornerRadius: 7).fill(PopoverColor.ink))
            }
            .buttonStyle(.plain)
            .disabled(isOpening)
        }
        .foregroundStyle(PopoverColor.ink)
        .lineLimit(1)
        .minimumScaleFactor(0.8)
        .frame(maxWidth: 160, maxHeight: .infinity, alignment: .topLeading)
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .frame(height: 112)
        .overlay(alignment: .topTrailing) {
            card("city").rotationEffect(.degrees(-7)).offset(x: -96, y: 38)
            card("posters").rotationEffect(.degrees(5)).offset(x: -38, y: 28)
        }
        .overlay(alignment: .topTrailing) {
            Button {
                if !isOpening { Self.count("closed") }
                offer = .done
            } label: {
                Image(systemName: "xmark").font(.system(size: 10, weight: .semibold))
            }
            .buttonStyle(SquareButtonStyle(size: 24))
            .help(L("Close"))
            .accessibilityLabel(L("Close"))
            .padding(6)
        }
        .clipped()
        .overlay(alignment: .top) { Rectangle().fill(PopoverColor.rule).frame(height: 1) }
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
