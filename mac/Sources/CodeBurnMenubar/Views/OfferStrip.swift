import SwiftUI

/// One thing above the footer: what it is, one button, and a picture at the right.
struct OfferStrip<Art: View>: View {
    let title: String
    let note: String?
    var isFault = false
    let button: String
    var icon: String?
    var isBusy = false
    let act: () -> Void
    let close: () -> Void
    @ViewBuilder let art: () -> Art

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            Text(title)
                .font(.system(size: 15, weight: .semibold))
                .accessibilityAddTraits(.isHeader)
            if let note {
                Text(note)
                    .font(.system(size: 12))
                    .foregroundStyle(isFault ? PopoverColor.bad : PopoverColor.sub)
            }
            Spacer(minLength: 8)
            Button(action: act) {
                HStack(spacing: 6) {
                    if let icon { Image(systemName: icon).font(.system(size: 9)) }
                    Text(button)
                }
                .font(.system(size: 12, weight: .semibold))
                .foregroundStyle(PopoverColor.tile)
                .padding(.horizontal, 11)
                .frame(height: 28)
                .background(RoundedRectangle(cornerRadius: 7).fill(PopoverColor.ink))
            }
            .buttonStyle(.plain)
            .disabled(isBusy)
        }
        .foregroundStyle(PopoverColor.ink)
        .minimumScaleFactor(0.8)
        .frame(maxWidth: 160, maxHeight: .infinity, alignment: .topLeading)
        .padding(16)
        .frame(maxWidth: .infinity, alignment: .leading)
        .overlay(alignment: .topTrailing, content: art)
        .overlay(alignment: .topTrailing) {
            Button(action: close) {
                Image(systemName: "xmark").font(.system(size: 10, weight: .semibold))
            }
            .buttonStyle(SquareButtonStyle(size: 24))
            .help(L("Close"))
            .accessibilityLabel(L("Close"))
            .padding(6)
        }
        .clipped()
        .overlay(alignment: .top) { Rectangle().fill(PopoverColor.rule).frame(height: 1) }
    }
}
