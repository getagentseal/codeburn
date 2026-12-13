import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("MenubarPayload combined")
struct MenubarPayloadCombinedTests {
    @Test("decodes combined block")
    func decodesCombinedBlock() throws {
        let json = combinedPayloadJSON()

        let payload = try JSONDecoder().decode(MenubarPayload.self, from: json)

        #expect(payload.combined?.perDevice.count == 2)
        #expect(payload.combined?.perDevice.first?.id == "local-device")
        #expect(payload.combined?.perDevice.first?.local == true)
        #expect(payload.combined?.perDevice.last?.error == "offline")
        #expect(payload.combined?.combined.cost == 4.5)
        #expect(payload.combined?.combined.calls == 7)
        #expect(payload.combined?.combined.deviceCount == 2)
        #expect(payload.combined?.combined.reachableCount == 1)
    }

    @Test("combined hero token total excludes cache tokens")
    func combinedHeroTokenTotalExcludesCacheTokens() throws {
        let payload = try JSONDecoder().decode(MenubarPayload.self, from: combinedPayloadJSON())
        let totals = HeroTotals(payload: payload, activeScope: .combined)

        #expect(payload.combined?.combined.totalTokens == 2000)
        #expect(totals.inputTokens == 1000)
        #expect(totals.outputTokens == 500)
        #expect(totals.totalTokens == 1500)
        #expect(totals.sessions == 3)
        // No basis on the combined block: the sum reads as a lower bound.
        #expect(SessionCountLabel.text(sessions: totals.sessions, basis: totals.sessionCountBasis) == "At least 3 sessions")
    }

    @Test("combined hero takes the session basis from the combined block only")
    func combinedHeroSessionBasis() throws {
        func label(current: String?, combined: String?) throws -> String {
            let json = combinedPayloadJSON(currentSessionCountBasis: current, combinedSessionCountBasis: combined)
            let payload = try JSONDecoder().decode(MenubarPayload.self, from: json)
            let totals = HeroTotals(payload: payload, activeScope: .combined)
            return SessionCountLabel.text(sessions: totals.sessions, basis: totals.sessionCountBasis)
        }

        #expect(try label(current: nil, combined: "identity") == "3 sessions")
        #expect(try label(current: nil, combined: "partial") == "At least 3 sessions")
        // An older CLI: an exact local basis on current, none on the device sum.
        #expect(try label(current: "identity", combined: nil) == "At least 3 sessions")
        #expect(try label(current: "identity", combined: "partial") == "At least 3 sessions")
    }

    @Test("combined breakdown replaces the device-local current and history")
    func combinedBreakdownReplacesLocalBlocks() throws {
        let payload = try JSONDecoder().decode(MenubarPayload.self, from: combinedPayloadJSON(breakdownCost: 4.5))

        // The root stays this device's own; the breakdown folds in every device.
        #expect(payload.current.cost == 1.25)
        #expect(payload.combined?.breakdown?.current.cost == 4.5)
        #expect(payload.withCombinedBreakdown.current.cost == 4.5)
        #expect(payload.withCombinedBreakdown.combined?.combined.cost == 4.5)

        // An older CLI sends no breakdown: the payload stays as it was.
        let legacy = try JSONDecoder().decode(MenubarPayload.self, from: combinedPayloadJSON())
        #expect(legacy.combined?.breakdown == nil)
        #expect(legacy.withCombinedBreakdown.current.cost == 1.25)
    }

    @Test("combined block is nil when absent")
    func combinedBlockIsNilWhenAbsent() throws {
        let json = Data("""
        {
          "generated": "2026-06-24T00:00:00Z",
          "current": {
            "label": "Today",
            "cost": 1.25,
            "calls": 2,
            "sessions": 1,
            "inputTokens": 100,
            "outputTokens": 50
          },
          "optimize": {
            "findingCount": 0,
            "savingsUSD": 0,
            "topFindings": []
          },
          "history": {
            "daily": []
          }
        }
        """.utf8)

        let payload = try JSONDecoder().decode(MenubarPayload.self, from: json)

        #expect(payload.combined == nil)
    }
}

private func combinedPayloadJSON(
    currentSessionCountBasis: String? = nil,
    combinedSessionCountBasis: String? = nil,
    breakdownCost: Double? = nil
) -> Data {
    func basis(_ value: String?) -> String {
        value.map { "\"sessionCountBasis\": \"\($0)\"," } ?? ""
    }
    let breakdown = breakdownCost.map { cost in
        """
        ,
        "breakdown": {
          "current": { "label": "Today", "cost": \(cost), "calls": 7, "sessions": 3, "inputTokens": 1000, "outputTokens": 500 },
          "history": { "daily": [] }
        }
        """
    } ?? ""
    return Data("""
    {
      "generated": "2026-06-24T00:00:00Z",
      "current": {
        "label": "Today",
        "cost": 1.25,
        "calls": 2,
        "sessions": 1,
        \(basis(currentSessionCountBasis))
        "inputTokens": 100,
        "outputTokens": 50
      },
      "optimize": {
        "findingCount": 0,
        "savingsUSD": 0,
        "topFindings": []
      },
      "history": {
        "daily": []
      },
      "combined": {
        "perDevice": [
          {
            "id": "local-device",
            "name": "MacBook Pro",
            "local": true,
            "error": null,
            "cost": 4.5,
            "calls": 7,
            "sessions": 3,
            "inputTokens": 1000,
            "outputTokens": 500,
            "cacheCreateTokens": 200,
            "cacheReadTokens": 300,
            "totalTokens": 2000
          },
          {
            "id": "remote-device",
            "name": "Studio",
            "local": false,
            "error": "offline",
            "cost": 0,
            "calls": 0,
            "sessions": 0,
            "inputTokens": 0,
            "outputTokens": 0,
            "cacheCreateTokens": 0,
            "cacheReadTokens": 0,
            "totalTokens": 0
          }
        ],
        "combined": {
          "cost": 4.5,
          "calls": 7,
          "sessions": 3,
          "inputTokens": 1000,
          "outputTokens": 500,
          "cacheCreateTokens": 200,
          "cacheReadTokens": 300,
          "totalTokens": 2000,
          \(basis(combinedSessionCountBasis))
          "deviceCount": 2,
          "reachableCount": 1
        }
        \(breakdown)
      }
    }
    """.utf8)
}
