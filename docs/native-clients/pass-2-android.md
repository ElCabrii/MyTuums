# Native clients, pass 2: Android

This guide is for the coding agent building the Android app. Read all of it before
writing code. [AGENTS.md](../../AGENTS.md) and [CONTEXT.md](../../CONTEXT.md) still
apply to every repository change you make, including documentation and CI.

The program has four passes: [API and backend](pass-1-api-and-backend.md),
Android (this pass), [iOS](pass-3-ios.md) and [desktop](pass-4-desktop.md). The
Android app is the first client, so it also sets the patterns and the parity
checklist that the iOS and desktop passes follow.

## Goal

A Kotlin and Jetpack Compose app that covers the core MyTuums experience (scope
below), built entirely on the contract from pass 1, and ready for Google Play
internal testing. Server workarounds in the app are a defect: if the contract is
missing something, fix the backend additively or record the gap.

## Before you start

1. Confirm that pass 1 delivered. You need all of these:
   - docs/native-clients/contract.md;
   - the committed OpenAPI document and the generated constants file;
   - the test vectors (text tokenization, mentions, previews, length counting,
     banner framing);
   - `/api/v1` with bearer tokens, the authorize page and the code exchange;
   - FCM push registration and delivery;
   - `/.well-known/assetlinks.json` served from configuration.

   If something is missing, stop and report it. Do not rebuild backend pieces
   inside the app.

2. Read, in this order: the contract doc; this guide;
   [docs/product.md](../product.md), all of it, because it is the feature
   specification; [docs/security.md](../security.md) (Media, Privacy projection,
   Authentication and sessions); [TESTING_STRATEGY.md](../../TESTING_STRATEGY.md);
   and [apps/web/CONTEXT.md](../../apps/web/CONTEXT.md), to understand how the web
   behaves. You are porting behavior, not code.
