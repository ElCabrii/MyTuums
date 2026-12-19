import Foundation
import OpenAPIClient

// Foundation on Linux has no UTType, so the generated client labels every file
// part application/octet-stream. contentTypeForFormPart is its public hook.
final class ImageBuilder<T: Decodable & Sendable>: URLSessionDecodableRequestBuilder<T>, @unchecked Sendable {
    override func contentTypeForFormPart(fileURL: URL) -> String? {
        ["png": "image/png", "jpg": "image/jpeg"][fileURL.pathExtension.lowercased()]
    }
}

struct ImageBuilderFactory: RequestBuilderFactory {
    func getNonDecodableBuilder<T>() -> RequestBuilder<T>.Type { URLSessionRequestBuilder<T>.self }
    func getBuilder<T: Decodable>() -> RequestBuilder<T>.Type { ImageBuilder<T>.self }
}

func check(_ ok: Bool, _ what: String) {
    print(ok ? "ok   \(what)" : "FAIL \(what)")
    if !ok { exit(1) }
}

let config = OpenAPIClientAPIConfiguration(
    basePath: CommandLine.arguments[1],
    requestBuilderFactory: ImageBuilderFactory(),
    apiResponseQueue: DispatchQueue(label: "smoke")
)

do {
    _ = try await GamesAPI.apiV1GamesSlugGet(slug: "missing", apiConfiguration: config)
    check(false, "swift: a 404 throws")
} catch {
    guard case let .error(status, data, _, _) = error, let data else {
        check(false, "swift: a 404 carries its body")
        exit(1)
    }
    let body = try JSONDecoder().decode(ApiV1GamesGet400Response.self, from: data).error
    check(status == 404, "swift: status 404")
    check(body.code == .notFound, "swift: code NOT_FOUND")
    check(body.message == "No such game", "swift: message")
    check(body.details == .dictionary(["slug": .string("missing")]), "swift: details")
}

do {
    _ = try await GamesAPI.apiV1GamesSlugGet(slug: "future", apiConfiguration: config)
    check(false, "swift: an unknown-code 404 throws")
} catch {
    guard case let .error(_, data, _, _) = error, let data else {
        check(false, "swift: an unknown-code 404 carries its body")
        exit(1)
    }
    let body = try JSONDecoder().decode(ApiV1GamesGet400Response.self, from: data).error
    check(body.code == .unknownDefaultOpenApi, "swift: unknown code decodes as the unknown case")
}

let dir = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
try FileManager.default.createDirectory(at: dir, withIntermediateDirectories: true)
let original = dir.appendingPathComponent("original.png")
let display = dir.appendingPathComponent("display.jpg")
try Data([0x89, 0x50, 0x4E, 0x47]).write(to: original)
try Data([0xFF, 0xD8, 0xFF]).write(to: display)
let stored = try await UsersAPI.apiV1MeImagesKindPut(kind: .avatar, original: original, display: display, apiConfiguration: config)
check(stored.originalUrl == "image/png", "swift: original part is image/png")
check(stored.url == "image/jpeg", "swift: display part is image/jpeg")
