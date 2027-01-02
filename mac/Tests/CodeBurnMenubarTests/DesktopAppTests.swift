import Foundation
import XCTest
@testable import CodeBurnMenubar

final class DesktopAppTests: XCTestCase {
    func testFindsRegisteredDesktopOutsideApplicationsDirectories() throws {
        try withTemporaryDirectory { directory in
            let desktop = try makeApp(in: directory, name: "Renamed CodeBurn.app")
            XCTAssertEqual(DesktopApp.resolveURL(registeredURL: desktop, applicationDirectories: []), desktop)
        }
    }

    func testFindsSystemAndPerUserInstallsBeforeRegistration() throws {
        try withTemporaryDirectory { directory in
            let system = directory.appendingPathComponent("Applications", isDirectory: true)
            let user = directory.appendingPathComponent("User/Applications", isDirectory: true)
            let userApp = try makeApp(in: user)
            let searchDirectories = [system, user]
            XCTAssertEqual(DesktopApp.resolveURL(registeredURL: nil, applicationDirectories: searchDirectories), userApp)

            let systemApp = try makeApp(in: system)
            XCTAssertEqual(DesktopApp.resolveURL(registeredURL: nil, applicationDirectories: searchDirectories), systemApp)

            let leftover = try makeApp(in: directory.appendingPathComponent("Downloads", isDirectory: true))
            XCTAssertEqual(DesktopApp.resolveURL(registeredURL: leftover, applicationDirectories: searchDirectories), systemApp)
        }
    }

    func testIgnoresInvalidRegisteredAndSameNamedApps() throws {
        try withTemporaryDirectory { directory in
            let other = try makeApp(in: directory, identifier: "org.agentseal.codeburn-menubar")
            XCTAssertNil(DesktopApp.resolveURL(registeredURL: other, applicationDirectories: [directory]))
        }
    }

    private func withTemporaryDirectory(_ body: (URL) throws -> Void) throws {
        let directory = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: directory, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: directory) }
        try body(directory)
    }

    private func makeApp(
        in directory: URL,
        name: String = "CodeBurn.app",
        identifier: String = "org.agentseal.codeburn-desktop"
    ) throws -> URL {
        let app = directory.appendingPathComponent(name, isDirectory: true)
        let contents = app.appendingPathComponent("Contents", isDirectory: true)
        try FileManager.default.createDirectory(at: contents, withIntermediateDirectories: true)
        let info = ["CFBundleIdentifier": identifier, "CFBundlePackageType": "APPL"]
        let plist = try PropertyListSerialization.data(fromPropertyList: info, format: .xml, options: 0)
        try plist.write(to: contents.appendingPathComponent("Info.plist"))
        return app
    }
}
