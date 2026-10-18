# Native clients, pass 3: iOS

This guide is for the coding agent building the iOS app. Read all of it before
writing code. [AGENTS.md](../../AGENTS.md) and [CONTEXT.md](../../CONTEXT.md) still
apply to every repository change you make, including documentation and CI.

The program has four passes: [API and backend](pass-1-api-and-backend.md),
[Android](pass-2-android.md), iOS (this pass) and [desktop](pass-4-desktop.md).
The Android app came first. Reuse its decisions where the platforms agree, and
diverge where iOS conventions or App Review require it.

> **Deferred (2026-10-18).** There is no Apple Developer Program membership
> yet, and it is not worth its yearly cost for now. Without it the app cannot
> reach TestFlight or the App Store, and it cannot use push notifications,
> associated domains (the https sign-in callback) or Sign in with Apple. Do not
> start this pass until the account exists; iPhone users use the web app
> added to the Home Screen, which gets browser notifications. The desktop pass
> does not depend on this one.

## Goal

A Swift and SwiftUI iPhone app with the same v1 scope as Android, built entirely
on the pass 1 contract, and ready for TestFlight. Server workarounds in the app
are a defect: if the contract is missing something, fix the backend additively or
record the gap.

## Before you start

1. **You need macOS with a current Xcode.** iOS apps cannot be built, signed or
   tested on Linux. If you are running on Linux, stop and say so; do not write an
   app you cannot compile.
