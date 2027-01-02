# Security

The trust boundaries, the surfaces that face untrusted input, and the
invariants a change must not quietly break. For the reporting policy, see
[../SECURITY.md](../SECURITY.md).

## Trust boundaries

The live trust boundaries are:

1. **The browser → application and branding Workers.** Exact-origin admission
   runs first. Public mode is restricted to the fixed production hosts; preview
   requires a verified Access JWT before any route or asset. Application
   sessions and authorization still apply after environment admission.
2. **Workers → Postgres and private R2.** The `DATABASE_URL` secret selects the
   environment's fixed database. SQL parameters, constraints and atomic transactions protect data writes;
   media authorization precedes storage access and delivery. Browsers receive no
   public R2 URLs.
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

The app serves auth, the REST API (`/api/v1`), media and SPA assets on one origin;
there is no separate production API origin or cross-origin API surface. Workers.dev and version preview
URLs remain disabled.

## Exposed surfaces

**Reachable without a session** (this list is exhaustive; verify against
`apps/server/src/worker-request-handler.ts` and
`packages/api/src/constants.ts`):

| Surface                                    | Notes                                                                                                                                          |
| ------------------------------------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /live`                                | native process liveness; no DB or session; environment admission still applies                                                                 |
| `GET /health`                              | exact match, DB-backed, returns `{"status":"ok"}`; a deployed Worker adds `release`, the version and short commit the web bundle already shows |
| `/api/auth/*`                              | better-auth's own endpoints, minus `/api/auth/admin/*`                                                                                         |
| Paths in `SIGNED_OUT_PATHS`                | the auth and legal pages, plus `/verify-email` and `/appeal`                                                                                   |
| `/post/<id>` permalinks                    | the app's public read surface (0.4.0) — see below                                                                                              |
| `/games` and `/games/<slug>`               | public game directory pages                                                                                                                    |
| `GET /api/v1/games*`                       | public game catalog reads (REST, plan 004)                                                                                                     |
| `/media/*`                                 | session-optional; every key is still authorized per viewer                                                                                     |
| The branding page                          | `about.mytuums.com` — a separate Worker with built SPA assets                                                                                  |
| Static assets                              | anything with a file extension — the SPA cannot boot otherwise                                                                                 |
| `POST /api/v1/native/sessions`             | a native app redeeming its one-time code; PKCE-bound, single-use, rate-limited by client address — see [native sign-in](native-auth.md)        |
| `POST /monitoring`                         | the browser's error beacon — see [below](#the-browser-error-beacon-post-monitoring)                                                            |
| `POST /api/v1/appeals`                     | the appeal intake: capability-gated, not session-gated — see below                                                                             |
| `POST /api/v1/appeals/checks`              | whether that appeal would be accepted; same capability, writes nothing — see below                                                             |
| post thread, list (reply modes), link card | session-optional reads; the list admits an anonymous caller only on its `parentId`/`continuationRootId` modes — the permalink's halves         |

**`/api/auth/admin/*` returns 404 before the auth handler sees it.** The
better-auth admin plugin gates on its own `adminRoles` option, which cannot
express this app's moderator/staff/admin hierarchy. Blocking those endpoints
keeps the moderation REST routes the only route to a moderation action, so the rank hierarchy and
the audit log stay the only enforcement surface.

Post and account moderation check target state
and rank inside database transactions; post moderation compares the actor with the
post's author (never the author, and must outrank them). Audit records, in-app notices, report stamps,
session revocation and applicable appeal closure roll back together. The role
catalog remains the authority for rank checks; restoring a contested role must
not overwrite a newer grant. Email intent commits with the action and the jobs
Worker retries delivery. Appeal intake and review use guarded transactions.

**Other API mutations require a session.** REST routes carry
`requireSignedIn` and the consent/onboarding gates; the public reads carry
`publicReadGates` and apply per-user or per-IP budgets. Pages outside `isSignedOutPath` are gated
by the server before the bundle even downloads. The public permalink's own
gates are the ones that replaced the blanket session demand: an anonymous
caller of the post list's feed modes is refused UNAUTHORIZED exactly as before,
`/media` answers an anonymous caller per key through the same authorizers
(a null viewer gets no owner exemptions and no moderator bypass), and the
same visibility rules that hide a post from a signed-in reader hide it — and
its head, and its media — from an anonymous one.

The branding site (`apps/branding`) is the one deliberately public
**document**. It is its own Worker on `about.mytuums.com`, with built assets only:
it reads no session, database or bucket, and the app Worker answers 404 for any
host but its own (`apps/server/src/worker-request-handler.ts`), so branding opens
no path on the app's hostnames. Its scripts are same-origin module scripts from its
own build, already covered by the enforced CSP's `script-src 'self'` (which has
no inline allowance; the only other script host is Cloudflare's Web Analytics
beacon), and HSTS `includeSubDomains` — sent by the apex all
along — now does real work keeping the subdomain HTTPS-only, which is intended.

### The signed-out appeal mutation: `POST /api/v1/appeals`

This and `POST /api/v1/native/sessions`, which redeems a native app's one-time
code ([native sign-in](native-auth.md)), are the only API mutations that need no
session. A banned or suspended user cannot
sign in, so the appeal link in their notification email must work signed out.
`POST /api/v1/appeals` (`packages/api/src/rest/moderation/`) has no session
middleware, but refuses NUL and calls `openAppeal` with the
`report:appeal:<nonce|actionId>` budget. The Worker refuses a lengthless or
oversized body (411/413). It is not unguarded — it is
**capability-gated**:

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

`POST /api/v1/appeals/checks` takes the same token or post id without a reason, needs
no session either, and answers whether opening that appeal would be accepted now. It
is not a new oracle: it runs the same target resolution and refusal expression as
`openAppeal`, so a caller learns only what submitting would have told them, in the
same words. It takes no lock, writes nothing and never spends the link; submitting
decides again. It is a `POST` so that the token stays in the body, out of URLs and
logs. Its body is bounded like any small REST body (413); the 411 rule stays specific
to opening an appeal.

Both routes only validate the input shape. Everything the capability list
above describes is enforced in `packages/api/src/appeal-intake.ts`, which owns
intake as one module: the two capability sources (the email link, and a
signed-in author's own removed post — never a session on the token path, and
never the post path for an anonymous caller), the budget each spends, the
appealable/current/latest gates, the replay policy and the insert whose unique
constraints settle a race the pre-read cannot. That ordering — verify, then
charge, then read — is the module's invariant, not the route's.

### The browser error beacon: `POST /monitoring`

Signed-out pages fail too, so the beacon takes no session and works during
maintenance. Everything in it is untrusted: anyone can forge a report, and a forged
`error` can open a Workers Issue. It therefore changes nothing but the logs.

- **Admission.** Any method but `POST` gets 405. Exact-origin, Access and client-address
  admission run first, as for every route. One address may send 60 reports a minute,
  then gets 429.
- **Same origin, JSON only.** `isCrossSiteWrite` refuses a post from another site or a
  sibling subdomain with 403, and any `Content-Type` but `application/json` gets 415.
  Otherwise any page could make its visitors flood the logs, each from their own address
  and budget. Both checks run before the budget is charged. A client that is not a browser can still
  post, so keep `client_error_reported` out of alerts on a first occurrence
  ([alerts](operations.md#queries-and-alerts)).
- **It is the one budget that fails open.** If the counter cannot be read the report is
  still taken: it protects nothing, and an outage is when reports matter.
- **Size.** 4 KiB, counted while reading, so a false `Content-Length` does not help.
- **Content.** `parseClientErrorPayload` rebuilds the report from an allowlist: unknown
  fields are dropped, one invalid known field refuses the whole report, and the route
  is reduced to a template. The check judges text by its form, so a short handle would
  pass as an `action`: the browser code must send constants only.
- **Privacy.** Cookies, the client address, `Referer`, `User-Agent`, the account and the
  request ID of the report itself are never logged. The address is used only as the
  counter's hashed key. A report may carry the request ID of the API call that failed.
- **No new recipient.** Reports stay in Cloudflare, already the host; there is no
  third-party SDK or subprocessor.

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
  gate and REST session middleware already refuse the account, so no separate
  `emailVerified` check exists (and must not be added to the middleware
  — it would lock out Google, Discord and Twitch accounts that signed up
  before the refusal below). `sendOnSignIn: true` makes the
  refused sign-in re-send the link, which is the whole recovery path; the
  resend and the failure states are worded generically so neither becomes an
  account-existence oracle.
- **Two-factor protects the password, not the other ways in.** With it on, an
  email or handle and password get a session only after a code (authenticator
  app, email or backup code), unless the person trusted that browser in the last
  30 days. Google, its One Tap, Discord and Twitch never ask for a MyTuums code:
  the app relies on the provider's own sign-in, and on whatever second factor the
  person set up there. A passkey does not ask either, because it is the second
  factor. Better Auth works this way (its two-factor hook runs only on
  `/sign-in/email` and `/sign-in/username`) and it is kept on purpose. So an
  account with two-factor on is only as safe as the provider accounts that can
  open it, and a provider need not be linked beforehand: one that reports the
  account's address as verified links itself at that sign-in (see
  `trustedOrigins` below). `auth.int.test.ts` pins the password half,
  `auth-linking.int.test.ts` the provider half.
- **OAuth credentials are all-or-nothing per provider.** A half-configured
  pair must not render a button that fails at the token exchange; the server
  refuses to boot on one.
- **`trustedOrigins` is `[webOrigin]` only, and no provider is a trusted
  provider.** `account.accountLinking.trustedProviders` is `[]`
  (`packages/auth/src/index.ts`), so Better Auth always reads the provider's own
  "email verified" flag when a sign-in's address matches an existing account:
  it links (silently) only when the provider reports the address verified and
  the local account's email is verified too, and otherwise refuses with
  `account_not_linked`. An explicit link from Settings needs the same
  provider-verified, matching address; a refusal (`unable_to_link_account`,
  `email_does_not_match`) returns to `/settings/account?error=<code>` through
  `errorCallbackURL` and shows a translated banner there, not Better Auth's own
  `/error` page. Google used to be trusted and is not any
  more, so a Google profile whose `email_verified` is false or missing can no
  longer attach to an existing account.
- **A first Google, Discord or Twitch sign-up is refused while the provider
  reports the email as unverified.** Otherwise the account would be created
  with someone else's address, signed in, and mailed a verification link: once
  the real owner clicked it, the other person would keep access through the
  linked provider identity. `user.validateUserInfo` (`refuseUnverifiedProviderSignUp` in
  `packages/auth/src/social.ts`) runs before the `user` row is written and
  acts only on `create-user`, so a refusal leaves no `user` or `account` row,
  sends no email and issues no session; the browser lands on the sign-in page
  with `?error=provider_email_unverified` (Google One Tap, which does not leave the
  page, shows the same message there). Better Auth takes `emailVerified` from the
  provider's claim (Google: the ID token's `email_verified`) and treats a
  missing claim as unverified. A returning person (provider account already
  linked), a link made from Settings, password sign-up, and a Discord or
  Twitch account that has no email at all (it gets a `…@discord.invalid` or
  `…@twitch.invalid` placeholder) are unaffected. Accounts created before this
  change are not touched, and a password account pre-registered with someone
  else's address becomes usable if that person clicks its verification link:
  that is the email-verification flow itself, not covered here. Better Auth's
  per-provider `requireEmailVerification` was not used: it refuses after the
  rows exist.
- **A provider's tokens and picture are never stored.** Google, Discord and
  Twitch hand over access, refresh and ID tokens at sign-in. Nothing reads them
  afterwards, so `databaseHooks.account` writes null instead (`packages/auth/src/index.ts`),
  on sign-up, return and linking. Better Auth's `get-access-token` and
  `refresh-token` endpoints therefore have nothing to hand out. A feature that
  calls a provider later must store its token encrypted
  (`account.encryptOAuthTokens`). The picture is dropped because its link made
  every viewer's browser contact the provider; people upload their own instead.
  Migration `0015` cleared both for existing accounts.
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
  endpoint's session guard runs before the username uniqueness check, so
  anonymous `/update-user` probes return 401. Budgets are separate per path and
  resolved client IP; a deployment proxy must provide trustworthy client IP
  headers; malformed or missing proxy identities are rejected at HTTP ingress. These limits reduce
  harvesting and sign-up email abuse; they do not make public handles secret
  or prevent probing from distributed IPs.
- **One email identifies one account, verified or not (issue #380).** Better
  Auth lowercases sign-up emails before lookup and persistence, and the
  `user_email_unique` constraint has enforced uniqueness since migration
  `0000`. With email verification required, signing up again with that email
  and a different free handle deliberately returns HTTP 200. It creates no user or credential and does not replace
  the existing account's fields or password. Do not turn this into an
  email-taken error: that would reveal private email membership. The auth
  integration suite checks the database after these responses, including
  case variants and both verification states. A response object alone does
  not establish duplicate persistence. **The answer is the same for a
  registered and an unknown address.** Better Auth runs the creation rules only
  for a new address, so `hooks.before` runs them for every `/sign-up/email`,
  before the address is looked up: missing consent, an age under 15, an image,
  or a value the later steps cannot store or put in a link gets the same refusal
  either way. Every field the endpoint accepts was tried with wrong types, broken
  characters and extreme values. A completed sign-up always answers
  `{ token: null, user: null }`, and not before one second (`SIGN_UP_MINIMUM_MS`),
  because only a new address writes rows.
- **The owner of the address is told by mail.** Signing up again with a
  registered address mails its owner that they already have an account, with links
  to sign in and to choose a new password. It goes out after the answer, at most
  once an hour per account, and a failed send only logs
  `existing_account_email_failed`.
- **What sign-up still reveals, by choice.** Sign-up creates the account at once,
  so three ways to learn whether an address is registered remain. Each is limited
  to three tries a minute per client address, and the first two leave a new
  account and a mail behind when the address was free. Closing the first two would
  mean creating nothing until the link in the mail is opened.
  - Sign up with the address, a handle and a password of your own, then see
    whether that handle is now taken or that password answers "email not verified".
  - Send several sign-ups for one address at the same moment. They all succeed for
    a registered address; for a free one, one succeeds and the others fail on the
    unique email.
  - Time many answers while the server is under heavy load. Work that takes longer
    than the one-second minimum shows, and a new address needs slightly more.
- **No sign-up or password-reset answer waits for its email.** Sending takes
  hundreds of milliseconds and only happens for some addresses, so waiting told
  a caller which addresses have an account. The application Worker passes
  `runInBackground` to `createAuth`; the mail finishes under `waitUntil`, with
  the same retries, and a failed send is logged without content. The resend
  button (`POST /api/auth/send-verification-email`) never waits and never reports
  a failed send either, because only an unverified account gets that mail; the
  log says `verification_email_failed` and the page says to check spam and try again.
- **The page gate must recognise the `__Secure-` cookie prefix** used over
  HTTPS. A mismatch redirects every signed-in visitor on every page.
- **The page gate fails open when the session store is unavailable.** The
  Worker serves the document shell (it only redirects an anonymous visitor), so a
  database blip degrades to "the client gate decides", never to a mass sign-out —
  a deliberate availability trade that the client-side gate still backstops. API
  and media authorization still fail closed.
- **Legal consent is refused server-side, not just asked for.** The dialog in
  the web app is a courtesy; `requireLegalConsent` is the control. An account
  with no recorded acceptance, or one naming a superseded version, gets
  FORBIDDEN from every route — which is what covers the creation paths the
  sign-up hook cannot see (OAuth, passkey, and accounts predating the record).
  Deliberately reachable without consent, all outside the API: accepting, the
  `/welcome` claim, signing out, and the documents themselves. So are
  `POST /api/v1/appeals` and `POST /api/v1/appeals/checks` — a banned
  account must be able to appeal without first being asked to accept
  anything.
- **A client cannot choose which documents it accepted, or when.** Consent sent
  with a sign-up or `update-user` is accepted only for the current legal version
  (400 otherwise), and the recorded time is always the server's
  (`stampLegalConsent`).
- **`/change-email` answers 404.** See [Email address change](#email-address-change).
- **`/verify-password` answers 404.** Nothing here calls it, and it would only
  have Better Auth's default budget of 100 requests in 10 seconds: with a stolen
  session, a fast way to guess the password.

### Native app sign-in

Full flow and allow-list: [native-auth.md](native-auth.md).

- **The app never handles credentials.** It signs in through the system
  browser with PKCE (RFC 8252, RFC 7636); every login method, passkeys and
  two-factor included, runs on the website. The app receives only a bearer
  token. A native password form, the OAuth password grant and long-lived API
  keys were rejected: the first puts the password in the app and cannot use
  passkeys, the others cannot be ended per device with the existing session
  list.
- **The code is the weak point, so it is small.** 256 random bits, stored as a
  hash, 60 seconds, deleted on first use (even with a wrong verifier), bound to
  the account, challenge, redirect and platform. Every failure answers alike.
  A redirect is checked against an exact allow-list (`mytuums://auth/callback`,
  or `http://127.0.0.1` / `[::1]` with a port and plain path; never `localhost`)
  before the consent screen and again before issue. Issuing a code needs the
  browser cookie, a same-origin request and the consent click; a bearer token
  cannot issue codes, so a stolen token cannot create more logins. The browser
  session must also be under ten minutes old (`session.createdAt`; refreshes do
  not move it), so a session left open or stolen cannot be turned into a
  durable app login with one request; the consent page sends the person back
  through sign-in. An account keeps at most ten native logins: issuing the next
  ends the oldest. Each exchange emails the account owner (platform, device
  name, time and a link to Settings, Security, Logins; never the token, code or
  address), so an app login the person did not approve is noticed. The send is
  best-effort: a failure is logged without content and never fails the exchange.
- **Native logins last 30 days, extended on use.** Browser sessions keep Better
  Auth's 7 days, renewed only by an answer that can also renew the cookie: a Better Auth
  endpoint that reads the session (`get-session`, `list-sessions`, `update-user` and
  others), never the server's own lookup for pages, `/api/v1` or media. A longer life is acceptable because a login is one row the
  person can end from Logins, the cookie cache is off so ending it is
  immediate, and the email above announces each new one. The token itself must
  stay in the OS credential store.
- **A bearer token works only where a native app needs it.** Better Auth's
  `bearer({ requireSignature: true })` turns the header into a session cookie
  on any endpoint, so the Worker refuses it (403) everywhere except `/api/v1/*`
  (minus code issue and the email address change), `/media/*` and `get-session` and `sign-out`: a stolen
  app token cannot list or end the account's web sessions. Pages, sign-up, password, email, 2FA,
  passkey, account-linking and deletion endpoints, `revoke-sessions` and the
  message stream therefore reject a token. A request with a cookie and a token
  is refused (400). `worker-request-handler.test.ts` lists the refused paths.
  Adding a path to `bearerAllowed` is a security change.
- **A native login is never a browser login.** Its token has the format and signing key
  of the session cookie, so sent as that cookie it would pass every rule above.
  A login with a `clientPlatform` therefore counts only as `Authorization: Bearer`
  (`apps/server/worker/application.ts`): sent as a cookie it is signed out for `/api/v1`, media,
  pages and the message stream, and gets 403 on every `/api/auth` endpoint except
  `get-session` and `sign-out`, which a native login may use anyway. The refusal comes before
  the daily extension, so it never lengthens the login. `native-application.test.ts`
  proves it on the real Worker; code issue and the email change also refuse such a
  login themselves (`refuseNativeLogin`).
- **The token is a normal session.** Database-backed, no cookie cache, so
  ending it from the web, a password reset, a ban or "sign out everywhere"
  stops the app at its next request (`rest-native.int.test.ts` proves each).
  The unsigned token that `list-sessions` shows the web is not accepted.
  Better Auth's bearer plugin also adds `set-auth-token: <signed token>` (and
  exposes it to cross-origin script) to every response that sets the session
  cookie; the Worker strips it from every `/api/auth` response, so page script
  cannot turn the HttpOnly cookie into a portable token under XSS. The
  only way to obtain a token is `POST /api/v1/native/sessions`.
  A banned account cannot redeem a code, and the `session_refuse_banned`
  trigger refuses the insert as well.
- **Tokens live in the OS credential store** (Keychain, Keystore, keyring), never
  in files or logs; the server logs no token or code.

### Account deletion

`POST /api/v1/me/deletion` (docs/product.md, "Account deletion") is the one
irreversible-looking action a stolen session could take, so it needs more than a
session: a login under ten minutes old (`requireFreshLogin`, the native consent
rule, so a session left open or lifted from a device cannot start it) and an
explicit `confirm: true`. A bearer token may call it (it is under
`/api/v1/*`); a moderator, staff member or admin is refused until the role is
handed back (`FORBIDDEN`), before the freshness check. Better Auth's own `/api/auth/delete-user` stays refused and
unconfigured, so there is one deletion path. It is rate limited per account
(`accountDeletion`) and never gated on consent or onboarding.

- **Deactivation is immediate and revocable only by signing in.** The request
  commits the dates, deletes every session (and so the browser-push
  subscriptions bound to them) and every unredeemed native code in one
  transaction. A code issued earlier cannot redeem for a deactivated account.
- **Signing in is the cancel, and a password alone is not a sign-in for a
  two-factor account.** The `account-deletion-cancel` plugin's after-hook reads
  `newSession`, which the two-factor plugin's own hook has already cleared
  while a second factor is owed; it must stay below `twoFactor` in the plugin
  list (`account-deletion.auth.int.test.ts` pins this). A password reset
  revokes sessions but is not a sign-in, so it does not cancel. The
  `mytuums_deletion_cancelled` cookie carries no data and no authority.
- **The emails hold no capability.** Confirmation and reminder link to the plain
  sign-in page; nothing in them can be replayed.
- **The purge is conservative.** `purge-deleted-accounts` deletes only rows whose
  stored `deletion_scheduled_for` has passed, re-checking that in the delete
  itself, ten at a time, and runs inside the jobs Worker's environment-identity
  check like every duty. The ten are drawn at random, so accounts whose deletion
  keeps failing never stop the others from being erased. Tests use local `_test`
  databases only.
- **What survives is what already survived, for a bounded time.** Audit and
  report evidence has no foreign key to the account and outlives it by design
  (see Moderation authority), but not forever: the daily pruning job deletes
  resolved reports and moderation actions 12 months after their decision, and
  never an unresolved report, an open appeal or a ban or suspension in force.
  Reports the account filed, its appeals and its messages go with it. A post
  other people replied to survives as an author-less, text-less tombstone
  (docs/product.md), which holds no personal data.
- **Deleted content and old logins are erased, never on a guess.** The daily
  pruning job (`packages/api/src/content-retention.ts`; limits in docs/product.md,
  "Content people deleted") decides on the database clock, inside the statement
  that deletes. While it erases posts, messages and groups it holds a table lock on
  reports and appeals (deleting old logins takes none: no case relies on them), and
  `reportContent` takes the conflicting lock before copying evidence, so a report
  filed at that moment is either respected or sees the content already gone. A
  report about content that has been erased never overwrites the copy an earlier
  report by the same person kept, and a post reported again after an edit keeps the
  first text reported beside the latest. `CONTENT_ERASURE=off` stops these erasures alone
  (docs/operations.md, "Stopping the permanent erasures"); a mistyped value erases
  nothing and fails the run.

### Email address change

**Source:** `packages/api/src/email-change.ts`, `packages/api/src/rest/account/`

The address resets the password, so whoever changes it owns the account. A
confirmed account changes it in two steps, and one with a placeholder
(`…@discord.invalid`, `…@twitch.invalid`) or an unconfirmed address in one,
because it has no inbox that could approve:

| Step    | Route                                         | Needs                                             | Then                                                         |
| ------- | --------------------------------------------- | ------------------------------------------------- | ------------------------------------------------------------ |
| Ask     | `POST /api/v1/me/email-change`                | a login under ten minutes old                     | a link to the current address, or to the new one in one step |
| Check   | `POST /api/v1/me/email-change/approval/check` | the current address's link, the account's session | nothing changes; the page shows the new address              |
| Approve | `POST /api/v1/me/email-change/approval`       | the current address's link, the account's session | a link to the new address                                    |
| Confirm | `POST /api/v1/me/email-change/confirmation`   | the new address's link, the account's session     | the address changes and counts as confirmed                  |

- **A link alone does nothing.** Opening one is a page load, which mail scanners do
  too. The change needs a click while signed in to the same account, and the page
  names that account. The page takes the token out of the address bar at once, and
  analytics never receives a query string.
- **The owner reads the new address before approving.** A thief with a fresh session
  can replace the owner's request, and the owner, expecting a mail, would approve the
  thief's address. The mail to the current address leaves the new one out, so the page
  asks `POST …/approval/check`, which answers it to the account that holds the token
  and changes nothing. An approval is bound to that address: a replaced request makes
  the link fail.
- **One pending change per account, stored as a hash.** It is a `verification` row,
  `email-change:<user id>`, that holds the step, the SHA-256 of a 256-bit token
  with the step in it, and the new address. An approval token therefore never passes
  as a confirmation, or the reverse. A new request replaces the row, so older links
  stop working. A link lasts one hour and works once. Expired, used, replaced and
  another account's links all get the same answer.
- **The caller never learns that another account has the address.** The answer and
  its timing are the same: the mail goes out afterwards. That inbox gets a notice
  without a link in place of the confirmation. Only a person who can read the new
  inbox can reach the later `CONFLICT`, when the address was taken in between.
- **The old address hears of it.** After the change, a confirmed old address gets a
  notice through the `moderation_email` outbox, which survives an email outage.
  Its recipient is the address stored in the notice, not the account's current one.
  An unconfirmed address may be a stranger's, and a placeholder is nobody's: neither
  gets the notice.
- **Links to the old inbox stop working.** The change deletes the account's pending
  password-reset links. Other logins stay open, as after linking an account.
- **Browser only.** The Worker refuses a bearer token on all four paths. An app's token
  is a signed session token, but the Worker does not accept it as the session cookie either
  ([native app sign-in](#native-app-sign-in)), and the routes
  refuse any login with a `clientPlatform` themselves. Better Auth's own
  `/change-email` answers 404: its link still works after a password reset, works on
  a plain `GET`, and leaves a replaced placeholder unconfirmed.
- **Placeholders cannot be taken at sign-up.** `/sign-up/email` refuses both
  placeholder domains with the ordinary invalid-address error, before any lookup.
  Discord IDs are public, so anyone could otherwise block a person's own sign-up.

Accepted limits:

- Someone who lost their current inbox cannot approve, and writes to
  contact@mytuums.com.
- One account sends three links an hour to one new address. The next request or approval
  gets a 429 before anything is touched, so the last link keeps working. It counts only
  the caller's own requests and says nothing about other accounts.
- Ten mails an hour go to one new address, over all accounts. Past that nothing is sent
  and the answer does not say so, because that would tell about other accounts. Four
  accounts together can therefore still hold up somebody's change for an hour.
- An account that never confirmed its address still holds it, so another account
  cannot take that address until its owner resets the password.
- A password reset asked for in the same instant as the confirmation can still mail
  its link to the old address.

### Redirects

`?redirect=` round-trips through OAuth, so nothing in its path is trusted.
`sanitizeDestination` in `apps/web/src/lib/redirect.ts` accepts only a value
that starts with a single `/`, contains no whitespace or backslash (browsers
treat `\` as `/` in special URLs), is at most 2048 characters, and does not
point back at an auth page. Everything else — absolute URLs,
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
| `POST /monitoring`                          | `clientError:ip:<normalized address>`, 60 a minute         |
| better-auth's own limiter                   | per IP, stored in a dedicated Durable Object               |

The native HTTP boundary overwrites `x-mytuums-client-ip` before auth, API or
session dispatch. After exact-origin and environment admission it validates
Cloudflare's single `CF-Connecting-IP`; client-supplied internal or forwarded
headers cannot select a budget. Missing, invalid or combined addresses return
400 before application dispatch, except the exact `/live` and `/health` probes.
There is no fallback to `X-Forwarded-For`.

The separate loopback development entrypoint accepts only its fixed HTTP local
origin and supplies the loopback identity. Production cannot select that entrypoint.

`@my-tuums/auth/client-ip` owns the internal header and Better Auth IP options.
Both limiters reuse Better Auth's IPv4-mapped IPv6 normalization and IPv6 /64
bucketing. Signed-in API budgets remain per user. In-process callers with no
HTTP identity retain a bounded fallback; deployed proxy traffic cannot reach it
with a missing identity.

The Cloudflare client-IP contract is documented by
[Cloudflare](https://developers.cloudflare.com/fundamentals/reference/http-headers/#cf-connecting-ip).

`rateLimitCapability` is deliberately not a middleware: the appeal key only
exists after the handler's own branch work (an HMAC verify, or the removal
lookup), so deriving it earlier would mean doing that work twice. It is never
keyed on an IP, so the "no anonymous IP-keyed bucket" property holds there
too. Opening an appeal spends `report:appeal:…` (20 a minute) and checking one
spends `read:appeal:…` (300 a minute) on the same key, so reloading the page never
uses up the tries at submitting.

The twenty-six policies in `packages/api/src/rate-limit.ts` are per-minute, except
emailChange (5 in 15 minutes per account), emailChangeTarget (3 an hour per account and
new address) and emailChangeRecipient (10 an hour per new address, spent after the answer):
read 300, feedSnapshot 30, like 120, bookmark 120, favoriteGame 120, follow 60,
repost 60, write 15, upload 10, search 120, report 20, block 30, moderate 60,
notification markRead 60, linkCard 300, linkCardFetch 30, messageSend 60, nativeAuthorize 10,
accountDeletion 5, emailChangeConfirm 10 (all three per account) and nativeExchange 20 (per client address, `publicRateLimit`). Gaming accounts: gamingLink 10
and gamingRefresh 10, per account. The `linkCard`
tier is sized like `read` because its middleware charges every call —
cache-served cards included — and a feed asks for one card per post.
`linkCardFetch` is charged only when a page is about to be fetched, and
`feedSnapshot` when a ranked feed is built, the heaviest read there is.

The deployed API limiter is **fixed-window and durable**. A policy/caller pair
maps to an opaque, hashed Durable Object name; an atomic SQLite counter keeps
the window across isolate restarts, and counter failures fail closed, except for
`/monitoring`. Preview
and production have separate namespaces. `createRateLimiter` (`packages/api/src/testing/rate-limiter.ts`) is the in-memory
substitute used by isolated tests; its `maxKeys` warning does not cap admission.
Better Auth uses a separate durable counter with inactivity-window semantics.

## Outbound fetches

**Link preview cards** (`packages/api/src/link-card-http.ts`,
`packages/api/src/link-card.ts`) are the one surface where author-chosen text
makes the server dial out (issue #260):

- Only `http`/`https` targets are fetched — the same scheme rule the client's
  linkifier applies. The read is session-optional so the public permalink
  can render cached cards, but only a signed-in member's cache miss dials out or
  stores a row; an anonymous caller is served the cached card, fresh or stale,
  or none. The `linkCard` tier still rates anonymous reads by IP. One account can
  have 30 pages a minute fetched (`linkCardFetch`); past that nothing is fetched
  and no row is written.
- The hostname is resolved inside the private link-fetcher Container (the app
  Worker only sends it a bounded URL request) and **every** resolved address must
  be global unicast before any request is made. IPv4 is a deny-list of the
  special-purpose blocks: loopback, RFC 1918 private, link-local (including
  `169.254.169.254`), CGNAT, benchmarking, the documentation, reserved and
  multicast ranges. IPv6 is an allow-list: only `2000::/3`, the one block IANA
  allocates for global unicast, is accepted, minus the special-purpose blocks
  inside it (Teredo `2001::/32`, benchmarking `2001:2::/48`, documentation
  `2001:db8::/32` and `3fff::/20`, and 6to4 `2002::/16`). Everything outside
  `2000::/3` — unspecified, loopback, IPv4-mapped, IPv4-compatible and
  IPv4-translated, NAT64, discard-only, SRv6, unique-local, link-local,
  site-local, multicast and all unassigned space outside `2000::/3` — is
  refused without being listed, so a block the registry adds tomorrow is
  refused by default. Unassigned space inside `2000::/3` is allowed: it is
  unroutable, and listing the RIR allocations would need constant upkeep. Anything
  unparseable is refused too — fail closed. IPv4-mapped IPv6 is refused outright in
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
- The page is read with expressions that must stay linear: 512 KiB of unclosed
  `<meta` tags once held the CPU for 100 seconds. It is decoded in the charset
  it declares (byte-order mark, HTTP header, then `<meta>`), and an unknown name
  falls back to UTF-8.
- A target's lead image is fetched through the same guard, validated from its
  bytes like an upload, and stored in this app's own bucket under
  `link-cards/` — never hot-linked. `/media/link-cards/*` is readable without
  a session by design: it mirrors already-public web content, and the
  anonymous permalink needs it (see `isPublicMediaKey`).
- A card is shared by every post carrying its URL, so a hostile unfurl is a
  viewer-wide object: `POST /api/v1/moderation/link-card-purges` (moderator gate,
  `moderate` tier) nulls the row, removes the stored image, and stops the URL from ever
  unfurling again — the purge's actor and reason are recorded on the row.
- A card and its image are deleted 90 days after the last fetch. A purged card
  is kept, because its row is what stops the URL from unfurling again.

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
layer (issue #405) in the application Worker: the per-request Postgres authorization
runs before any cache consultation and again before delivering cached bytes,
the cache key is a synthetic canonical URL derived from the object key alone
(no cookies, session headers, query strings or viewer identity), profile
originals (`.orig`) and link-card images (purgeable) are excluded, and every browser-facing response stays
`private, no-store` — the stored cache copy is a separate internal response
with a bounded TTL. An original served in place of a thumbnail that could not be
made is not stored under the thumbnail's key, and a byte range of a voice note
skips the cache in both directions. No Cache Rule sits in front of `/media/*`, so no cache
path can bypass the Worker authorization boundary. Only aggregate
hit/miss/error events are recorded; media keys and viewer ids never enter
logs.

Worker routing, environment admission, exact Stream CSP destinations and
scheduled recovery are deployed. Use [video processing](videos.md)
for native recovery and maintenance procedures.

**Upload validation** (`packages/api/src/image.ts`):

- The stored type is the **sniffed** type, never the declared one, and the two
  must agree or the upload is refused.
- A type that sniffs correctly but has no parseable header is refused — it is
  not an image this app can reason about.
- Bounds: per-slot byte limits for the display and original variants, and a
  50-megapixel ceiling that stops a decompression bomb before any decode.
- An animated PNG or WebP is refused in posts, messages, link previews and
  profile display images: its header sizes one frame and nothing limits how many
  follow, so a small file could decode to gigabytes. A GIF's frames, duration and
  total pixels are bounded. A profile original may be animated, since only its
  owner can read it.
- `isSafeObjectKey` is the path-traversal guard; `objectKeyFromMediaPath`
  returns `null` for anything that is not one of this app's own keys
  (an absolute URL, for instance).
- The `/api/v1` Content-Length cap is derived from those limits and enforced
  **before** the handler buffers a multipart body — which happens before auth or rate
  limiting would otherwise see the request.
  Reading that body also has a total
  120-second deadline (large and small requests alike): a stalled upload answers
  `408 Request timeout`, cancels the reader and frees the one large-upload slot,
  so it cannot hold admission while sending nothing. The deadline covers
  reading only, never the handler's own work. An upload that finds the slot taken
  waits up to 20 seconds, then answers `503 Server busy`. While it waits its body is
  unread, its session is not looked up yet and it holds no database connection, so a
  crowd of uploads cannot use up the connections other requests need. At most eight
  wait per isolate (a forged cookie gets that far too); the next gets the 503 at once.
  One client address (an IPv6 `/64` counts as one) holds at most three large uploads,
  waiting and running together, and its fourth gets the same 503: a flood with
  revoked cookies from one address can no longer refuse other people's uploads.
  People behind one shared address share those three. The counts are per isolate,
  so they do not stop a flood from many addresses.

**Upload processing** (`apps/web/src/lib/media.ts`) — the client pipeline,
not the boundary:

- Every upload path prepares the picture in the browser before anything is sent. The
  profile slots upload an untouched original beside the display variant on
  purpose: a user must be able to refit their picture without having lost
  pixels. Post attachments keep **no original** — the composer replaces each
  picked file with its canvas re-encode, or a GIF with a copy without its
  metadata, before it joins the draft (issue #207).
- A canvas encode emits pixels only, and the GIF copy (`gif-metadata.ts`) keeps
  only the frames, their timing and the loop count, so **post attachments carry no
  EXIF, GPS or other container metadata** on the app's own upload path. Profile
  originals keep their metadata by the same token — deliberately, behind
  profile-media authorization rather than feed-wide reads.
- The guarantee is cooperative, like the rest of the pipeline: post-image
  validation sniffs and bounds whatever actually arrives but does not strip
  it, so a caller bypassing the web app could still store verbatim bytes;
  `canViewPostMedia` bounds who can fetch them. The pipeline also bounds
  what ordinary uploads weigh: never upscaled, at most 4096 px per side,
  and within `POST_ATTACHMENT_MAX_BYTES`.

**Replacement and removal** (`packages/api/src/profile-media.ts`):

- The lifecycle registers an upload intent before any storage write, then
  publishes the pair and consumes its unexpired intent in one Postgres transaction.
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
  present and the key can be private. Game covers and link-card images are
  public (`isPublicMediaKey`): they need neither a session nor the database.
  Session-optional since 0.4.0 (the public permalink renders media):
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
  originals (`.orig`) and link-card images (so a moderation purge takes effect
  at once) are excluded from that cache.
- Every key is authorized **per viewer**, post attachments included
  (`canViewPostMedia`): a moderator may inspect a reported or tombstoned post,
  and an ordinary reader must clear both post tombstones and the author
  visibility predicate. Private posts and private-account posts (issue #328)
  gate the same way — author, approved followers and moderators pass,
  anyone else (including anonymous) gets a 404. The one relaxation is that the
  **author of a moderation-removed post may still read its attachments** — it discloses
  nothing they did not upload, the objects deliberately survive a removal so a
  restore is lossless, and it is what lets `GET /api/v1/appeals/previews` show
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
`img-src 'self' blob:` plus the Stream origins that video covers redirect to (the
`blob:` source is only for the transient local image preview in the crop editor).
No other host may serve an image, so no stored link can make a viewer's browser
contact one; `frame-ancestors 'none'`,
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

Cloudflare Web Analytics (RUM) is separate from Zaraz and from that consent choice.
The app and branding policies both list `https://static.cloudflareinsights.com` in
`script-src`, for the beacon Cloudflare injects at the edge. The beacon reports to the
same-origin `/cdn-cgi/rum`, which `'self'` covers, so `connect-src` names no analytics
host. A manually installed snippet would report to `https://cloudflareinsights.com` and
be blocked. Its status is in
[operations](operations.md#browser-errors).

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
the UI can show a suspension stub, but `getProfileByUsername` redacts its authored
profile fields, relationship counts and viewer relationship state first. A
private profile still resolves for everyone so the client can render the
locked notice; its posts, replies, follower/following lists and
media rows hide from non-followers at the query layer (`privatePostHidden`,
`privateUserHidden`, `canViewPostMedia`), and `follow` becomes a request.
Privacy and block checks execute inside the same transaction as the relationship
write, notification and badge effects. `block` atomically severs pending requests
in both directions along with the follow edges. Approval and withdrawal cannot
act on a request read outside their write batch.

Removing a like or a repost (`DELETE /api/v1/posts/{postId}/likes` and
`/reposts`) is always allowed, including after losing visibility. Their count reads apply the
full post visibility predicate in the same query as the aggregate. Hidden
and nonexistent posts both return success with a zero count and a false
viewer flag, preventing retained post IDs from exposing private activity.

**Ranked snapshots store IDs, never content.** A `feedRankSnapshot` row holds
ordered post IDs with repost attribution and the event instant — no post text, no
media, no scores — and the filters it was built with, so a search in a ranked
feed keeps its words for up to the snapshot's lifetime. Every ranked page re-reads its slice live through the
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
  evaluates its guard inside the same transaction as its writes, and the
  transaction serializes it: of two concurrent restores only one can pass its guard
  and log, whereas an unguarded pre-read is a TOCTOU that both pass and both
  log, and a double log is a lie about what happened. The role overturn
  re-checks the contested grant inside the batch (`restoreRoleEffect`), so a
  racing `setRoleEffect` can never be clobbered by an appeal that already
  passed its currency check. Moving any of these guards out of the batch
  re-opens the race.
- Appeal intake and manual reversal guard on the contested
  `moderation_action`'s current state inside their batches, so a reversal
  cannot commit after observing no appeal while a concurrent intake creates
  one, nor can an intake attach to an action a reversal already settled.
- Appeal review excludes the moderator who took the original action.
- Nobody moderates their own post, reviews their own appeal, or opens or
  resolves a case about themselves, and their queue leaves those cases out: it
  would tell them how many people reported them and why. Appeal review requires the reviewer to
  outrank the account concerned, for both outcomes, inside the review batch.
- **Moderation emails keep both sides apart.** The sanctioned person learns whether
  a report existed, never who filed it, how many there were or the reason chosen.
  A reporter learns that action was taken, never which, nor the moderator's reason,
  and no email names another reporter. Recipients are the reports the decision's own
  statement closed; a deleted account has neither report nor queued notice left.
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
  conversation. Snapshots retain all images, voice and video metadata; a
  deleted message keeps its media for reporting for 30 days, and media a stored
  report names stays until that report is deleted. Hard account deletion can
  retire the underlying bytes while report metadata remains. Voice uploads
  are limited to 10 MB and sniffed against a closed container allowlist; the
  five-minute duration is a bounded client declaration, not trusted proof of
  the encoded audio length. Video access uses the existing short-lived Stream
  capability, with the same revocation window as post videos.
- The bootstrap promotion (`pnpm db:promote`, with
  `--environment=preview|production` for the hosted database) is the one deliberate
  exception to "role changes go through the moderation API": it exists to appoint the first
  admin before anyone can moderate. It is bootstrap-only by construction —
  `promoteUserPg` in `packages/db/src/promote.ts` atomically refuses to run once an
  admin already exists, including concurrent invocations. The CLI requires an
  environment, checks that the login belongs to its recorded host and branch, and
  asks for both to be typed back, so
  it cannot become an unrestricted role setter that bypasses the rank guard and
  the audit log.

## Configuration and secrets

- `apps/server/worker/index.ts` validates the fixed environment origin/account,
  its public-or-Access admission mode, minimum 32-character auth secret and all
  three OAuth credential pairs. Private environments also require an Access audience.
  Missing or malformed configuration fails closed with a content-free event;
  no environment values or validation details enter the response/log. Secrets
  come from bindings, not process environment.
- The Cloudflare auth factory receives explicit database, origin, secret,
  provider credentials and delivery transport. Its `packages/auth/src/env.ts` defines only
  the OAuth credential type; no auth module reads process environment or supplies
  fallback credentials. Email templates receive the deployment origin explicitly,
  including notices that contain no action link.
- `BETTER_AUTH_SECRET` belongs only to the app's authentication sessions.
  `APPEAL_TOKEN_SECRET` independently keys appeal links, match-card and Steam-game-card tokens and is shared by the app
  and jobs Workers. Rotating the latter invalidates outstanding appeal links;
  rotate it consistently on both Workers. Pending notices hold private content
  in Postgres for at most 24 hours, are deleted after acknowledged delivery, and cascade
  with recipient deletion. Workflow state contains counts rather than message
  text or capabilities. Accepted-but-unacknowledged delivery may repeat after
  lease recovery; the provider binding supplies no idempotency key.
- `.gitignore` covers `.env*` — including stray backups like `.env.bak`, which
  would otherwise be untracked-but-committable files holding live credentials.
- Worker observability redacts query strings (`redact_query_string`), because
  query strings are where tokens end up, and automatic invocation logs are off.
- **Workers Traces stays off** (`traces.enabled: false` in every Wrangler config; pinned
  for the hosted ones by `packages/db/src/deploy-configs.test.ts`). Its spans record what
  redaction does not cover: `url.path`, which holds password-reset tokens, the outbound
  URLs of push endpoints, R2 object keys, the `User-Agent` and the visitor's location.
  Turning it on needs a privacy review first. Workers Logs, Workers Issues, Containers
  Logs, the query events and `POST /monitoring` cover the same failures without them.
- Native auth/provider diagnostics must not include credentials, recipients,
  SQL parameters, media keys or capability URLs. Better Auth receives a safe
  logger; its API-error hook converts unexpected failures to a generic 500
  APIError so Better Call cannot log the raw exception afterward. Better Auth
  1.7.30 swallows that thrown error without the carried patch
  `patches/better-auth@1.7.30.patch` (upstream #12185), so the patch is what
  keeps the generic 500 and the no-raw-log guarantee. Moderation
  mail failures retain only the generated request identifier. Local workerd
  and API regressions enforce these properties; hosted log inspection remains
  a deployment gate.
- An API failure answered with 500, 502, 503 or 504, thrown or refused on
  purpose, logs exactly one content-free
  `api_failed` event: the status, the request ID, the matched route template (such as
  `POST /api/v1/posts` —
  never the caller's URL), the error's class name when it is a
  plain identifier, and a database code only when it looks like one
  (`/^[A-Z0-9_]{1,40}$/`). Error messages, stacks, causes, SQL, parameters,
  input, URLs, queries, user and network identifiers, cookies and headers never
  enter it. Client errors below 500, planned maintenance (`writes-blocked`), a 501 and a caller that
  disconnected are not logged, and a throwing logger cannot change the
  response.
- `packages/observability` owns the events written through it. They carry fixed
  names, numbers, an error's class, its SQLSTATE or application code, and a
  route template built from a list of known words, so an unknown segment logs as
  `*`. Any text that looks like an ID, token, email, URL, file name, SQL or
  sentence is replaced by `[redacted]`. The observers `onRequestError`,
  `onBackgroundError` and the API's `observe` receive the raw error: pass it
  only to `safeErrorDetails` or `reportBackendFailure`, never to `console`.
  A query event gets the statement's verb, never its SQL.
- Some `packages/api` modules still write their own `{ event }` objects to `console`,
  outside those rules. They hold no message, URL, token or content, but a few carry the
  opaque ID needed to find the row, such as `videoId`, `intentId` or a `jobId` built
  from one.
- Browser error reports follow the same rules; see
  [the error beacon](#the-browser-error-beacon-post-monitoring).
- The link-fetcher Container's process logs nothing itself. If Node crashes, its own
  crash output reaches Containers Logs unfiltered; the Worker logs only the exit code.
- Every third-party GitHub Action is pinned to a full commit SHA; every
  checkout sets `persist-credentials: false` so the `GITHUB_TOKEN` cannot ride
  out in an uploaded artefact.

## Test and environment isolation

- **Native test resources are isolated and named with `_test`.**
  `packages/db/src/testing/index.ts` creates ephemeral `_test` Postgres databases; E2E's explicit
  database/bucket names and persistence roots are guarded by
  `e2e/support/platform.ts`. No test selects a production URL or remote bucket.
  Maintenance tools separately validate the selected environment's exact
  app/Postgres/R2 tuple and default to local storage; remote access requires an
  explicit `--remote --environment=preview|production`.
- **Every hosted environment has its own Postgres/R2 pair and Stream creator namespace.**
  A cleanup job must never cross that boundary.
- **E2E and local development capture mail through synthetic transports.**
  They load no provider credentials and cannot send fixture mail externally.
- **`@my-tuums/auth/testing`** exposes privileged helpers (session minting, OTP
  capture) and is reachable only through that subpath. Never import it from
  application code.

## Browser notification subscriptions

Browser push is explicit opt-in and belongs to one login session. Session revocation
cascades to the endpoint and queued deliveries; the sender separately enforces expiry,
recipient bans and the inbox's current visibility/read state. Provider URLs are
restricted to the supported HTTPS push services, with redirects refused. Pushes
contain no user content and display a generic inbox alert. An already-accepted
provider message can outlive logout briefly. See [browser notifications](browser-notifications.md)
for key custody, delivery semantics and the endpoint allowlist.

## Private message storage

Message text is stored as plaintext in Postgres and is accessible to the service.
HTTPS protects transport; participant and block checks protect ordinary reads,
and moderators can read only the evidence captured by a participant report.
No browser-held message keys or recovery secrets are required.

## Group messaging membership

Only joined group members may send or read text/media. Invitations expose group
metadata and current members for informed consent, not message bodies. Leaving
or removal revokes new reads and sends; rejoining grants the full retained
history. Previously issued Stream bearer capabilities retain their existing
one-hour expiry. Membership/cap checks are inside database writes. Every joined member
has equal management rights; no creator privilege survives account deletion.

Blocks still prevent direct messages. Groups intentionally allow shared content
across blocks after explicit confirmation on Join when a block exists in either
direction. Confirmation is generic and does not reveal who initiated the block.
Moderation still receives only submitted evidence; no group browse privilege is
added. Invitation cooldowns and per-inviter budgets are enforced in the database across
all groups and all inviters of a particular group/person pair.

A group invitation from an account blocked in either direction with the invitee
is not shown in Message requests or the request count, and a group with no
joined members drops out of Message requests; neither reveals the block.

## Linked gaming accounts

**Source:** `packages/api/src/gaming-accounts.ts`, `gaming-client.ts`, `gaming-sync.ts`, `gaming-reconcile.ts`

- **MyTuums-Gaming is reached only over a private Service Binding** (`GAMING_API`), and
  learns no MyTuums user ID, handle or address. Core stores no Steam, Riot or FACEIT ID, token or proof. The
  only shared identifier is the random link ID. It opens nothing: every route also
  checks who owns the link or who may see it.
- **A sign-in belongs to one login.** The `state` is 256 random bits, stored as a SHA-256
  hash, bound to the account and the session that started it, valid for ten minutes and
  claimed once in one statement. Steam has no `state` of its own, so it travels in the signed
  return address, whose exact value Gaming checks. Riot and FACEIT return `state` themselves; their one-use code
  only works with the PKCE verifier of the same attempt, which never reaches the browser.
- **The browser sends the return address as raw pairs.** The server, not the browser, refuses
  a repeated `openid.*` field or `code`. Gaming then verifies the sign-in with the provider.
- **A linked account is never taken over.** One that someone else holds answers 409.
- **Private until the owner says otherwise.** A new link is visible to its owner only.
  Blocks, bans, closed and private accounts answer 404, and each link's own visibility
  is applied, all before Gaming is called. Game counts, sync state and library stay hidden from others
  unless the owner shares the library. Matches, those shared with the viewer included, stay hidden until
  the owner turns on `showMatches`, and the path to the public stats page until `publicStatsProfile`.
  A FACEIT level and its numbers are hidden from others while `showRanks` is off; it starts on, because the link itself starts private.
- **FACEIT is asked for `openid` alone**, so neither service receives an email address, a name or a birthday. The
  issuer (`iss`) FACEIT returns goes to Gaming with the code, which checks it.
- **The caller's own numbers on a game's page are theirs alone.** `GET /api/v1/me/gaming-accounts/games/{slug}`
  takes no username or link ID. Core sends only the caller's own links and drops any other link from the answer.
- **Nobody appears on a game's page to others without agreeing to exactly that.** `GET /api/v1/me/following/games/{slug}`
  names only people the caller follows (an accepted follow, not a request), under one query that also applies blocks
  both ways, bans, closed accounts, the link's visibility, `showLibrary` and `game_pages_consented_at`, all before Gaming is
  called. The date and version of that consent are the setting, so turning it off hides the person at the next request.
  Achievement counts need their own consent too. The answer holds the MyTuums card, never a Steam name or a link ID. Gaming gets
  link IDs and a game, not who asks: never add the caller's own links to that call, which would tell it.
- **A library that turns private on Steam is not kept.** Gaming hides it at the first sync that
  reads it as private and deletes it after 7 days, or 8 when Steam cannot be read. The link stays,
  and so does the Steam display name, which Core also stores to show the account.
- **Achievements need their own consent, and stop showing when it ends.** The date and version of that
  consent are the setting itself (`user_gaming_account.achievements_consented_at`). Without it Core drops the
  counts Gaming may still answer and never asks for their order, for the owner too. Gaming deletes them when
  the queued intent reaches it.
- **Dota 2 matches need their own consent too, and their posted copies end with it.** `dota2_consented_at` is the setting and
  turns off `showMatches` when it goes. Without it Core asks Gaming for no match and drops what it answers, for the owner too. In that same
  transaction a trigger deletes the matches in posts, a post being published at that moment included; Gaming deletes the rest when the intent
  reaches it. Only the owner learns that Steam keeps the matches private, or that reading them failed.
- **An unlink always reaches Gaming.** Deleting a link, or the account, queues the deletion of
  its synced data in the same transaction, and it is retried until Gaming confirms. A sign-in
  whose answer was lost is undone the same way. A daily check also unlinks what only Gaming still has,
  unless so much is unknown that Core itself looks wrong, and pauses a banned or closing account that Gaming
  still syncs under another revision. Under the same revision, which only a restored database
  or a manual edit can cause, it cannot tell: raising the revisions is a step of
  [every restore](operations.md#maintenance).
- **An opt-out in Gaming reaches Core within a day.** The daily check deletes a link that Gaming
  says has ended, with the match cards or Steam games it posted, unless so many ended at once that Gaming itself looks wrong.
- **A client cannot invent a match or a Steam game.** `createPost` takes a card only inside a token that Core signed
  (HMAC-SHA256, `APPEAL_TOKEN_SECRET`, purpose `match-card` or `steam-game-card`) for that person, that link and ten minutes, and
  the publishing transaction checks the link again under its lock. The token is readable by its owner, whose
  match or game it is; it can be used more than once until it expires.
- **A posted match card is a copy with an end.** Nothing can change it, and it is deleted with the link,
  with the post, and 13 months after the match at the latest (`post_match_card`). A Dota 2 match also goes when its owner turns Dota 2 off. It is hidden wherever the
  post's attachments are, and never copied into a report, a notification or a feed snapshot.
- **A posted Steam game is a copy that its owner agreed to, post by post.** The composer shows that text
  with the games, and the card keeps its version (`post_steam_game_card.consent_version`). It shows even when the
  account is visible to its owner only, as the text says, and never holds the Steam name. It is deleted with the link and
  with the post. Turning achievements off erases its two counts in the same transaction, a post being
  published at that moment included; nothing else can change it.
- **Logs hold counts, method names and durations.** `gaming_call_failed`,
  `gaming_intents_delivered` and `gaming_links_reconciled` have closed fields (`packages/observability/src/gaming.ts`).

## Further reading

- [../SECURITY.md](../SECURITY.md) — how to report a vulnerability.
- [architecture.md](architecture.md) — the route order and flows referenced here.
- [operations.md](operations.md) — environments, secrets, and CI.
- [browser-notifications.md](browser-notifications.md) — push key custody and delivery semantics.
