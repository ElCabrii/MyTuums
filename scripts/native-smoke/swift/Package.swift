// swift-tools-version:6.0
import PackageDescription

// /repo is where scripts/generate-native-clients.sh mounts the checkout.
let package = Package(
    name: "smoke",
    dependencies: [.package(path: "/repo/clients/swift")],
    targets: [
        .executableTarget(name: "smoke", dependencies: [.product(name: "OpenAPIClient", package: "swift")]),
    ],
    swiftLanguageModes: [.v6]
)