2. Confirm that pass 1 delivered everything the [Android guide](pass-2-android.md#before-you-start)
   lists, plus the iOS pieces:
   - Sign in with Apple on the web;
   - the Apple association file at `/.well-known/apple-app-site-association`;
   - the push channel recorded in the contract doc (APNs directly, or through FCM);
   - the decision on WebM/Opus voice playback.

   If something is missing, stop and report it.

3. Read, in this order: docs/native-clients/contract.md;
   docs/native-clients/parity.md and apps/android/CONTEXT.md from pass 2; this
   guide; [docs/product.md](../product.md); [docs/security.md](../security.md)
   (Media, Privacy projection, Authentication and sessions); and
   [TESTING_STRATEGY.md](../../TESTING_STRATEGY.md).

## Decisions already made

Deviate only with a reason recorded in the app's CONTEXT.md.

- **Location**: apps/ios. Generate the Xcode project from a checked-in spec
  (XcodeGen or Tuist) so that no hand-merged project file lives in git. Put most
  code in local Swift packages (networking, models, features) so it builds and
  tests without the app target.
- **Stack**: Swift 6 with strict concurrency, SwiftUI, the Observation framework
  and `NavigationStack`. UIKit only where SwiftUI falls short.
- **Minimum iOS**: iOS 17. If the contract doc chose an https sign-in callback,
  the minimum is iOS 17.4, where `ASWebAuthenticationSession` gained https
  callbacks.
- **Devices**: iPhone first. Let SwiftUI adapt to iPad where it costs little. Opt
  out of running on Apple silicon Macs until it has been tested, because the
  desktop app covers macOS.
- **Networking**: swift-openapi-generator with the URLSession transport, run as a
  build plugin over the committed OpenAPI document. SwiftPM plugins read the
  document from the target's directory, so add a copy or symlink step and a check
  that it matches the committed source. Check how the generator decodes an
  unknown enum value. If it throws, model those fields so unknown values decode
  (for example as raw strings with typed accessors): a server release must never
  crash an installed app.
- **Images**: Nuke (or Kingfisher) on a URLSession configuration that adds the
  bearer token for the API origin only. `AsyncImage` cannot add headers.
- **Video**: AVPlayer for HLS playback. Upload with tus from a file through a
  background URLSession, so uploads continue when the app is suspended.
- **Storage**: the session token in the Keychain with
  `kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, in an access group shared
  with the Notification Service Extension. Nothing secret in `UserDefaults`.
- **Identity**: choose the bundle ID once (for example `com.mytuums.app`). It must
  match the Apple association file and the Sign in with Apple configuration.

## Repository integration

- Ignore build output and user state: `DerivedData`, `.build`, `xcuserdata` and
  the generated Xcode project if you generate it at build time.
- `pnpm format` would rewrite asset catalog `Contents.json` files and other JSON
  in the tree, which Xcode then rewrites again. Add the iOS tree's tool-owned
  files to `.prettierignore`.
- Add `.build` and `DerivedData` to `SKIP_DIRS` in `scripts/check-docs.ts`.
- Create apps/ios/CONTEXT.md with the standard context headings, add it to
  `REQUIRED_DOCS` in `scripts/check-docs.ts`, and route to it from
  [CONTEXT.md](../../CONTEXT.md).
- CI needs a macOS runner (GitHub-hosted or a self-hosted Mac); the existing
  runner is Linux. Add a path-filtered workflow under `.github/workflows` that
  builds, runs SwiftLint or swift-format, and runs unit tests on a simulator.
- Signing and upload: use an App Store Connect API key held in CI secrets, with
  Xcode-managed signing or fastlane match. No certificates, profiles or keys in
  the repository.

## Scope

The same in-app and in-browser split as the [Android scope](pass-2-android.md#scope).
Use the parity checklist as the list of record and fill in its iOS column as you
go.

## Platform notes

### Sign-in and session

- Use `ASWebAuthenticationSession` with PKCE and `state`, with the callback the
  contract doc names. Leave `prefersEphemeralWebBrowserSession` off so an existing
  Safari sign-in can be reused.
- Sign in with Apple must be available. It is already offered on the authorize
  page. If pass 1 also enabled ID-token sign-in, a native
  `ASAuthorizationAppleIDButton` gives a better first impression in App Review.
  Either way, follow Apple's button guidelines.
- Send `Authorization` only to the API origin's `/api/v1`, `/media` and
  `/events/messages`. Enforce it in one place.
- On 401, delete the token and show the signed-out screen. On 426, show a blocking
  update screen that links to the App Store. On a gate error, read account state
  and route to consent or onboarding.

### Text

- Swift's `String.count` counts grapheme clusters, not what the server counts.
  Count `utf16.count` after trimming exactly as the server does, and prove it with
  the shared test vectors.
- Render post text with the tokenization rules and test it with the vectors.

### Media

- Pick with `PhotosPicker`. Never upload original bytes for posts or messages.
  Decode with ImageIO, apply the orientation to the pixels (thumbnail creation
  with transform does this), resize to the policy's maximum edge, and encode JPEG
  through `CGImageDestination` without copying source properties. HEIC input
  becomes JPEG. Write a test that proves a GPS-tagged HEIC comes out with no
  metadata.
- Profile images follow the policy's original plus display pair and the banner
  framing math from the test vectors.
- Video: check duration, dimensions and frame rate first. `nominalFrameRate` is an
  estimate; mirror the web's container-based check and its tolerance
  (`apps/web/src/lib/video-frame-rate.ts`). iPhones record 4K and HEVC, so
  transcode with AVFoundation to fit the limits instead of refusing the file.
- Voice: record AAC in MP4 with AVAudioRecorder. AVPlayer cannot play WebM, which
  is what most web voice messages are. Implement the playback strategy from the
  contract doc and test it with a real web-recorded file.

### Push

- Ask for notification permission when the user enables notifications, not at
  first launch.
- Register for remote notifications after sign-in and send the token through the
  push registration procedure, using the channel the contract doc chose.
  Unregister at sign-out.
- Add a Notification Service Extension. It reads the token from the shared
  Keychain group, fetches the item named in the payload, and rewrites the title
  and body. If the fetch fails or runs out of time, it leaves the generic
  localized text in place. Keep it small: extensions have tight memory and time
  limits.
- Set the badge from the unread counts, and clear it when they reach zero.

### Realtime, deep links and lifecycle

- Hold the event stream only while the app is active. Reconnect with jittered
  backoff and refetch after reconnecting. iOS suspends background sockets.
- Add the associated domains entitlement with `applinks:` for the deep-link paths
  in the contract doc. Unknown paths open in Safari. Verification needs
  production; for other hosts use developer mode (`?mode=developer`) on a test
  device.
- Restore navigation and composer drafts after the app is terminated.

### Localization, theme and accessibility

- Generate a String Catalog from `apps/web/messages` (plus any app-only catalog
  the contract doc defines) in a build step, converting `{param}` placeholders and
  plural keys. English and French, following the device language with the
  per-app language setting.
- Light, dark and system appearance, matching the web's palette. App icon from
  `apps/web/public`.
- VoiceOver labels on every control and image, Dynamic Type up to the largest
  accessibility sizes, and Reduce Motion respected.

### Local development

- The simulator shares the Mac's network, so `localhost` reaches the local stack
  directly. Allow plain HTTP for localhost only, and only in debug builds.
- Use accounts created through the web app; never commit credentials.

## App Review requirements

Missing any of these is a likely rejection:

- **4.8 Login services**: Sign in with Apple, or an equivalent, alongside Google,
  Discord and Twitch.
- **5.1.1(v) Account deletion**: deletion can be started in the app. When the
  account uses Sign in with Apple, revoke the Apple token on deletion (pass 1).
- **1.2 User-generated content**: report content, block users, Terms that forbid
  abuse, and published contact information.
- A privacy manifest (`PrivacyInfo.xcprivacy`) declaring required-reason API use,
  such as `UserDefaults`, and no tracking. App Privacy answers that match it.
  Without third-party tracking, no App Tracking Transparency prompt is needed.
- Export compliance: standard HTTPS only, declared in the Info.plist.
- A demo account for reviewers, entered in App Store Connect and never committed.

## Tests

- Unit tests in the Swift packages: the shared test vectors, UTF-16 length
  counting, the token host rule, error-code routing, unknown enum tolerance, the
  image re-encode (metadata removed, orientation applied, limits met), the video
  preflight, and WebM voice playback.
- A few UI tests for the sign-in callback and the composer's attachment limits.
- Do not test the server again from the app.

## Handoff

- Write apps/ios/CONTEXT.md: project generation, packages, schemes and
  configurations, client and string generation, local running, verification
  commands, signing, and the invariants above.
- Fill the iOS column of docs/native-clients/parity.md.
- Update the contract doc with every gap you found and how you resolved it.
- Report what still needs a human: the Apple Developer account and team, App Store
  Connect records, APNs or Firebase keys, the privacy answers and the review notes.

## Pitfalls

- Apply orientation before dropping metadata, or photos upload rotated.
- Do not count characters with `String.count`.
- A Notification Service Extension cannot read the token unless the app and the
  extension share a Keychain access group.
- Universal links do not open the app when the user is already on the same domain
  in Safari, and they never verify against preview.
- If you change the backend, the full repository rules apply, and the OpenAPI
  document and contract doc must be regenerated and updated.
