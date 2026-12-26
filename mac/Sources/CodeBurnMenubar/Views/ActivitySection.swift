import SwiftUI

struct ActivitySection: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let activities = store.payload.current.topActivities
        let highest = max(activities.map(\.cost).max() ?? 0, 0.01)

        Grid(alignment: .trailing, horizontalSpacing: 12, verticalSpacing: 3) {
            GridRow {
                Color.clear.frame(height: 1)
                Text(L("Cost"))
                Text(L("Turns"))
                Text(L("1-shot"))
            }
            .font(.system(size: 11))
            .foregroundStyle(PopoverColor.sub)
            ForEach(activities, id: \.name) { activity in
                GridRow {
                    BarName(name: activity.name, share: activity.cost / highest)
                    Text(activity.cost.asShortCurrency())
                        .fontWeight(.medium)
                    Text(activity.turns.asShortCount())
                        .foregroundStyle(PopoverColor.sub)
                    Text(activity.oneShotRate.map { "\(Int(($0 * 100).rounded()))%" } ?? "-")
                        .foregroundStyle(PopoverColor.sub)
                        .accessibilityLabel(activity.oneShotRate.map { "\(Int(($0 * 100).rounded()))%" } ?? L("not known"))
                }
                .font(.system(size: 13))
                .monospacedDigit()
                .foregroundStyle(PopoverColor.ink)
                .accessibilityElement(children: .combine)
            }
        }
        .lineLimit(1)
    }
}

/// A name on a bar that shows its share of the largest one.
struct BarName: View {
    let name: String
    let share: Double

    var body: some View {
        Text(name)
            .lineLimit(1)
            .truncationMode(.middle)
            .help(name)
            .padding(.horizontal, 7)
            .padding(.vertical, 3)
            .frame(maxWidth: .infinity, alignment: .leading)
            .background(alignment: .leading) {
                GeometryReader { geo in
                    RoundedRectangle(cornerRadius: 4)
                        .fill(Theme.brandAccent.opacity(0.16))
                        .frame(width: max(3, geo.size.width * min(max(share, 0), 1)))
                }
            }
    }
}
