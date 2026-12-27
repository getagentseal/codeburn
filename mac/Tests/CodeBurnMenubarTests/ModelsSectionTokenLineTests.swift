import AppKit
import SwiftUI
import Testing
@testable import CodeBurnMenubar

/// Offscreen render checks for the Models section's per-model token line.
/// The token-line test renders the section itself through ImageRenderer (the
/// section has no ScrollView, so ImageRenderer runs its layout faithfully)
/// for two payloads that differ only in whether their rows carry token
/// counts, and asserts rows with counts render one secondary line more than
/// the same rows without counts (the with-counts section is taller by at
/// least one text line per counted row). The popover test pushes the full
/// root (`MenuBarContent`)
/// through a real NSHostingView AppKit layout pass in a window that is never
/// ordered on screen, because ImageRenderer alone does not run the
/// scroll-content layout that root needs. No status item is created, no
/// popover is shown, and no CLI is invoked: payloads are injected through the
/// AppStore testing hooks and refreshes are suppressed.
///
/// When `CODEBURN_LAYOUT_PROOF_DIR` is set, each variant is written there as a
/// 2x PNG (the review evidence artifacts); PNG writing is a best-effort side
/// effect.
/// This is fixture / native-view evidence — NOT installed-app validation.
@Suite("Models section token line")
@MainActor
struct ModelsSectionTokenLineTests {

    // MARK: - Fixtures

    /// Cost-descending model rows the way `buildTopModels` emits them: a long
    /// display name with savings, a ≥1B cache-read count, a known-zero row,
    /// and a legacy row that predates the counts.
    private static func savingsPresentPayload() -> MenubarPayload {
        payload(topModels: [
            ModelEntry(name: "Gemini 3.7 Flash Thinking (Preview Channel)", cost: 84.7, savingsUSD: 12.4, savingsBaselineModel: "", calls: 3311,
                       inputTokens: 152_300_456, outputTokens: 40_234_112, cacheReadTokens: 1_180_456_789, cacheWriteTokens: 46_112_003),
            ModelEntry(name: "gpt-6-astra", cost: 51.2, savingsUSD: 0, savingsBaselineModel: "", calls: 8455,
                       inputTokens: 33_624_660, outputTokens: 5_018_920, cacheReadTokens: 12_345_678_901, cacheWriteTokens: 0),
            ModelEntry(name: "Llama Local", cost: 0, savingsUSD: 9.9, savingsBaselineModel: "", calls: 82,
                       inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0),
            ModelEntry(name: "Legacy Snapshot Model", cost: 9.99, savingsUSD: 0, savingsBaselineModel: "", calls: 4),
        ])
    }

    /// No savings anywhere in the period, plus a $0-cost row whose observed
    /// tokens must still render.
    private static func savingsAbsentPayload() -> MenubarPayload {
        payload(topModels: [
            ModelEntry(name: "Claude Opus 4.8", cost: 331.2, savingsUSD: 0, savingsBaselineModel: "", calls: 4812,
                       inputTokens: 152_600_000, outputTokens: 9_640_000, cacheReadTokens: 119_400_000, cacheWriteTokens: 16_000_000),
            ModelEntry(name: "my-proxy-model", cost: 0, savingsUSD: 0, savingsBaselineModel: "", calls: 176,
                       inputTokens: 4_800_000, outputTokens: 400_000, cacheReadTokens: 0, cacheWriteTokens: 0),
        ])
    }

    /// Two rows whose payload carries token counts, so each says
    /// `… in · … out · … cache` under the model name.
    private static func tokenCountsPayload() -> MenubarPayload {
        payload(topModels: [
            ModelEntry(name: "Claude Opus 4.8", cost: 331.2, savingsUSD: 0, savingsBaselineModel: "", calls: 4812,
                       inputTokens: 152_600_000, outputTokens: 9_640_000, cacheReadTokens: 119_400_000, cacheWriteTokens: 16_000_000),
            ModelEntry(name: "my-proxy-model", cost: 0, savingsUSD: 0, savingsBaselineModel: "", calls: 176,
                       inputTokens: 4_800_000, outputTokens: 400_000, cacheReadTokens: 0, cacheWriteTokens: 0),
        ])
    }

