# Architecture

How the workspaces fit together and what actually happens at runtime. For
"where do I make this change", start from [CONTEXT.md](../CONTEXT.md); for
behaviour and vocabulary, [product.md](product.md).

## Workspace ownership and dependency direction

**Source of truth:** `pnpm-workspace.yaml`, each package's `package.json`,
`turbo.json`

Dependencies point one way. The apps and `e2e` are leaves: no package imports
them. The only app-to-app edges are branding's use of the server's Access verifier
and the tests' use of the server's test entrypoints.

```
apps/web ──▶ packages/api, packages/auth (browser-safe subpaths only; the API client is generated from packages/api/openapi.json)
apps/server ──▶ packages/api ──▶ packages/auth ──▶ packages/db
                             ├─▶ packages/gaming-contract
            └─▶ packages/auth ─────────────────────┘
            └─▶ packages/db
apps/jobs ──▶ packages/api/cloudflare-jobs, packages/db
apps/link-fetcher ──▶ packages/api (the link-card transport and guard only)
apps/branding ──▶ apps/server/src/access.ts (Worker side only; no workspace imports in the browser)
e2e ──▶ packages/api, packages/auth, packages/db
packages/gaming-contract ──▶ zod only (vendored; server side only, never apps/web)
every app, packages/api, packages/db ──▶ packages/observability (no dependencies, browser-safe)
```

