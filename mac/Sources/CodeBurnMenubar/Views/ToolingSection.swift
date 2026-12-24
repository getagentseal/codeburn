import SwiftUI

struct ToolingSection: View {
    @Environment(AppStore.self) private var store

    private var skillsAndAgents: [CostRowData] {
        let current = store.payload.current
        var merged: [String: (uses: Int, cost: Double)] = [:]
        for s in current.skills {
            let e = merged[s.name, default: (0, 0)]
            merged[s.name] = (e.uses + s.turns, e.cost + s.cost)
        }
        for a in current.subagents {
            let e = merged[a.name, default: (0, 0)]
            merged[a.name] = (e.uses + a.calls, e.cost + a.cost)
        }
        return merged
            .map { CostRowData(name: $0.key, uses: $0.value.uses, cost: $0.value.cost) }
            .sorted { ($1.cost, $0.name) < ($0.cost, $1.name) }
    }

    var body: some View {
        let current = store.payload.current
        let combined = skillsAndAgents
        VStack(alignment: .leading, spacing: 0) {
            if !current.tools.isEmpty {
                SmallHeading(text: L("Tools"))
                CountRows(rows: current.tools.map { ($0.name, $0.calls) })
            }
            if !combined.isEmpty {
                SmallHeading(text: L("Skills and agents"))
                ForEach(combined, id: \.name) { row in
                    FigureRow(
                        name: row.name,
                        value: row.cost.asShortCurrency(),
                        note: row.uses == 1 ? L("1 use") : L("%@ uses", row.uses.asShortCount())
                    )
                }
            }
            if !current.mcpServers.isEmpty {
                SmallHeading(text: L("MCP servers"))
                CountRows(rows: current.mcpServers.map { ($0.name, $0.calls) })
            }
        }
        .padding(.top, -8)
    }
}

private struct CostRowData {
    let name: String
    let uses: Int
    let cost: Double
}

private struct CountRows: View {
    let rows: [(name: String, calls: Int)]

    var body: some View {
        let highest = max(rows.map(\.calls).max() ?? 1, 1)
        VStack(spacing: 2) {
            ForEach(rows, id: \.name) { row in
                HStack(spacing: 10) {
                    BarName(name: row.name, share: Double(row.calls) / Double(highest))
                    Text(row.calls.asShortCount())
                        .monospacedDigit()
                        .foregroundStyle(PopoverColor.sub)
                }
                .font(.system(size: 13))
                .foregroundStyle(PopoverColor.ink)
                .accessibilityElement(children: .combine)
            }
        }
    }
}