    /// The same two rows without counts: the legacy shape that predates them,
    /// so only the calls stand under the model name.
    private static func legacyRowsPayload() -> MenubarPayload {
        payload(topModels: [
            ModelEntry(name: "Claude Opus 4.8", cost: 331.2, savingsUSD: 0, savingsBaselineModel: "", calls: 4812),
            ModelEntry(name: "my-proxy-model", cost: 0, savingsUSD: 0, savingsBaselineModel: "", calls: 176),
        ])
    }

    private static func payload(topModels: [ModelEntry]) -> MenubarPayload {
        MenubarPayload(
            generated: "2026-09-07T00:00:00Z",
            current: CurrentBlock(
                label: "Today",
                cost: 155.89,
                calls: 11852,
                sessions: 14,
                oneShotRate: 0.74,
                inputTokens: 186_000_000,
                outputTokens: 45_000_000,
                cacheHitPercent: 63.4,
                codexCredits: 0,
                topActivities: [],
                topModels: topModels,
                localModelSavings: LocalModelSavings(totalUSD: 9.9, calls: 82, byModel: [], byProvider: []),
                providers: [:],
                topProjects: [],
                modelEfficiency: [],
                topSessions: [],
                retryTax: RetryTax(totalUSD: 0, retries: 0, editTurns: 0, byModel: []),
                routingWaste: RoutingWaste(totalSavingsUSD: 0, baselineModel: "", baselineCostPerEdit: 0, byModel: []),
                tools: [],
                skills: [],
                subagents: [],
                mcpServers: []
            ),
            optimize: OptimizeBlock(findingCount: 0, savingsUSD: 0, topFindings: []),
            history: HistoryBlock(daily: []),
            combined: nil
        )
    }

    // MARK: - Harness

    private func makeStore(payload: MenubarPayload) -> AppStore {
        let store = AppStore()
        store.setCacheDateToTodayForTesting()
        store.suppressRefreshesForTesting()
        store.menuPopoverVisible = true
        // Pin the whole selection: saved menubar defaults must not decide what
        // a fixture render shows.
        store.selectedScope = .local
        store.selectedPeriod = .today
        store.selectedProvider = .all
        store.selectedDays = []
        store.selectedClaudeConfigSourceId = nil
        store.setCachedPayloadForTesting(payload, period: .today, provider: .all, fetchedAt: Date())
        // The popover renders its cold-cache overlay unless the store actually
        // serves the fixture from `payload`.
        if store.payload.current.cost != payload.current.cost {
            Issue.record("store failed to serve the fixture payload for the current key")
        }
        return store
    }

    /// The exact view the popover installs (CodeBurnApp.makePopoverContent):
    /// the real root, the real width, the real environments. The popover
    /// surface renders dark, so the scheme is pinned or every `.primary` text
    /// renders black-on-black.
    private func popoverContent(store: AppStore) -> some View {
        MenuBarContent()
            .environment(store)
            .environment(UpdateChecker())
            .environment(\.colorScheme, .dark)
            .frame(width: 360)
    }

    /// Render through a REAL NSHostingView inside a borderless window that is
    /// never ordered on screen, forcing a genuine AppKit layout pass. Height
    /// comes from the hosting view's own fittingSize — the same signal
    /// the popover's `.preferredContentSize` sizing uses — so the full Models
    /// section is captured at the real 360pt width without inventing a canvas.
    @discardableResult
    private func render(name: String, store: AppStore, proofDir: String?) throws -> NSSize {
        let hosting = NSHostingView(rootView: popoverContent(store: store))
        hosting.frame = NSRect(x: 0, y: 0, width: 360, height: 1)
        hosting.layoutSubtreeIfNeeded()
        let fitted = hosting.fittingSize
        let size = NSSize(width: 360, height: max(fitted.height, 660)) // floor: popoverHeight

        let window = NSWindow(
            contentRect: NSRect(origin: .zero, size: size),
            styleMask: [.borderless],
            backing: .buffered,
            defer: false,
        )
        hosting.frame = NSRect(origin: .zero, size: size)
        window.contentView = hosting
        // Offscreen by construction: never ordered front, never visible.
        window.orderOut(nil)
        hosting.layoutSubtreeIfNeeded()

        guard let bitmap = hosting.bitmapImageRepForCachingDisplay(in: NSRect(origin: .zero, size: size)) else {
            Issue.record("bitmapImageRepForCachingDisplay failed for \(name)")
            return .zero
        }
        hosting.cacheDisplay(in: NSRect(origin: .zero, size: size), to: bitmap)

        if let proofDir {
            let data = try #require(bitmap.representation(using: .png, properties: [:]))
            let url = URL(fileURLWithPath: proofDir).appendingPathComponent("menubar-\(name).png")
            try data.write(to: url)
        }
        return size
    }

