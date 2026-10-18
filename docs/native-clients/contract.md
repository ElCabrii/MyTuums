# App-client contract

The source of truth for the Android, iOS and desktop apps (passes 2 to 4 of
the native client program). It states what the
server guarantees and links to the code that enforces it; when this file and
the code disagree, the code wins and this file has a bug.

"App client" means one of those apps. The repository uses "native" for the
Cloudflare-native runtime, so identifiers say "app client" or name the
platform.

## 1. Environments and base URLs

| Environment       | Web origin                    | Client surface                       | Notes                                                                    |
| ----------------- | ----------------------------- | ------------------------------------ | ------------------------------------------------------------------------ |
| Production        | `https://mytuums.com`         | `https://mytuums.com/api/v1`         | public                                                                   |
| Preview           | `https://preview.mytuums.com` | `https://preview.mytuums.com/api/v1` | behind Cloudflare Access; debug builds need an Access service token      |
| Local development | `http://localhost:5173`       | `http://localhost:5173/api/v1`       | `pnpm dev`; Vite proxies the API, auth, media and event paths to `:3001` |

There is one origin per environment. Media paths in responses are relative
(`/media/<key>`) and resolve against the same origin as the API.

**Local development from devices.** Use the Vite origin (port 5173), never the
Worker's port 3001 directly: the sign-in pages, `/api/app-auth`, `/app/callback`
and the API all have to share one origin.

- Android emulator or a USB device: `adb reverse tcp:5173 tcp:5173`, then use
  `http://localhost:5173`. Debug builds must allow cleartext HTTP to
  `localhost` only (a network security config), never in release builds.
- iOS simulator: `http://localhost:5173` reaches the Mac directly; allow it with
  an App Transport Security exception for `localhost` in debug builds only.
- Desktop: `http://localhost:5173`.

**Preview** needs a Cloudflare Access service token on every request:
`CF-Access-Client-Id` and `CF-Access-Client-Secret` headers, including the event
stream and media. The system browser used for sign-in passes Access with the
developer's own Access login instead.

## 2. Client identification

Every app request to `/api/v1` sends:

```
X-MyTuums-Client: <platform>/<major>.<minor>.<patch> (<build>)
```

`platform` is `android`, `ios` or `desktop`; for example
`android/1.4.2 (142)`. The header is parsed in `apps/server/src/app-client.ts`.

- A malformed header is refused with HTTP 400 and `data.code` `INVALID_CLIENT_HEADER`.
- A version below its platform's floor is refused with HTTP 426 and
  `data.code` `CLIENT_UPGRADE_REQUIRED`; `data.minimumVersion` names the floor.
  The app shows an upgrade screen. `GET /api/v1/client/config` is never refused,
  so an outdated app can still read it.
- Floors are deployment configuration (`APP_CLIENT_MINIMUM_VERSIONS` in the
  Worker's Wrangler configuration, for example `{"android":"1.2.0"}`), never code.
  `client.config` publishes the current floors.
- The web sends no such header and is never refused.

## 3. Sign-in

Apps sign in through the web in the system browser (RFC 8252), with PKCE
(RFC 7636, `S256` only). Every sign-in method the web offers works unchanged
(password, passkeys, two-factor, every social provider) and the app never sees
a password. Code: `packages/api/src/app-auth.ts`, `packages/api/src/app-clients.ts`,
`packages/auth/src/app-sessions.ts`, `apps/web/src/components/authorize-page.tsx`.

1. Create a random PKCE verifier (43 to 128 characters of `[A-Za-z0-9._~-]`),
   its challenge `BASE64URL(SHA-256(verifier))`, and a random `state` (8 to 512
   printable ASCII characters, no spaces).
2. Open the system browser (Custom Tab, `ASWebAuthenticationSession`, the
   desktop default browser) at:

   ```
   <web origin>/authorize?client_id=<id>&redirect_uri=<uri>&code_challenge=<challenge>&code_challenge_method=S256&state=<state>
   ```

   The page requires a signed-in, fully set-up account and runs the normal
   sign-in or sign-up, email verification, legal consent and handle claim
   first. It then asks "Sign in to MyTuums for Android as @name?". Pressing
   Sign in answers with an HTTP 303 to `redirect_uri?code=<code>&state=<state>`;
   Cancel answers with `redirect_uri?error=access_denied&state=<state>`. The
   page never redirects on its own.

3. Check `state`, then call `POST /api/v1/appAuth/exchange` with
   `{ code, codeVerifier, redirectUri, clientId, deviceLabel }` within 60 seconds.
   `deviceLabel` (1 to 100 characters, for example "Pixel 9") is shown in the
   account's device list. The response is
   `{ token, tokenType: "Bearer", expiresAt, sessionId, user }`.
4. Send `Authorization: Bearer <token>` on later requests (section 4) and keep
   the token in the platform's secure storage (Keystore, Keychain, the OS
   credential store).

| `client_id`       | Production `redirect_uri`                                                                                | Preview and local development also accept       |
| ----------------- | -------------------------------------------------------------------------------------------------------- | ----------------------------------------------- |
| `mytuums-android` | `https://mytuums.com/app/callback/android` (App Link)                                                    | `com.mytuums.app.debug:/oauth/callback/android` |
| `mytuums-ios`     | `https://mytuums.com/app/callback/ios` (associated domain, iOS 17.4+)                                    | `com.mytuums.app.debug:/oauth/callback/ios`     |
| `mytuums-desktop` | `http://127.0.0.1:<port>/oauth/callback` or `http://[::1]:<port>/oauth/callback`, any port 1024 to 65535 | the same                                        |

Preview and local development use their own origin in the https callbacks
(`https://preview.mytuums.com/app/callback/android`,
`http://localhost:5173/app/callback/android`). Matching is exact: no extra
query, fragment, trailing slash or `localhost` name for the loopback. The
private-use scheme exists because App Links and associated domains cannot
verify against Access-protected or localhost hosts; production refuses it.

A browser that reaches an https callback without an app capturing it is
moved to `/authorize/complete` by an immediate 303, so the code never lands in
a committed document.

Exchange errors (`data.code`): `INVALID_GRANT` (unknown, expired, already used
code, or a verifier, redirect URI or client that does not match; the code is
consumed either way, so start again) and `ACCOUNT_BANNED`. Codes are single-use
and expire after 60 seconds. The exchange is limited to 30 a minute per client
address.

