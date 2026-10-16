# Security

The trust boundaries, the surfaces that face untrusted input, and the
invariants a change must not quietly break. For the reporting policy, see
[../SECURITY.md](../SECURITY.md).

## Trust boundaries

The live trust boundaries are:

1. **The browser → application and branding Workers.** Exact-origin admission
   runs first. Public mode is restricted to the fixed production hosts; preview
   and PoC require verified Access JWTs before any route or asset. Application
   sessions and authorization still apply after environment admission.
2. **Workers → D1 and private R2.** Native bindings select the environment's fixed
   resources. SQL parameters, constraints and atomic batches protect data writes;
   media authorization precedes storage access and delivery. Browsers receive no
   public R2 URLs. The migration archive is never a runtime cleanup binding.
3. **The browser → Stream.** Owners receive bounded, expiring upload capabilities.
   Playback capabilities are issued only after current visibility checks and have
   the documented one-hour revocation window below.
4. **Workers → external providers.** OAuth and IGDB credentials are explicit
   secret bindings. Application and moderation mail use Cloudflare Email Service;
   no Resend credential is used by the live runtime.
5. **The app → private link-fetcher Worker → Cloudflare Container → untrusted links.**
   The service binding carries bounded URL requests, never app cookies or database
   access. The Container retains connect-time address checks and hostname TLS
   validation. Preflight DNS checks alone are insufficient.

The app serves auth, RPC, media and SPA assets on one origin; there is no separate
production API origin or cross-origin RPC surface. Workers.dev and version preview
URLs remain disabled. The old Railway edge-secret gate belongs only to retained
Node transport helpers and their tests; it is not a live ingress path. The source
Railway database is read-only and legacy application writers are stopped during
the retention period recorded in [the migration record](cloudflare-production-migration.md).

## Exposed surfaces

**Reachable without a session** (this list is exhaustive; verify against
`apps/server/src/worker-request-handler.ts` and
`packages/api/src/constants.ts`):

| Surface                       | Notes                                                                                              |
| ----------------------------- | -------------------------------------------------------------------------------------------------- |
| `GET /live`                   | native process liveness; no DB or session; environment admission still applies                     |
| `GET /health`                 | exact match, DB-backed, returns `{"status":"ok"}`                                                  |
| `/api/auth/*`                 | better-auth's own endpoints, minus `/api/auth/admin/*`                                             |
| Paths in `SIGNED_OUT_PATHS`   | the auth and legal pages, plus `/verify-email` and `/appeal`                                       |
| `/post/<id>` permalinks       | the app's public read surface (0.4.0) — see below                                                  |
| `/games` and `/games/<slug>`  | public game directory pages                                                                        |
| `/media/*`                    | session-optional; every key is still authorized per viewer                                         |
| The branding page             | `about.mytuums.com` — a separate Worker with built SPA assets                                      |
| `game.list`/`game.bySlug`     | public game catalog reads                                                                          |
| Static assets                 | anything with a file extension — the SPA cannot boot otherwise                                     |
| `moderation.appealOpen` (RPC) | capability-gated, not session-gated — see below                                                    |
| `client.config` (both)        | static deployment configuration for app clients; reads nothing about the caller                    |
| `/api/v1/*`                   | the app-client surface; cookies stripped, bearer only, no CORS — see below                         |
| `appAuth.exchange` (both)     | app sign-in: the single-use code plus PKCE verifier is the capability                              |
| `GET /app/callback/*`         | a 303 to `/authorize/complete` that drops the code; serves nothing else                            |
| `GET /.well-known/` app files | `assetlinks.json`, `apple-app-site-association`: public app identities from config, no caller data |
| `post.thread`/`post.list`     | session-optional reads; `list` admits an anonymous caller only on                                  |
| (reply modes)/`post.linkCard` | its `parentId`/`continuationRootId` modes — the permalink's halves                                 |

**`/api/auth/admin/*` returns 404 before the auth handler sees it.** The
better-auth admin plugin gates on its own `adminRoles` option, which cannot
express this app's moderator/staff/admin hierarchy. Blocking those endpoints
keeps `/rpc` the only route to a moderation action, so the rank hierarchy and
the audit log stay the only enforcement surface.

Post and account moderation check target state
and rank inside D1 write batches. Audit records, in-app notices, report stamps,
session revocation and applicable appeal closure roll back together. The role
catalog remains the authority for rank checks; restoring a contested role must
not overwrite a newer grant. Email intent commits with the action and the jobs
Worker retries delivery. Appeal intake and review use guarded D1 batches.

**Other RPC mutations require a session.** They build from
`protectedProcedure`; the public reads build from `publicReadProcedure` and
apply per-user or per-IP budgets. Pages outside `isSignedOutPath` are gated
by the server before the bundle even downloads. The public permalink's own
gates are the ones that replaced the blanket session demand: an anonymous
caller of `post.list`'s feed modes is refused UNAUTHORIZED exactly as before,
`/media` answers an anonymous caller per key through the same authorizers
(a null viewer gets no owner exemptions and no moderator bypass), and the
same visibility rules that hide a post from a signed-in reader hide it — and
its head, and its media — from an anonymous one.

