# Native clients, pass 1: API and backend

This guide is for the coding agent running pass 1 of the native client program.
Read all of it before changing code. It does not replace [AGENTS.md](../../AGENTS.md)
or [CONTEXT.md](../../CONTEXT.md): their workflow, guardrails and completion rules
apply to every change in this pass.

## The program

| Pass | Delivers                                                                   | Depends on                 |
| ---- | -------------------------------------------------------------------------- | -------------------------- |
| 1    | A backend contract, sign-in, push, realtime and account lifecycle for apps | nothing                    |
| 2    | [Android app](pass-2-android.md) in Kotlin and Jetpack Compose             | pass 1                     |
| 3    | [iOS app](pass-3-ios.md) in Swift and SwiftUI                              | pass 1, pass 2 recommended |
| 4    | [Desktop app](pass-4-desktop.md) in Rust with a native (non-webview) UI    | pass 1                     |

Pass 1 is the only pass that should change the server substantially. Passes 2 to 4
should be client work plus small, additive backend fixes. Anything left undone here
gets built three times, or worked around three different ways.

### Terms

- **App client**: the Android, iOS or desktop app. The program is called "native
  clients", but the repository already uses "native" for the Cloudflare-native
  runtime (for example `apps/server/src/native-http.test.ts` and "native artifact
  tests"). In code and identifiers, say "app client" or name the platform. Never
  use a bare `native` for this work.
- **Client surface**: the HTTP API that app clients call. This pass creates it.
- **Contract doc**: docs/native-clients/contract.md, which this pass creates.
  Passes 2 to 4 read it first and treat it as the source of truth.

## Read first

1. [AGENTS.md](../../AGENTS.md), [CONTEXT.md](../../CONTEXT.md) and
   [TESTING_STRATEGY.md](../../TESTING_STRATEGY.md).
2. [docs/architecture.md](../architecture.md): HTTP route order and access gates,
   oRPC context, Auth and sessions, Media, Ranked feeds.
3. [docs/security.md](../security.md), all of it. It states the guarantees that a
   new kind of caller must not weaken.
4. [docs/product.md](../product.md): accounts, private messages, notifications.
5. [docs/browser-notifications.md](../browser-notifications.md).
6. The owning contexts: [packages/api](../../packages/api/CONTEXT.md),
   [packages/auth](../../packages/auth/CONTEXT.md),
   [packages/db](../../packages/db/CONTEXT.md),
   [apps/server](../../apps/server/CONTEXT.md),
   [apps/server/worker](../../apps/server/worker/CONTEXT.md),
   [apps/web](../../apps/web/CONTEXT.md) and [.github](../../.github/CONTEXT.md).

## Where things stand

These facts were checked against release 0.6.2. Re-check anything you rely on; the
code wins over this guide.

### API

- `packages/api/src/router.ts` exports `appRouter` with the groups `me`, `post`,
  `user`, `game`, `search`, `notification`, `push`, `message`, `moderation` and
  `video`. There are about 82 handlers and 79 `.input()` Zod schemas, but no
  `.output()` schema at all. Response shapes exist only as inferred TypeScript
  types, so there is no machine-readable response contract.
- The only transport is oRPC's RPC protocol at `/rpc`, mounted in
  `apps/server/worker/api.ts` with `RPCHandler`, a CORS plugin limited to the web
  origin and `SimpleCsrfProtectionHandlerPlugin` (the `X-CSRF-Token` header). The
  RPC wire format is oRPC-specific. App clients should not speak it.
- Installed: `@orpc/server` and `@orpc/client` 1.14.13 and Zod 4. Neither
  `@orpc/openapi` nor `@orpc/zod` is installed.
- The gates in `packages/api/src/procedures.ts` throw `FORBIDDEN` with message
  constants (`LEGAL_CONSENT_REQUIRED_MESSAGE`, `ONBOARDING_REQUIRED_MESSAGE`). The
  web branches on message strings: `isSnapshotExpiredError` in
  `apps/web/src/lib/ranking.ts` compares `error.message` with
  `RANK_SNAPSHOT_INVALID_MESSAGE`. There are no stable machine-readable error codes.
- `me` is a `protectedProcedure`, so a session that still owes legal consent or
  onboarding cannot read its own account. It only receives `FORBIDDEN`.
- Client-relevant limits live in `packages/api/src/constants.ts` (`POST_*`,
  `VIDEO_*`, `MESSAGE_*`). The web imports them directly. Apps cannot.
- Text limits are Zod `.trim().max(n)` checks, so they count UTF-16 code units
  after JavaScript's `trim()`. Kotlin happens to match; Swift and Rust do not by
  default.

### Auth

- Better Auth 1.6.25, pinned exactly as one family in the workspace catalog
  (`pnpm-workspace.yaml`). It is configured in `packages/auth/src/index.ts` with
  the username, admin, twoFactor, passkey, oneTap, lastLoginMethod and i18n
  plugins. `trustedOrigins` is the web origin only. The passkey `rpID` and
  `origin` are the web's.
- The session cookie cache is disabled on purpose so that revocation is immediate.
  Session lifetime uses Better Auth's defaults (seven days, refreshed daily).
- Password sign-up issues no session until the email is verified.
- Social providers in `packages/auth/src/social.ts`: Google, Discord and Twitch.
  There is no Apple provider, although `@better-auth/core` ships one.
- Installed but unused Better Auth plugins include bearer, one-time-token, jwt,
  device-authorization and oidc-provider.
- The Worker detects sessions by cookie only. `hasSessionCookie` in
  `apps/server/src/worker-request-handler.ts` looks for `better-auth.session_token`
  before resolving a session for large RPC admission, `/media`,
  `/events/messages` and the page gate. A request that carries only an
  `Authorization: Bearer` header is anonymous on all of them.
- There is no self-serve account deletion. The Terms ask users to email
  contact@mytuums.com.

### HTTP routing

`apps/server/src/worker-request-handler.ts` routes in this order: `/api/auth`,
`/rpc`, `/media`, a 404 for every other `/api` and `/rpc` path, `/events/messages`,
then GET and HEAD only, then the page gate.

- A new `/api/v1` surface must sit before the reserved `/api` 404.
- `assetPath` treats extension-less paths as pages. The Apple association file
  (`/.well-known/apple-app-site-association`) has no extension, so today it is
  page-gated and a signed-out request is redirected to `/login`. Apple requires a
  direct 200 JSON response with no redirect.
- Preview sits behind Cloudflare Access; only production is public. Google and
  Apple cannot fetch association files from preview.
- In local development the web origin is `http://localhost:5173` and the Worker
  listens on port 3001. `apps/web/vite.config.ts` proxies `/rpc`, `/api/auth`,
  `/media` and `/events` only.

### Realtime

- `apps/server/worker/message-hub.ts` runs one `MessageHub` Durable Object per
  user. Frames are `event: <kind>` plus `data: <json>`; the kinds are `message`,
  `read`, `conversation`, `unread` and `revoked`. The web listens to named events
  only (`apps/web/src/hooks/use-message-events.ts`), so a new kind is safe to add.
- `MAX_CONNECTIONS` is 3 per user and a fourth connection closes the oldest. A
  stream ends after 10 minutes; that bound is the reauthorization cadence. Two
  browser tabs, a phone and a desktop app would keep evicting each other.

### Push

- Web Push only. `push_subscription` in `packages/db/src/schema/app.ts` has `id`,
  `user_id`, `session_id` (unique, cascades from the session), `endpoint` (unique)
  and `application_server_key` (not null).
- `push_delivery` rows are written by the trigger in
  `packages/db/drizzle-d1/0014_push_delivery_trigger.sql` when a notification is
  inserted, and are keyed by notification.
- `packages/api/src/push-delivery.ts` leases up to 25 deliveries per run of the
  once-a-minute maintenance Workflow in `apps/jobs`. VAPID signing (ES256 through
  Web Crypto) is in `packages/api/src/web-push.ts`. The `push` procedures are
  gated on `context.webPushPublicKey`.
- Private messages are never pushed. Payloads are generic: no private content,
  actor names or previews leave the server through push.

### Media

- Post attachments carry no EXIF or GPS data only because the web re-encodes them
  on a canvas (`apps/web/src/lib/media.ts`). The server sniffs and bounds the
  bytes but does not strip metadata. An app that uploads original bytes leaks the
  photo's location.
- Video uses Cloudflare Stream with tus uploads (`apps/web/src/lib/video-upload.ts`),
  a 60 fps preflight (`apps/web/src/lib/video-frame-rate.ts` and
  `apps/web/src/lib/video-preflight.ts`) and the `VIDEO_*` limits.
- Voice messages: the server accepts WebM, MP4/M4A, Ogg, MP3, AAC and WAV
  (`packages/api/src/message-media.ts`). The web recorder prefers
  `audio/webm;codecs=opus` (`apps/web/src/lib/voice-recorder.ts`). AVPlayer on iOS
  and macOS cannot play WebM.

### Rules the web implements only in TypeScript

Each app must reproduce these, so they need a portable form:

- linkified text and the first link that drives link cards:
  `apps/web/src/components/linked-text.tsx`
- composer mention detection: `apps/web/src/lib/composer-mentions.ts`
- animated GIF processing: `apps/web/src/lib/gif-pipeline.ts`
- banner framing: `apps/web/src/lib/banner-frame.ts`
- ranked feed snapshots: `apps/web/src/lib/ranking.ts`
- message previews: `apps/web/src/lib/message-preview.ts`
- image re-encoding: `apps/web/src/lib/media.ts`

### Translations

The catalogs are `apps/web/messages/en.json` and `apps/web/messages/fr.json`, an
inlang project configured in `apps/web/project.inlang/settings.json`. Keys are
flat, placeholders use `{param}`, and plural forms are separate suffixed keys.
Inspect the files for the exact convention before documenting it.

## Decisions already made

Deviate only with a recorded reason in the contract doc.

1. **One router, two encodings.** Mount oRPC's `OpenAPIHandler` at `/api/v1` over
   the same `appRouter`. The web stays on `/rpc`. One router means one set of
   handlers, gates and tests; the client surface is a second encoding, not a
   second API. Default POST-per-procedure routing is fine. Stable operation IDs
   matter more than REST style, because generated method names come from them.
2. **Bearer only on the client surface.** `/api/v1` ignores cookies (strip the
   `Cookie` header before session resolution), accepts only
   `Authorization: Bearer`, and sends no CORS headers. That removes CSRF from the
   surface by construction and stops any web page from using it with ambient
   credentials. `/media` and `/events/messages` accept either a cookie (web) or a
   bearer token (apps).
3. **Sign-in happens in the system browser.** The app opens the web origin, the
   user signs in there with any existing method, and the web hands a one-time
   code back to the app, which exchanges it with PKCE (the RFC 8252 pattern).
   Passwords, passkeys, 2FA and every social provider keep working with no
   per-platform reimplementation, passkeys keep the web's `rpID`, and the app
   never sees a password. Do not adopt the oidc-provider plugin: this is one
   first-party flow, not a general OAuth server.
4. **Every app sign-in creates its own Better Auth session.** Revocation, bans,
   sign-out cascades and the push cascade then work unchanged, and each device
   appears in a session list.
5. **Tokens are issued only by the code exchange.** If you enable Better Auth's
   bearer plugin, make sure its `set-auth-token` response header never reaches
   browser JavaScript on the web origin. Today an XSS cannot read the HttpOnly
   session cookie; a readable token header would undo that.
6. **Additive evolution within v1.** Add fields, procedures and enum values.
   Never remove, rename or retype. Clients must tolerate unknown fields and
   unknown enum values, and the contract doc says so. A breaking change means
   `/api/v2` alongside v1.
7. **Clients identify themselves.** Apps send a client header carrying platform,
   version and build. The server can refuse versions below a per-platform minimum
   with HTTP 426 and a stable error code. Minimums are configuration, not code.
   The web sends no such header and is never refused.
8. **Push stays private.** Nothing private goes to Google or Apple. Rich
   notifications come from the app fetching details with its own token after the
   push arrives.
9. **Shared rules ship as data.** The OpenAPI document, a generated constants
   file, the message catalogs and test vectors. Apps should not have to transcribe
   a rule by reading TypeScript when a generated artifact can carry it.

## Work plan

Land each milestone as its own commit series that passes `pnpm verify` on its
own. M1 and M2 underpin everything else; the rest can be reordered.

### M1. Machine-readable contract

- Add `@orpc/openapi` and `@orpc/zod` at exactly the installed `@orpc/server`
  version. Check `@orpc/zod`'s exports for its Zod 4 converter entry point.
- Add an `.output()` schema to every procedure, derived from what the handler
  returns. Tighten handler return types to satisfy the schema rather than
  loosening the schema to `z.unknown()`.
- Model unions as discriminated unions with a literal `kind` or `type` field.
  Kotlin, Swift and Rust generators handle those well and untagged unions badly.
- The OpenAPI serializer turns dates into ISO 8601 strings. Check that no handler
  returns `bigint`, `Map`, `Set`, class instances or `undefined` inside arrays.
- Give every error a client must branch on a stable code in the error's `data`,
  for example `LEGAL_CONSENT_REQUIRED`, `ONBOARDING_REQUIRED`,
  `RANK_SNAPSHOT_INVALID`, `RATE_LIMITED`, `CLIENT_UPGRADE_REQUIRED` and
  `ACCOUNT_BANNED`. Keep the existing messages so the web keeps working, then
  move the web's message comparisons to codes. Find them with `rg "ORPCError\("`
  and `rg "error.message ==="`.
- Mount the handler at `/api/v1` in `apps/server/worker/api.ts` and route it in
  `apps/server/src/worker-request-handler.ts` with the same declared and actual
  body bounds, large-body admission, rate limiting and request IDs as `/rpc`.
  File inputs become `multipart/form-data` in OpenAPI; confirm they are still
  bounded before parsing.
- Add `/api/v1` to the Vite proxy in `apps/web/vite.config.ts` so local apps can
  reach it through the development web origin.
- Generate the OpenAPI document with a new script in `packages/api`, commit it
  (for example as packages/api/openapi.json), add it to the
  [Generated files](../../CONTEXT.md#generated-files) table, and add a CI check
  that fails when it drifts from the router. Add a breaking-change check against
  the previous release's document with a pinned tool such as oasdiff.
- Smoke-test client generation once each for Kotlin (openapi-generator), Swift
  (swift-openapi-generator) and Rust. oRPC emits OpenAPI 3.1, and generator
  support for 3.1 varies. Adjust schema shapes until all three produce usable
  code, and record generator names, versions and flags in the contract doc. Do
  not commit generated client code in this pass.
- Add a public, cacheable client configuration procedure: per-platform minimum
  versions, feature flags (Apple sign-in, push channels), current legal document
  versions and the client-relevant limits.
- Generate a committed JSON file with the client-relevant subset of
  `packages/api/src/constants.ts` through the same generator, so app builds can
  embed limits.
- A new router group must also be added to the router-groups list in
  [docs/architecture.md](../architecture.md); `pnpm docs:check` compares that
  list with `packages/api/src/router.ts`.

Done when a public procedure returns the same data over `/api/v1` and `/rpc`, a
request with only a session cookie is anonymous on `/api/v1`, and the drift check
fails on an unregenerated router change.

### M2. App sign-in and device sessions

The flow:

1. The app creates a PKCE verifier and S256 challenge plus a `state` value, then
   opens the system browser at an authorize page on the web origin with
   `client_id`, `redirect_uri`, `code_challenge` and `state`. You choose the path;
   record it.
2. The page requires a signed-in, fully set-up account. It runs the normal
   sign-in or sign-up, email verification, legal consent and handle claim first,
   using the existing return-path handling in `apps/web/src/lib/redirect.ts`.
3. It then shows a confirmation naming the app and the account ("Sign in to
   MyTuums for Android as @name?"). Confirming stores a single-use code bound to
   the user, `client_id`, exact `redirect_uri` and challenge, and navigates to the
   redirect URI with `code` and `state`. Use a button press, not an automatic
   redirect: Android browsers may refuse to hand an automatic redirect to an app.
4. The app posts the code, verifier, redirect URI, client ID and a device label to
   an exchange procedure on the client surface. The server verifies and consumes
   the code atomically, creates a new Better Auth session and returns the token,
   its expiry and the user.
5. Every later app request sends `Authorization: Bearer <token>`.

Requirements:

- Redirect URIs are an exact-match allowlist per client ID and per environment.
  Production: a verified Android App Link (https), an iOS https callback through
  associated domains (`ASWebAuthenticationSession` supports https callbacks from
  iOS 17.4), and desktop loopback `http://127.0.0.1:<any port>/<fixed path>`
  (RFC 8252 allows a variable loopback port). Development may also allow
  debug-only custom schemes, because App Links cannot be verified against
  localhost. Do not allow custom schemes in production without a recorded reason.
- Codes have at least 128 bits of randomness, are stored hashed, expire within 60
  seconds, are consumed by one atomic D1 statement, are rate limited, and are
  never logged.
- Create sessions through Better Auth (its internal adapter or a small plugin), so
  every existing gate treats them exactly like browser sessions. Store the device
  label as the session's user agent.
- Decide whether app sessions need a longer lifetime than the default sliding
  seven days. Someone who opens the app less than weekly would be signed out.
  Record the decision and its security reasoning.
- Teach the Worker's session prefilter to accept a bearer header on `/api/v1`,
  `/media` and `/events/messages`. The page gate and `/rpc` stay cookie-only.
- Apps send no `Origin` header. Do not widen `trustedOrigins`. Wrap what apps need
  from Better Auth (sign-out, list sessions, revoke a session) as procedures on
  the client surface, so apps never call `/api/auth` directly.
- Add a device session list with revoke, for web settings and for apps: label,
  created, last active, current. Revoking a session must emit the existing
  `revoked` event and cascade its push registration.
- Better Auth's limits are keyed by IP, and mobile carriers put many users behind
  one address. Key the exchange and client-surface limits on account or session
  wherever a session exists.

Done when integration tests cover issuance, PKCE mismatch, reuse, expiry, a wrong
redirect URI and a wrong client ID; a token works on `/api/v1`, `/media` and
`/events/messages`; a revoked token fails on its next request; and a test in
`e2e/tests/api` runs the whole flow over HTTP.

### M3. Account state and lifecycle

- Add an account state procedure that works for any valid session, including one
  that still owes consent or onboarding (so not a plain `protectedProcedure`). It
  returns the user summary, whether legal consent is needed and for which
  document versions, whether onboarding is needed, email verification, ban state
  (with what the app may show) and role. Apps call it at startup and after any
  gate error.
- Make legal consent and the handle claim reachable through the client surface,
  so apps can handle re-consent after a Terms update natively. First-time
  onboarding happens on the authorize page.
- Add self-serve account deletion to the web and the client surface. App Store
  guideline 5.1.1(v) requires that deletion can be started in the app. Google Play
  requires an in-app path and a web path.
  - Require recent re-authentication (a fresh session, or a password or passkey
    challenge) and state plainly what will be deleted.
  - Delete or schedule deletion of R2 objects and Stream videos through the
    existing durable cleanup paths, not inline provider calls.
  - Revoke every session, and revoke the Apple token when an Apple account is
    linked.
  - Decide which moderation records survive (audit rows, ban evasion) and
    document it in [docs/product.md](../product.md#accounts-and-authentication)
    and [docs/security.md](../security.md#authentication-and-sessions).
  - Better Auth has a `deleteUser` option with hooks. Evaluate it against the
    cascade map in `packages/db/src/schema/app.ts`.
- Update the Terms text once self-serve deletion ships.

### M4. Sign in with Apple

- App Store guideline 4.8: an app that offers Google, Discord or Twitch login must
  also offer an equivalent privacy-focused login. Sign in with Apple is the
  standard answer. The iOS app cannot ship without it, and the web gains it too.
- Add the Apple provider in `packages/auth/src/social.ts`, configured like the
  other providers. Use a Services ID for the web flow. If pass 3 may use the native
  Apple button with an ID token, also accept the app's bundle ID as an audience.
- Apple's client secret is an ES256 JWT valid for at most six months. Generate it
  at runtime from a `.p8` key held as a Worker secret, using the same Web Crypto
  ES256 primitive as `packages/api/src/web-push.ts`, so nobody has to rotate a
  static secret by hand.
- Apple returns with a cross-site POST (`response_mode=form_post`). Test the whole
  flow with production cookie settings and the Worker's auth body bounds.
- Apple sends the user's name only on the first authorization, and users can hide
  their address behind `privaterelay.appleid.com`. Verification and moderation
  mail to relay addresses only arrives once the sending domain is registered with
  Apple's private email relay service. Record that step in
  [docs/operations.md](../operations.md#configuration).

### M5. Push for apps

- Channels: `webpush` (existing), `fcm` and `apns`. Either generalize
  `push_subscription` with a channel column and nullable Web Push fields, or add a
  sibling table for device tokens. SQLite cannot drop `NOT NULL` in place, so
  drizzle-kit rebuilds the table, which interacts with the 0014 trigger and the
  `push_delivery` foreign key. Choose deliberately. Keep one registration per
  session and the cascade on session revocation.
- Procedures: register a device token (channel, token, app build, locale) and
  unregister it. Registering a known token for a new session moves it.
- FCM HTTP v1 needs an OAuth2 access token obtained with a service-account JWT
  (RS256 through Web Crypto); cache it until expiry. APNs uses token
  authentication (an ES256 JWT, refreshed at most hourly).
- APNs requires HTTP/2. Check early whether a Worker's outbound `fetch` to
  `api.sandbox.push.apple.com` negotiates it: a deliberately invalid request that
  comes back with an APNs JSON error (such as `InvalidProviderToken`) proves it
  does; a connection or protocol failure proves it does not. If it does not, route
  iOS through FCM (the iOS app then embeds Firebase Messaging) and record that.
- Payloads keep the browser-notification privacy rule:
  - Android: a high-priority FCM data message with a kind and opaque IDs only. The
    app fetches the details and posts the notification itself.
  - iOS: a visible alert with a generic localized string (`loc-key`), plus
    `mutable-content: 1` so a Notification Service Extension can fetch details
    with the app's token. Set a collapse ID and a thread ID.
  - Desktop has no closed-app push; it relies on the event stream while running.
- Private messages are not pushed today, and `push_delivery` is keyed by
  notification. Add message delivery that respects blocks, message requests,
  group membership and read state, and collapses per conversation. Decide whether
  message requests push, and whether Web Push gets messages too.
- The once-a-minute sweep is acceptable for a generic browser alert and slow for
  chat. Trigger delivery when the row is written (a Queue, a Workflow event or
  `waitUntil`) and keep the sweep as the retry path.
- Remove registrations on FCM `UNREGISTERED` and APNs `410` or `BadDeviceToken`,
  as Web Push already does on 404 and 410.
- Document the channels in [docs/browser-notifications.md](../browser-notifications.md)
  (or a renamed successor) and the new secrets in docs/operations.md.

### M6. Realtime

- Raise `MAX_CONNECTIONS`, or cap per session instead, so one user's devices do
  not evict each other. Keep a hard per-user ceiling.
- Add a `notification` event (the unread notification count changed) so app
  badges update without polling. The web can use it too.
- Document the stream for apps: authentication, every event kind with its payload
  schema, keep-alive, the 10-minute lifetime, reconnecting with jittered backoff,
  and refetching after a reconnect (there is no replay unless you add
  `Last-Event-ID` support).

### M7. Associations and deep links

- Serve `/.well-known/assetlinks.json` and `/.well-known/apple-app-site-association`
  from the Worker before the page gate: `application/json`, status 200, no
  redirect, no authentication, sensible cache headers.
- Build their content from per-environment configuration: Android package names
  and signing certificate SHA-256 fingerprints (the Play App Signing key, plus
  upload and debug keys where needed), the Apple team ID and bundle IDs, the
  `applinks` paths, and `webcredentials` for native passkeys later.
- Publish a deep-link table in the contract doc: which web paths open which app
  screens (profiles, posts, games, conversations, notifications, settings), and
  which paths apps must not capture (authentication pages, appeals, moderation,
  legal pages, the authorize page).
- Verification only works in production, because Google and Apple fetch these
  files from their own servers and Cloudflare Access blocks them on preview. iOS
  developer mode (`applinks:<host>?mode=developer`) can test other hosts.

### M8. Shared client resources

- **Test vectors.** Generate JSON fixtures from the web implementations and check
  them in web unit tests, so they cannot drift: text tokenization (URLs, mentions,
  game hashtags, first link), mention detection, message preview text, text length
  counting and trimming, and banner framing math. Each app runs the same vectors
  in its own unit tests.
- **Media policy** in the contract doc: accepted image types; maximum dimensions,
  bytes, count and total; mandatory re-encoding with metadata removed and EXIF
  orientation applied to the pixels first; animated GIF handling (read
  `apps/web/src/lib/gif-pipeline.ts`); the profile original plus display pair;
  video limits (apps may transcode to fit instead of rejecting); tus details; and
  voice formats.
- **Voice messages.** Decide how iOS and macOS play WebM/Opus: a client-side
  decoder, or a format change on the server or web. Apps should record AAC in MP4
  (`audio/mp4`), which every client already plays.
- **Optional hardening.** Strip metadata from post images on the server (for
  example by re-encoding through Cloudflare Images). Not required if the policy
  and tests hold, but it would make the location guarantee independent of client
  behavior. Record the decision either way.
- **Translations.** Keep `apps/web/messages` as the single catalog. Document the
  placeholder and plural conventions precisely enough for app builds to convert
  them to Android string resources, iOS String Catalogs and a Rust formatter.
  Decide whether app-only keys live in the same files under a prefix or in
  per-app catalogs, and record it.

### M9. Documentation and handoff

- Create the contract doc (outline below).
- Update [docs/architecture.md](../architecture.md) (HTTP route order and access
  gates, Auth and sessions, the router-groups list),
  [docs/security.md](../security.md#exposed-surfaces) (exposed surfaces,
  authentication and sessions, push channels),
  [docs/operations.md](../operations.md) (new secrets and configuration),
  [docs/product.md](../product.md) (deletion, Apple sign-in, device sessions),
  [CONTEXT.md](../../CONTEXT.md) (generated files, routing to the contract doc)
  and the change maps in `packages/api/CONTEXT.md` and `apps/server/CONTEXT.md`.

## Invariants to keep

- An app request passes the same authorization as a web request: the same
  procedures, gates and visibility predicates. No app-only shortcuts.
- Bodies are bounded before any framework parses them, on the new surface too.
- Media is authorized before storage access and again before delivery, and stays
  private and `no-store`. Tokens never become part of a cache key; the Workers
  Cache key is built from the object key alone.
- Revocation is immediate. No token or session cache may outlive a revocation.
- Logs contain no credentials, codes, tokens, push tokens or user content.
- Push payloads contain no private content.
- Schema changes go through committed drizzle-kit migrations (`pnpm db:generate`).
- The web keeps its current behavior apart from the additions. It must not start
  sending bearer tokens, and its CSRF and CORS behavior stays as is.

## Questions to answer and record

Answer each one in the contract doc, with the reasoning:

1. APNs directly from the Worker, or iOS through FCM?
2. How do Apple platforms play WebM/Opus voice messages?
3. Generalize `push_subscription`, or add a sibling table?
4. How long do app sessions live?
5. iOS sign-in callback: https (iOS 17.4 or later) or a custom scheme, and what
   minimum iOS version that implies.
6. Native Apple button with an ID token, or browser sign-in only?
7. Do message requests send a push? Does Web Push get messages?
8. What survives account deletion?
9. Server-side image metadata stripping: yes or no?

## Verification

- While iterating: scoped Vitest runs; `pnpm db:test:setup`, then
  `pnpm test:integration` for procedures; the `e2e/tests/api` project for HTTP
  behavior (`/api/v1`, the code exchange, the association files, bearer tokens on
  `/media` and on the event stream).
- Before each milestone is done: `pnpm verify`.
- By hand: generate the three clients from the document once; send one FCM and
  one APNs sandbox push from local development with test credentials kept outside
  the repository.

## The contract doc

Passes 2 to 4 start from this file. Keep it factual and current, and link to code
rather than copying it. Cover:

1. Environments and base URLs: production, preview (behind Access, see below) and
   local development, including the Android emulator's `adb reverse` ports.
2. Client identification: header format, version policy, the 426 response.
3. Sign-in: authorize URL and parameters, the redirect URIs per platform and
   environment, the exchange procedure, token lifetime, sign-out, and what to do
   on 401.
4. Where a token may be sent: `/api/v1`, `/media` and `/events/messages` on the
   API origin only. Never to any other host.
5. Startup sequence: client configuration, then account state, then content.
6. Errors: the envelope and the full code list, with the action a client takes.
7. Pagination, cursors and ranked feed snapshots.
8. The event stream: kinds, payloads, lifetime and reconnect rules.
9. Push: registration, payloads per channel, collapse and badge rules.
10. Media policy (M8).
11. Deep links and associated domains (M7).
12. Account lifecycle: consent re-prompts, bans, deletion, Apple token revocation.
13. Shared resources: the OpenAPI document, constants, catalogs and test vectors,
    with the command that regenerates each.
14. Generator choices and flags for Kotlin, Swift and Rust.
15. The answers to the questions above.
16. Known gaps and deferred work.

## Pitfalls

- `pnpm docs:check` (`scripts/check-docs.ts`) fails on a backticked path that does
  not exist, a relative link that does not resolve, and a pnpm command in code
  formatting that is not a real script. Mention future files and scripts without
  backticks until they exist.
- New Worker secrets or bindings belong in every `wrangler*.jsonc` file, followed
  by `pnpm --filter @my-tuums/server types` and `pnpm format`.
- Do not bump the Better Auth family; it is pinned as one unit on purpose.
- Testing apps against preview needs a Cloudflare Access service token. Keep it in
  debug builds and local configuration only, never in a release build or the
  repository.
- Existing `apps/server/src/request-handler.ts` is legacy reference code, not the
  deployed router. Change `apps/server/src/worker-request-handler.ts`.