### Token lifetime, sign-out and 401

- Each sign-in is its own Better Auth session (`session.client_id` names the app).
- An app session lives 30 days from its last use: any `/api/v1` request moves
  the expiry forward, at most once a day. `expiresAt` in the exchange response
  is the initial value; there is no refresh token and no refresh call.
- `POST /api/v1/session/signOut` ends the calling session. `session.list` and
  `session.revoke` manage the account's other devices; the web shows the same
  list under Settings, Security, Devices.
- Revocation is immediate: there is no session cache. A revoked, expired or
  banned session gets HTTP 401 `UNAUTHORIZED` on its next request. On 401,
  delete the token and show the signed-out screen. The event stream also
  receives `event: session` with `{"kind":"session","state":"ended"}` and closes.

## 4. Where a token may be sent

Only to the API origin of the environment the app signed in to, and only on:

- `/api/v1/*`, the client surface;
- `GET /media/*`, private images and voice notes (`/media` paths come back
  relative in responses);
- `GET /events/messages`, the event stream.

Never send it to any other host, to `/rpc`, to `/api/auth/*` or to pages: the
server deletes the `Authorization` header on every other route, and `/rpc`
and the page gate stay cookie-only. A malformed bearer value is refused with
401 rather than treated as anonymous. Video playback URLs point at Stream's
own hosts and carry their own short-lived capability; never attach the token
there. `/api/v1` ignores cookies entirely.

## 5. Startup sequence

1. `GET /api/v1/client/config` (no token needed): version floors, feature
   flags, the current legal document version and every client-relevant limit.
   It is safe to cache for the length of a session.
2. `POST /api/v1/account/state` (with the token): the user, whether legal
   consent is owed (`legal.required`, `legal.currentVersion`), whether
   onboarding is owed (`onboarding.missing`: `username`, `dateOfBirth`), email
   verification, ban state, role, and how deletion confirms. It works for a
   session that owes consent or onboarding.
3. If `legal.required`, show the documents at `legal.termsPath` and
   `legal.privacyPath` on the web origin and call `account.acceptLegal` with
   `currentVersion`. If `onboarding.required`, call `account.completeOnboarding`.
4. Content.

Call account state again after any `LEGAL_CONSENT_REQUIRED` or
`ONBOARDING_REQUIRED` error: a Terms update can make a signed-in account owe
consent at any time.

## 6. Errors

Every error body on `/api/v1` is the oRPC OpenAPI envelope, the error object
itself (schema `Error` in `packages/api/openapi.json`):

```json
{
  "defined": false,
  "code": "FORBIDDEN",
  "status": 403,
  "message": "...",
  "data": { "code": "LEGAL_CONSENT_REQUIRED" }
}
```

`code` is the error's class (`UNAUTHORIZED`, `FORBIDDEN`, `BAD_REQUEST`,
`NOT_FOUND`, `TOO_MANY_REQUESTS`, ...). When a client must branch on the reason,
`data.code` carries a stable value from `API_ERROR_CODES` in
`packages/api/src/constants.ts` (also `errorCodes` in
`packages/api/client-constants.json`). Never compare `message`: it is
human-readable and may be translated or reworded.

| `data.code`                                                                                                                 | HTTP | Client action                                                                              |
| --------------------------------------------------------------------------------------------------------------------------- | ---- | ------------------------------------------------------------------------------------------ |
| `LEGAL_CONSENT_REQUIRED`                                                                                                    | 403  | read account state, show the current documents, record acceptance                          |
| `ONBOARDING_REQUIRED`                                                                                                       | 403  | read account state, finish onboarding                                                      |
| `RANK_SNAPSHOT_INVALID`                                                                                                     | 400  | drop the ranked feed's snapshot and request a fresh first page (Refresh)                   |
| `RATE_LIMITED`                                                                                                              | 429  | wait `data.retryAfterSeconds`, then retry once                                             |
| `CLIENT_UPGRADE_REQUIRED`                                                                                                   | 426  | show the upgrade screen; `data.minimumVersion` is the floor                                |
| `INVALID_CLIENT_HEADER`                                                                                                     | 400  | a client bug: fix the `X-MyTuums-Client` header                                            |
| `INVALID_GRANT`                                                                                                             | 400  | the sign-in code is unusable; start sign-in again                                          |
| `ACCOUNT_BANNED`                                                                                                            | 403  | show that the account is suspended; do not retry                                           |
| `LEGAL_VERSION_OUTDATED`                                                                                                    | 409  | show the current documents again, then retry with their version                            |
| `USERNAME_TAKEN`                                                                                                            | 409  | ask for another handle                                                                     |
| `USERNAME_INVALID_LENGTH`, `USERNAME_INVALID_CHARACTERS`, `DATE_OF_BIRTH_INVALID`, `UNDER_MINIMUM_AGE`, `VALIDATION_FAILED` | 400  | show the field error (limits are in `client.config`)                                       |
| `INVALID_DELETION_TOKEN`                                                                                                    | 400  | the deletion link is stale; request deletion again                                         |
| `REAUTHENTICATION_REQUIRED`                                                                                                 | 403  | sign in again on the web before deleting                                                   |
| `PUSH_CHANNEL_UNAVAILABLE`                                                                                                  | 412  | this deployment does not deliver that channel; check `client.config` and skip registration |
| `IMAGE_LOCATION_METADATA`                                                                                                   | 400  | a client bug: re-encode the image without metadata (section 10)                            |
| `INVALID_AUTHORIZATION_REQUEST`                                                                                             | 400  | web-only: the authorize page shows it when a request is not registered                     |

Clients must accept `data.code` values they do not know and fall back to the
error class. Other classes: `UNAUTHORIZED` (401) means the token is missing,
expired or revoked; `NOT_FOUND` is also how hidden content reads (a block,
privacy or removal looks like absence on purpose); `PAYLOAD_TOO_LARGE` (413)
means a body exceeded the published limits.

## 7. Pagination, cursors and ranked feeds

Code: `packages/api/src/cursor.ts`, `packages/api/src/pagination.ts`, the
`post.list` input in `packages/api/src/posts.ts`, `apps/web/src/lib/ranking.ts`.

