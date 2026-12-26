import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("First reading of the sessions")
@MainActor
struct SessionReadingTests {
    private func line(_ json: String) -> String { "CODEBURN_PROGRESS \(json)\n" }

    @Test("adds up what is read over all tools")
    func amount() {
        var meter = ReadingMeter()
        #expect(meter.amount == nil)
        meter.hear(line(#"{"kind":"providers","cold":true,"providers":["claude","codex"],"bytes":{"codex":100}}"#))
        meter.hear("codeburn: a warning\n" + line(#"{"kind":"tick","provider":"claude","done":3,"total":9,"bytes":{"done":60,"total":300}}"#))
        #expect(meter.amount == ReadAmount(done: 60, total: 400))
        meter.hear(line(#"{"kind":"provider","provider":"claude","state":"done","files":9}"#))
        meter.hear(line(#"{"kind":"keepalive"}"#))
        #expect(meter.amount == ReadAmount(done: 300, total: 400))
        #expect(meter.amount?.share == 0.75)
    }

    @Test("says nothing when only what is new is read, or when the size is not known")
    func quiet() {
        var meter = ReadingMeter()
        meter.hear(line(#"{"kind":"providers","cold":false,"providers":["codex"],"bytes":{"codex":100}}"#))
        #expect(meter.amount == nil)
        meter.hear(line(#"{"kind":"providers","cold":true,"providers":["codex"]}"#))
        meter.hear(line(#"{"kind":"tick","provider":"codex","done":3,"total":9}"#))
        #expect(meter.amount == nil)
    }

    @Test("a reading that takes long is not given up while it goes on")
    func longReading() {
        let store = AppStore()
        store.reading = SessionReading()
        store.seedInFlightForTesting(period: .today, provider: .all, insertedAt: Date() - 120)
        store.reading.hear(ReadAmount(done: 1, total: 2), at: Date() - 10)
        #expect(!store.prepareStuckLoadingRecovery())
        #expect(store.isInFlightForTesting(period: .today, provider: .all))
        #expect(store.isReadingForFirstTime)

        store.reading.hear(ReadAmount(done: 1, total: 2), at: Date() - CLIWatchdog.silenceSeconds - 1)
        #expect(store.prepareStuckLoadingRecovery())
        store.reading.end()
        #expect(!store.isReadingForFirstTime)
    }

    @Test("command line tools up to 0.9.29 count files only: no amount, but not stuck either")
    func olderTool() {
        var meter = ReadingMeter()
        meter.hear(#"CODEBURN_PROGRESS {"kind":"providers","cold":true,"providers":["claude","codex"]}"# + "\n")
        meter.hear(#"CODEBURN_PROGRESS {"kind":"tick","provider":"claude","done":50,"total":158}"# + "\n")
        #expect(meter.amount == nil)
        let reading = SessionReading()
        reading.hear(meter.amount)
        #expect(reading.isAlive())
    }

    @Test("other devices only tell their total over all tools")
    func toolIsLocal() {
        let store = AppStore()
        store.suppressRefreshesForTesting()
        store.switchTo(scope: .combined)
        store.switchTo(provider: .claude)
        #expect(store.selectedProvider == .claude)
        #expect(store.activeScope == .local)
        store.switchTo(scope: .combined)
        #expect(store.selectedProvider == .all)
        #expect(store.activeScope == .combined)
    }

    @Test("the days of a period are the ones its total counts")
    func sameDays() {
        for (period, days, named) in [(Period.sevenDays, 8, TrendWindow.shortest), (.thirtyDays, 31, 30)] {
            let window = TrendWindow(days: [], period: period, chosenDays: [])
            #expect(window.bars.filter(\.isChosen).count == days)
            #expect(window.countToToday == named)
        }
    }
}

/// In that suite because `shutdown()` kills the children of every connection in
/// the process, so it must not run beside its tests.
extension ServeConnectionTests {
    @Test("the resident command line tool tells how far it is, until it answers")
    func toldByServe() async throws {
        let reading = SessionReading()
        let connection = ServeConnection(
            pidFile: FileManager.default.temporaryDirectory.appendingPathComponent("reading-\(UUID().uuidString).pid"),
            makeProcess: { _, _ in
                let child = Process()
                child.executableURL = URL(fileURLWithPath: "/bin/sh")
                child.arguments = ["-c", #"""
                    IFS= read -r line
                    printf '%s\n' '{"id":1,"progress":"CODEBURN_PROGRESS {\"kind\":\"providers\",\"cold\":true,\"providers\":[\"codex\"],\"bytes\":{\"codex\":400}}"}'
                    IFS= read -r line
                    printf '%s\n' '{"id":1,"ok":true,"output":"served"}'
                    IFS= read -r line
                    """#]
                return child
            },
            reading: reading
        )
        async let first = connection.request(args: ["status"])
        for _ in 0..<200 where await reading.amount == nil { try await Task.sleep(for: .milliseconds(20)) }
        let amount = await reading.amount, isAlive = await reading.isAlive()
        #expect(amount == ReadAmount(done: 0, total: 400))
        #expect(isAlive)
        await connection.shutdown()
        _ = try? await first
    }
}
