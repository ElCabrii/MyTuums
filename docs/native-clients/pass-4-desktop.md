# Native clients, pass 4: desktop

This guide is for the coding agent building the desktop app. Read all of it before
writing code. [AGENTS.md](../../AGENTS.md) and [CONTEXT.md](../../CONTEXT.md) still
apply to every repository change you make, including documentation and CI.

The program has four passes: [API and backend](pass-1-api-and-backend.md),
[Android](pass-2-android.md), [iOS](pass-3-ios.md) and desktop (this pass). The
mobile apps came first. Reuse their decisions where they fit a desktop, and treat
the parity checklist as the list of record.

> **Without iOS (2026-10-18).** Pass 3 is deferred until there is an Apple
> Developer Program membership, so this pass may follow Android directly. Where
> this guide reads iOS material (apps/ios/CONTEXT.md, iOS parity columns), use
> what exists and skip the rest. Ship macOS builds unsigned and not notarized
> until the account exists, and say in the release notes how to open them;
> Linux and Windows are unaffected.

## Goal

A Rust desktop app for Linux, Windows and macOS with a native UI (no webview, no
embedded browser engine), covering the same v1 scope as the mobile apps where it
makes sense on a desktop, built entirely on the pass 1 contract and shipped as
signed, auto-updating installers. Server workarounds in the app are a defect: if
the contract is missing something, fix the backend additively or record the gap.

## Before you start