`packages/api`, `packages/auth`, `packages/db`, `packages/gaming-contract` and `packages/observability` export TypeScript source.
Wrangler bundles them for Workers; local maintenance and test tools use tsx or
fixture bundling. The browser may import only the dependency-free subpaths listed
in [root context](../CONTEXT.md#cross-cutting-invariants). It never imports a
database client or constructs an auth instance.

## Development topology

**Source of truth:** `apps/web/vite.config.ts`, `apps/server/src/e2e-server.ts`,
`e2e/playwright.config.ts`

Native E2E runs Vite on `:5273` with its Worker gateway on `:3101`. The gateway
composes real app, Postgres, R2, Durable Objects and video Workflow code with synthetic
Access, email and Stream transport. Each test database/bucket is isolated and
ends in `_test`; no production selectors or credentials enter this stack.

Interactive `pnpm dev` starts Vite on `:5173`, its loopback Worker on `:3001`
and branding on `:5174`. `apps/server/src/development-platform.ts` composes the
real app/jobs bundles with isolated persistent R2 and captured email, backed by
the `mytuums_development` database in the `packages/db/compose.dev.yml` container
on `127.0.0.1:55434`.
`pnpm jobs:dev` starts a maintenance Workflow in that same local stack.
OAuth, Stream and IGDB remain hosted-preview checks; local development loads no
provider secrets. See [operations](operations.md#local-development).

## Production topology — one origin

**Source of truth:** `apps/server/wrangler.production.jsonc`, `apps/server/worker/index.ts`,
`apps/branding/wrangler.production.jsonc`, `apps/jobs/wrangler.production.jsonc`,
`apps/link-fetcher/wrangler.production.jsonc`

Production and preview run this topology with isolated resources (identities in
[operations](operations.md#resource-identities)).

```mermaid
flowchart LR
  Browser --> App[App Worker and SPA assets]
  Browser --> Branding[Branding Worker and assets]
  App --> PG[EU PlanetScale Postgres]
  App --> R2[Private EU R2]
  App --> Images[Images transformations]
  App --> Stream[Private Stream video]
  App --> Email[Email Service]
  App --> Counters[Durable Objects: rate limits, MessageHub]
  App --> Video[Video Workflow]
  App --> Links[Private link-fetcher Worker]
  Links --> Container[Cloudflare Container with guarded HTTP]
  Container --> Targets[External link targets]
  Cron[Cron recovery and schedules] --> Jobs[Jobs Worker and Workflows]
  Jobs --> PG
  Jobs --> R2
  Jobs --> Stream
  Jobs --> Email
  Jobs --> Video
  Jobs --> Push[Browser push services]
```

The production app serves SPA, auth, the REST API and media on `mytuums.com`, preserving
relative `/api/v1` and `/media` URLs. Branding serves `about.mytuums.com` separately.
Both validate their exact origin; only these fixed production hosts admit public
traffic. Application authentication and per-object media authorization still
apply. Preview adds verified Access before every route or asset and refuses
indexing. Workers.dev and version preview URLs remain disabled.

The private link-fetcher Container receives bounded URL requests through its
service binding, with no app cookies, database bindings or provider secrets.
Its Node transport retains connect-time DNS/IP checks and hostname TLS verification.

Jobs dispatch durable database intents and coordinate Stream processing, staged game
catalog publication and pruning. Provider requests happen outside database
transactions. No queue, database migration or video encoding runs inside an HTTP
request. Video source/encoding is owned by Stream; images and game covers use R2.

## HTTP route order and access gates

**Source of truth:** `apps/server/src/worker-request-handler.ts`

Every response carries a generated `x-request-id`. Exact host, Access and trusted
edge identity admission precede dispatch, including health and static assets.

The routes are one [Hono](https://hono.dev) app. Hono runs middleware and routes
in registration order, so the table below is the order of the registrations in
`createWorkerRequestHandler`: change them together. The app routes on the
canonical path (decoded once, empty and dot segments removed), the same path the
gates read, so no spelling of a path reaches a route its gate did not see. Three
things deliberately stay out of Hono's helpers: byte counting for bodies (Hono's
body limit trusts the declared length), the media key (read from the raw URL,
never normalized) and the response headers (set by the outermost middleware, so
errors, 404s, redirects and HEAD get them too).

Before maintenance and body admission, the Worker applies the native version
gate to `/api/v1`; the REST app repeats it for direct REST callers. Health,
auth, media and the message stream do not pass through it.

| Order | Match                                    | Gate                                                                                                                                                                                                                                                                                 |
| ----- | ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| 0     | any other host                           | 404 (the app Worker serves only its own origin)                                                                                                                                                                                                                                      |
| 1     | `GET/HEAD /live`, `/health`              | after Access; `/live` is process liveness only, `/health` also pings Postgres and names the deployed release                                                                                                                                                                         |
| 2     | normalized `/api/auth/admin/*`           | always 404                                                                                                                                                                                                                                                                           |
| 2b    | any request with `Authorization: Bearer` | a native app's token is accepted only on `/api/v1` (not `POST /api/v1/native/authorizations` or `/api/v1/me/email-change*`), `/media` and two `/api/auth` endpoints (`get-session`, `sign-out`), otherwise 403; with a session cookie too, 400 ([native sign-in](native-auth.md))    |
| 2c    | `/monitoring`                            | `POST` only, same-origin JSON, no session, also during maintenance; 60 a minute per client address, 4 KiB, allowlisted fields; answers 204 and logs one `client_error_reported`                                                                                                      |
| 3     | `/api/auth`                              | bounded lazy body; 403 for a native login sent as the session cookie, except on `get-session` and `sign-out`; then Better Auth admission and dispatch                                                                                                                                |
| 4     | `/api/v1`                                | the REST API (`packages/api/src/rest/server.ts`): the Access check, request scope and response headers every API route gets, and `SMALL_BODY_MAX_BYTES` body admission (the multipart profile-image PUT, `POST /api/v1/posts`, and `POST /api/v1/messages` take the large-body path) |
| 5     | `/media`                                 | GET/HEAD, current per-key authorization                                                                                                                                                                                                                                              |
| 6     | `/events/messages`                       | GET only, app-session gate, per-user MessageHub Durable Object stream                                                                                                                                                                                                                |
| 7     | documents                                | shared signed-out allowlist, otherwise app-session page gate                                                                                                                                                                                                                         |
| 8     | assets                                   | explicit asset binding lookup; no implicit SPA fallback; hashed `/assets/` files are cached by browsers for a year                                                                                                                                                                   |
| 9     | missing/fault                            | private 404/500 with content-free event                                                                                                                                                                                                                                              |

The session lookup behind steps 4 to 7 reads a native login sent as the session cookie as
signed out, before it could be extended ([native sign-in](native-auth.md#where-a-token-works)).

Media authorization runs before I/O and again before delivery; session-store
failure denies media. Only the page shell retains its fail-open presentation
rule. Admin plugin endpoints remain inaccessible, keeping moderation behind the REST
hierarchy and audit guards. Auth rate limiting precedes body reads; failed or
unused request bodies are cancelled. Detailed limits and native regression
coverage are in [Worker context](../apps/server/worker/CONTEXT.md).

`/api/v1` is served only to the same-origin web app and native clients: it
uses the Access check, request scope, response headers and
`SMALL_BODY_MAX_BYTES` body admission, and deliberately sends no CORS
`Access-Control-Allow-*` headers. Its large-body exceptions are the multipart
profile-image upload (`PUT /api/v1/me/images/{kind}`), multipart post creation
(`POST /api/v1/posts`), and multipart message send (`POST /api/v1/messages`), which take the session-gated large-body admission,
ceiling and one concurrency slot (up to eight more uploads wait for it, 20 seconds at most, and one client address holds three; others get 503). The web app
reaches it through the client generated from
`packages/api/openapi.json`, whose one mutator sends cookies and turns the
single error body into a typed `RestApiError`.

The message-event stream is the one non-REST data route: `GET /events/messages`
authorizes the app session itself (like `/media`), then proxies the user's
`MessageHub` Durable Object — one instance per user id, holding that user's
live SSE connections (bounded, keep-alive pings, a random reconnect delay each, lifetime-bounded so a revoked
session reauthorizes on reconnect). Events are thin invalidation notices;
every payload comes back from Postgres-backed REST routes, and Postgres remains the
single source of truth (issue #408).

## Observability

**Source of truth:** `packages/observability`, `apps/web/src/lib/monitoring.ts`

Workers and the browser share `@my-tuums/observability`, which has no dependencies: one
event shape, one list of what a value may look like, and one reading of an error (its
class and codes, never its message). Some service modules still write their own
content-free `{ event }` objects straight to the console.

- **Workers** write events to the console as objects, which Workers Logs indexes by
  field; an `error` event also becomes a Workers Issue. The app gives its raw errors to
  `reportBackendFailure`; the jobs Worker also logs each Cron tick and how each daily
  run ended.
- **Postgres** is reported by the `onQueryTrace` hook of
  `packages/db/src/request-database.ts`: failed and slow queries, by verb.
- **The browser** posts to the same-origin `/monitoring`, where the app parses the
  body with the package's own parser and logs it as an event of the `web` service.

Workers Traces is off for privacy. Settings and alerts: [operations](operations.md#observability). What may
never be logged: [security](security.md#configuration-and-secrets).

## API context — REST at `/api/v1`

**Source of truth:** `packages/api/src/rest/server.ts`, `packages/api/src/rest/contract.ts`,
`packages/api/openapi.json`, `packages/api/src/context.ts`

Every API area is REST at `/api/v1`: posts and feeds, videos, messages and
groups, moderation and appeals, notifications, push, games, search, and
account, users and follows. The contract is the Zod/OpenAPI route definitions in
`packages/api/src/rest/` (shared, area by area in `rest/<area>/contract.ts`),
committed as `packages/api/openapi.json`; `pnpm openapi:check` keeps the two in
step, and the web client in `apps/web/src/api/generated` is generated from the
file. Each area's `routes.ts` applies Hono middleware (`packages/api/src/rest/middleware.ts`:
session, consent, onboarding, role, rate limit, CSRF, NUL-byte refusal) and then
call service modules. Every failure is one error body with a stable `code`.

Native apps send `X-MyTuums-Client: <platform>/<version>`, with platform
`ios`, `android` or `desktop` and a SemVer `MAJOR.MINOR.PATCH` version,
optionally with prerelease and build identifiers. Headers are at most 64
characters; each numeric core component has at most nine digits. Minimums
are plain releases. Build metadata is ignored, and a prerelease is older than
the release with the same core.
The REST middleware rejects malformed headers with 400 `BAD_REQUEST` and
versions below the configured platform minimum with 426 `CLIENT_TOO_OLD` and
`details: { platform, minimum }`. No header means no gate (the web sends none).
Health, auth and media are outside the gate, so an old app can sign out.
The 426 has its own schema: the existing error-code enum is closed and must
not be extended without considering strict generated clients.
OpenAPI documents it globally, not per operation, because the Rust generator
cannot merge the existing identical errors alongside a distinct 426. Native
clients must check HTTP 426 before decoding typed errors.

`createContext` builds one `Context` per request: the session plus the
`ApiServices` the entrypoint binds (`db`, `rateLimiter`, `storage`, `videoUploads`,
`videoJobs`, `linkTransport`, `emailSender`, `messageNotifier`,
`webPushPublicKey`, `webOrigin`, `appealToken`) and the `requestId`. Services are
threaded on the context, never imported as module globals, so tests substitute
fakes and one suite's limiter state cannot bleed into another's.

Routes require a session, with three exceptions: the public reads
(`publicReadGates`: the post thread and reply modes, link cards, the game
directory), the capability-gated `POST /api/v1/appeals` with its check
(`POST /api/v1/appeals/checks`), and a native app's code exchange
(`POST /api/v1/native/sessions`). See
[security.md](security.md). Liveness and health are plain HTTP at `/live` and
`/health`, not API routes.

The retired `/rpc` prefix is reserved and answers 404 rather than the SPA.

## Client state ownership — Jotai and TanStack Query

**Source of truth:** `apps/web/src/lib/store.ts`, `apps/web/src/lib/query-client.ts`,
`apps/web/src/main.tsx`, `apps/web/src/atoms`

One store, one QueryClient, one router — created at module scope, never inside
a component:

- `apps/web/src/lib/query-client.ts` exports the single `QueryClient`.
- `apps/web/src/lib/store.ts` exports the single Jotai store, hydrated with
  `queryClientAtom` at module scope rather than through `useHydrateAtoms`. Two
  QueryClients would silently split mutation `scope` serialisation.
- Every server-data atom wraps a typed query definition through
  `jotai-tanstack-query`: the client generated from `packages/api/openapi.json`
  (`apps/web/src/api/generated`, one mutator in `apps/web/src/api/rest-client.ts`).
  `apps/web/src/atoms/post-feed.ts` is the house style.
- Router-touching work (gates, redirects) lives in `apps/web/src/hooks`, never
  in an atom: importing the router from an atom creates a cycle through
  `main.tsx`.

The post-list query key embeds its whole input object, so the conditional
spreads in `postListQueryOptions` are what keep the global feed's key bare — and
the optimistic like/follow sweeps in `apps/web/src/lib/post-cache.ts` match on
those exact prefixes.

## Auth and sessions

**Source of truth:** `packages/auth/src/index.ts`, `packages/auth/src/social.ts`,
`packages/auth/src/env.ts`, `apps/web/src/lib/auth-client.ts`

One better-auth instance serves the whole app, mounted at `/api/auth` by
`apps/server/worker/application.ts`. Plugins: bearer, username, admin, twoFactor,
passkey, oneTap, lastLoginMethod, i18n, and one of our own,
`account-deletion-cancel`, which must stay after twoFactor.
`trustedOrigins` is `[webOrigin]` only.

Session resolution goes through `auth.api.getSession` on every request — there
is deliberately no session cookie cache, because a revoked session must stop
authenticating immediately.

User-field rules are enforced by the `databaseHooks` in
`packages/auth/src/dob.ts`, `packages/auth/src/profile.ts` and
`packages/auth/src/legal.ts` — the only place they hold, because these columns
are bare `text` and the browser's checks are skippable. Those hooks are thin:
the rules themselves live in
`packages/auth/src/rules.ts`, which the browser reads too, so the hook and the
form cannot come to disagree about what a valid handle, bio or date of birth
is. What stays in the hooks is what only a server does — turning a violation
into an `APIError`, permitting an absent date of birth (OAuth sign-ups arrive
with none), requiring legal acceptance on the email/password sign-up path
(`create.before` only — the update hook has to stay open for the writes
sign-up makes to its own row), and refusing the client image writes only the
upload procedure may make.

Legal acceptance is the one rule with a second enforcement point, because the
hook cannot reach every account that needs it: an OAuth or passkey sign-up has
nowhere to present a checkbox, so it creates an account before anyone can be
asked, and accounts predating the record have the same shape. So
the REST gates in `packages/api/src/rest/middleware.ts` (`requireLegalConsent`) refuse any caller
whose record is absent or names a superseded version. The two enforcement
points read one predicate — `hasCurrentLegalConsent` in
`packages/auth/src/rules.ts` — which the web app's consent dialog reads too, so
the hook, the gate and the browser cannot disagree about who still owes an
acceptance. Everything that gate leaves reachable sits outside the API on
purpose: accepting and the `/welcome` claim go through the auth client, and
signing out and reading the documents touch no procedure at all.

**Build-time versus runtime OAuth configuration** is the subtlety worth
knowing. The server registers a provider only when _both_ halves of its
credential pair exist (`packages/auth/src/social.ts`). The browser cannot read
server env, so the button list comes from `VITE_SOCIAL_PROVIDERS`, which Vite
inlines into the bundle **at build time** — from the deployment environment
(`VITE_*` values the deploy jobs pass to the ordered deployment command). The
deploy command pins the list to `google,discord,twitch` and the app Worker
refuses to start without all three credential pairs. See [operations.md](operations.md).

## Media — upload, retrieval, reconciliation

**Source of truth:** `packages/api/src/profile-media.ts`,
`packages/api/src/image.ts`, `packages/api/src/r2-storage.ts`,
`apps/server/worker/media.ts`, `packages/api/src/reconcile-media.ts`,
`apps/web/src/lib/media.ts`

- **Crop is baked, not stored.** The browser re-encodes every picked file into
  a display variant (`apps/web/src/lib/media.ts`) and uploads it beside the
  untouched original. The crop/reposition editor
  (`apps/web/src/components/settings/image-crop-dialog.tsx`) chooses the
  visible region _before_ that encode, so the choice lands in the display
  object's pixels — there is deliberately **no crop column and no server-side
  crop state**. Everything that renders a profile image reads the same display
  object, which is what makes the crop consistent across the profile, header,
  post cards and settings preview for free. Re-cropping means re-uploading;
  the retained original is what makes that lossless. The server is unaffected:
  it validates the display object on its own bounds, exactly as before.
- **Avatars have a canonical 1:1 composition.** The crop editor and encoder
  share `calculateCropFrame`, which selects the same centered square at zoom 1
  for portrait and landscape sources. Applying an untouched crop therefore
  matches the no-crop encode, while pan and zoom change the square that every
  avatar surface renders without a second hidden `object-cover` crop. Only the
  display variant is square-cropped; the original remains untouched for a
  future refit. The stored variant can reach 1024x1024 because the profile
  page's full-size viewer renders this same object at near-viewport scale —
  feeds still downscale it (issue #229).
- **Avatars uploaded before #233 stay at 512 px until their owner re-crops
  them.** The ceiling raise only changed the encode path, so every display
  variant already in the bucket predates it, and profile media persist no
  dimensions to notice that from — detection measures the display object in
  the browser against the live `IMAGE_LIMITS.avatar` ceiling
  (`apps/web/src/lib/avatar-upgrade.ts`). The owner is offered a one-click
  re-crop on their own profile (`apps/web/src/components/avatar-upgrade-prompt.tsx`),
  seeded from the retained original and running the ordinary upload pipeline —
  never a server-side or silent re-encode, which would recompose the stored
  crop. Dismissal persists per browser against the dismissed display path, so
  a new upload re-evaluates from scratch (issue #246).
- **Banners have one canonical 3:1 composition.** At zoom 1 the editor
  rectangle is exactly the region the encoder stores (`calculateCropFrame`),
  so applying without adjusting anything is a no-op. That rectangle is also
  the peak of the zoom range: it already spans the source's full width or
  full height — the largest 3:1 window that fits — so the window never leaves
  the source; zoom only goes in, and drag pans within it (issue #273). The
  profile frame displays that one composition with its height clamped
  (`apps/web/src/lib/banner-frame.ts`): exact 3:1 wherever the measure holds,
  a 150px band on narrow phones, never taller than 320px past the 1500px
  measure — so extreme viewports trim bounded edges of the composition
  instead of re-choosing the crop. In the editor the outlined rectangle is the
  fixed, actual region being encoded: the source context starts visible around
  it, dragging moves the image beneath it, and wheel zoom scales the image.
  Pointer movement is coalesced to one compositor transform per animation
  frame and rebased after each clamp, so large source previews do not trigger
  layout per raw event or stick when a drag reverses from an edge. The stored
  variant can reach 3840x1280 for a sharp 2x sample on a 1920px display.
- **The pre-decode guards run at file pick, not just at encode.**
  `validateImageFile` owns the type, byte-cap and header megapixel checks, and
  the editor calls it before it decodes anything. The megapixel ceiling is the
  load-bearing one: a ~200 KB PNG declaring 400 MP allocates about a gigabyte
  on decode, so an editor that measured the source first would freeze the tab
  merely on selection.
- **Post image attachments are prepared in the browser and keep no original**
  (issue #207). The composer runs every picked file through
  `createPostAttachment` (`apps/web/src/lib/media.ts`) before it joins a
  draft: decode → canvas re-encode to WebP (where a browser lacks that encoder,
  JPEG from a JPEG and PNG from anything else) bounded by the server's own
  attachment caps — never upscaled, at most 4096 px per side, halved until
  within `POST_ATTACHMENT_MAX_BYTES`. A picked still may weigh up to 25 MiB
  (`pickedImageMaxBytes`), and a picked JPEG may have a second picture after its
  end, as iPhones save HDR photos (`acceptPostImage`'s `picked`); stored bytes may
  not.
  GIFs are the exception: a canvas would flatten them to one frame, so
  `gif-metadata.ts` copies them without their metadata blocks. Only profile GIFs
  and those with a side over 4096 px go through the codec worker (issue #201):
  one frame at a time, so a long GIF is never all in memory, and halved until it
  fits. The server walks the GIF's frames to enforce its own bounds.
  Unlike profile media there is deliberately no `.orig` twin: posts are
  feed-wide content any signed-in viewer can fetch, so the only stored object
  is the prepared one — and a canvas encode emits pixels only, which is
  what strips EXIF/GPS metadata by construction. Profile originals keep their
  metadata on purpose; post attachments cannot have any. The server still
  validates whatever arrives (`packages/api/src/post-image.ts`); the client
  pipeline is the cooperative path, not the boundary.
- **Lifecycle.** `PUT`/`DELETE /api/v1/me/images/{kind}` are thin
  handlers over `packages/api/src/profile-media.ts`, which owns the whole
  avatar/banner lifecycle: register the immutable pair in a 30-minute upload
  intent, write both objects, then publish their references and consume the
  live intent in one Postgres transaction. Database triggers record the actual superseded
  pair in the same transaction, including concurrent replacements and account
  deletion. Cleanup follows commit; failures retain durable debt for retry.
  An expired upload cannot publish. An ambiguous database acknowledgement must
  never cause deletion of freshly uploaded objects, since publication may have
  committed. Reconciliation lists objects before taking one SQL snapshot of
  pending and published image references; it also catches late writes after
  upload expiry. The jobs Worker's minute maintenance cleans expired intents and
  storage debt; its daily inventory reconciles the private R2 bucket.
- **Upload.** `PUT /api/v1/me/images/{kind}` accepts bytes, sniffs the actual type rather
  than trusting the declared one (`sniffImageType`), parses dimensions from the
  header (`packages/api/src/dimensions.ts`), and enforces per-slot byte and
  megapixel bounds. GIF is the only animated format: an animated PNG or WebP is
  refused in posts, messages, link previews and profile display images, because
  neither format limits its frames. The display variant and the untouched original share one
  uuid, distinguished by an `.orig` infix. The row is written **before** the
  old object is deleted.
- **Retrieval.** The stored value is a relative `/media/<key>` path. The
  application Worker authorizes the key for the current viewer (or a null
  viewer on a public permalink), reads the private R2 object and streams the
  image with `private, no-store`. It authorizes again after storage or cache
  I/O, so a visibility change during retrieval takes effect before delivery.
  A variant key (`…/uuid.png.w640.webp`) inherits its base key's authorization;
  `apps/server/worker/media.ts` generates allowlisted widths on demand with
  Cloudflare Images and stores them in R2. A failed transformation serves the
  base image. Eligible immutable images can use a six-hour internal Workers
  Cache API entry after authorization; profile originals and purgeable link-card images are
  excluded, and so is an original served because its thumbnail could not be made. The
  browser response remains private and uncached, even for a cache hit. Voice notes
  answer a single byte range with 206, which Safari needs to play and seek them.
- **Reconciliation.** The reconciler deletes objects with no live reference or
  upload intent. It lists the bucket **before** reading all pending and published
  image references in one SQL snapshot — separate reads could miss an upload
  committing between them. A derived
  variant is referenced exactly while its base is: the pairing rule adds
  every derivable variant key of each referenced base, so on-demand
  generation never orphans a survivor and a dead base's variants are reaped
  with it. `reconcile:media` binds the selected Postgres database and matching R2
  bucket; the jobs Worker also runs inventory reconciliation daily.

### Video lifecycle and playback

**Source of truth:** `packages/api/src/video-uploads.ts`,
`packages/api/src/video-lifecycle.ts`, `packages/api/src/stream-publication.ts`,
`packages/api/src/stream-processing.ts`, `packages/api/src/video-media.ts`,
`packages/api/src/stream.ts`, `apps/web/src/components/video-player.tsx`.

The deployed adapters and Workflows handle polling, caption handoff,
publication and scheduled recovery. Local integration and browser tests cover
the contracts; hosted codecs and playback remain deployment checks. The
[video doc](videos.md) has the operational side.

1. A database owner/creator record precedes Stream creation. Only its author can obtain
   the tus upload capability, which expires after 24 hours. The browser resumes
   sequential 8 MiB PATCH requests from Stream's HEAD-confirmed byte offset.
   Local preview remains independent of upload completion and publication consent.
2. Completion verifies authenticated provider upload status and creates no post.
   Explicit submission commits private text, queued state, a 30-minute deadline
   and an IDs-only Workflow intent. Dispatch follows commit; recovery retries
   ambiguous acknowledgements under the same stable instance ID.
3. Authenticated processing must produce valid Stream dimensions and duration
   before `recordStreamReady`. Captions, when present, must finish their provider
   upload before that transition. Stream owns encoding and source retention: the
   schema keeps no derivative inventory or source-deletion flag.
4. Publication latches author/target/deadline eligibility in the first statement of the
   Postgres transaction. That same transaction inserts the ordinary post, attachment and
   notifications, attaches the post ID and removes the private submission.
   No clock is rechecked between those effects; duplicate delivery cannot publish
   twice. The attachment size is the accepted upload size, not encoded storage.
5. Failure commits one link-free notice, pending-text erasure and cleanup debt.
   Cancellation, account/post deletion and expiry also owe cleanup. Recovery
   lists unknown provider UIDs by exact creator identity and keeps empty records
   for 24 hours to catch late creation visibility; failed deletions retain debt.

Media routes require a published video and the existing post authorizer. Token
issuance rechecks authorization after provider I/O. Native Stream bearer tokens
last one hour; direct HLS segments and thumbnails do not revisit Access or the
application during that window. There is no source-download route. Captions are
fetched privately with a 1 MiB limit. A bounded VTT index points at two-second,
individually authorized Stream thumbnails, replacing encoded preview sprites.

The player retains its single-visible-owner, autoplay, controls and fullscreen
behavior. HLS.js learns available quality levels from Stream's manifest; native
HLS fallback lets the browser manage adaptation. No database rendition filename
is constructed. Actual playback, caption alignment and thumbnail behavior still
need the Access-protected deployed checks.

## Moderation — report, action, audit, appeal

**Source of truth:** `packages/api/src/moderation.ts`,
`packages/api/src/moderation-queue.ts`, `packages/api/src/appeal-intake.ts`,
`packages/api/src/moderation-appeals.ts`, `packages/api/src/appeal-review.ts`,
`packages/api/src/moderation-actions.ts`, `packages/api/src/moderation-post.ts`,
`packages/api/src/moderation-user.ts`, `packages/db/src/schema/app.ts`

1. **Report.** `POST /api/v1/reports` writes a row keyed
   `(reporterId, targetType, targetId)`. A repeat report refreshes the
   timestamp and keeps the first reason, so a resolved case reopens.
2. **Queue.** `listModerationQueue` merges unresolved report groups with open
   appeals in JS behind a single keyset cursor. It is the one paginated list
   that does not go through `keysetPage`, because the merge does not fit the
   single-query skeleton; each side carries a correlated not-exists exclusion
   so a dual report-and-appeal case is never emitted twice. Both sides leave out
   the viewer's own cases (reports about them, their posts or their messages, and
   appeals they opened) before their limits; such a case can't be opened either.
   Each case then
   carries a `preview` of its target — the reported post's author and a
   bounded excerpt, or the reported account and its effective ban state —
   loaded for the page after the merge and the slice, so a row says which
   case to open rather than only how many are waiting.
3. **Action.** Removals and suspensions require moderator; bans,
   unbans (so lifting a suspension directly; overturning an appeal lifts it
   instead), role changes, the team view and audit log require staff.
   Inside the suspension batch a moderator's new expiry
   must not fall short of a live one (staff may shorten). The wrappers in
   `packages/api/src/moderation-actions.ts` call guarded database transactions owned by
   `moderation-post.ts` and `moderation-user.ts`. Each batch owns state checks,
   report stamps, session revocation where applicable, the audit and in-app
   notice. Wrappers send the owed email only after the batch commits; the notices to
   the reporters whose reports it closed wait for the jobs Worker.
4. **Audit.** `moderation_action` is append-only. Conditional audit inserts
   record the actual state being changed, and their new IDs gate dependent
   writes. One transaction serializes the whole batch: a losing concurrent restore cannot
   create another audit or notice. A role restore checks both the contested
   grant and the reviewer's ability to manage the held and restored roles.
   Any failed statement rolls back all preceding effects; no email is sent
   before commit. The committed notice is delivered through the jobs Worker's
   durable email recovery path.
5. **Appeal intake.** `POST /api/v1/appeals` delegates to
   `packages/api/src/appeal-intake.ts`. The HMAC email link works signed out;
   the removed-post stub requires the author's session. Each way in proves
   its capability and spends its own budget before normalizing to an action,
   appellant and nonce. Before it shows the form, the page asks
   `POST /api/v1/appeals/checks`, which resolves the same target and gives the same
   refusal without a lock or a write. One Postgres transaction conditionally inserts and reads the
   refusal if no row was created. The insert checks appealability, ownership,
   current/latest state and prior appeals. Nonce reuse takes precedence over
   an action match; a final review prevents fresh-link retries too. Shared
   current/latest SQL lives in `moderation-state.ts`; suspension expiry
   is evaluated against the database clock. Unique indexes remain the backstop.
6. **Appeal review.** `POST /api/v1/appeals/{appealId}/reviews` delegates to `appeal-review.ts`.
   A preliminary read chooses the inverse statements; the batch rechecks open
   status, original actor, current/latest action state and target rank. It
   composes the inverse with the review stamp, `appeal_resolved` audit and
   both notices. The inverse's audit ID gates the resolution because the
   original action is no longer current after its reversal. Upholding checks
   latest state but needs no inverse. Only the winner sends post-commit email.
   A late error rolls everything back; an overturn that changes nothing is
   refused. Forward sanctions close older appeals in their control family as
   `superseded` within their own batch.
7. **Manual reversal.** Restoring a post, lifting a sanction or changing a
   contested role stamps that family's open appeals `reversed` in the same
   transaction. Review fields stay empty and no `appeal_resolved` row is invented.
   Author-deleted legacy posts instead have open appeals withdrawn before a
   moderation refusal, so they cannot leave an unresolvable queue item.

## Game catalog publication

**Source of truth:** `packages/api/src/game-catalog.ts`,
`packages/api/src/games-sync.ts`, `packages/api/src/game-media.ts`

The sync takes a 30-minute lease, one `game_catalog_lease` row fenced by a UUID
per run, before it reads the current catalog or calls Twitch and IGDB. It builds
and validates the whole catalog in memory, then uploads the covers that changed.
One Postgres transaction publishes it: it locks the lease, checks that the run
still holds it, that every known game is there, that no permanent hashtag key
changed and that each new cover has a live upload intent, then upserts the rows
in batches of 100 and skips the unchanged ones. A failed run leaves the previous
catalog as it was, and readers never see half of one. Favorites reference the
permanent game IDs, and the upsert leaves counts and creation timestamps alone.

IGDB sometimes gives a slug to another game. The game it names now gets the slug,
and the row still holding it from an earlier run moves to `<slug>-<igdb id>`.

The lease row remembers the last 50 published runs, so a retry of a run that
committed writes nothing, and a scheduled replay never replaces an identical or
newer catalog. The jobs Worker's minute maintenance clears an expired lease.

New cover paths contain the run's UUID. Unchanged covers are retained;
a later return to an older IGDB image gets a new path. Upload intents protect
storage writes before publication, and triggers record replaced cover paths in
the publication transaction. Failed storage deletions remain retryable. The
shared image reconciler reads game covers and pending intents alongside other
image references, after listing the bucket. The jobs Worker runs the daily
game-sync Workflow against the matching Postgres/R2 pair.

## Text search

**Source of truth:** `packages/api/src/search-text.ts`

`packages/api/src/search-text.ts` owns literal substring matching shared by
users, posts and games. One SQL function, `mytuums_search_fold`
(`packages/db/drizzle-pg/0013_search_fold_plpgsql.sql`, from the `unaccent`
extension plus `casefold`; `plpgsql`, so the planner
keeps its cost and folds after the cheap joins), folds both the column and the bound query.
Games match with `position(fold(query) in fold(column)) > 0`. Post text, names and handles give the
same matches with `LIKE`, which the trigram indexes answer (`containsIndexed`; `post_search_idx` in
migration `0023_post_search_trgm.sql`, `user_name_search_idx` and `user_username_search_idx` in
`0026_user_search_trgm.sql`); it escapes the query after the
fold, and no other code builds a `LIKE` pattern from visitor text. `user.username` is compared without
folding the column: a handle is ASCII and a trigger lowercases it. Accents and
case are folded (including ß to ss), while wildcard characters remain literal.
Matching stays in SQL before visibility, ordering and keyset limits. Canonical
ASCII handles use an indexable prefix range (`>= prefix`, `< prefix + `\uffff`);
people and post searches without three letters or digits in a row can
still scan candidates. No
normalized shadow column or asynchronous search index needs synchronization.

## Ranked feeds

**Source of truth:** `packages/api/src/feed-rank.ts`,
`packages/api/src/posts.ts` (`listPosts`' ranked branch), `packages/api/src/cursor.ts`
(`createRankCursorCodec`), `packages/db/src/schema/app.ts` (`feedRankSnapshot`)

The home **For you** (`global`), **Following**, and **Discover** feeds are
ranked by one scorer over three candidate sets — no ML, no model serving, no
separate infrastructure. At this app's scale, bounded SQL queries source the
candidates, one pure JS function scores them, and a snapshot freezes the order
for paging.

1. **Candidate sourcing (bounded SQL).** Two arms per scope: authored
   top-level posts, plus repost events scored on the original's features with
   the event's timestamp for freshness. Following carries only the viewer's
   and followed accounts' amplifications; global and Discover take any visible
   reposter. An author's repost of their own post is no event: it neither brings
   an old post back nor moves a recent one, and never replaces somebody else's
   repost. The arm reads past those rows: 5,000 from one account in a week add up
   to 60 ms to a first page. Discover excludes the viewer's own originals but
   includes followed authors' posts. Candidates are top-level, non-tombstoned posts inside a 7-day
   window, widened to 30 days only when the 7-day pool holds fewer than
   `FEED_RANK_SPARSE_THRESHOLD` rankable candidates; the pool is capped at
   `FEED_RANK_POOL_LIMIT` (500, across both arms — never per arm), and each
   history signal is bounded by `FEED_RANK_HISTORY_LIMIT` (200) so an old
   account costs the same as a new one. Tombstoned (removed or deleted) rows
   never rank, and every history input is filtered to currently visible rows —
   hidden content lends no affinity and no topics, and bookmarks are never
   read. What the viewer did on their own posts lends none either: those likes and
   reposts are dropped in JS after the limit, because leaving them out in SQL would
   read past every one (2 to 44 ms with 5,000 of them). The hashtag scan mirrors
   the client's linkifier charset and boundaries, and the game filter's SQL prefilter is a superset re-checked
   exactly in JS. A repost that a later visible one replaces is dropped before
   limiting (`rankOriginal`), so viral activity cannot consume the whole
   candidate budget. The original is joined laterally, once per repost, so the
   arm walks `post_repost_created_idx` newest first and stops at the limit
   instead of reading and sorting every repost in the window; a search folds a
   heavily reposted text once per repost, so a rare word costs more on the
   first page (263 to 341 ms with 25,000 reposts, five posts holding 5,000).
   ID sets bind as one array parameter (`textIn`, `= any($1)`).
   Scoring is pure JS over these candidates, never a duplicated
   SQL formula: one `scorePost` owns the weights.
2. **Scoring (one pure function).** `scorePost` weights capped categories in
   priority order — favorite-game overlap (12), like affinity (7), the follow
   edge (5), repost affinity and reply-topic interest (3 each), log-scaled and
   capped popularity (3 total) — with exponential freshness decay off an
   hourly-bucketed clock so scores stay identical across pages. Overlap reads the
   first `FEED_RANK_TAGS_PER_POST` (5) different tags of each post, the
   candidate's and those in the viewer's history, so a post stuffed with games
   reaches the fans of five at most; search and the game filter read every tag.
   Popularity leaves out the author's own likes, reposts and replies, which the
   counts on a card include. Replying anywhere in a thread counts as topic interest via a depth-bounded thread
   walk (root plus immediate parent per thread); the thread's author earns no
   endorsement from it. The repeated-author penalty (`1 / (1 + n * 0.12)`)
   applies after the pure score orders the pool: mild, deterministic, never a
   hard cap — the pure score never knows about it. Equal scores stay newest first,
   which decides the order of the current hour's posts.
3. **Serving (frozen snapshot).** The first ranked page builds and persists a
   `feedRankSnapshot` row — ordered IDs with repost attribution and the event
   instant, never content — bound to viewer, scope and filters with a 30-minute
   expiry. A build has its own budget (`feedSnapshot`, 30 a minute per account).
   Pages resume it by an offset cursor carrying the snapshot id; an
   unknown, foreign, differently-scoped, differently-filtered or expired id is
   an explicit `BAD_REQUEST` asking for a Refresh, and a cursor naming a
   different snapshot than the query param is refused the same way. Every page
   hydrates its slice live through the shared `postSelection` and re-checks
   visibility, follow/privacy state, scope and filter membership per item:
   tombstoned rows drop (ranked pages never stub), withdrawn amplifications
   downgrade to the original in place or drop. Following an author keeps their
   posts in Discover; the viewer's own posts remain excluded. The For you and
   Discover first pages also carry the first three
   snapshot-derived follow suggestions, filtered live with no refill until
   Refresh (cursor pages carry an empty list) — Following carries none, its candidates being accounts already
   followed. Chronological branches of `listPosts` (profiles, bookmarks,
   search, replies, continuations) carry `ranking: null` and are untouched;
   `discover` has no chronological mode and a non-ranked `discover` call is
   refused. After the frozen selection is exhausted, `rankContinuation`
   continues through the remaining eligible authored/repost events newest
   first, without an age or total-post limit. It excludes the snapshot's IDs
   and events newer than the snapshot, and shows each original
   once, at its latest visible event (an author's repost of their own post is
   none), in `(event_at, post_id)` keyset order.
   The cursor retains the snapshot binding and adds this continuation key;
   existing offset-only cursors still work. The shared hydrator enforces the
   same live visibility, scope and exact game-token filters. Hidden or
   nonmatching slices are scanned past; a visible lookahead determines whether
   another page exists. Only the initial recommendation pool is scored and
   persisted. The web observes the pagination control near the viewport and
   fetches another page only while the query is idle, retaining the manual
   Load more button. The authored and repost arms each carry the cursor, the
   order and the limit, and drop a row that a later visible repost by anyone but
   the author replaces (`not exists`), so each walks `post_created_idx` or
   `post_repost_created_idx` newest first and can stop once the page is full. The repost arm shares the
   lateral join above, so a low row estimate no longer makes it sort the whole
   history. An arm still reads the remaining history when Postgres expects less
   than a page from it, and in Following when a search, or a follow list past
   the cap, cannot fill a page. Short ID lists are read first: up to 500 posts
   that may carry the game's tag (`post_hashtags_idx`) and, for Following, up to
   85 accounts (50 in a chronological feed). Both arms then look those rows up;
   past a cap they test every post as before. A search, or a tag past the cap,
   in For you or Discover first looks for up to 501 matching posts; 500 or
   fewer, and both arms keep to those. That look costs one scan of the posts
   when matches are few, and is wasted when a filter has slightly more than 500,
   mostly old, matches. A repost undone between two page fetches can move a post
   already served below the cursor, and the server cannot see the withdrawn
   repost; the web list therefore drops a post id already shown on an earlier
   page of a ranked feed, keeping the first occurrence.
4. **Bounded maintenance, no cron.** Expiry is enforced at read time
   (`loadRankSnapshot` refuses an expired row immediately); physical cleanup
   is opportunistic and request-time only. Each build sweeps at most 100
   globally-expired rows and trims the viewer past
   `FEED_RANK_MAX_SNAPSHOTS_PER_VIEWER` (10). Insert, global sweep, viewer
   expiry cleanup and one-row overflow trim commit in one Postgres transaction, preserving
   the cap across concurrent builds. The new ID is protected from the trim;
   expiry uses the Worker's clock. Resume paths only read and validate the snapshot. There
   is no impressions table, no Redis, no background job.

## Schemas and migrations

**Source of truth:** `packages/db/src/schema`, `packages/db/drizzle.config.ts`,
`packages/db/scripts/migrate.ts`

The schema is split in two and joined by a barrel:

- `packages/db/src/schema/app.ts` — hand-written: every application table (posts
  and reactions, follows, moderation and appeals, messages, games and the catalog
  lease, media and cleanup intents, job intents, notifications, push and more —
  read the file for the list).
- `packages/db/src/schema/auth.ts` — generated by the better-auth CLI:
  `user`, `session`, `account`, `verification`, `two_factor`, `passkey`. App
  tables must never move into this file; regenerating would wipe them.

Lifecycle: edit the schema → `pnpm db:generate` writes SQL and a snapshot into
`packages/db/drizzle-pg` → commit both → apply them with `pnpm db:migrate`,
pointing `DATABASE_URL` at the loopback development database locally or at the
environment's direct address with `MIGRATION_DATABASE_URL` and
`--environment=preview|production` for hosted releases. `pnpm --filter @my-tuums/db db:check`
catches a schema edit that never had a migration generated.

Migrations run before the Workers are replaced, never at Worker startup. The
command validates the selected environment's recorded host and branch id
(`packages/db/pg-environments.json`), opens a direct connection, and applies
the committed SQL through Drizzle's migration ledger. Its nonzero exit must
prevent deployment. Hosted releases apply these migrations through the
CI-gated deployment command. `db:test:setup` instead starts the local Docker
Postgres and drops this checkout's leftover test databases.

Handle canonicalisation is also enforced by the triggers in
`packages/db/drizzle-pg/0001_triggers.sql`: `username` is lowercased and
`display_username` is derived from it on every handle write, so direct database
writers and Worker versions overlapping during a rollout cannot split the two
representations.

## Test topology

**Source of truth:** workspace Vitest configs, `e2e/playwright.config.ts`,
`.github/workflows/ci.yml`

| Layer                   | Execution                                              | Resources                                                            |
| ----------------------- | ------------------------------------------------------ | -------------------------------------------------------------------- |
| Unit                    | pure logic, atoms, components and boundary contracts   | no hosted resources                                                  |
| Native runtime/artifact | actual Worker bundles and Workflow classes             | disposable workerd state, local Postgres and R2, synthetic providers |
| Integration             | API and Better Auth with committed Postgres migrations | ephemeral local Postgres database per suite                          |
| HTTP contract           | Playwright `api` project                               | local native E2E stack                                               |
| Browser                 | Playwright setup and browser journeys                  | same stack plus Chromium                                             |

`pnpm verify` includes native artifact tests; CI's `Docker image builds` job builds
and smoke-checks only the link-fetcher Container image.
`pnpm test:e2e` also exercises browser image upload and resumable synthetic video
transport without cloud credentials. Hosted codecs, provider delivery and account
configuration remain separate deployment checks. Never rebuild artifacts during
an active runtime test. See [testing strategy](../TESTING_STRATEGY.md).

## Further reading

- [product.md](product.md) — what the app does, and the words for it.
- [operations.md](operations.md) — environments, deploys, CI.
- [security.md](security.md) — trust boundaries and sensitive invariants.
