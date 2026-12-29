import AppKit

/// One short message for everyone who has the app, without a release. Our
/// server gives out one, or none. The question carries nothing about the user
/// or the install. The desktop app shows the same (app/electron/news.ts).
struct News: Decodable, Equatable, Sendable {
    /// Another id is another message, and is shown again to people who closed the last one.
    let id: String
    /// By language, in the desktop app's codes. English stands in for a missing one.
    let title: [String: String]
    let text: [String: String]?
    let button: [String: String]
    let url: URL
    /// A data URL.
    let image: String?

    /// The ids of all messages that were closed, with a space before each: none of them comes back.
    static let closedKey = "codeburn.newsClosed"
    private static let server = URL(string: "https://api.codeburn.app/v1/news")!
    /// Even somebody who got into the server could only lead people to a page of ours.
    private static let ourPages = ["https://codeburn.app/", "https://github.com/getagentseal/"]
    private static let hour: TimeInterval = 60 * 60
    typealias Heard = (news: News, picture: NSImage?)
    @MainActor private(set) static var heard: Heard?
    @MainActor private static var asksAgainAt = Date.distantPast
    /// No cookies, and nothing about the system, as for the counts.
    private static let session = URLSession(configuration: URLSessionTelemetryTransport.makeConfiguration())

    /// The message in the answer, or nil when it is not one we can show.
    static func read(_ data: Data) -> News? {
        guard let news = try? JSONDecoder().decode(News.self, from: data),
              !news.id.isEmpty, news.title["en"]?.isEmpty == false, news.button["en"]?.isEmpty == false,
              ourPages.contains(where: news.url.standardized.absoluteString.hasPrefix),
              // A browser reads it as a dot, and two of them leave our page.
              !news.url.absoluteString.lowercased().contains("%2e")
        else { return nil }
        return news
    }

    /// The message as last heard, with its picture. Asked for once a day, an
    /// hour later where that failed, and not at all by whoever turned the anonymous counts off: their app
    /// never talks to our server.
    @MainActor static func latest() async -> Heard? {
        guard Telemetry.shared.mayAsk() else { return nil }
        guard asksAgainAt < Date() else { return heard }
        asksAgainAt = Date() + hour
        guard let (data, response) = try? await session.data(for: URLRequest(url: server, timeoutInterval: 30)),
              let status = (response as? HTTPURLResponse)?.statusCode, status == 200 || status == 204
        else { return heard }
        asksAgainAt = Date() + 24 * hour
        heard = read(data).map { ($0, $0.picture.flatMap(NSImage.init(data:))) }
        return heard
    }

    func isIn(_ ids: String) -> Bool {
        ids.split(separator: " ").contains { $0 == id }
    }

    var picture: Data? {
        guard let image, image.hasPrefix("data:image/"), let comma = image.firstIndex(of: ",") else { return nil }
        return Data(base64Encoded: String(image[image.index(after: comma)...]))
    }

    static func said(_ words: [String: String], in language: String) -> String {
        let code = switch language.lowercased() {
        case "zh-hans": "zh-CN"
        case "zh-hant": "zh-TW"
        default: language
        }
        return words[code] ?? words["en"] ?? ""
    }
}
