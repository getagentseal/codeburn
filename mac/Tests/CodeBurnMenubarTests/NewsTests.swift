import Foundation
import Testing
@testable import CodeBurnMenubar

@Suite("Message for everyone")
struct NewsTests {
    private static func read(_ changes: [String: Any?] = [:]) throws -> News? {
        var answer: [String: Any] = [
            "id": "languages", "url": "https://codeburn.app/recap", "image": "data:image/png;base64,AAAA",
            "title": ["en": "The recap speaks nine languages.", "zh-CN": "年度回顾支持九种语言。"], "button": ["en": "Have a look"],
        ]
        for (key, value) in changes { answer[key] = value }
        return News.read(try JSONSerialization.data(withJSONObject: answer))
    }

    @Test("is what the server says, in the language of the app")
    func reads() throws {
        let news = try #require(try Self.read())
        #expect(News.said(news.title, in: "zh-hans") == "年度回顾支持九种语言。")
        #expect(News.said(news.title, in: "fr") == "The recap speaks nine languages.")
        #expect(news.text == nil)
        #expect(news.isIn(" older languages") && !news.isIn(" languages-2") && !news.isIn(""))
        #expect(news.picture == Data([0, 0, 0]))
        #expect(try Self.read(["image": "https://example.com/a.png"])?.picture == nil)
        #expect(try Self.read(["image": nil])?.picture == nil)
    }

    @Test("is nothing where the answer is not whole or leads away from our pages")
    func refuses() throws {
        #expect(News.read(Data()) == nil)
        for changes: [String: Any?] in [["id": ""], ["title": ["fr": "Bonjour"]], ["title": ["en": 3]], ["button": nil], ["url": nil]] {
            #expect(try Self.read(changes) == nil)
        }
        #expect(try Self.read(["url": "https://github.com/getagentseal/codeburn/releases"]) != nil)
        for url in ["https://codeburn.app.example.com/", "https://github.com/getagentseal/../someone/else", "https://github.com/getagentseal/%2E%2e/someone/else", "http://codeburn.app/", "javascript:alert(1)"] {
            #expect(try Self.read(["url": url]) == nil)
        }
    }
}