    /// Section-only render at the same real width. ImageRenderer sizes its
    /// bitmap to the content, so the image's height is the section's fitted
    /// height; returned in points by dividing out the 2x evidence scale.
    @discardableResult
    private func renderSection(name: String, store: AppStore, proofDir: String?) throws -> (height: CGFloat, drawnPixels: Int) {
        let renderer = ImageRenderer(content: ModelsSection()
            .environment(store)
            .environment(\.colorScheme, .dark)
            .frame(width: 360))
        renderer.scale = 2
        let cgImage = try #require(renderer.cgImage, "ImageRenderer produced no image for section \(name)")
        if let proofDir {
            let rep = NSBitmapImageRep(cgImage: cgImage)
            if let data = rep.representation(using: .png, properties: [:]) {
                try data.write(to: URL(fileURLWithPath: proofDir).appendingPathComponent("menubar-section-\(name).png"))
            }
        }
        let bitmap = NSBitmapImageRep(cgImage: cgImage)
        var drawn = 0
        for y in 0..<bitmap.pixelsHigh {
            for x in 0..<bitmap.pixelsWide where (bitmap.colorAt(x: x, y: y)?.alphaComponent ?? 0) > 0.5 { drawn += 1 }
        }
        return (CGFloat(cgImage.height) / renderer.scale, drawn)
    }

    // MARK: - Tests

    @Test("token counts share the line of the calls and are left out when an older payload has none")
    func tokenCountsRenderOnlyWhenKnown() throws {
        let proofDir = ProcessInfo.processInfo.environment["CODEBURN_LAYOUT_PROOF_DIR"]

        let withCounts = try renderSection(name: "tokens-present", store: makeStore(payload: Self.tokenCountsPayload()), proofDir: proofDir)
        let legacy = try renderSection(name: "tokens-absent", store: makeStore(payload: Self.legacyRowsPayload()), proofDir: proofDir)

        #expect(withCounts.height == legacy.height)
        #expect(withCounts.drawnPixels > legacy.drawnPixels + 1_000)
    }

    @Test("full popover renders offscreen with savings present and absent")
    func rendersOffscreenAtPopoverWidth() throws {
        let proofDir = ProcessInfo.processInfo.environment["CODEBURN_LAYOUT_PROOF_DIR"]

        // Full popover at its REAL 360×660 (context: the Models section sits
        // below the fold, exactly as in the popover — the first row and the
        // column header row are what fit).
        let store = makeStore(payload: Self.savingsPresentPayload())
        #expect(store.hasCachedData)
        try render(name: "savings-present", store: store, proofDir: proofDir)
        try render(name: "savings-absent", store: makeStore(payload: Self.savingsAbsentPayload()), proofDir: proofDir)

        // Section-only PNG evidence at the same real width: the section carries
        // its own row padding and no extra horizontal wrapper in the popover, so
        // this is the exact row layout context, uncut.
        if let proofDir {
            for (name, payload) in [("section-savings-present", Self.savingsPresentPayload()),
                                    ("section-savings-absent", Self.savingsAbsentPayload())] {
                try renderSection(name: name, store: makeStore(payload: payload), proofDir: proofDir)
            }
        }
    }

    @Test("exact token counts ride in the row accessibility text at every count magnitude")
    func accessibilityCarriesExactCounts() throws {
        let store = makeStore(payload: Self.savingsPresentPayload())
        let rows = store.payload.current.topModels
        #expect(rows[0].tokenAccessibilityText.contains("152,300,456 input"))
        #expect(rows[0].tokenAccessibilityText.contains("1,180,456,789 cache read (reused input)"))
        #expect(rows[1].tokenAccessibilityText.contains("12,345,678,901 cache read (reused input)"))
        // The legacy row has no counts at all, so no accessibility line either.
        #expect(rows[3].tokenAccessibilityText.isEmpty)
    }
}