1. Confirm that pass 1 delivered what the [Android guide](pass-2-android.md#before-you-start)
   lists. The desktop specifically needs:
   - the loopback redirect URI for the desktop client ID;
   - the `notification` event on the event stream;
   - a per-user connection cap high enough for a desktop that stays connected.

   If something is missing, stop and report it.

2. Read, in this order: docs/native-clients/contract.md;
   docs/native-clients/parity.md; apps/android/CONTEXT.md and apps/ios/CONTEXT.md;
   this guide; [docs/product.md](../product.md); [docs/security.md](../security.md)
   (Media, Privacy projection, Authentication and sessions); and
   [TESTING_STRATEGY.md](../../TESTING_STRATEGY.md).

## Decisions already made

Deviate only with a reason recorded in the app's CONTEXT.md.

- **Location**: apps/desktop, a Cargo workspace with a committed `Cargo.lock` and a
  pinned toolchain (`rust-toolchain.toml`). No package.json, so `pnpm verify` never
  needs Rust.
- **Crates**, split so the core never depends on the UI:
  - an API crate: models and requests for the client surface;
  - a core crate: sign-in, token storage, the HTTP client, the event stream, the
    media pipeline, tus uploads, translations and caching;
  - an app crate: the UI, windows, tray and notifications.

  A UI-free core could later back other clients through UniFFI. Do not retrofit
  the Android or iOS apps in this pass.

- **Targets for v1**: Linux x86_64 (Wayland and X11), Windows 10 and 11 x64, and
  macOS 13 or later on Apple silicon and Intel.
- **HTTP**: reqwest with rustls, one client that adds the bearer token for the API
  origin's `/api/v1`, `/media` and `/events/messages` only.
- **No unsafe code** in the app's own crates unless a dependency boundary forces
  it, and then isolated and commented.

### The UI toolkit is your first task

The toolkit decides much of what follows and is expensive to change, so choose it
with a short spike before building features. Build the same two screens in the
two strongest candidates: a scrolling feed with images and long text, and a
composer with emoji, IME input and attachments. Judge them on:

- text: shaping, emoji, bidirectional user content, selection and copy;
- input methods (IME) on all three systems;
- accessibility: screen reader support (AccessKit or platform APIs) and full
  keyboard navigation;
- virtualized lists that stay smooth with thousands of rows;
- images and animated GIFs, HiDPI and fractional scaling;
- theming, system dark mode, window decorations and a tray icon;
- maturity, release cadence and license.

Slint and iced are the usual candidates; check their current state rather than
trusting this guide. Record the comparison and the decision in the app's
CONTEXT.md before writing feature code.

### Video playback

There is no mature pure-Rust HLS player. Choose one of these and record why:

- GStreamer through its Rust bindings (playbin handles HLS), bundled on Windows
  and macOS;
- libmpv through Rust bindings, bundled the same way;
- for v1 only, a poster frame that opens the post in the default browser.

Whatever you choose, playback uses the same signed playback URLs the API issues to
the web.

## Repository integration

- Add `target/` to `.gitignore` and `.prettierignore`, and add `target` to
  `SKIP_DIRS` in `scripts/check-docs.ts`. A Cargo target directory holds hundreds
  of thousands of files, and docs checking would walk all of them.
- Create apps/desktop/CONTEXT.md with the standard context headings, add it to
  `REQUIRED_DOCS` in `scripts/check-docs.ts`, and route to it from
  [CONTEXT.md](../../CONTEXT.md).
- CI: a path-filtered workflow under `.github/workflows` running
  `cargo fmt --check`, `cargo clippy` with warnings denied, `cargo test` and
  `cargo deny` (advisories and licenses) on Linux, Windows and macOS. The existing runner is
  self-hosted Linux; Windows and macOS need hosted runners. Build release
  artifacts on tags only.
- Packaging and updates: a tool such as cargo-dist or cargo-packager producing an
  AppImage or Flatpak plus a .deb on Linux, an MSI on Windows and a .dmg on macOS.
  Updates must be signed, and the app verifies the signature before installing.
- Signing: macOS needs a Developer ID certificate and notarization (the Apple
  Developer account from pass 3, not yet held: see the note at the top). Windows needs a code-signing certificate or a
  signing service, or SmartScreen warns every user. Keys live in CI secrets only.

## Scope

The [Android scope](pass-2-android.md#scope) applies, with these desktop changes:

- No push while the app is closed. While it runs (including minimized to the
  tray), the event stream drives system notifications and the unread badge. Say
  plainly in settings that closing the app stops notifications.
- Keyboard first: shortcuts for compose, search, navigation and send; full
  keyboard reachability.
- Multiple windows are optional in v1. One window with a sidebar is enough.
- Drag and drop and paste for images and videos in the composer and in messages.

## Platform notes

### Sign-in and session

- Use the loopback flow (RFC 8252): bind `127.0.0.1` on port 0, open the authorize
  URL in the default browser with PKCE and `state`, accept exactly one callback on
  the fixed path, answer it with a short "you can close this tab" page, then close
  the listener. Time out after a few minutes.
- Store the token in the operating system's credential store (the keyring crate
  covers Keychain, Credential Manager and Secret Service). If no store is
  available, keep the session in memory and tell the user they will sign in again
  next launch. Never fall back to a plaintext file.
- On 401, delete the token. On 426, show the update prompt and run the updater.

### Text

- Rust's `str::len` counts bytes and `chars().count()` counts code points; the
  server counts UTF-16 code units after trimming. Use `encode_utf16().count()`
  after the same trimming, and prove it with the shared test vectors.
- Render post text with the tokenization rules, tested with the same vectors.

### Media

- Never upload original image bytes for posts or messages. Decode, apply the EXIF
  orientation to the pixels, resize to the policy's maximum edge, re-encode
  without metadata, and shrink until the file fits the byte limit. Check which
  formats the web emits and what the encoder crates support before choosing
  (for example, some pure-Rust WebP encoders are lossless only). Prove with a test
  that a GPS-tagged JPEG comes out with no metadata.
- The video preflight in `apps/web/src/lib/video-frame-rate.ts` parses containers
  directly, so it ports to Rust line by line. Port it with its tolerance and its
  tests. Upload with tus and resume after interruptions.
- Voice: record AAC in MP4 if the chosen media stack can encode it, otherwise
  follow the contract doc's guidance. Play every accepted format, including WebM
  and Opus from web users.

### Notifications and realtime

- Keep one event-stream connection while the app runs. Reconnect with jittered
  backoff after each 10-minute end of stream, and refetch after reconnecting.
- Show system notifications for messages and the `notification` event. Respect
  the operating system's focus and do-not-disturb modes. Clicking a notification
  opens the matching screen.

### Localization, theme and accessibility

- Embed `apps/web/messages` (and any app-only catalog) at build time and format
  with the placeholder and plural rules from the contract doc, using CLDR plural
  rules for English and French. Follow the system locale with an in-app override.
- Light, dark and system themes, matching the web's palette.
- Screen reader labels, keyboard focus order and visible focus rings everywhere.

### Local development

- Point the app at the local stack from the contract doc. Plain HTTP is allowed for
  localhost in debug builds only.
- Use accounts created through the web app; never commit credentials.

## Tests

- Unit tests in the core crate: the shared test vectors, UTF-16 length counting,
  the token host rule, error-code routing, unknown field and enum tolerance, the
  loopback callback (wrong `state`, a second request, timeout), the image
  re-encode and the ported video preflight.
- Keep UI tests minimal and toolkit-appropriate.
- Do not test the server again from the app.

## Handoff

- Write apps/desktop/CONTEXT.md: crate layout, the toolkit decision and spike
  notes, the video decision, how models are generated or kept in sync with the
  OpenAPI document, translations, local running, verification commands,
  packaging, signing and updates.
- Fill the desktop column of docs/native-clients/parity.md.
- Update the contract doc with every gap you found and how you resolved it.
- Report what still needs a human: signing certificates, notarization
  credentials, update hosting and keys.

## Pitfalls

- Secret Service is missing on some Linux desktops and in most headless sessions.
  Handle it as described above instead of crashing.
- Do not send the bearer token to link card images or any other host.
- Apply orientation before dropping metadata.
- If no OpenAPI generator handles the document cleanly, hand-write the requests,
  but derive or check the models against the committed document in a test so they
  cannot drift.
- If you change the backend, the full repository rules apply, and the OpenAPI
  document and contract doc must be regenerated and updated.