**Pages.** Every list returns `{ items, nextCursor }`. Request the next page by
sending `nextCursor` back as `cursor` with the same other inputs; `nextCursor:
null` means the end. Cursors are opaque strings of at most 512 characters
(`limits.cursor.maxEncodedLength`): never parse, build or store them across app
versions. `limit` is optional; each list publishes its maximum
(`limits.*.pageSizeMax`, usually 50) and the server refuses larger values.

**Chronological lists** (profiles, replies, bookmarks, search, notifications,
follow lists, the chronological feeds) are keyset pages, newest first. A row
inserted after the first page appears on a later refresh, never as a duplicate
in the current walk; a deleted row simply disappears. Dedupe by `id` when you
merge a refreshed first page into a loaded list. Message threads page from the
newest message backwards in the same way.

**Ranked feeds.** `post.list` with `ranked: true` serves the `global` (For
you), `following` and `discover` feeds in a scored order:

1. The first page (no `cursor`, no `snapshotId`) freezes the order into a
   snapshot and returns `ranking: { snapshotId, expiresAt, hasInterests,
suggestions }`. Later pages pass the cursor; their order never shifts while
   the person scrolls.
2. To refetch the same order from the top (pull to refresh without reordering,
   returning to the screen), send `snapshotId` with no cursor.
3. A real Refresh is a first page without `snapshotId`, which builds a new
   snapshot.
4. Snapshots expire 30 minutes after creation (`limits.rankedFeed.snapshotTtlMs`,
   `expiresAt` on the page). Resuming an expired, unknown or other person's
   snapshot, or one with different filters, answers 400
   `RANK_SNAPSHOT_INVALID`: drop the loaded pages and start a new first page.
   Never retry with the same snapshot.

Items are hydrated live: a post deleted or hidden since the snapshot is left
out, so a ranked page can hold fewer items than `limit` and still have a
`nextCursor`. Keep requesting until `nextCursor` is null. `discover` exists only
ranked; a chronological `discover` request is refused.

## 8. The event stream