3. Set up the local stack from [README.md](../../README.md) and
   [docs/operations.md](../operations.md#local-development), and check that
   `pnpm dev` serves the web app before you touch Android.

## Decisions already made

Deviate only with a reason recorded in the app's CONTEXT.md.

- **Location**: apps/android, a standalone Gradle project with the Gradle wrapper
  committed and a version catalog. No package.json, so pnpm and Turborepo ignore
  it and `pnpm verify` never needs an Android SDK.
- **Stack**: Kotlin, Jetpack Compose, Material 3, a single activity, Navigation
  Compose with type-safe routes, ViewModels exposing `StateFlow`, coroutines, and
  Hilt for dependency injection.
- **SDK levels**: minSdk 26; compile and target the latest stable API level that
  Google Play requires or newer.
- **Networking**: OkHttp and kotlinx.serialization. Generate models (and, if the
  generator output is clean, the client) from the committed OpenAPI document at
  build time with the generator and flags named in the contract doc. Configure
  JSON with `ignoreUnknownKeys = true` and map unknown enum values to an
  `UNKNOWN` case. Both are required by the contract's additive evolution: a
  server release must never crash an installed app.
- **Images**: Coil 3 using the app's OkHttp client. **Video playback**: Media3
  ExoPlayer with HLS. **Video upload**: a tus client on OkHttp running in
  WorkManager as foreground work, so long uploads survive the app going away.
- **Storage**: DataStore for preferences. Encrypt the session token with a key
  held in the Android Keystore (for example with Tink). Do not use
  androidx.security-crypto, which is deprecated. Room is optional in v1; use it
  only where it pays (drafts, the message cache).
- **Identity**: choose the application ID once (for example `com.mytuums.app`),
  because Play never allows changing it. Debug builds use a `.debug` suffix so they
  install beside release builds.
- **Build types per environment**: local development, preview and production base
  URLs come from build configuration, never from code. Cleartext HTTP is allowed
  only in the debug network security configuration and only for localhost.

## Repository integration

- Add apps/android build output to `.gitignore`: `build/`, `.gradle/`,
  `local.properties`, keystores and IDE files.
- `pnpm format` runs `prettier --write .` and would rewrite JSON, YAML and Markdown
  inside the Android tree. Add Android build output and any tool-owned JSON to
  `.prettierignore`.
- `scripts/check-docs.ts` walks every file except its `SKIP_DIRS`, which do not
  include `build` or `.gradle`. Add them, or docs checking slows down and scans
  generated files.
- Create apps/android/CONTEXT.md with the same headings as the other context
  files (Responsibility, Start here, Change map, Invariants, Verification), add it
  to `REQUIRED_DOCS` in `scripts/check-docs.ts`, and route to it from the
  Repository, Context routing and Verification matrix sections of
  [CONTEXT.md](../../CONTEXT.md).
- Add a CI workflow under `.github/workflows` with path filters: the Android tree,
  the OpenAPI document, the constants file, the test vectors and
  `apps/web/messages`. It runs formatting and static checks (ktlint or Spotless,
  Android lint), unit tests and an unsigned release build. Read the invariants in
  [.github/CONTEXT.md](../../.github/CONTEXT.md) first; the existing runner is
  self-hosted Linux.
- Signing: use Play App Signing. Keep the upload key and its passwords in CI
  secrets only. Release builds are minified with R8; keep the serialization rules
  that R8 needs.

## Scope

In the app for v1:

- sign-in and sign-out through the browser flow, device sessions, account deletion;
- the home feeds, including the ranked feed, discover, games and game pages,
  search, threads and post pages;
- composing posts, replies and quotes with text, images, animated GIFs and video;
  editing and deleting your own posts; likes, reposts, bookmarks;
- profiles, follows, follow requests, editing your profile including avatar and
  banner;
- notifications, and push;
- private messages: one-to-one and groups, message requests, image attachments,
  voice messages, read state, live updates;
- blocking and reporting (both stores require them for user-generated content);
- settings: language, theme, push, sessions, account deletion; links to the
  Terms, privacy policy and legal notice.

Opened in the browser for v1: registration details beyond the authorize page,
password reset, 2FA and passkey management, linked accounts, appeals, moderation
tools and the changelog. Revisit after v1.

No analytics or third-party trackers in v1. That keeps the Play data safety form
short and avoids a consent screen.

## Platform notes

### Sign-in and session

- Open the authorize URL in a Custom Tab with PKCE and `state`. The callback
  arrives as a verified App Link; check `state`, then exchange the code. Debug
  builds use the development redirect URI from the contract doc.
- Send `Authorization` only to the API origin's `/api/v1`, `/media` and
  `/events/messages`. Enforce it in one OkHttp interceptor that compares scheme
  and host exactly. Link card images and any other host never get the token.
- On 401, delete the token and return to the signed-out screen. On 426, show a
  blocking update screen that links to the Play listing. On a gate error, read
  account state and route to consent or onboarding.
- Startup: client configuration, then account state, then content.

### Lists and state

- Use Paging 3 for cursor pagination. Cursors are opaque; never parse them.
- Ranked feeds: pass snapshot and continuation tokens back unchanged. On
  `RANK_SNAPSHOT_INVALID`, offer a refresh rather than retrying with the same
  snapshot (the web's rule in `apps/web/src/lib/ranking.ts`).
- Optimistic likes, reposts, bookmarks and follows follow the web's behavior in
  `apps/web/src/atoms` and the rules in [docs/product.md](../product.md).
- Survive process death: restore navigation state and composer drafts.

### Text

- Render post text with the tokenization rules and prove them with the shared test
  vectors in unit tests. Mention autocomplete follows
  `apps/web/src/lib/composer-mentions.ts`.
- Length limits come from the constants file and are counted as UTF-16 code units
  after trimming, which is what Kotlin's `String.length` returns. The test vectors
  cover the trimming edge cases.

### Media

- Never upload original image bytes for posts or messages. Decode, apply the EXIF
  orientation to the pixels, downscale to the policy's maximum edge, re-encode
  without metadata, and shrink until the file fits the byte limit. Write a unit
  test that proves a GPS-tagged JPEG comes out with no metadata. The reference is
  `apps/web/src/lib/media.ts`.
- Profile images follow the policy's original plus display pair and the banner
  framing in `apps/web/src/lib/banner-frame.ts`.
- Animated GIFs follow the policy and `apps/web/src/lib/gif-pipeline.ts`.
- Video: check duration, dimensions and frame rate before upload, mirroring
  `apps/web/src/lib/video-preflight.ts` and its 60 fps tolerance. You may
  transcode with Media3 Transformer to fit the limits instead of refusing the
  file, if the output still passes the same checks. Upload with tus and resume
  after interruptions.
- Voice: record AAC in MP4 and respect the duration and size limits. Play every
  accepted format; ExoPlayer handles WebM/Opus.

### Push and realtime

- Ask for the notification permission (Android 13 and later) at a moment that
  explains itself, such as enabling notifications in settings, never at first
  launch.
- Register the FCM token after sign-in, again on token refresh, and unregister at
  sign-out. The push is a data message with no content: fetch the details with the
  stored token, then post a local notification. If the fetch fails, show the
  generic text.
- Create notification channels per kind (messages, social activity, moderation)
  so users can control them in system settings.
- Hold the event stream only while the app is in the foreground, using the
  lifecycle. Reconnect with jittered backoff and refetch after reconnecting.

### Deep links

- Declare App Links for the paths in the contract doc's deep-link table, with
  `autoVerify`. Unknown paths open in the browser.
- Verification works only against production; Google cannot reach preview.

### Localization, theme and accessibility

- Generate Android string resources from `apps/web/messages` (plus any app-only
  catalog the contract doc defines) in a Gradle task, converting `{param}`
  placeholders and plural keys. Support English and French and per-app language
  (Android 13 locale configuration).
- Light, dark and system themes, matching the web's palette. Use the icons in
  `apps/web/public`, including the monochrome icon for themed launcher icons.
- Edge-to-edge layout and predictive back, as current target API levels require.
- TalkBack labels on every control and image, support for large font scales, and
  touch targets of at least 48 dp.

### Local development

- With the emulator, run `adb reverse` for the web origin and Worker ports listed
  in the contract doc (5173 and 3001 at the time of writing), so `localhost` in the
  emulator reaches the host.
- Use accounts created through the web app; never commit credentials.

## Google Play requirements

- The data safety form must match what the app does. Without analytics it stays
  short; personal data is still collected (account, posts, messages, media).
- Account deletion in the app and a public web URL for deletion requests.
- User-generated content policy: reporting, blocking and enforceable Terms, which
  MyTuums already has; the app must expose them.
- The target API level requirement, the content rating questionnaire, the privacy
  policy URL, and the notification permission rules.

## Tests

Follow [TESTING_STRATEGY.md](../../TESTING_STRATEGY.md#rules-for-coding-agents):
test invariants and contracts, not every function.

- Unit tests (JVM): the shared test vectors, the token interceptor's host rule,
  error-code routing, unknown enum and field tolerance, the media re-encode
  (metadata removed, orientation applied, limits met), and the video preflight.
- A few Compose UI tests for flows that can break silently: sign-in callback
  handling and the composer's attachment limits.
- Do not test the server again from the app. Its behavior is covered in
  `packages/api` and `e2e/tests/api`.

## Handoff

Before you finish:

- Write apps/android/CONTEXT.md: structure, build variants, how the client is
  generated, how strings are generated, how to run locally, verification
  commands, and the invariants above.
- Create docs/native-clients/parity.md: every screen and behavior in scope, with
  its status on Android and empty iOS and desktop columns. Passes 3 and 4 fill
  their columns, so make the rows specific ("ranked feed refresh on expired
  snapshot", not "feeds").
- Update the contract doc with every gap you found and how you resolved it.
- Report what the release process still needs from a human: the Play Console
  listing, the upload key, the data safety form and the content rating.

## Pitfalls

- Chrome may not hand an automatic redirect to an app. The authorize page ends
  with a button press for that reason; do not "fix" it by redirecting
  automatically.
- Apply the EXIF orientation before removing metadata, or portrait photos upload
  sideways.
- `pnpm docs:check` rejects backticked paths that do not exist and pnpm commands
  that are not real scripts. That includes the docs you add under apps/android.
- If you change the backend, the full repository rules apply: tests at the lowest
  layer, contract doc and OpenAPI document regenerated, `pnpm verify` green.
