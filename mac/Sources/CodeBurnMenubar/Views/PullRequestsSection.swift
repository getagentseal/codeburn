import SwiftUI

/// The menubar's slice of the PR attribution the desktop app shows in full.
struct PullRequestsSection: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        VStack(alignment: .leading, spacing: 0) {
            ForEach((store.payload.current.pullRequests?.rows ?? []).prefix(10), id: \.url) { row in
                FigureRow(name: row.label, value: row.cost.asShortCurrency())
            }
        }
    }
}
