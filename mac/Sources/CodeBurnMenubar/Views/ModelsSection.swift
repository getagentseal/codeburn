import SwiftUI

struct ModelsSection: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let current = store.payload.current
        VStack(alignment: .leading, spacing: 7) {
            CostSplit(costs: current.topModels.map(\.cost))
                .padding(.bottom, 2)
            ForEach(Array(current.topModels.enumerated()), id: \.element.name) { index, model in
                ModelRow(model: model, color: CostSplit.color(index))
            }
            VStack(alignment: .leading, spacing: 2) {
                QuietNote(text: current.cacheHitPercent > 0 ? L(
                    "%1$@ in · %2$@ out · %3$@%% read from cache",
                    current.inputTokens.asShortTokens(),
                    current.outputTokens.asShortTokens(),
                    String(format: "%.0f", current.cacheHitPercent)
                ) : L("%1$@ in · %2$@ out", current.inputTokens.asShortTokens(), current.outputTokens.asShortTokens()))
                if current.topModels.contains(where: \.isEstimated) {
                    EstimatedLine()
                }
                // The $0-cost rows below the table's floor never render as
                // rows; without this line "cheap" and "uncounted" read the
                // same. Hidden entirely when the payload predates the block.
                if !current.unpricedModels.isEmpty {
                    UnpricedLine()
                }
            }
            .padding(.top, 2)
        }
    }
}

/// How the cost divides between the models, in their colors.
private struct CostSplit: View {
    let costs: [Double]

    var body: some View {
        let total = costs.reduce(0, +)
        if total > 0 {
            GeometryReader { geo in
                HStack(spacing: 1.5) {
                    ForEach(Array(costs.enumerated()), id: \.offset) { index, cost in
                        let width = geo.size.width * cost / total - 1.5
                        if width >= 1 {
                            Rectangle().fill(Self.color(index)).frame(width: width)
                        }
                    }
                }
            }
            .frame(height: 10)
            .clipShape(RoundedRectangle(cornerRadius: 3))
            .accessibilityHidden(true)
        }
    }

    @MainActor static func color(_ index: Int) -> Color {
        let tones = ThemeState.shared.tones
        return switch index {
        case 0: Color(tones.mark)
        case 1: Color(tones.second)
        case 2: Color(tones.third)
        case 3: PopoverColor.sub
        case 4: PopoverColor.mute
        default: PopoverColor.rest
        }
    }
}

/// Compact token count for the narrow popover: `1.2K` / `3.4M` / `5.6B`,
/// plain digits below a thousand. The exact values ride along in the row's
/// accessibility label, so compact rounding never hides the real number.
/// Internal so tests can pin the billions rung (#1318): period cache-read
/// totals on heavy machines cross a billion and rendered as `12345.7M`.
func compactTokenCount(_ n: Int) -> String {
    if n >= 1_000_000_000 {
        return String(format: "%.1fB", Double(n) / 1_000_000_000)
    } else if n >= 1_000_000 {
        return String(format: "%.1fM", Double(n) / 1_000_000)
    } else if n >= 1_000 {
        return String(format: "%.1fK", Double(n) / 1_000)
    }
    return "\(n)"
}

private struct ModelRow: View {
    let model: ModelEntry
    let color: Color