Code: `apps/server/worker/message-hub.ts` (the stream),
`packages/api/src/message-events.ts` (event kinds),
`apps/web/src/hooks/use-message-events.ts` (the web's reference client).

`GET /events/messages` on the API origin is a Server-Sent Events stream of
"something changed, refetch" notices for the signed-in account. Send the
session token as `Authorization: Bearer <token>` (section 4); without a valid
session the response is 401 and the client must not retry until it signs in
again. Open it once account state is ready (section 5) and keep one stream per
running app; close it when the app goes to the background on mobile.

**Frames.** Each event is `event: <kind>` plus `data: <json>`, and the JSON
repeats the kind. Comment lines (`: ping`) arrive every 25 seconds as
keep-alive; ignore them. The first frame is `retry: 5000`. Events carry ids
only, never text, names or counts: refetch through `/api/v1`.

| `kind`         | `data`                                | Meaning and what to refetch                                                                                                                 |
| -------------- | ------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------- |
| `message`      | `{ kind, conversationId }`            | A message was sent or deleted in a conversation the account has joined. Refetch that thread, the inbox, requests and `message.unreadCount`. |
| `read`         | `{ kind, conversationId }`            | The account read a conversation on another device. Refetch the inbox and `message.unreadCount`.                                             |
| `conversation` | `{ kind, conversationId }`            | Membership, name, acceptance, hiding or a new request changed. Refetch the inbox, requests and that conversation.                           |
| `revoked`      | `{ kind, conversationId }`            | The account was removed from a group. Drop that thread's cached messages and drafts, then refetch the inbox.                                |
| `unread`       | `{ kind }`                            | Reserved: the message unread count changed. Refetch `message.unreadCount`.                                                                  |
| `notification` | `{ kind }`                            | The unread notification count may have changed. Refetch `notification.unreadCount` (and the list if it is on screen) and update the badge.  |
| `session`      | `{ kind: "session", state: "ended" }` | This session was revoked or signed out. The stream closes next. Treat it as a 401: clear the token and sign out locally.                    |

Ignore unknown kinds and unknown fields: new kinds may be added without a
version change.

`notification` is sent after another person's action creates a notification
for the account (reply, quote, like, repost, follow, follow request), after a
moderation decision or appeal outcome, and to the account's other streams when
it marks notifications read or deletes them. Notifications written by
background jobs (a failed video, a reply published once its video finishes
processing) send no event; the app push and the refetch rules below cover them.

**Lifetime and limits.** The server closes every stream after 10 minutes; that
is how a revoked session stops receiving events, so a close is normal. One
session may hold three streams (a browser's tabs share one session); a fourth
closes that session's oldest. One account may hold ten streams across all its
sessions; beyond that the oldest overall is closed. Each app install has its own
session, so a phone, a desktop app and a browser do not evict one another.

**Reconnecting.** After any close or network error, reconnect with jittered
exponential backoff: start at the server's `retry` hint (5 s), double up to
60 s, add up to 50% random jitter, and reset after a stream stays open for a
minute. Do not reconnect after 401 or a `session` frame. There is no replay and
no `Last-Event-ID` support: after every (re)connect, refetch what is on screen,
the inbox, both unread counts and the notification badge, exactly as the web
does in its `onopen` handler. Also refetch when the app returns to the
foreground. A missed event loses nothing: D1 is the source of truth.

## 9. Push

Code: `packages/api/src/push.ts` (registration), `packages/api/src/device-push.ts`
(what is sent when), `packages/api/src/device-push-senders.ts` (FCM and APNs).

**Registration.** After sign-in and whenever the OS issues a new token, call
`push.registerDevice({ channel, token, appBuild, locale, environment? })`:
`channel` is `fcm` (Android) or `apns` (iOS); APNs also sends `environment`
(`sandbox` for development builds, `production` for TestFlight and the store),
FCM sends none. One registration exists per session: registering again
replaces it, and a token already registered for another session moves to this
one. Signing out, revoking the session or deleting the account removes it.
`push.unregisterDevice()` removes it explicitly (call it when the person turns
notifications off). Only channels listed in `client.config.features.pushChannels`
are accepted; others answer 412 `PUSH_CHANNEL_UNAVAILABLE`. The desktop app has
no closed-app push: it relies on the event stream while running.

**What triggers a push.**

- Every new notification in the inbox (the same events as the web's
  notification list), unless it is hidden by the inbox's visibility rules, the
  account has already marked the inbox read, or it is older than a day.
- New private messages in conversations the account has joined and accepted:
  never for message requests or group invitations, never for messages the
  account has already read, never across a direct-message block, never for its
  own messages. A burst collapses to one pending push per conversation.
- Delivery is best effort, retried with backoff for up to six attempts; a
  crash after the provider accepted a push can repeat it. Message pushes are
  sent immediately after the send; notification pushes within about a minute.

**Payloads carry no private content.** No text, names, handles or previews
leave the server through Google or Apple; the app fetches details with its
own token.

| Channel       | Payload                                                                                                                                                                                                                                                                                                                                                                                            |
| ------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| FCM (Android) | a high-priority data message, no `notification` block: `data = { kind: "notification", notificationId }` or `{ kind: "message", conversationId }`; `collapse_key` is the conversation id or `notifications`; TTL one day. The app posts its own notification after fetching the details.                                                                                                           |
| APNs (iOS)    | a visible alert with `aps.alert["loc-key"]` (`push_notification_body` or `appclient_push_message_body`), `mutable-content: 1`, `sound: default`, `thread-id` and `apns-collapse-id` set to the conversation id or `notifications`, plus the same top-level `kind` and id. A Notification Service Extension may replace the text after fetching the details with the app's token (shared keychain). |

The loc-keys are entries of the shared catalogs (section 13): the iOS build
must include them. There is no `badge` in the payload: an app sets its badge
from `notification.unreadCount` and `message.unreadCount` after fetching.

A provider that reports a dead token (FCM `UNREGISTERED` or 404; APNs 410,
`BadDeviceToken` or `DeviceTokenNotForTopic`) deletes the registration; the app
registers again on its next start.

To test delivery by hand, with credentials kept outside the repository:
`pnpm --filter @my-tuums/api send:test-push fcm <service-account.json> <token>`
or `... apns <apns.json> <token> sandbox` (see `packages/api/scripts/send-test-push.ts`).

## 10. Media policy

Every number below is in `client-constants.json` under `limits`; read it from
there rather than copying it. The server never trusts the client: it sniffs
the bytes, checks every limit again and stores the sniffed type. These rules
describe what the client must produce to be accepted, and what keeps people's
privacy.

**Accepted image types:** PNG, JPEG, WebP and GIF (`limits.post.images.acceptedTypes`).
Decode HEIC, AVIF and anything else on the device and re-encode it.

**Post and message images** (`limits.post.images`, `limits.message.images`):
up to 4 per post or message, 5 MiB each, 12 MiB together, at most 4096 × 4096
and 50 megapixels.

1. Apply the EXIF orientation to the pixels first, so the encoded image is
   upright with no orientation tag.
2. Re-encode to fresh pixels: WebP (the web uses quality 0.85; 0.9 for avatars),
   or PNG where WebP encoding is unavailable. Downscale to fit the box, never
   upscale. Never upload the picked file's bytes.
3. The output carries no metadata: no EXIF, no XMP, no GPS, no camera data.
   The server refuses an image whose EXIF has a GPS directory or whose XMP
   names coordinates, with 400 `IMAGE_LOCATION_METADATA` (question 9), but a
   client must never rely on that.
4. If the encode is over the byte cap, halve the dimensions and encode again
   until it fits, as the web does.

**Animated GIFs** keep their animation: decode every frame, composite it,
scale and re-encode as GIF (the web uses `gifuct-js` and `gifenc` in
`apps/web/src/lib/gif-pipeline.ts`). The loop count is copied, including
"play once" when the source has no loop extension. Limits: 500 frames,
200 seconds in total, and 50 million composited pixels across all frames
(`limits.gif`). A GIF over these limits is refused, not flattened.

**Profile pictures** (`user.uploadImage`, `limits.profile`). One upload carries
two files:

- `original`: the picked image as it is (avatar up to 5 MiB, banner 8 MiB,
  50 megapixels), kept so the person can re-crop later. The web keeps its
  metadata, behind profile-media authorization. Apps should still remove
  location metadata from the original (the platform photo pickers can omit it).
- `display`: the framed, re-encoded variant everyone sees: avatar 1:1 at most
  1024 × 1024, banner 3:1 at most 3840 × 1280, WebP (PNG fallback), no metadata.
  The framing math (cover crop, the editor's crop window and zoom, rounding) is
  in `apps/web/src/lib/media-layout.ts` and pinned by the `image-layout` test
  vectors.

The profile page shows the 3:1 banner in a frame between 150 and 320 CSS pixels
high, at most 1500 wide (`apps/web/src/lib/banner-frame.ts`), cropping the sides
on narrow screens and the top and bottom on wide ones. Apps may adapt this to
their layouts; the encoded banner is always the whole 3:1 image.

**Display variants.** A WebP variant of a media URL is the same path plus
`.w<width>.webp` (`/media/posts/x.webp` → `/media/posts/x.webp.w640.webp`),
for the widths in `limits.mediaVariantWidths` (posts 640 and 1280, avatars 96
and 256, ...). Request the smallest width at least as wide as the slot in
physical pixels; other widths are refused.

**Video** (`video.begin`, `video.status`, `video.finish`; `limits.video`): MP4,
QuickTime or WebM, up to 100 MB, 5 minutes, 1920 × 1080 (either orientation)
and 60 fps. Apps may transcode on the device to fit (H.264 or HEVC in MP4)
instead of refusing. Upload with tus 1.0.0 to the `uploadUrl` from
`video.status`: `HEAD` for `Upload-Offset` (check `Upload-Length` equals the
size), then `PATCH` 8 MiB parts with `Tus-Resumable: 1.0.0`,
`Upload-Offset` and `Content-Type: application/offset+octet-stream`, each
answered 204 with the new offset. Resume after any failure from the offset
`HEAD` reports, including after a `PATCH` whose response was lost. Send no
credentials to the upload URL. Then call `video.finish`. Processing happens on
Cloudflare Stream; a failed video produces a `video_failed` notification.

**Voice messages** (`limits.message.voice`): up to 10 MB and 5 minutes. The
server accepts WebM, MP4, Ogg, MPEG, AAC and WAV containers. Apps record AAC
in MP4 (`audio/mp4`), which every client plays. Stored voice messages also
include the web's WebM/Opus (Chrome, Firefox) and Ogg/Opus recordings, so
every app must play those too (question 2).

## 11. Deep links and associated domains

Code: `packages/api/src/app-links.ts` (the table, also in `client-constants.json`
as `deepLinks`), `apps/server/src/app-associations.ts` (the association files).

**Association files.** The Worker serves `/.well-known/assetlinks.json` and
`/.well-known/apple-app-site-association` ahead of every gate: `200`,
`application/json`, `cache-control: public, max-age=3600`, no redirect, no
authentication. Their content comes from the environment's `APP_ASSOCIATIONS`
variable (operations, "App associations"); an environment with no app for a
platform answers 404 for that file.

- `assetlinks.json` grants each configured Android package
  `delegate_permission/common.handle_all_urls` (App Links) and
  `delegate_permission/common.get_login_creds` (Credential Manager shares this
  origin's passkeys and passwords). Paths are declared in the app's manifest,
  generated from the table below.
- `apple-app-site-association` lists the table below as `applinks` components
  (an allowlist) and the same app IDs under `webcredentials`, which the iOS 17.4+
  https callback of `ASWebAuthenticationSession` requires.

Only production can be verified. Google and Apple fetch these files from their
own servers, and Cloudflare Access blocks them on preview. Debug builds use the
private-use scheme callback (section 3) instead; for link testing on other hosts
iOS developer mode accepts `applinks:<host>?mode=developer`.

**Deep-link table.** Paths are matched against the URL path, ignoring the query.
Anything not listed stays in the browser, so a new web page is never captured by
an app that cannot show it. Rows are ordered most specific first: the first
matching row wins.

| Path                     | Match  | App screen                                 |
| ------------------------ | ------ | ------------------------------------------ |
| `/app/callback/android`  | exact  | sign-in callback (Android only, section 3) |
| `/app/callback/ios`      | exact  | sign-in callback (iOS only, section 3)     |
| `/`                      | exact  | home feed                                  |
| `/@<handle>`             | prefix | profile                                    |
| `/post/<id>`             | prefix | post and its thread                        |
| `/games`                 | exact  | games directory                            |
| `/games/<slug>`          | prefix | game page                                  |
| `/messages`              | exact  | inbox                                      |
| `/messages/requests`     | exact  | message requests                           |
| `/messages/new/<userId>` | prefix | new conversation with that account         |
| `/messages/<id>`         | prefix | conversation                               |
| `/notifications`         | exact  | notifications                              |
| `/discover`              | exact  | discover                                   |
| `/search`                | exact  | search (`?q=` carries the query)           |
| `/bookmarks`             | exact  | bookmarks                                  |
| `/settings/<section>`    | prefix | settings                                   |

Apps must never capture these, even with broad patterns: the sign-in and
recovery pages (`/login`, `/register`, `/verify-email`, `/two-factor`,
`/forgot-password`, `/reset-password`, `/welcome`), `/authorize` and
`/authorize/complete`, email-link targets (`/delete-account`), `/appeal`,
`/banned`, `/moderation`, the legal pages (`/privacy`, `/terms`,
`/mentions-legales`) and the API paths (`/api/`, `/rpc/`, `/media/`,
`/events/`). Email links (verification, password reset, deletion, appeals)
therefore always open in the browser, where the web flow completes them. An
app that cannot resolve a captured URL (an unknown handle, a hidden post) shows
its own not-found screen; it never falls back to opening the browser in a loop.

## 12. Account lifecycle

Code: `packages/api/src/account.ts`. All of these use `sessionProcedure`, so
they work while consent or onboarding is owed.

- **Consent.** `account.acceptLegal({ version })` records acceptance through
  Better Auth's own update endpoint. `version` must be the `currentVersion` the
  app showed; a newer one answers 409 `LEGAL_VERSION_OUTDATED` (show the new
  text and ask again).
- **Onboarding.** `account.completeOnboarding({ username?, dateOfBirth? })`,
  with `dateOfBirth` as `YYYY-MM-DD`. Refusals carry `USERNAME_TAKEN` (409),
  `USERNAME_INVALID_LENGTH`, `USERNAME_INVALID_CHARACTERS`,
  `DATE_OF_BIRTH_INVALID` or `UNDER_MINIMUM_AGE` (400). Handles are lowercased.
  First-time onboarding normally happens on the authorize page.
- **Bans.** A banned or suspended account has no session (bans revoke every
  session and refuse new ones): its token answers 401, and a new sign-in fails on
  the web, which shows its own suspended screen. The exchange answers
  `ACCOUNT_BANNED`. `account.state.ban` is there for completeness.
- **Deletion.** `account.requestDeletion({ locale? })` starts it and answers
  how it confirms:
  - `email`: a one-hour link went to the account's address. It opens
    `/delete-account?token=…` on the web, which states what is deleted and
    deletes on an explicit press, in a browser signed in to the same account.
    Show "Check your email".
  - `confirm`: the account has no deliverable address (a `.invalid` placeholder
    from Discord or Twitch) and this is a web session signed in within ten
    minutes; the web confirms at once.
  - `reauthenticate`: no deliverable address and no fresh web sign-in. Send
    the person to Settings on the web to sign in again.

  Apps therefore start deletion in the app (App Store 5.1.1(v)) and the
  confirmation happens in the browser. `account.confirmDeletion({ token? })`
  is what the web page calls; refusals are `INVALID_DELETION_TOKEN` and
  `REAUTHENTICATION_REQUIRED`. Deletion revokes every session at once (tokens
  answer 401, event streams close). Requests are limited to three per five
  minutes because each sends an email.

- **Apple tokens** are revoked when an account with a linked Apple identity is
  deleted (App Store requirement); best effort, never blocking the deletion.

## 13. Shared resources

| Resource                               | What it carries                                                        | Regenerate with                                                     |
| -------------------------------------- | ---------------------------------------------------------------------- | ------------------------------------------------------------------- |
| `packages/api/openapi.json`            | the OpenAPI 3.1 document for `/api/v1`, every request/response         | `pnpm --filter @my-tuums/api generate:contract`, then `pnpm format` |
| `packages/api/client-constants.json`   | limits, the legal version, the error-code list and the deep-link table | the same command                                                    |
| `apps/web/messages/en.json`, `fr.json` | the translation catalogs                                               | hand-edited; conventions below                                      |
| `apps/web/test-vectors/*.json`         | inputs and the web's outputs for the rules each app reimplements       | `pnpm --filter @my-tuums/web vectors`                               |

`pnpm verify` runs `pnpm contract:check`, which fails when either generated file
no longer matches the router. CI's "API contract compatibility" job runs
`scripts/check-contract-compatibility.sh` (oasdiff 1.33.0, checksum-pinned)
against the previous release's document and fails on any breaking change.

### Test vectors

Each file has `description`, `units` and `cases`. An app's unit tests run
every case through its own implementation and compare the result. The web's
`apps/web/src/lib/test-vectors.test.ts` fails when a file no longer matches the
web's code, so the files cannot drift.

| File                   | Rule                                                                       | Web source                               |
| ---------------------- | -------------------------------------------------------------------------- | ---------------------------------------- |
| `text-segments.json`   | linkified text: plain text, `@mentions`, http(s) URLs, `#tags`, first link | `apps/web/src/lib/linked-segments.ts`    |
| `composer-tokens.json` | the mention or tag token at the caret, and accepting a suggestion          | `apps/web/src/lib/composer-mentions.ts`  |
| `message-preview.json` | the inbox line for a conversation's last message                           | `apps/web/src/lib/message-preview.ts`    |
| `text-length.json`     | how the server trims and counts text before checking limits                | `String.prototype.trim()`, UTF-16 length |
| `image-layout.json`    | avatar and banner framing: the source rectangle and output size            | `apps/web/src/lib/media-layout.ts`       |

Mind the units: rendered segments count Unicode code points, composer offsets
count UTF-16 code units (DOM selection offsets), and limits count UTF-16 code
units after JavaScript's trim. No platform's default trim matches it: Kotlin's
`trim()` also removes U+001C to U+001F, Swift's `.whitespacesAndNewlines` and
Rust's `trim()` also remove U+0085, and all three keep U+FEFF, which
JavaScript removes. Implement the JavaScript set (`text-length.json` covers
each difference).

### Translations

`apps/web/messages/en.json` (the source) and `fr.json` are the only catalogs,
with the same keys. App builds convert them; nothing is translated twice.

- Keys are flat `snake_case`, grouped by prefix (`nav_`, `messages_`, ...).
  Values are plain strings: no ICU syntax, no markup, no nesting.
- Placeholders are `{name}`, an identifier in braces; there is no escaping
  syntax and no literal braces. Arguments are strings, already formatted:
  numbers go through the locale's number formatter first (the web uses
  `Intl.NumberFormat`). Convert `{name}` to `%1$s`-style positional arguments
  for Android and String Catalog arguments for iOS, in order of first
  appearance in the English string, and check French uses the same names.
- Plurals are two keys, `<base>_one` and `<base>_many`, chosen by the caller:
  `_one` when the count is exactly 1, `_many` otherwise (zero included). Do not
  map them onto platform plural rules: CLDR French puts 0 in "one", which
  would show "0 réponse" where the web shows "0 réponses". A key ending in
  `_other` is not a plural form (`profile_favorites_empty_other` means
  "someone else's profile").
- Typography is literal (curly quotes, `…`, French spacing before `:` and `?`);
  copy strings byte for byte.
- App-only strings live in the same files under the `appclient_` prefix (for
  example `appclient_push_message_body`), so translators keep one catalog. The
  web never references them, and its message compiler tree-shakes unused keys,
  so they cost the web nothing. Keys shared with the web (for example
  `push_notification_body`) keep their web names.

### Evolution rules

The surface evolves additively within v1: fields, procedures and enum values
are added, never removed, renamed or retyped. A breaking change means
`/api/v2` alongside v1. Therefore clients must:

- ignore fields they do not know;
- accept enum values they do not know. Response enums are published as open
  strings with their current values in `x-known-values`; request enums stay
  closed because the server validates them;
- treat a missing key and `null` the same for every property marked
  `x-nullable: true`. Those are nullable object references; the server always
  sends the key, but they are published as optional because
  swift-openapi-generator drops `anyOf: [$ref, null]` properties;
- accept a `data.code` they do not know.

### How the document is built

`packages/api/src/client-contract.ts` runs oRPC's OpenAPI generator with the
Zod 4 converter over the router, filtered by
`packages/api/src/client-surface.ts`. Every procedure has an `.output()`
schema; shared shapes are named components (`CONTRACT_COMPONENTS` in
`packages/api/src/outputs.ts`), and oRPC validates every response against its
schema at runtime, so a response cannot drift from the document. Operations use
POST with a JSON body (`client.config` is GET). Uploads accept
`multipart/form-data`; file parts are `application/octet-stream`. Operation IDs
are the camel-cased procedure path (`post.list` → `postList`). Dates are
ISO 8601 strings.

## 14. Generator choices and flags

Smoke-tested on 2026-10-16: each client was generated from the committed
document and compiled. No generated client code is committed.

| Platform | Generator                                                     | Flags                                                                                                                                                                                                   | Built with                          |
| -------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Kotlin   | openapi-generator 7.26.0, `-g kotlin`                         | `library=jvm-ktor`, `serializationLibrary=kotlinx_serialization`, `enumUnknownDefaultCase=true`, `enumPropertyNaming=UPPERCASE`, `--schema-mappings AuditDetails=kotlinx.serialization.json.JsonObject` | Gradle 8.14.3, Kotlin 2.4.0, JDK 21 |
| Swift    | swift-openapi-generator 1.14.1 (build plugin), runtime 1.13.1 | `generate: [types, client]`, `accessModifier: public`, `namingStrategy: idiomatic`                                                                                                                      | Swift 6.4.1                         |
| Rust     | openapi-generator 7.26.0, `-g rust`                           | `library=reqwest`, `supportAsync=true`; Cargo features `--no-default-features --features rustls`                                                                                                        | rustc 1.99.1                        |

Known generator limitations:

- Kotlin: `enumPropertyNaming=UPPERCASE` is required because the enum value
  `name` (`game.list`'s `sort`) collides with Kotlin's built-in `Enum.name`.
  Free-form `AuditDetails` needs the `JsonObject` mapping because
  kotlinx.serialization cannot serialize `Map<String, Any?>`.
- Kotlin: the two `kind`-tagged unions (`QueuePreview`, `CaseTarget`, both on
  moderator-only procedures) generate a merged sealed class that the variant
  classes do not extend. An app that implements moderation must hand-write a
  `kind`-dispatching serializer for them. Swift (an enum with associated values)
  and Rust (`#[serde(tag = "kind")]`) handle them correctly.
- Rust: `x-nullable` references become `Option<Option<Box<T>>>`; treat both
  `None` levels as absent.
- Progenitor (Rust) was not used: it reads OpenAPI 3.0 only, and oRPC emits 3.1.

## 15. Decisions and answers

### Q1. APNs directly from the Worker, or iOS through FCM?

APNs directly. Tested on 2026-10-16 with `wrangler dev --remote` (Cloudflare's
edge, colo CDG, compatibility date 2026-09-01): a Worker `fetch` to
`https://api.sandbox.push.apple.com/3/device/<64 zeros>` with an invalid
provider token answered `403 {"reason":"InvalidProviderToken"}` with an
`apns-id` header, and so did `https://api.push.apple.com`. APNs speaks only
HTTP/2, so a JSON error from it proves the edge negotiated HTTP/2. The same
request from local workerd (`wrangler dev` without `--remote`) failed with
"Network connection lost": local workerd's outbound client is HTTP/1.1 only, so
APNs cannot be exercised from `pnpm dev`; use the Node script above or a
hosted preview. The iOS app therefore does not embed Firebase.

### Q2. How do Apple platforms play WebM/Opus voice messages?

On the device. AVFoundation cannot open WebM or Ogg containers, but
AudioToolbox has decoded Opus (`kAudioFormatOpus`) since iOS 11 and macOS
10.13. The iOS and macOS apps demux the container themselves (WebM/Matroska
`SimpleBlock`s, or Ogg pages) and feed the Opus packets to `AVAudioConverter`,
or bundle a small decoder library. A server-side transcode was rejected: the
Workers have no audio codec, and existing messages would still need it.
Changing the web recorder was rejected too: Chrome and Firefox record Opus in
WebM, and the stored history stays WebM regardless. Apps themselves record AAC
in MP4, which the web plays everywhere. Android plays WebM/Opus and Ogg/Opus
natively; the desktop app needs a Matroska/Ogg demuxer plus an Opus decoder
(libopus bindings).

### Q3. Generalize `push_subscription`, or add a sibling table?

A sibling table, `push_device`, with its own `push_device_delivery` and the
per-conversation `push_device_message` queue (migrations 0020 and 0021).
Generalizing `push_subscription` would need its `endpoint` and
`application_server_key` to become nullable, which SQLite can only do by
rebuilding the table under the 0014 trigger and the `push_delivery` foreign key,
and D1 cannot disable foreign keys during a rebuild. Browser and app pushes also
differ in payload, provider and message support. Both tables keep one
registration per session and cascade from it.

### Q4. How long do app sessions live?

Thirty days from last use, slid forward by any `/api/v1` request at most once a
day (`APP_SESSION_TTL_MS` and `slideAppSession`). Browser sessions keep Better
Auth's seven days. Reasoning: the default would sign out anyone who opens the
app less than weekly, and a mobile token is better protected than a browser
cookie (platform secure storage, no ambient sending, no XSS exposure), while
revocation stays immediate, the device list shows every app session, and an
idle device still expires. There is no absolute cap; a stolen token is ended by
revoking it, by a password reset (which revokes every session) or by a ban.

### Q5. iOS sign-in callback

An https callback, `https://mytuums.com/app/callback/ios`, through associated
domains with `ASWebAuthenticationSession`'s https callback support. That needs
iOS 17.4 or later, so the iOS app's minimum is iOS 17.4. A custom scheme is
accepted only by preview and local development, for debug builds, because
associated domains cannot verify there. No production custom scheme: another
app could register the same scheme and receive the code.

### Q6. Native Apple button with an ID token, or browser sign-in only?

Browser sign-in only for v1. Sign in with Apple appears on the web's sign-in
page inside the authorize flow, so the iOS app offers it through
`ASWebAuthenticationSession` like every other method, with one code path,
onboarding and consent handled on the authorize page, and nothing new on the
client surface. Apple's guideline 4.8 asks for an equivalent login option, not
a native button. The provider already accepts the bundle ID
(`APPLE_APP_BUNDLE_ID`) as an ID-token audience, so a native button can be added
later as an additive `appAuth` procedure that verifies the ID token and creates
the session the same way the exchange does. Sign in with Apple is enabled in
`client.config.features.appleSignIn` only where the four secrets are set.

### Q7. Do message requests send a push? Does Web Push get messages?

Message requests do not push, and neither do group invitations: requests are
the anti-spam gate and deliberately tick no badge on the web, so a push would
undo that. Accepted conversations push once per conversation burst. Web Push
does not get messages in this pass: browser notifications stay exactly as they
are (generic inbox alerts), and adding messages there is a product change for
the web to decide separately.

### Q8. What survives account deletion?

Deleted with the account (D1 cascades from `user`, plus Better Auth's own
session and account deletion): the profile, every session and push
registration, posts and their reply trees, likes, reposts, bookmarks, follows
and follow requests, blocks, badges, game favorites, notifications addressed to
it, private messages it sent and its conversation memberships, reports it filed,
its appeals, pending moderation emails, ranked-feed snapshots and unexchanged
app sign-in codes. Stored images and voice notes, and Stream videos, are
scheduled for deletion by the existing database triggers (durable cleanup debt
retried by the jobs Worker), never by inline provider calls.

Kept: `moderation_action` audit rows about the account (their target id has no
foreign key; the actor id is nulled when a moderator's own account is deleted),
reports other people filed about it with their content snapshots (FK-less
`target_id`), and notifications other people received from it (the actor is
nulled; the inbox stops showing them). This keeps the audit log truthful and
appeals reviewable.

Ban evasion: a banned or suspended account cannot hold a session, so it cannot
use self-serve deletion; its deletion goes through the contact address. After
any deletion the email address can register again; no hash of it is kept.

### Q9. Server-side image metadata stripping: yes or no?

No stripping, but refusal: the server rejects a post or message image that
still carries a location (an EXIF GPS directory or XMP coordinates) with 400
`IMAGE_LOCATION_METADATA` (`packages/api/src/image-location.ts`). That makes the
"a photo never reveals where it was taken" guarantee independent of client
behavior without touching the bytes. Stripping on the server was rejected:
the Worker has no image codec, re-encoding through Cloudflare Images would
re-encode the web's already-clean output a second time (quality loss, animated
GIF risk, cost per upload), and silently fixing a client hides its bug. The web
is unaffected because its canvas encode emits no metadata. Re-encoding stays
mandatory for every client (section 10). Profile originals and link-card images
are out of scope: originals are deliberately untouched and private, and
link-card images come from the linked site.

### Recorded deviations from the pass-1 guide

- **Error codes live in `data.code`.** The guide's example codes are used
  verbatim. `INVALID_CLIENT_HEADER` was added for a malformed client header.
- **`moderation.appealOpen` is not on `/api/v1`.** Its smaller body ceiling and
  declared-length rule are tied to the `/rpc` path, and appeals open in the
  browser (see the deep-link table, milestone M7).
- **`client.config` builds from `baseProcedure`.** It must load before sign-in
  and for a session that owes consent, which `publicReadProcedure` refuses; it
  reads nothing about its caller.
- **Session revocation does not reuse the `revoked` event.** The guide asked
  revocation to emit the existing `revoked` event, but that event means "your
  access to conversation X ended" and carries a `conversationId` the web parses.
  Revoking a session instead closes that session's own streams after a final
  `event: session` frame (`MessageHub.endSession`); other devices' streams are
  untouched.
- **The confirmation is a form POST, not a procedure.** Issuing the code
  through a fetch would hand it to page script, so an XSS on the web origin
  could mint a long-lived app token, which it cannot do with today's HttpOnly
  cookie. `POST /api/app-auth/authorize` accepts only a same-origin top-level
  document navigation (`Origin` and `Sec-Fetch-Site`/`-Mode`/`-Dest`) and
  answers with the 303 itself; the https callback fallback moves the browser
  off the code before a document commits it.
- **Better Auth's bearer plugin is not used.** The HTTP boundary presents a
  bearer credential to session resolution as the session cookie it equals, on
  the three bearer routes only. No `set-auth-token` header exists anywhere, so
  decision 5 holds by construction.
- **The exchange checks bans itself.** Better Auth's admin ban hook only runs
  inside Better Auth's own endpoints, and app sessions are created outside them.
- **`sessionProcedure` is a second base.** Sign-out, the device list and
  account state must work for a session that owes consent; their set is pinned
  by `router.int.test.ts`.
- **Deletion re-authenticates by email, not by session age.** An app session
  can be minted from a long-lived web session, so its age proves nothing.
  Better Auth's emailed, single-use deletion token, which must then be
  presented by the same account's session, proves control of the inbox as well.
  Accounts without a deliverable address need a web session signed in within
  ten minutes.
- **`/api/v1` coerces multipart fields.** oRPC's Zod smart-coercion plugin turns
  multipart strings into the declared types (`isPrivate=true`). It runs on the
  client surface only.
- **Message pushes bypass the minute sweep.** The guide's push design delivers
  from the jobs Worker's maintenance pass. A chat push a minute late reads as
  broken, so the app Worker also calls the jobs Worker's `PushDispatch`
  entrypoint over a new `PUSH_DISPATCH` service binding right after a message
  is sent. The entrypoint has no route; leases keep it safe beside the sweep.
- **Stream caps are per session.** Three streams per login session (a browser's
  tabs share one) under a hard ceiling of ten per account, instead of one
  raised per-account number, so devices never evict one another below the
  ceiling.
- **The `notification` event carries no count.** Like every other kind it is an
  invalidation notice, so it stays correct when two changes race; the app reads
  `notification.unreadCount`.
- **Image metadata is refused, not stripped.** See question 9.
- **A guide fact was wrong.** The guide says Kotlin's `trim()` happens to match
  the server's JavaScript trim. It does not (see "Test vectors" in section 13).
  Everything else in "Where things stand" matched release 0.6.2, except that
  the route order also has `/health`, `/live` and an `/api/auth/admin` 404
  ahead of `/api/auth`.

## 16. Known gaps and deferred work

- **No iOS app for now.** There is no Apple Developer Program membership
  (decided 2026-10-18), so pass 3 is deferred, and Sign in with Apple, APNs and
  the Apple association file stay unconfigured. Everything Apple on the server
  is built and tested and turns on by configuration alone. iPhone users use the
  web app from the Home Screen, with browser notifications. macOS desktop builds
  ship unsigned until then.
- **Not provisioned yet.** FCM and APNs credentials, Sign in with Apple, the
  Android package names and signing digests, and the Apple team and bundle IDs
  are configuration the deployments do not hold yet (operations: "Sign in with
  Apple", "App associations", "App push delivery"). Until they are set,
  `client.config.features` reports Apple sign-in and push off, and the
  association files answer 404.
- **Real-device push is untested.** The senders are tested against synthetic
  transports and APNs reachability against Apple's gateways; a push to a
  real device needs the credentials above
  (`pnpm --filter @my-tuums/api send:test-push`).
- **No closed-app push on desktop.** The desktop app receives events only while
  its stream is open.
- **No event replay.** The stream has no `Last-Event-ID` support; apps refetch
  after every reconnect (section 8).
- **Job-written notifications send no live event.** A failed video and a reply
  published when its video finishes processing reach the badge through push and
  the next refetch, not through a `notification` event.
- **Web Push does not carry messages.** Browser notifications are unchanged
  (question 7).
- **No native Sign in with Apple button.** Apple sign-in runs through the
  browser flow (question 6); a native ID-token procedure can be added later.
- **Preview needs an Access service token.** Debug builds that talk to preview
  must send a Cloudflare Access service token; keep it in local configuration
  and debug builds only, never in a release build or the repository. App Links
  and universal links cannot verify on preview at all.
- **APNs cannot be exercised from `pnpm dev`.** Local workerd's outbound fetch
  is HTTP/1.1 only (question 1); use the Node script or a hosted environment.
- **Profile originals keep their metadata.** The web uploads the picked file
  untouched as the private original (section 10); only the display variant is
  clean. Apps are asked to strip location from originals.
