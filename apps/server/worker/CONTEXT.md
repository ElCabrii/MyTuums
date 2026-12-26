# Native HTTP Worker runtime

This directory contains the deployed Cloudflare application runtime for production
and preview. The deployment entrypoint is `index.ts`; resource identities are in
[docs/operations.md](../../../docs/operations.md#resource-identities).

`../src/worker-request-handler.ts` owns the HTTP boundary as one Hono app, built by
`createWorkerRequestHandler`: exact-origin and environment admission first, trusted
edge identity, `/live` and `/health` probes, normalized admin endpoint denial, the
`/monitoring` error beacon, auth, REST, media, the message event stream and gated static assets, registered in that
order. `/live` answers without the database; `/health` pings Postgres and names the
deployed release (`RELEASE`, a variable only the deploy command sets). Hono matches routes on the
canonical path; the media key is read from the raw URL instead, so Hono never
normalizes it.
The native client version gate runs for `/api/v1` before maintenance, session
lookup and body admission; it uses the same rule as the REST middleware and
does not apply to auth, media or health.
Preview requires a verified Access assertion; public mode is restricted to
the fixed production origin. The entrypoint supplies auth/REST/media services and
assets from validated Worker bindings. Local fixtures do not configure hosted
Access policies or prove hosted behavior; release checks provide that evidence.

Reuse one handler per isolate/environment. It permits one multipart
profile-image PUT, multipart post creation, or multipart message send at a time, while small bodies remain independent.
Both declared and actual bytes are bounded before framework parsing; anonymous
large/lengthless upload bodies are refused. Reading a REST body, large or small, has a
total 120-second deadline: a stalled upload answers 408, cancels the reader and
always frees the large-upload slot
(the cancel is not awaited, so a reader whose `cancel()` never settles cannot
delay the answer). The deadline covers reading only, not the handler's work.
A large upload that finds the slot taken checks again every 250 ms for up to 20
seconds, then answers 503; it stops when its client disconnects. It
polls because a Worker request must not wait on another request's promise. The
session is looked up only after the slot is taken, because the lookup opens the
request's database connection, and at most `WORKER_UPLOAD_WAITERS` (8) wait per
isolate. One client address (`getClientIp`, so an IPv6 `/64` is one) holds at most
`WORKER_UPLOADS_PER_ADDRESS` (3), waiting or running. The slot and that count are freed in a `finally`, which runs after a connection reset only
because `createRequestScope` hands the request to `waitUntil` at its start: workerd
drops everything else a cancelled request was doing.
Auth receives a lazy stream capped at 1 MiB and no read deadline, because Better
Auth reads that body itself. Better Auth's own request-phase
limiter runs before its parser pulls any bytes; do not add a second limiter or
pre-buffer the stream. This ordering is checked against Better Auth 1.7.30 and its
Better Call 1.4.6 router (`onRequest` runs before `getBody`) and exercised in `../src/native-auth-rate-limit.test.ts`. Oversized
streams retain a 413 response even if the framework translates their read error.
Unused and failed bodies are cancelled. Appeal bodies retain the 16 KiB
limit and require a declared length. Media fails closed on a session-store
outage, except game covers and link-card images: they are public, so no session
is looked up for them. Only the page shell preserves the existing fail-open
presentation rule.

Configure static assets with `run_worker_first: true` and no automatic SPA
fallback. The handler explicitly fetches an uncompressed index document after
page admission, never for a missing asset or reserved API path. The native
`worker-document.ts` bounds HTML and removes stale asset validators/lengths after
transformation. `public-heads.ts` receives this deployment's explicit origin.
`worker-response-headers.ts` computes the stylesheet event-handler CSP hash with
Web Crypto and permits only configured Stream origins for video transport.
`worker-request-handler.ts` adds a fresh script nonce to every HTML policy so
Cloudflare can nonce-match the Zaraz and JavaScript Detections scripts it injects.

`rate-limit-counter.ts` owns the SQLite-backed `RateLimitCounter` Durable Object.
The HTTP entrypoint must export it and bind a namespace configured with a
`new_sqlite_classes` migration before using it. Each hosted environment has its own deployed namespace.
Use `createDistributedRateLimiter` from `@my-tuums/api/distributed-rate-limit`
to inject it into API context. The same policy/caller pair hashes to the same
object; SQL stores only a count and reset timestamp. Never put a raw IP,
account ID or appeal capability into the object name or logs.

Counter admission is a synchronous SQL transaction with no external I/O.
Windows survive eviction and runtime restarts. An alarm clears expired storage;
a delayed alarm checks the stored deadline so it cannot erase a fresh window.
No counter failure may grant admission, except to the `/monitoring` error beacon. There is no public counter HTTP endpoint
or reset API.

`message-hub.ts` owns the SQLite-backed `MessageHub` Durable Object — one
instance per user id (deliberately the raw id, per issue #408's design: the
name is never exposed cross-user), holding that user's live SSE connections
for `GET /events/messages` and nothing else. Export it from the HTTP
entrypoint, bind `MESSAGE_HUB` with its own `new_sqlite_classes` migration
(tag `v2`), and inject it into API context through `createMessageNotifier`
from `@my-tuums/api/message-events`. Unlike the counters, the hub holds no
durable state at all: Postgres is the single source of truth, events carry ids
only, and a failed or missed push loses nothing — clients refetch on
reconnect and focus. Connections are bounded (twenty per user, oldest
evicted), keep-alive runs every 25 seconds, each stream gets its own reconnect delay
(2.5 to 7.5 seconds, so a deployment does not bring everyone back at once), and each stream is closed by the
server after ten minutes so EventSource reconnects through the route, which
re-authorizes the session — that bound is the revocation cadence. A failed
writer drops out of the fan-out set; it must never block the others.

`auth-rate-limit-counter.ts` owns Better Auth's separate inactivity-window counter.
Each accepted request moves the window; denied attempts never extend it. Its
atomic `consume` is injected through `createAuthRateLimitStorage` from
`@my-tuums/auth/rate-limit-storage`, preserving Better Auth's path policies and
IP normalization. Configure an independent SQLite namespace and migration for
`AuthRateLimitCounter`, then pass the adapter as `createAuth`'s `rateLimitStorage`.
The get/set methods implement the legacy storage interface, but the pinned auth
version's request path uses atomic consume. No auth counter key is stored raw.

`../src/access.ts` validates the Access assertion with JOSE: fixed configured
team domain and application audience, RS256 signature, required expiry and any
not-before claim. Its public-key URL is never derived from a token. Fetching
uses manual redirects, a five-second deadline, a 1 MiB response bound and JOSE's
bounded cache/cooldown. Invalid tokens and unavailable keys fail closed without
logging tokens or raw errors. Owner-only Access policy provisioning remains a
separate deployment requirement; JWT validation does not configure that policy.

Run `pnpm --filter @my-tuums/server typecheck:worker` for Worker runtime types.
`../src/native-rate-limit.test.ts` erases TypeScript from the production class and
executes it with real Miniflare/workerd RPC and SQLite storage, testing concurrent
clients, policy/caller separation, expiry and persistence across runtime restart.
The temporary persistent directory is isolated and removed after its test.

`media.ts` delivers private R2 image bodies through Web Responses, with no S3
presigning or Sharp runtime dependency. Inject the existing per-image authorizers
and reuse one resolver per isolate. Both existing and generated variants inherit
their base key's authorization, checked before storage I/O and again before
delivery. Only shared allowlisted widths are derivable. Responses are always
`private, no-store`, including profile displays; no bucket metadata may introduce
shared caching or bypass Access. The application composition and entrypoint use this resolver.

Eligible immutable image bytes and generated variants carry a Workers Cache API
layer (issue #405). The per-request Postgres authorization runs before the cache
lookup and again before cached bytes are delivered, so the cache can never
substitute for the database. The cache key is a synthetic canonical GET under
the deployment's own origin built from the object key alone — cookies, session
headers, query strings and viewer identity cannot vary it. Profile originals
(`.orig`) are excluded, and an original standing in for a thumbnail (Images busy or
failing, unsupported type) is served but not stored under the thumbnail's key; a GIF
is, because it is always its own thumbnail. The stored copy is an internal response with
`public, max-age` (six hours) because the Cache API refuses uncachable
policies; the browser-facing response is built separately and stays
`private, no-store`. Population runs through `ExecutionContext.waitUntil`
(threaded from `index.ts` through the request handler's optional second
argument), so a miss is not delayed by the write. Any cache failure —
including runtimes without a functional Cache API, such as Workers behind
Cloudflare Access in preview — falls back to the uncached R2 path. Only
aggregate hit/miss/error events are observed, never keys or viewer ids. An
ordinary lookup that finds nothing records `media_cache_miss`; a cache that
cannot answer is not a miss (a failed write records `media_cache_population_failed`).

The Images binding produces WebP at quality 80 with scale-down and still-image
output. GIFs bypass transformation intact. R2 needs a known upload length, so
generated bytes are bounded by `LARGE_BODY_MAX_BYTES` (the request-body ceiling) before PUT. One
generation runs at a time per resolver; concurrent misses serve their original.
Provider failures also fall back to a newly read original, then recheck visibility.
Only a content-free event is logged. Daily inventory reconciliation catches a
variant written after its source was deleted. No image existence cache bypasses
current R2 reads or authorization.

`../src/native-media.test.ts` bundles this resolver into workerd with private local
R2 and Miniflare's Images binding. It verifies resize/no-enlargement, persistence,
GIF preservation, failure fallback, HEAD, MIME restrictions and authorization
changes. Admission decisions are synthetic; the database authorizers have separate
integration tests. Miniflare emulates Images with Sharp locally: this proves the
binding contract, not hosted codec fidelity, orientation or metadata stripping.

`../src/worker-request-handler.test.ts` covers route/security/body admission contracts.
`../src/native-http.test.ts` bundles the production boundary with synthetic services
using the existing tsup dependency and runs it in workerd. It now exercises the
real Access verifier using ephemeral RSA keys and a local certificate endpoint.
Requests enter through `dispatchFetch`, matching HTTP ingress. Calling the
binding proxy's `fetch` instead reproduced a connection reset when the handler
cancelled an unauthenticated upload under concurrent test load. The ingress
fixture keeps the same body and 401 assertion; production cancellation stays intact.
Other HTTP services remain synthetic. Its temporary bundle
is removed after each run. No fixture entrypoint is a deployment target.

`../src/native-auth-rate-limit.test.ts` executes the actual auth counter in workerd,
including concurrent admission, inactivity-window behavior and Better Auth's
sign-in policy across a runtime restart. Better Auth runs with a disposable local Postgres database
and never sends email or uses production credentials in this suite.

`tests/appeal-token-entry.ts` executes the real API capability signer with a
synthetic secret and payload. `../src/native-appeal-token.test.ts` verifies Node
HMAC interoperability, Unicode, rejection and expiry inside workerd without
Node compatibility. It is a local fixture, never a deployment target. The app
entrypoint must construct the signer from its secret binding and pass it through
API context alongside the configured origin.

`tests/auth-email-entry.ts` bundles the real Better Auth configuration and email
templates with an isolated local Postgres database and captured synthetic delivery. The native
`../src/native-auth-email.test.ts` uses HTTP ingress (`dispatchFetch`) so a browser
Origin header reaches auth without the local RPC proxy's origin restriction.
Keep the `workerd` export condition when bundling React Email so its edge renderer
is selected. Worker typechecking enables JSX for these owned email templates.
The fixture captures structured workerd logs, forces a synthetic delivery failure
and a real missing-table error, and checks generic HTTP failure plus private
diagnostics. It is never deployed and does not prove hosted Email Service delivery.

`@my-tuums/api/rest/server` (`createWorkerRest`) binds the REST surface at
`/api/v1` — one shared session lookup, services and content-free failure logging
— with the shared gates (session, consent,
onboarding, roles, rate limits, NUL, maintenance, cookie-write CSRF) as Hono
middleware in `packages/api/src/rest/middleware.ts`. REST bodies keep the small
cap except the multipart profile-image `PUT /api/v1/me/images/{kind}`, the
multipart `POST /api/v1/posts`, and the multipart `POST /api/v1/messages`, which share session-gated large-body
admission, ceiling and exclusive slot.
The OpenAPI file is generated from the contract in `packages/api/src/rest/contract.ts`.
Of that directory the web app imports only the error codes, `packages/api/src/rest/codes.ts`,
and the types of the error body, `packages/api/src/rest/schema.ts`.
`application.ts` composes Access validation, the HTTP boundary, real auth/REST,
image authorizers and video capability delivery, database health and public page
metadata. Construct it with one environment's services, asset binding and media
resources. `index.ts` constructs those services from validated environment
configuration. `link-transport.ts` delegates outbound HTTP to the private `LINK_FETCHER` service;
its Cloudflare Container preserves Node connection-time DNS and TLS validation.
The transport throws `LinkServiceUnavailableError` for HTTP 429, 500, 503, 504 or a
throwing service call (not for the caller's own abort); the API retries that after
a minute instead of caching "no card" for a week.

## Deployment entrypoint and artifact checks

`index.ts` creates one application handler per isolate, inside the first request.
Initialization errors are content-free and retryable: `application_initialization_failed`
carries the error's class and the answer's request ID. `application.ts` gives every other
failure to `reportBackendFailure`, and leaves refused values and constraints (SQLSTATE 22
and 23) out of `db_query_failed`, because Workers Issues groups each error log; a retried
deadlock or serialization failure (`40P01`, `40001`) logs at `warn`. Its configuration accepts
only the preview or production origin/account/Stream tuple and requires the auth
and appeal secrets, the Stream token and all three OAuth credential pairs;
`WEB_PUSH_PUBLIC_KEY` is optional (without it the UI reports push unavailable).
`GAMING_API` (the MyTuums-Gaming Service Binding) is optional in local builds (without it linking
answers 503 and profiles list linked accounts without their data) and bound in both hosted Wrangler
configurations (`wrangler.preview.jsonc` and `wrangler.production.jsonc`) in this exact shape
(Gaming reads `props` to know the caller, `gamingInternalPropsSchema` in
`packages/gaming-contract/src/rpc.ts`):

```jsonc
// wrangler.<env>.jsonc, with <env> = preview or production
{
  "binding": "GAMING_API",
  "service": "mytuums-gaming-<env>-api",
  "entrypoint": "GamingInternalService",
  "props": { "caller": "core-app", "environment": "<env>" },
}
```

It exports the three Durable Object classes: `RateLimitCounter`,
`AuthRateLimitCounter` and `MessageHub`. The video binding targets the Workflow
owned by the separate jobs Worker; this Worker runs no Cron and applies no
migrations.

The Wrangler configurations declare the `DATABASE_URL` secret, private EU R2, Images, Stream,
restricted-sender Email Service, the three Durable Objects, the private
`LINK_FETCHER` service and the external video Workflow. Hosted configurations
declare their exact route and Access mode; the unqualified build configuration is
non-routable. All disable workers.dev and preview URLs and send every asset
request through the handler. The script is minified (`minify`; Wrangler keeps class
names, which logs use) and source maps are uploaded; automatic invocation logs
are disabled and query strings redacted to avoid logging auth capabilities.
Provider credentials belong in secret bindings, never source.

Run `pnpm --filter @my-tuums/server types` after configuration changes. The
binding types are generated into `worker-configuration.d.ts`. Build the web
workspace before `pnpm --filter @my-tuums/server build:worker`; root Turbo builds
enforce that order. The server's normal build is the native Worker dry run. Native
E2E uses disposable Postgres/R2 and interactive development uses separate persistent
local resources.

`../src/native-application.test.ts` runs the actual Wrangler bundle and Vite
assets in Miniflare with committed Postgres migrations and real counter namespaces.
It proves asset/route Access gates, exact-host checks, configured private metadata,
auth signup/sign-in/session, secret-safe initialization failure and email
links. Provider mail/Stream/Workflow delivery is synthetic in this test; the
separate jobs suite covers the actual local Workflow engine. Run the web/server
builds first, or root `pnpm test:unit`, whose Turbo dependency also builds branding.
Do not rebuild assets while these artifact tests are running.

Hosted frontends declare Google, Discord and Twitch because the entrypoint
requires all three pairs. Deployments supply the matching public Google client
ID for One Tap. OAuth callbacks, email, Stream and secure preview networking are
covered by hosted release checks.

The REST API deliberately sends no cross-origin CORS headers. Size rejections
use the REST error envelope; auth keeps its own plain HTTP rejection. Response
`Vary` values retain existing fields and add `Accept-Encoding` without duplicate
case variants; Cloudflare handles compression. The E2E HTTP suite checks these
contracts over the wire. `tests/e2e-entry.ts` composes the same services with
local bindings and a synthetic authenticated Access edge; it is not a deployment
entrypoint. Its Stream provider fixture shares upload metadata through local R2;
the real Stream adapter and jobs Video Workflow run unchanged. Browser routing
handles synthetic tus HEAD/PATCH requests and lost-acknowledgement recovery.
No actual codec processing, hosted playback or external provider request occurs.

## Native preview

The entrypoint permits the fixed preview origin paired with the
`mytuums-preview` Stream namespace. `../wrangler.preview.jsonc` binds only the
isolated EU preview Postgres/R2 pair and preview Access audience. Origin, route,
audience and resource tuple must change together.

Preview and production set `GOOGLE_ANALYTICS=enabled`. The deployment command
turns that Worker setting into the public build flag that exposes the consent UI
and connects it to the same-origin Zaraz runtime injected by the zone. The GA4
measurement ID, action and consent purpose live in the `mytuums.com` zone's
Zaraz configuration. The browser never needs Google Analytics origins in the
application CSP.

## Production public release

`index.ts` permits `ACCESS_MODE=public` only with `https://mytuums.com` and
`mytuums-production`; preview still requires Access. The HTTP boundary checks the exact host, edge IP,
application session and media permissions. Public responses preserve their normal
cache/metadata policy; private environments additionally enforce no-store/noindex.
`native-application.test.ts` checks public login, signed-out page redirects,
admin denial, alternate-host refusal and rejection of any unsupported public config.
Rich link networking uses the private Cloudflare Container described in
[its context](../../link-fetcher/CONTEXT.md). Hosted card verification remains a
release gate; no browser credentials cross that binding.

## Interactive local development

`development.ts` composes the same application with fixed loopback admission,
local bindings, password auth and captured mail. It has no hosted configuration
or Access bypass flag. `../src/development-platform.ts` owns resource persistence
and jobs bindings; see [local development](../../../docs/operations.md#local-development).

## Message media delivery

The application media authorizer routes `messages/` keys through the message
participant/report gate. `media.ts` serves allowlisted voice containers as well
as raster images, with the same authorization before and after storage access
and private/no-store responses. Voice objects do not derive image variants.
A GET with one `bytes=` range on a voice object answers 206 (416 past the end)
straight from R2, with both authorizations and no edge cache; a malformed, multiple
or `If-Range` request gets the whole file, and so does any range on an image.
Video manifests use the existing Stream resolver with message authorization
as an alternative to post visibility. The application injects `videoJobs` into
the API so a message send dispatches its committed video-processing intent.
The native media test covers authorized voice delivery and signed-out refusal.