The branding site (`apps/branding`) is the one deliberately public
**document**: it is routed by Host header ahead of the page gate, so it opens
no path on the app's own hostnames, and it reads nothing — no session, no
database, no bucket. Its scripts are same-origin module scripts from its own
build, already covered by the enforced CSP's `script-src 'self'` (which has
no inline allowance), and HSTS `includeSubDomains` — sent by the apex all
along — now
does real work keeping the subdomain HTTPS-only, which is intended.

### The signed-out appeal mutation: `moderation.appealOpen`

This is the only session-optional mutation. A banned or suspended user cannot
sign in, so the appeal link in their notification email must work signed out.
The public game and post reads listed above use `publicReadProcedure` instead.

`packages/api/src/procedures.ts` exports `baseProcedure` for this single
procedure. It is not unguarded — it is **capability-gated**:

- The link carries an HMAC-SHA256 token signed with `APPEAL_TOKEN_SECRET`
  (`packages/api/src/appeal-token.ts`): base64url payload, `.`, signature.
  The Worker entrypoint must pass this secret explicitly to its signer and bind
  it through API context. There is no environment lookup or built-in fallback;
  empty/short secrets are rejected.
- Verification uses Web Crypto `subtle.verify` after size and encoding
  checks, re-parses the payload against its schema, and enforces a 7-day TTL.
  A tampered, malformed or expired token is indistinguishable from an invalid
  one.
- The endpoint and verifier cap tokens at 4 KiB, and the verifier accepts only
  canonical unpadded base64url payload and signature. Oversized or alternate textual
  encodings are rejected before HMAC comparison or database work.
- The signature check itself is deliberately unthrottled: it is a cheap HMAC
  comparison performed before any database work, and only a holder of a valid
  link can get past it to consume budget.

The procedure itself only validates the input shape. Everything the paragraph
above describes is enforced in `packages/api/src/appeal-intake.ts`, which owns
intake as one module: the two capability sources (the email link, and a
signed-in author's own removed post — never a session on the token path, and
never the post path for an anonymous caller), the budget each spends, the
appealable/current/latest gates, the replay policy and the insert whose unique
constraints settle a race the pre-read cannot. That ordering — verify, then
charge, then read — is the module's invariant, not the procedure's.

`client.config` and `appAuth.exchange` are the other `baseProcedure`
consumers. `client.config` returns static deployment configuration (app version
floors, feature flags, the legal version, published limits), reads no session
field and is IP- or user-keyed under the `read` budget. `appAuth.exchange` is
capability-gated by a single-use sign-in code and its PKCE verifier (below).
Anything else building on `baseProcedure` is a bug.

### The app-client surface: `/api/v1`

`/api/v1` mounts the same router as `/rpc` in oRPC's OpenAPI encoding, for the
Android, iOS and desktop apps. Every procedure keeps its gates, budgets and
visibility predicates; there are no app-only shortcuts. The HTTP boundary
deletes the `Cookie` header before anything resolves a session, so ambient
browser credentials never authenticate here; the surface therefore needs no
CSRF token, and it sends no CORS headers, so no web page can call it with
credentials. Bodies keep `/rpc`'s declared and actual byte caps and the
large-body session gate. `moderation.appealOpen` is not mounted there
(`packages/api/src/client-surface.ts`): its smaller body ceiling is tied to the
`/rpc` path, and appeals stay in the browser.

## Authentication and sessions

**Source:** `packages/auth/src/index.ts`, `packages/auth/src/social.ts`

- **No session cookie cache.** A revoked session must stop authenticating
  immediately; `revokeSessionsOnPasswordReset: true` is the other half of
  that. Every session check is a real lookup, including the `/media` gate.
- **Password accounts must prove their email before they can do anything.**
  `emailAndPassword.requireEmailVerification` is `true`, so a password sign-up
  creates the account but issues **no session** — and a sign-in with the
  correct password is refused until the address is verified. That single
  control is what gates every access path: with no session, the server page
  gate and `protectedProcedure` already refuse the account, so no separate
  `emailVerified` check exists (and must not be added to `protectedProcedure`
  — it would lock out OAuth accounts whose provider reports an unverified
  address, a flow this app deliberately keeps). `sendOnSignIn: true` makes the
  refused sign-in re-send the link, which is the whole recovery path; the
  resend and the failure states are worded generically so neither becomes an
  account-existence oracle. Every account predating this rule was
  grandfathered by the `0014_grandfather_email_verified` migration rather than
  locked out.
- **OAuth credentials are all-or-nothing per provider.** A half-configured
  pair must not render a button that fails at the token exchange; the server
  refuses to boot on one. Sign in with Apple is optional and needs all four of
  its secrets; its client secret is an ES256 JWT minted at startup from the
  `.p8` key, so no long-lived secret is stored. Apple is not a trusted provider
  for automatic account linking. Deleting an account revokes its Apple tokens
  (best effort; a failure is recorded without identifiers and does not block
  the deletion).
- **`trustedOrigins` is `[webOrigin]` only.** Automatic account linking is
  restricted to `trustedProviders` in `packages/auth/src/social.ts` — google
  and discord, intersected with the providers actually configured, and gated
  per account by a verified email. That list is the control deciding whether
  an OAuth identity may attach to an existing account; twitch is deliberately
  not on it.