    var body: some View {
        HStack(alignment: .firstTextBaseline, spacing: 8) {
            RoundedRectangle(cornerRadius: 2)
                .fill(color)
                .frame(width: 8, height: 8)
            VStack(alignment: .leading, spacing: 0) {
                HStack(spacing: 10) {
                    Text(model.name)
                        .truncationMode(.middle)
                        .help(model.name)
                    Spacer(minLength: 0)
                    Text((model.isEstimated ? "~" : "") + model.cost.asShortCurrency())
                        .fontWeight(.medium)
                        .layoutPriority(1)
                }
                .font(.system(size: 13))
                .foregroundStyle(PopoverColor.ink)
                HStack(spacing: 10) {
                    // Appears only when the payload carries counts for the row:
                    // an older CLI has none.
                    if model.hasTokenCounts {
                        Text(L("%1$@ in · %2$@ out · %3$@ cache", count(model.inputTokens), count(model.outputTokens), count(model.cacheReadTokens)))
                            .minimumScaleFactor(0.8)
                            .accessibilityLabel(model.tokenAccessibilityText)
                    }
                    Spacer(minLength: 0)
                    Text(callCount(model.calls))
                        .layoutPriority(1)
                }
                .font(.system(size: 11))
                .foregroundStyle(PopoverColor.sub)
                if model.savingsUSD > 0 {
                    Text(L("%@ saved by running locally", model.savingsUSD.asShortCurrency()))
                        .font(.system(size: 11))
                        .foregroundStyle(PopoverColor.sub)
                }
            }
            .lineLimit(1)
        }
        .monospacedDigit()
    }

    private func count(_ value: Int?) -> String {
        value.map(compactTokenCount) ?? L("not known")
    }
}

extension ModelEntry {
    /// Exact token counts for assistive tech, since the visible line rounds
    /// compactly. Cache read is labelled as reused input, and cache write is
    /// named separately so the two are never read as one bucket. Locale-pinned
    /// comma grouping so the text is deterministic.
    var tokenAccessibilityText: String {
        func exact(_ value: Int) -> String {
            // Group the MAGNITUDE, then re-apply the sign. Grouping the signed
            // string treats "-" as a leading digit, so the sign is emitted
            // twice ("--1,234,567"). `magnitude` is unsigned, so Int.min is
            // handled too rather than trapping on negation.
            var digits = String(value.magnitude)
            var grouped = ""
            while digits.count > 3 {
                let cut = digits.index(digits.endIndex, offsetBy: -3)
                grouped = "," + digits[cut...] + grouped
                digits = String(digits[..<cut])
            }
            return (value < 0 ? "-" : "") + digits + grouped
        }

        var parts: [String] = []
        if let inputTokens { parts.append("\(exact(inputTokens)) input") }
        if let outputTokens { parts.append("\(exact(outputTokens)) output") }
        if let cacheReadTokens { parts.append("\(exact(cacheReadTokens)) cache read (reused input)") }
        if let cacheWriteTokens, cacheWriteTokens > 0 { parts.append("\(exact(cacheWriteTokens)) cache write") }
        return parts.joined(separator: ", ")
    }
}

/// Legend for the `~` marker, worded like the CLI's legend line.
struct EstimatedLine: View {
    var body: some View {
        QuietNote(text: L("~ estimated cost (priced from estimated tokens)"))
    }
}

/// One secondary line under the models table naming the usage the cost floor
/// hid (#1420): models whose recorded usage prices at $0 for lack of pricing
/// data. Compact rounding visible, exact counts in the accessibility label —
/// the same contract as the token line. "Counted at $0" is the phrase every
/// other consumer of the block uses (`codeburn mcp`, the desktop compare
/// view), so the popover names the same condition the same way.
private struct UnpricedLine: View {
    @Environment(AppStore.self) private var store

    var body: some View {
        let unpriced = store.payload.current.unpricedModels
        let tokens = unpriced.reduce(0) { $0 + $1.tokens }
        let tok = compactTokenCount(tokens)

        QuietNote(text: unpriced.count == 1
            ? L("1 model unpriced, counted at $0 · %@ tokens", tok)
            : L("%1$lld models unpriced, counted at $0 · %2$@ tokens", unpriced.count, tok))
        .accessibilityLabel(unpricedAccessibilityText(unpriced))
    }

    /// Exact ids and counts for assistive tech; computed, not a literal, the
    /// same opt-out the per-row token label uses.
    private func unpricedAccessibilityText(_ unpriced: [UnpricedModelEntry]) -> String {
        let rows = unpriced.map { entry in
            "\(entry.model): \(entry.calls) calls, \(entry.tokens) tokens"
        }
        return "Unpriced, counted at $0: " + rows.joined(separator: ", ")
    }
}
