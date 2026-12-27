import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("Recap offer")
struct RecapStripTests {
    private static func recap(_ json: String?) throws -> RecapRange? {
        try JSONDecoder().decode(MenubarPayload.self, from: Data("""
        {
          "generated": "2026-12-26T12:00:00Z",
          "current": { "label": "Today", "cost": 1.25, "calls": 2, "sessions": 1, "inputTokens": 100, "outputTokens": 50 },
          "optimize": { "findingCount": 0, "savingsUSD": 0, "topFindings": [] },
          "history": { "daily": [] }\(json.map { ", \"recap\": \($0)" } ?? "")
        }
        """.utf8)).recap
    }

    @Test("reads the year or the last 30 days, and nothing from an older or broken answer")
    @MainActor func decodes() throws {
        #expect(try Self.recap(#"{"year": 2026}"#) == RecapRange(year: 2026))
        #expect(try Self.recap(#"{"year": null}"#) == RecapRange(year: nil))
        #expect(try Self.recap(nil) == nil)
        #expect(try Self.recap("3") == nil)
        #expect(Telemetry.eventNames.contains("recap"))
    }

    @Test("both posters are in the bundle")
    func posters() {
        for name in ["city", "posters"] {
            #expect(RecapStrip.poster(name) != nil)
        }
    }

    private static func shell(_ script: String) -> Process {
        let process = Process()
        process.executableURL = URL(fileURLWithPath: "/bin/sh")
        process.arguments = ["-c", script]
        return process
    }

    @Test("opens with the address, tells when the recap is built", .timeLimit(.minutes(1)))
    func opens() async {
        let built = AsyncStream<Void>.makeStream()
        let process = Self.shell("echo '  Your recap opens in the browser: http://127.0.0.1:4321'; sleep 0.2; echo '  Ready.'")
        #expect(await RecapLauncher.open(process, children: ServeChildRegistry()) { built.continuation.finish() })
        for await _ in built.stream {}
    }

    @Test("says so when it does not open")
    func fails() async {
        #expect(await RecapLauncher.open(Self.shell("exit 1"), children: ServeChildRegistry()) {} == false)
        let missing = Process()
        missing.executableURL = URL(fileURLWithPath: "/nowhere/codeburn")
        #expect(await RecapLauncher.open(missing) {} == false)
    }
}