- **Better Auth's own rate limits** use a dedicated SQLite Durable Object
  namespace and cover the
  security-sensitive endpoints (sign-in, sign-up, handle lookups, the 2FA
  challenge, mail-sending). The E2E fixture explicitly disables this limiter;
  hosted application entrypoints always inject its persistent storage adapter.
- **Handle availability is deliberately observable, with bounded probing
  (issue #380).** Keep the actionable `USERNAME_IS_ALREADY_TAKEN` response
  so someone registering or changing their handle can choose another.
  `/sign-up/email` accepts three attempts per 60 seconds, including failures;
  `/is-username-available` and `/update-user` each accept ten. The username
  plugin's update hook checks uniqueness before the endpoint's session guard,
  making that path an anonymous lookup too. Budgets are separate per path and
  resolved client IP; a deployment proxy must provide trustworthy client IP
  headers; malformed or missing proxy identities are rejected at HTTP ingress. These limits reduce
  harvesting and sign-up email abuse; they do not make public handles secret
  or prevent probing from distributed IPs.
- **One email identifies one account, verified or not (issue #380).** Better
  Auth lowercases sign-up emails before lookup and persistence, and the
  `user_email_unique` constraint has enforced uniqueness since migration
  `0000`. With email verification required, signing up again with that email
  and a different free handle deliberately returns HTTP 200 with a synthetic
  user and `token: null`. It creates no user or credential and does not replace
  the existing account's fields or password. Do not turn this into an
  email-taken error: that would reveal private email membership. The auth
  integration suite checks the database after these responses, including
  case variants and both verification states. A response object alone does
  not establish duplicate persistence. This is not a blanket guarantee
  against email enumeration: the existing-email branch skips creation hooks,
  so invalid consent or date-of-birth fields can produce a different outcome
  for a fresh email. That pre-existing distinction is separate from the
  reported duplicate-persistence finding.
- **The page gate must recognise the `__Secure-` cookie prefix** used over
  HTTPS. A mismatch redirects every signed-in visitor on every page.
- **App clients hold their own Better Auth sessions (the native client
  program).** The `/authorize` page issues a code only after the person
  confirms. The confirmation is accepted only as a same-origin, top-level
  document navigation (`Origin`, `Sec-Fetch-Site: same-origin`,
  `Sec-Fetch-Mode: navigate`, `Sec-Fetch-Dest: document`) and is answered with
  the 303 itself, so the code never reaches page script: an XSS on the web
  origin still cannot obtain a credential it could keep. Redirect URIs are an
  exact-match allowlist per client and environment
  (`packages/api/src/app-clients.ts`); production accepts only https callbacks
  on the web origin and the desktop loopback. Codes are 256-bit, stored as
  SHA-256 hashes, expire in 60 seconds, are consumed by one D1 statement that
  also checks expiry, are bound to the client, redirect URI and S256 challenge,
  and are never logged. Any failed exchange burns the code. The exchange checks
  bans itself because Better Auth's ban hook runs only inside its own
  endpoints. The resulting session is an ordinary session row
  (`client_id` set), so revocation, bans, password-reset revocation and the
  push cascade apply unchanged; revoking one also closes its event streams.
- **Bearer credentials are accepted on exactly three routes.** `/api/v1`,
  `/media` and `/events/messages` turn `Authorization: Bearer <signed token>`
  into the session cookie it equals before session resolution; every other
  route deletes the header, so `/rpc`, `/api/auth` and the page gate stay
  cookie-only. The token is the HMAC-signed value a cookie carries, so a
  database read alone cannot forge one. A malformed bearer gets 401. Better
  Auth's bearer plugin is not installed, so no response ever exposes a
  `set-auth-token` header to browser script. App sessions slide to thirty days
  from last use (browser sessions keep seven); there is no refresh token.
- **Self-serve deletion re-authenticates through the inbox.** Better Auth's
  `deleteUser` is enabled with `sendDeleteAccountVerification`: every request
  (`account.requestDeletion`, or `/api/auth/delete-user`, three per five
  minutes) emails a single-use, one-hour token, and deletion happens only when
  that token is presented by the same account's session. Session age is not
  used for accounts with a deliverable address, because an app session can be
  minted from an old web session. Accounts with a `.invalid` placeholder address
  may delete only from a web session created within ten minutes. Deletion
  removes every session (immediate revocation, streams closed) and cascades;
  storage and Stream cleanup follow the existing durable trigger paths.
  `moderation_action` rows and reports about the account survive by design; a
  banned account holds no session and cannot self-delete.
- **`hasValidSession` fails open.** A database blip degrades to "the client
  gate decides", never to a mass sign-out — a deliberate availability trade
  that the client-side gate still backstops.
- **Legal consent is refused server-side, not just asked for.** The dialog in
  the web app is a courtesy; `protectedProcedure` is the control. An account
  with no recorded acceptance, or one naming a superseded version, gets
  FORBIDDEN from every procedure — which is what covers the creation paths the
  sign-up hook cannot see (OAuth, passkey, and accounts predating the record).
  Deliberately reachable without consent, all outside oRPC: accepting, the
  `/welcome` claim, signing out, and the documents themselves. So is
  `moderation.appealOpen`, which builds from `baseProcedure` — a banned
  account must be able to appeal without first being asked to accept
  anything.

### Redirects

`?redirect=` round-trips through OAuth, so nothing in its path is trusted.
`sanitizeRedirect` in `apps/web/src/lib/redirect.ts` accepts only a value that
starts with a single `/`, contains no whitespace, is at most 2048 characters,
and does not point back at an auth page. Everything else — absolute URLs,
protocol-relative `//host` — becomes `null` and the caller falls back to its
default.

## Rate limiting

**Do not state that all limiting is keyed on `user:<id>`.** The API also
limits anonymous reads and appeal capabilities; Better Auth limits auth requests.

| Mechanism                                   | Key                                                        |
| ------------------------------------------- | ---------------------------------------------------------- |
| `rateLimit(policy)` middleware              | `<policy>:user:<id>`                                       |
| `rateLimitCapability(context, policy, key)` | `<policy>:appeal:<nonce>` or `<policy>:appeal:<actionId>`  |
| `publicRateLimit(policy)`                   | `<policy>:user:<id>` or `<policy>:ip:<normalized address>` |
| better-auth's own limiter                   | per IP, stored in a dedicated Durable Object               |

The native HTTP boundary overwrites `x-mytuums-client-ip` before auth, RPC or
session dispatch. After exact-origin and environment admission it validates
Cloudflare's single `CF-Connecting-IP`; client-supplied internal or forwarded
headers cannot select a budget. Missing, invalid or combined addresses return
400 before application dispatch, except the exact `/live` and `/health` probes.
There is no fallback to `X-Forwarded-For`.

The separate loopback development entrypoint accepts only its fixed HTTP local
origin and supplies the loopback identity. Production cannot select that entrypoint.
Legacy Node transport tests retain Railway/edge-secret/socket-address contracts,
but those helpers are not deployed listeners.

`@my-tuums/auth/client-ip` owns the internal header and Better Auth IP options.
Both limiters reuse Better Auth's IPv4-mapped IPv6 normalization and IPv6 /64
bucketing. Signed-in RPC budgets remain per user. In-process callers with no
HTTP identity retain a bounded fallback; deployed proxy traffic cannot reach it
with a missing identity.

The Cloudflare client-IP contract is documented by
[Cloudflare](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip).

`rateLimitCapability` is deliberately not a middleware: the appeal key only
exists after the handler's own branch work (an HMAC verify, or the removal
lookup), so deriving it earlier would mean doing that work twice. It is never
keyed on an IP, so the "no anonymous IP-keyed bucket" property holds there
too.

The eighteen policies in `packages/api/src/rate-limit.ts` are per-minute
unless stated:
read 300, like 120, bookmark 120, favoriteGame 120, follow 60, repost 60,
write 15, upload 10, search 120, report 20, block 30, moderate 60,
notification markRead 60, linkCard 300, messageSend 60, appAuthExchange 30
(keyed on the client address: no session exists yet), appAuthIssue 10 and
accountDeletion 3 per five minutes (each request sends an email). The `linkCard`
tier is sized like `read` because its middleware charges every call —
cache-served cards included — and a feed asks for one card per post.

The deployed API limiter is **fixed-window and durable**. A policy/caller pair
maps to an opaque, hashed Durable Object name; an atomic SQLite counter keeps
the window across isolate restarts, and counter failures fail closed. Preview
and production have separate namespaces. `createRateLimiter` is the in-memory
substitute used by isolated tests; its `maxKeys` warning does not cap admission.
Better Auth uses a separate durable counter with inactivity-window semantics.

## Outbound fetches

**Link preview cards** (`packages/api/src/link-card-http.ts`,
`packages/api/src/link-card.ts`) are the one surface where author-chosen text
makes the server dial out (issue #260):

- Only `http`/`https` targets are fetched — the same scheme rule the client's
  linkifier applies. The procedure is session-optional (the public permalink
  renders the same cards a signed-in feed does), so the `linkCard` tier that
  rates it is IP-keyed and must bound anonymous dial-outs, not just members'.
- The hostname is resolved by the server and **every** resolved address must be
  global unicast before any request is made. Loopback, RFC 1918 private,
  link-local (including `169.254.169.254`), CGNAT, unique-local, NAT64 (both
  the well-known and local-use blocks), Teredo, benchmarking, multicast and
  the reserved/documentation ranges of both families are refused, as is
  anything unparseable — fail closed. IPv4-mapped IPv6 is refused outright in
  **both** spellings: the URL parser canonicalizes `[::ffff:127.0.0.1]` to
  the hex form `[::ffff:7f00:1]`, so judging only the dotted spelling judged
  nothing a request can actually carry. The same table is re-applied at
  connect time, inside the HTTP client's own resolution
  (`createConnectValidatedLookup` in `packages/api/src/link-card-node.ts`):
  a rebinding DNS server that answers the pre-flight check with a public
  address and the actual connection with a private one still finds no socket
  to open — the address the client connects to, not the one it once resolved
  to, is what the range table must pass.
- Only the scheme's own port is dialled — 80 for `http`, 443 for `https`,
  explicit or default. A host's non-web ports (databases, internal status
  endpoints) are not card targets, first hop or redirect hop.
- Redirects are followed manually, at most four, and every hop re-runs the
  scheme, port and address checks — a public first hop cannot launder a
  redirect to a private one.
- One wall-clock deadline covers every hop, the body is cut off at a byte cap,
  and an HTML content type is required before parsing. Every refusal — plus a
  missing Open Graph payload — is cached as "no card" for the window, so a
  hostile or dead URL is asked about once, not per view.
- A target's lead image is fetched through the same guard, validated from its
  bytes like an upload, and stored in this app's own bucket under
  `link-cards/` — never hot-linked. `/media/link-cards/*` is readable without
  a session by design: it mirrors already-public web content, and the
  anonymous permalink needs it (see `canViewLinkCardMedia`).
- A card is shared by every post carrying its URL, so a hostile unfurl is a
  viewer-wide object: `moderation.purgeLinkCard` (moderator gate, `moderate`
  tier) nulls the row, removes the stored image, and stops the URL from ever
  unfurling again — the purge's actor and reason are recorded on the row.

## Media

**Cloudflare video boundary:** `packages/api/src/stream.ts` requires private
Stream videos and verifies their environment-scoped creator before provider
operations. Tus destinations are validated; only the owner receives upload
capabilities, which are cleared on completion/termination. Creator identity is
recorded before provider I/O, allowing recovery after ambiguous creation and
account deletion. Browser declarations/upload completion do not authorize a post.

`packages/api/src/stream-publication.ts` accepts validated Stream metadata and
latches author eligibility, target visibility and the processing deadline inside
its publication batch. Post, attachment, notification and pending-text removal
share that commit. It does not claim FFmpeg-specific codec/frame validation,
derivative storage accounting or source deletion. Those are accepted Stream
processing differences of the native Stream runtime.

Failure commits one notice, private-text/caption erasure and cleanup debt.
Cleanup survives account deletion and retains empty tombstones for 24 hours to
catch late provider visibility; that recovery window is not a provider guarantee.
Moderation retains successful media for the existing author/moderator evidence
gates. Author deletion schedules provider removal.

`packages/api/src/video-media.ts` gates manifest-token issuance, posters, caption
retrieval and timeline previews on current post visibility, rechecking after
provider I/O. Native tokens expire after one hour. Their holder can access Stream
directly during that period, including after an app permission change; those
requests do not revisit Cloudflare Access. The app exposes no raw-source or
arbitrary media path. Captions have a 1 MiB bound; preview indexes contain at most
150 local authorized thumbnail paths and no bearer token.

Signing no longer re-reads provider state (issue #405): a `published` row, the
stored Stream UID, the environment-scoped creator identity and the
signed-URLs-at-creation invariant already gate issuance, so the manifest and
poster path binds the stored UID to a freshly generated token on the fixed
`videodelivery.net` origin without a `details()` round-trip, and the
post-provider visibility recheck remains. Each phase of that path is timed in
an identifier-free `video_media_timing` event for hosted before/after
measurement. HLS manifests and segments are never cached or proxied; Stream's
own CDN delivers them.

Authorized R2 image bytes carry an authorization-preserving Workers Cache API
layer (issue #405) in the application Worker: the per-request D1 authorization
runs before any cache consultation and again before delivering cached bytes,
the cache key is a synthetic canonical URL derived from the object key alone
(no cookies, session headers, query strings or viewer identity), profile
originals (`.orig`) are excluded, and every browser-facing response stays
`private, no-store` — the stored cache copy is a separate internal response
with a bounded TTL. No Cache Rule sits in front of `/media/*`, so no cache
path can bypass the Worker authorization boundary. Only aggregate
hit/miss/error events are recorded; media keys and viewer ids never enter
logs.

Worker routing, environment admission, exact Stream CSP destinations and
scheduled recovery are deployed. Use [video operations](video-operations.md)
for native recovery and maintenance procedures.

**Upload validation** (`packages/api/src/image.ts`):

- The stored type is the **sniffed** type, never the declared one, and the two
  must agree or the upload is refused.
- A type that sniffs correctly but has no parseable header is refused — it is
  not an image this app can reason about.
- Bounds: per-slot byte limits for the display and original variants, and a
  50-megapixel ceiling that stops a decompression bomb before any decode.
- `isSafeObjectKey` is the path-traversal guard; `objectKeyFromMediaPath`
  returns `null` for anything that is not one of this app's own keys
  (a provider avatar URL, for instance).
- The `/rpc` Content-Length cap is derived from those limits and enforced
  **before** oRPC buffers a multipart body — which happens before auth or rate
  limiting would otherwise see the request.

**Upload processing** (`apps/web/src/lib/media.ts`) — the client pipeline,
not the boundary:

- Every upload path re-encodes in the browser before anything is sent. The
  profile slots upload an untouched original beside the display variant on
  purpose: a user must be able to refit their picture without having lost
  pixels. Post attachments keep **no original** — the composer replaces each
  picked file with its canvas re-encode before it joins the draft (issue
  #207).
- A canvas encode emits pixels only, so **post attachments carry no EXIF,
  GPS or other container metadata** on the app's own upload path. Profile
  originals keep their metadata by the same token — deliberately, behind
  profile-media authorization rather than feed-wide reads.
- The guarantee is cooperative, like the rest of the pipeline: post-image
  validation sniffs and bounds whatever actually arrives but does not strip
  it, so a caller bypassing the web app could still store verbatim bytes;
  `canViewPostMedia` bounds who can fetch them. The re-encode also bounds
  what ordinary uploads weigh: never upscaled, at most 4096 px per side,
  shrunk until within `POST_ATTACHMENT_MAX_BYTES`.

**Replacement and removal** (`packages/api/src/profile-media.ts`):

- The lifecycle registers an upload intent before any storage write, then
  publishes the pair and consumes its unexpired intent in one D1 batch.
  Triggers capture the actual previous paths in each serialized transition,
  so concurrent replacements record cleanup for every superseded pair.
- Replacement cleanup uses only previous managed paths; provider URLs are
  ignored. Paths are immutable and cannot be reattached through profile edits.
  Cleanup debt survives account deletion and failed removals.
- A failed write or rolled-back batch leaves the profile untouched. Unconsumed
  uploads expire after 30 minutes and cannot publish afterward. Never delete
  newly written objects on an ambiguous database acknowledgement: publication
  may already have committed. Recovery retries cleanup; inventory reconciliation
  lists objects before reading pending and live references in one SQL snapshot,
  covering late PUTs without a gap during publication.

**Retrieval:**

- `/media` requires GET or HEAD, then resolves the session if a cookie is
  present. Session-optional since 0.4.0 (the public permalink renders media):
  an anonymous caller proceeds with a **null viewer**, and whether they may
  see a key is the per-key authorization below — never a blanket answer. A
  cookie-bearing caller whose session store cannot be read gets 503, fail
  closed: there is no viewer identity to authorize against. Keys are
  unguessable uuids, so an anonymous probe of well-formed shapes learns
  nothing about which objects exist.
- The Worker streams the private R2 image with `private, no-store` on every
  browser response. It checks current authorization before storage or cache
  access and again before returning bytes; a block, ban, removal or profile
  change during I/O can still refuse delivery. Eligible immutable image bytes
  may be shared in a six-hour internal Workers Cache API entry, keyed only by
  object key. The cache never makes the authorization decision. Profile
  originals (`.orig`) are excluded from that cache.
- Every key is authorized **per viewer**, post attachments included
  (`canViewPostMedia`): a moderator may inspect a reported or tombstoned post,
  and an ordinary reader must clear both post tombstones and the author
  visibility predicate. Private posts and private-account posts (issue #328)
  gate the same way — author, approved followers and moderators pass,
  anyone else (including anonymous) gets a 404. The one relaxation is that the
  **author of a moderation-removed post may still read its attachments** — it discloses
  nothing they did not upload, the objects deliberately survive a removal so a
  restore is lossless, and it is what lets `moderation.appealPreview` show
  someone the images they are contesting. Ban and block visibility still
  applies to them, and an author-_deleted_ post stays closed to everyone but a
  moderator because those objects are reaped. Profile display objects stay
  public for private accounts by decision — only posts, replies, lists and
  their attachments lock.
- Generated width variants inherit their base key's authorization. Cloudflare
  Images creates an allowlisted variant on demand; failed transforms fall back
  to the base image. R2 has no public delivery URL for these objects.

**Response headers** are set at the native HTTP choke point in
`apps/server/src/worker-response-headers.ts` and
`apps/server/src/worker-request-handler.ts`: a Content-Security-Policy with
`img-src 'self' https: blob:` (the `blob:` source is only for the transient
local image preview in the crop editor), `frame-ancestors 'none'`,
`X-Content-Type-Options: nosniff`,
`Referrer-Policy: strict-origin-when-cross-origin`, `X-Frame-Options: DENY`
and HSTS. Inner handlers win, so a handler setting its own header keeps it.
Cloudflare injects the Zaraz runtime from its same-origin `/cdn-cgi/zaraz/`
paths. The runtime does not emit a MyTuums analytics event before a valid
per-device opt-in. After opt-in, the controller reports a sanitised URL through
the same-origin Zaraz endpoint; the zone's native GA4 Managed Component forwards
the event server-side.
Google's analytics script and collection origins therefore remain absent from
`script-src` and `connect-src`. The GA4 action has no automatic page-load
trigger: the app's consent controller is the only caller that emits its custom
`MyTuumsPageview` event, and withdrawal disables that caller and clears existing
analytics identifiers.

**Executable inline scripts use per-response nonces.** Cloudflare's Zaraz and
JavaScript Detections features inject inline `<script>` elements after the
Worker returns HTML. Every HTML response therefore receives a fresh random
`script-src` nonce at the HTTP boundary. Cloudflare reads that nonce from the
CSP header and stamps it onto its injected scripts. The prebuilt `index.html`
does not need templating because the app has no executable inline script of its
own. Do not replace the nonce with `'unsafe-inline'`, reuse a nonce between
responses, or add `Cache-Control: no-transform`: the latter suppresses the edge
injection that supplies the Zaraz runtime.

The stylesheet-swap `onload` is an event handler, which nonces do not cover. It
stays restricted by `'unsafe-hashes'` plus the hash of its exact handler bytes.

## Privacy projection

`publicUserColumns` in `packages/api/src/users.ts` is a privacy boundary, not
a convenience selection. It is exactly: `id`, `name`, `username`,
`displayUsername`, `image`, `bio`, `bannerImage`, `createdAt`, `isPrivate`.

`isPrivate` is in because it describes the profile's visibility — what the
client's locked-account branch reads — like the counts, not its owner's
settings. Never add `email`, `twoFactorEnabled`, `lastLoginMethod`, `role` or any
preference column. Sign-in method in particular is reconnaissance, not profile
data. `packages/api/src/users.int.test.ts` pins the exact shape, so widening
it fails a test rather than shipping.

Visibility filtering is centralised in `packages/api/src/visibility.ts` so
banned, blocked or private content cannot leak through a surface that forgot
to filter. A blocked profile reads as "no such user" — the same response as a handle that
never existed, so the block itself does not leak. A banned profile resolves so
the UI can show a suspension stub, but `user.byUsername` redacts its authored
profile fields, relationship counts and viewer relationship state first. A
private profile still resolves for everyone so the client can render the
locked notice; its posts, replies, follower/following lists, search rows and
media rows hide from non-followers at the query layer (`privatePostHidden`,
`privateUserHidden`, `canViewPostMedia`), and `follow` becomes a request.
Privacy and block checks execute inside the same D1 batch as the relationship
write, notification and badge effects. `block` atomically severs pending requests
in both directions along with the follow edges. Approval and withdrawal cannot
act on a request read outside their write batch.

`post.unlike` and `post.unrepost` always allow removal of the caller's own
interaction, including after losing visibility. Their count reads apply the
full post visibility predicate in the same query as the aggregate. Hidden
and nonexistent posts both return success with a zero count and a false
viewer flag, preventing retained post IDs from exposing private activity.

**Ranked snapshots store IDs, never content.** A `feedRankSnapshot` row holds
ordered post IDs with repost attribution and the event instant — no text, no
media, no scores. Every ranked page re-reads its slice live through the
shared projection and re-applies the full visibility treatment (banned,
blocked, private) plus live follow state and scope/filter membership, so a
row hidden since the build drops instead of rendering; removed or deleted
posts drop rather than stubbing. Ranked reads are signed-in only — an
anonymous ranked call is refused UNAUTHORIZED, and the snapshot binds the
viewer's id. Resuming with an unknown, foreign, mismatched-scope,
mismatched-filter or expired id is an explicit error asking for a Refresh,
never a silent restart under a fresh ordering. Expiry is enforced at
authorization time (an expired row is refused immediately); physical deletion
is opportunistic request-time maintenance, not a guarantee — a row past its
30-minute TTL is already unservable whether or not it has been reaped. No
impressions are recorded and no Redis is involved, so there is no
view-history store to leak.

## Moderation authority

- The hierarchy is `user` → `moderator` → `staff` → `admin`
  (`packages/api/src/roles.ts`). `canManageRole` is **strictly greater**: no
  one may appoint or demote a peer.
- The rank guard lives in `packages/api/src/moderation-actions.ts`, on the
  inverse paths as well as the forward ones, so no restore can skip it.
- The audit log is **append-only**. Every effect — forward and inverse —
  reads its guard `FOR UPDATE` inside its own transaction: an unlocked
  pre-read is a TOCTOU that two concurrent restores both pass and both log,
  and a double log is a lie about what happened. The role overturn checks the
  contested grant under that same lock (`restoreRoleEffect`), so a racing
  `setRoleEffect` can never be clobbered by an appeal that already passed its
  currency check. Moving any of these reads out of the transaction re-opens
  the race.
- Appeal intake and manual reversal lock the contested `moderation_action` row
  before touching appeals. Holding that stable row through intake's validation
  and insert prevents a reversal from observing no appeal and then committing
  before a concurrent intake creates one. Manual reversal continues with the
  appeal row and then the target row, matching review's appeal-before-target
  order.
- Appeal review excludes the moderator who took the original action.
- **Moderators never browse private conversations.** There is no surface —
  queue, case view, audit or CLI — that lists or searches `conversation` or
  `message` rows, and no per-message removal power. DM content reaches
  moderation exactly one way: a participant files a report, whose snapshot
  (the reported message plus up to ten before it) is the evidence a case view
  renders and the only copy a moderator sees. Sanctions are sender-side
  (warn-equivalent dismissals, suspension, ban) through the existing user
  actions; a `case_resolved` audit row for a message case names the sender,
  with the message id in its `details`. Deleting the reported message does
  not withdraw the evidence — the report row is deliberately FK-less.
  Message attachment reads require a conversation participant and a live
  message, or a moderator and an exact media path captured in a submitted
  report (including its bounded context). A report never unlocks the whole
  conversation. Snapshots retain all images, voice and video metadata; message
  tombstones preserve their media for reporting. Hard account deletion can
  retire the underlying bytes while report metadata remains. Voice uploads
  are limited to 10 MB and sniffed against a closed container allowlist; the
  five-minute duration is a bounded client declaration, not trusted proof of
  the encoded audio length. Video access uses the existing short-lived Stream
  capability, with the same revocation window as post videos.
- The bootstrap promotion (`pnpm db:promote`, with `--remote` for PoC D1)
  is the one deliberate exception to "role changes go through `/rpc`": it
  exists to appoint the first admin before anyone can moderate. It is
  bootstrap-only by construction — `promoteUser` in `packages/db/src/promote.ts`
  atomically refuses to run once an admin already exists, including concurrent
  invocations. The CLI validates the isolated PoC account/database and defaults
  to local bindings, so it cannot become an
  unrestricted production role setter that bypasses the rank guard and the
  audit log.

## Configuration and secrets

- `apps/server/worker/index.ts` validates the fixed environment origin/account,
  its public-or-Access admission mode, minimum 32-character auth secret and all
  three OAuth credential pairs. Private environments also require an Access audience.
  Missing or malformed configuration fails closed with a content-free event;
  no environment values or validation details enter the response/log. Secrets
  come from bindings, not process environment. The old Node application boot path is removed.
- The Cloudflare auth factory receives explicit database, origin, secret,
  provider credentials and delivery transport. Its `packages/auth/src/env.ts` defines only
  the OAuth credential type; no auth module reads process environment or supplies
  fallback credentials. Email templates receive the deployment origin explicitly,
  including notices that contain no action link.
- `BETTER_AUTH_SECRET` belongs only to the app's authentication sessions.
  `APPEAL_TOKEN_SECRET` independently keys appeal links and is shared by the app
  and jobs Workers. Rotating the latter invalidates outstanding appeal links;
  rotate it consistently on both Workers. Pending notices hold private content
  in D1 for at most 24 hours, are deleted after acknowledged delivery, and cascade
  with recipient deletion. Workflow state contains counts rather than message
  text or capabilities. Accepted-but-unacknowledged delivery may repeat after
  lease recovery; the provider binding supplies no idempotency key.
- `.gitignore` covers `.env*` — including stray backups like `.env.bak`, which
  would otherwise be untracked-but-committable files holding live credentials.
- The access log records the pathname only, never the raw URL, because query
  strings are where tokens end up.
- Native auth/provider diagnostics must not include credentials, recipients,
  SQL parameters, media keys or capability URLs. Better Auth receives a safe
  logger; its API-error hook converts unexpected failures to a generic 500
  APIError so Better Call cannot log the raw exception afterward. Moderation
  mail failures retain only the generated request identifier. Local workerd
  and API regressions enforce these properties; hosted log inspection remains
  a deployment gate.

- Every third-party GitHub Action is pinned to a full commit SHA; every
  checkout sets `persist-credentials: false` so the `GITHUB_TOKEN` cannot ride
  out in an uploaded artefact.

## Test and environment isolation

- **Native test resources are isolated and named with `_test`.**
  `packages/db/src/testing/d1.ts` creates ephemeral D1 runtimes; E2E's explicit
  database/bucket names and persistence roots are guarded by
  `e2e/support/platform.ts`. No test selects a production URL or remote bucket.
  Maintenance tools separately validate the exact PoC resource pair and default
  to local storage; remote access requires an explicit flag.
- **Every hosted environment has its own D1/R2 pair and Stream creator namespace.**
  A cleanup job must never cross that boundary or bind the migration archive.
- **E2E and local development capture mail through synthetic transports.**
  They load no provider credentials and cannot send fixture mail externally.
- **`@my-tuums/auth/testing`** exposes privileged helpers (session minting, OTP
  capture) and is reachable only through that subpath. Never import it from
  application code.

## Further reading

- [../SECURITY.md](../SECURITY.md) — how to report a vulnerability.
- [architecture.md](architecture.md) — the route order and flows referenced here.
- [operations.md](operations.md) — environments, secrets, and CI.

## Browser notification subscriptions

Browser push is explicit opt-in and belongs to one login session. Session revocation
cascades to the endpoint and queued deliveries; the sender separately enforces expiry,
recipient bans and the inbox's current visibility/read state. Provider URLs are
restricted to the supported HTTPS push services, with redirects refused. Pushes
contain no user content and display a generic inbox alert. An already-accepted
provider message can outlive logout briefly. See [browser notifications](browser-notifications.md)
for key custody, delivery semantics and the endpoint allowlist.

## App push registrations

App push tokens (FCM, APNs) belong to one session, like browser subscriptions,
and go with it on sign-out, revocation or account deletion. Registration is
accepted only for channels the deployment advertises. Pushes carry a kind and
an opaque id, never text, names or previews: Google and Apple see that a
MyTuums event happened, not what it was. The app fetches details with its own
token. Before every send the jobs Worker rechecks the session, bans, the
inbox's visibility rule, read state, message-request status, group membership
and direct-message blocks. Provider tokens and error bodies are never logged.
Only fixed provider hosts are contacted, with redirects refused. The jobs
Worker's `PushDispatch` entrypoint has no route and is reachable only over the
app Worker's service binding.

## Private message storage

Message text is stored as plaintext in D1 and is accessible to the service.
HTTPS protects transport; participant and block checks protect ordinary reads,
and moderators can read only the evidence captured by a participant report.
No browser-held message keys or recovery secrets are required.

## Group messaging membership

Only joined group members may send or read text/media. Invitations expose group
metadata and current members for informed consent, not message bodies. Leaving
or removal revokes new reads and sends; rejoining grants the full retained
history. Previously issued Stream bearer capabilities retain their existing
one-hour expiry. Membership/cap checks are inside D1 writes. Every joined member
has equal management rights; no creator privilege survives account deletion.

Blocks still prevent direct messages. Groups intentionally allow shared content
across blocks after explicit confirmation on Join when a block exists in either
direction. Confirmation is generic and does not reveal who initiated the block.
Moderation still receives only submitted evidence; no group browse privilege is
added. Invitation cooldowns and per-inviter budgets are enforced in D1 across
all groups and all inviters of a particular group/person pair.
