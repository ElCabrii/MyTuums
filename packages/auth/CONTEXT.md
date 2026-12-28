# packages/auth context

`createAuth(options)` constructs the authentication instance for each native environment.
It receives the database, origin, secret, social-provider credentials and mail
transport. `createEmailSender(binding, from)` uses native Cloudflare Email Service.
It snapshots each rendered message and permits three attempts for the documented
rate-limit and internal-service errors, waiting 500 ms then 1 second. Permanent
refusals, daily limits and unclassified failures are not retried. Terminal errors
contain no provider message or cause. `src/email-delivery.test.ts` exercises this
transport contract with synthetic provider outcomes and fake timers.
The server-only `./email` export exposes transport and rendering without loading
the auth factory; the jobs Worker uses it for moderation delivery. Its sanitized
`EmailDeliveryError.retryable` distinguishes documented transient refusal from
permanent or ambiguous failure without retaining provider diagnostics.
Every email builder receives this deployment's explicit origin as its first
argument, including OTP messages with no action URL. There is no fallback logo
origin or module-load environment access. `src/env.ts` now only defines the
OAuth credential type. `schema.config.ts` shares the actual auth configuration with the `db:generate:auth` (pg) generator.
`createTestAuth` supplies isolated fixtures.

The server-only `./client-ip` export owns the internal HTTP identity header,
Better Auth IP options and the shared reader used by anonymous RPC limiting.
Only the HTTP boundary may mint that header; see `docs/security.md` for proxy
trust requirements. The instance's `advanced.ipAddress` uses this configuration
so real visitors do not collapse into Better Auth's shared fallback bucket.

## Cloudflare rate-limit storage

`createAuth` requires an atomic `rateLimitStorage`: the schema has no rate-limit
table to fall back on. The native Worker passes `createAuthRateLimitStorage` from
`src/rate-limit-storage.ts`, backed by the `AuthRateLimitCounter` Durable Object
in `apps/server/worker`. Existing endpoint
rules, plugin rules and trusted IP normalization remain Better Auth-owned.
The adapter preserves the current inactivity window, hashes counter names and
propagates failures. Schema generation uses memory; integration tests inject a
memory adapter and hosted Workers inject their Durable Object binding. The adapter's required `consume` prevents selecting the older
non-atomic get/set request path. No auth schema change is needed.

## Failure diagnostics

`configureAuth` supplies a content-free Better Auth logger and API-error handler.
Provider and database messages may contain recipients, credentials, SQL parameters
or email capabilities and must never be forwarded. Unexpected HTTP failures emit
`auth_request_failed` and become a generic `INTERNAL_SERVER_ERROR` response.
Known API errors retain their status; framework warnings/errors emit
`auth_diagnostic` at `warn`, with Better Auth's own level as `severity`. `onRequestError` receives the raw error
behind each 5xx and replaces the bare `auth_request_failed` log; log only its class
and codes.

Better Call logs non-API failures after Better Auth's callback returns.
Converting those failures to a sanitized APIError prevents that second leak;
configuring Better Auth's logger alone is insufficient. The actual workerd/Postgres
regression in `apps/server/src/native-auth-email.test.ts` captures runtime logs,
forces a synthetic mail failure and a missing-table error, and checks both the
retained failure signals and absence of private data. Better Auth still catches
mail-delivery rejection internally, so signup can return 200 despite failed
mail. Bounded transport retries cover documented temporary failures. Only
moderation notices have a durable intent with recovery (the jobs Worker); a
terminal send failure of verification or password-reset mail is not recovered.

## Responsibility

The single better-auth instance the whole app authenticates against, plus its
supporting modules: explicit configuration, outgoing mail, the user-validation
database hooks, and French translations of better-auth's own messages. It owns
nothing else — no routes, no UI, no queries beyond the adapter.

## Start here

| File                   | Why                                                                                                                      |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `src/index.ts`         | The production instance. Every non-default setting is load-bearing and carries an inline comment.                        |
| `src/rules.ts`         | The account rules, stated once. Browser-safe, import-free, read by the whole repo.                                       |
| `src/social.ts`        | Provider registration and the unverified-email sign-up refusal.                                                          |
| `src/env.ts`           | OAuth credential type; runtime values come from the entrypoint.                                                          |
| `src/email.ts`         | The only place mail is sent, plus the en/fr copy.                                                                        |
| `src/email-templates/` | The owned emailcn-style templates (`theme-mytuums`, shell, button, copy renderer) that render the HTML part.             |
| `src/legal.ts`         | The consent rule: required at email/password sign-up; anywhere it is sent, current version only and dated by the server. |

## Change map

| Intent                            | Primary                                                      | Also touch                                                                                                                          |
| --------------------------------- | ------------------------------------------------------------ | ----------------------------------------------------------------------------------------------------------------------------------- |
| Add or change an OAuth provider   | `src/social.ts`                                              | `../../apps/server/worker/index.ts`, `../../apps/server/wrangler.jsonc`, `VITE_SOCIAL_PROVIDERS`, `apps/web/src/lib/auth-client.ts` |
| Change an auth email              | `src/email.ts` for copy, `src/email-templates/` for the look | both locales in the same file, and `src/email.test.ts` when the rendering changes                                                   |
| Translate an auth error           | `src/i18n.ts`                                                | `apps/web/src/lib/auth-error-message.ts`                                                                                            |
| Change a user-field rule          | `src/rules.ts`                                               | nothing — the hooks, both handle forms and `packages/api` all read it. Keep the file import-free                                    |
| Change how a violation is refused | `src/dob.ts`, `src/profile.ts`, `src/legal.ts`               | the `APIError` translation only; the rule itself belongs in `src/rules.ts`                                                          |
| Change session or plugin config   | `src/index.ts`                                               | read the inline comment first; several settings are pinned                                                                          |
| Change an auth rate limit         | `src/index.ts` (`customRules`)                               | these are security controls, not tuning                                                                                             |
| Add a test-only helper            | `src/testing.ts`                                             | never import it from application code                                                                                               |

## Invariants

- **Native apps sign in through the system browser; the bearer plugin is only
  the carrier.** `src/native.ts` (`@my-tuums/auth/native`, import-free like
  `rules.ts`) owns the platform list, the exact `redirect_uri` allow-list
  (`NATIVE_APP_REDIRECT_URIS`, loopback IP literals for desktop, never
  `localhost`) and the request validation that the consent page and the server
  both call. Its constants also hold the 10-minute approval freshness and the 10-native-logins cap (enforced in `packages/api/src/native-auth.ts`). `src/native-session.ts` mints the app's own session row with
  `client_platform` and `device_name` (`session.additionalFields`, `input:
false`) and returns the signed token. A native login lasts 30 days (`NATIVE_SESSION_SECONDS`), extended daily by `slideNativeSession` and protected from Better Auth's 7-day refresh by `databaseHooks.session.update.before` in `src/index.ts`; the new-login notice is `nativeSignInEmail`, sent by `packages/api/src/native-auth.ts`. `bearer({ requireSignature: true })`
  accepts a header on any endpoint, so which paths may use it is decided in
  `apps/server/src/worker-request-handler.ts`, not here. Flow, endpoints and
  the app's duties: [docs/native-auth.md](../../docs/native-auth.md).

- **A placeholder address has one definition.** `PLACEHOLDER_EMAIL_DOMAINS` and
  `isPlaceholderEmail` in `src/rules.ts` serve the provider sign-up that makes one
  (`src/social.ts`), the password sign-up that refuses one, the email change and the
  Settings page. Better Auth's `/change-email` is in `disabledPaths`:
  `packages/api/src/email-change.ts` owns the change
  ([docs/security.md](../../docs/security.md#email-address-change)).

- **A sign-in cancels a pending account deletion, and the plugin doing it must
  stay below `twoFactor`.** The `account-deletion-cancel` plugin (end of the
  list in `src/index.ts`) reads `ctx.context.newSession` in an after-hook;
  Better Auth runs plugin hooks in list order and the two-factor plugin clears
  `newSession` while a second factor is owed, so a password alone cannot cancel.
  It calls `cancelAccountDeletionPg` and sets the one-use
  `DELETION_CANCELLED_COOKIE` the web app reads for its notice. The grace and
  reminder lengths and the stale-login message live in `src/rules.ts`; the two
  emails in `src/email.ts`. `packages/api/src/account-deletion.auth.int.test.ts`
  runs the production instance.

Each of these is a deliberate, non-default setting. The inline comment in
`src/index.ts` is the primary record; this is the index.

- **No `session.cookieCache`.** A revoked session must stop authenticating
  immediately. `revokeSessionsOnPasswordReset: true` is the other half.
- **The server's own session lookup never renews a browser session.** It passes
  `disableRefresh`, because its answer cannot carry the new cookie: renewing only
  the row would let the browser's cookie die at 7 days. Better Auth's own endpoints
  renew both; the web app calls `/api/auth/get-session` on load, on focus and
  when the network returns. Do not add a timer: a forgotten tab would never sign out,
  and the privacy policy promises 7 days of inactivity. A native login has no cookie,
  so `slideNativeSession` extends it after that same lookup, at most once a day.
- **`disableSessionRefresh` means that no read writes.** The Worker sets it while
  `MAINTENANCE_MODE` is `writes-blocked`. Besides the refresh it turns on
  `session.deferSessionRefresh`, so an expired session's row stays, and
  `verification.disableCleanup`, so opening a password-reset link sweeps nothing. A GET
  endpoint that exists to write, such as a passkey challenge, is refused by
  `isWriteRequest` in `apps/server/src/worker-request-handler.ts`: check the GETs of a new
  plugin against both. "reads while writes are blocked" in
  `packages/api/src/auth.int.test.ts` pins this half.
- **`/verify-password` is disabled** (`disabledPaths`, so it answers 404). Nothing
  calls it, and Better Auth gives it no strict limit of its own: a stolen session
  could guess the password with it.
- **Mail goes out after the answer.** The Worker passes `runInBackground`, which
  becomes Better Auth's `advanced.backgroundTasks`; a new caller of `createAuth`
  that serves requests must pass it too, or reset timing reveals accounts.
  `sendVerificationEmail` also catches its own failure: Better Auth's signed-out
  resend would otherwise answer 500, and only for an unverified account.
- **`advanced.database.joins` is on.** It needs the `relations` in the generated
  `packages/db/src/schema/auth.ts`.
- **`requireEmailVerification: true`.** A password sign-up creates the account
  and sends the verification email but issues no session, and a password sign-in
  is rejected (and re-sends the verification email via `sendOnSignIn`) until the
  email is verified. An unverified password account never holds a session, so
  the existing session gates cover every access path; no blanket `emailVerified`
  check is added to the API's account gate because that would lock out OAuth
  accounts whose provider returned an unverified email.
- **A repeated email does not create another account (issue #380).** Better
  Auth lowercases the submitted email and answers 200 with no session when that
  email already exists, verified or not. The generic
  success response is not evidence of an insert. The existing
  `user_email_unique` database constraint is the final
  guard. `packages/api/src/auth.int.test.ts` checks persistence and unchanged
  credentials for repeated emails, including case variants.
- **Sign-up answers the same for a registered and an unknown email.** `hooks.before`
  runs `validateUserCreate` for every `/sign-up/email`, `hooks.after` answers
  `{ token: null, user: null }` after at least `SIGN_UP_MINIMUM_MS`. A new rule for
  a sign-up field belongs in `validateUserCreate`; anything the database alone
  or a link builder refuses would fail for an unknown email only. `rejectBrokenText`
  covers null characters and lone surrogates on every endpoint. "Account privacy for
  signed-out callers" in `packages/api/src/auth.int.test.ts` compares both.
  The owner of a registered address gets a mail instead (`onExistingUserSignUp`),
  in the account's language, once an hour through `rateLimitStorage`.
- **Provider tokens and pictures are never stored.** `databaseHooks.account` nulls
  the tokens on every write and `validateUserCreate` drops the picture.
- **`additionalFields` are optional and nullable.** OAuth sign-ups arrive with
  none of them. `imageOriginal` and `bannerImageOriginal` are `input: false` —
  only the upload procedure in `packages/api` writes them, via Drizzle,
  bypassing hooks.
- **The display name is bounded by `NAME_MAX_LENGTH` in `src/rules.ts`.** The
  name is repeated on every row that joins its owner, like the images below.
  Update-user refuses a longer name, and one with control or bidi characters or
  with nothing to see (`isReadableName`, which group names follow too); the create
  path cleans and shortens it with `truncateName`, so OAuth sign-ups never fail on
  a provider's name.
- **Client writes of `image`/`bannerImage` are refused.** The web app only
  sets them through the upload procedure (Drizzle, bypassing hooks), and a
  client-chosen URL would make every browser that renders the account contact
  a host it controls. `validateProfileFieldsHook` refuses any non-blank image or
  banner. Refusals throw `MANAGED_IMAGE_MESSAGE`, so the client
  lookup keeps one entry. Enabling `overrideUserInfoOnSignIn` or
  `updateUserInfoOnLink` would need the update policy revisited.
- **Handles have one lowercase representation.** `normalizeUsername` in
  `src/rules.ts` is shared by the Better Auth username plugin, the browser's
  three handle-claiming writes and API lookups. The plugin normalises both
  `username` and `displayUsername`; the user update hook also mirrors a changed
  username into the display column because Better Auth otherwise leaves the
  previous display value in place, and rejects an independent display-only
  change. The database form of the same invariant is the trigger pair in
  `packages/db/drizzle-pg/0001_triggers.sql`, covering direct and
  rolling-deploy writes.
- **Consent is dated by the server and names the current documents.** Both fields
  are client input, so `stampLegalConsent` runs on every user write: when either is
  sent, only `LEGAL_VERSION` is accepted (400 otherwise) and `legalAcceptedAt` is
  replaced by the server's time. A write that sends neither is untouched.
- **Legal acceptance is required only on `/sign-up/email`, and only on
  create.** The consent timestamp and version are nullable so existing
  accounts and OAuth/passkey sign-ups remain `NULL` until the web app's global
  legal consent dialog records them. The requirement is wired to `create.before`
  alone: `lastLoginMethod({ storeInDatabase: true })` updates the row it just
  created from inside the same sign-up request, and that update carries no
  consent fields. Enforcement for every other path is the REST gate
  `requireLegalConsent` in `packages/api/src/rest/middleware.ts`, which refuses an account whose
  record is absent or stale; both read `hasCurrentLegalConsent` from
  `src/rules.ts`.
- **OAuth credentials are all-or-nothing per provider.** A half-set pair must
  never render a button that fails at the token exchange. The entrypoint must
  validate optional pairs before passing `createAuth` its provider configuration.
- **`trustedProviders` is `[]` on purpose, and is the account-linking control.**
  No provider is trusted, so Better Auth always reads the provider's own
  email-verified flag: a matching-email sign-in links only when the provider
  reports the address verified (and the local one is), otherwise it is refused
  as `account_not_linked`; a Settings link needs the same. Google, Discord and
  Twitch all behave this way. `packages/api/src/auth-linking.int.test.ts` pins
  it through the real callback.
- **A first Google, Discord or Twitch sign-up with an unverified provider email
  is refused before any row is written.** `user.validateUserInfo`
  (`refuseUnverifiedProviderSignUp`, `src/social.ts`) acts only on the
  `create-user` action of an OAuth source for those three providers, and not on
  that provider's own `…@discord.invalid` / `…@twitch.invalid` placeholder given to a
  profile with no email. Better Auth's
  own `requireEmailVerification` refuses only after the rows exist, so it is
  not used. `UNVERIFIED_PROVIDER_EMAIL_CODE` (`src/rules.ts`) reaches the
  browser as `?error=`, and `apps/web/src/lib/auth-error-message.ts` maps it.
  `packages/api/src/auth-linking.int.test.ts` pins it through the real OAuth
  callback; re-read Better Auth's OAuth link-account module on every upgrade.
- **Only password sign-ins ask for a two-factor code.** Better Auth's hook runs on
  `/sign-in/email` and `/sign-in/username`. OAuth callbacks and One Tap create a
  session without a code (the provider authenticated the person), and so do
  passkeys (they are the second factor), on purpose. A new sign-in plugin is
  outside the hook too: decide whether that is acceptable, then say so in
  [docs/security.md](../../docs/security.md#authentication-and-sessions).
  `packages/api/src/auth-linking.int.test.ts` pins the provider half.
- **`oneTap()` registers unconditionally and `trustedOrigins` is
  `[webOrigin]`.** The web client never calls One Tap without
  `VITE_GOOGLE_CLIENT_ID`.
- **The `customRules` rate limits are security controls** — sign-in, the 2FA
  challenge, the mail-sending endpoints, and handle lookups. Sign-up allows
  three attempts per 60 seconds; `/is-username-available` and `/update-user`
  each allow ten. The latter's session guard runs before its username hook,
  so anonymous requests cannot probe handles. Actionable handle errors are deliberately
  retained with bounded probing; see `docs/security.md` for the trade-off.
  `createAuth({ rateLimitEnabled: false })` is the E2E and integration-test
  escape hatch only, because one IP drives those suites.
- **`lastLoginMethod` is stored but deliberately not in `publicUserColumns`.**
  Sign-in provider is reconnaissance, not profile data.
- **No module reads process environment.** Factories receive explicit values;
  the schema CLI can import the package without an application environment.
- **Every outgoing email is multipart.** `src/email.ts` keeps the English and
  French plain-text copy as the source of truth, then renders the same
  content to HTML through the owned emailcn-style templates in
  `src/email-templates/` (a custom `theme-mytuums` over `react-email`
  primitives — table-based, inline styles, deliberately no Tailwind runtime
  in the server bundle). The builders are async because `react-email`'s
  `render` inlines styles asynchronously, which is also why
  `PendingEmail.build(locale, webOrigin)` in `packages/api` returns a promise. The
  verification, password-reset and moderation-appeal capability URLs must
  remain absolute and present in both parts, but appear only as escaped anchor
  `href` values behind localized HTML CTA labels; arbitrary URLs in quoted user
  content remain ordinary escaped links. The no-provider development log
  deliberately prints the clickable text fallback.
- **The `i18n` plugin reads the `PARAGLIDE_LOCALE` cookie** — the same cookie
  the web app sets — so one locale governs both client copy and server error
  messages.
- **The validation hooks are not applied in the test instance.** Fixtures may
  need to mint rows the rules would reject; the rules themselves are pure and
  tested separately.
- **`user.create.after` stamps the join badges (issue #308).** Every creation
  path — email/password and OAuth — runs it, calling
  `stampJoinBadgesPg` from `@my-tuums/db/stamp-join-badges`: creation rank is
  fixed the moment the account exists, and the stamp is the only moment it
  can be earned. A hook failure fails the sign-up loudly on purpose — migrations
  run before the Workers are replaced and guarantee `user_badge` exists, so
  anything thrown is a deployment error, not a cosmetic badge worth swallowing. The test instance
  carries no hooks at all, so fixtures never carry join badges; the stamping
  itself is pinned through this production instance in
  `packages/api/src/badges.int.test.ts`.
- **`src/rules.ts` has no imports, and must never gain one.** It is exposed as
  `@my-tuums/auth/rules` and `apps/web` imports it — it is the only part of
  this package the browser may reach. One `@my-tuums/db` import there throws at
  module load in a browser; one `better-auth` import drags server code into the
  SPA bundle. Everything it holds is a plain value or a pure function: nothing
  throws, and nothing knows which side is calling.
- **`src/dob.ts`, `src/profile.ts` and `src/legal.ts` are adapters, not rules.** What belongs
  in them is what only a server does — `APIError` translation, permitting an
  absent date of birth on the OAuth creation path, requiring consent on the
  email/password sign-up path and dating it, and the image protections, which guard writes no client should be making
  rather than restating something a form also checks.
  Restating a bound or a message in either file re-opens the drift the single
  module closes.
- **`src/testing.ts` is reachable only as `@my-tuums/auth/testing`.** It mints
  sessions and captures OTPs. Never import it from application code.

## Dependencies and boundaries

- `apps/server/worker/application.ts` mounts `auth.handler` at `/api/auth`
  behind the native Worker admission boundary.
- `packages/api/src/context.ts` resolves every request's session with
  `auth.api.getSession`.
- **`src/rules.ts` is the one module `apps/web` imports from this package**, as
  `@my-tuums/auth/rules`. `apps/web/src/lib/auth-validation.ts` reads the
  handle, date-of-birth and bio rules from it, `apps/web/src/atoms/profile-edit.ts`
  reads `BIO_MAX_LENGTH` for the counter, and `usernameInput` in
  `packages/api/src/users.ts` reads the handle bounds. That is a web → auth
  dependency edge, and it is safe only because the file imports nothing — see
  [docs/architecture.md](../../docs/architecture.md).
- The rejection strings this package throws are the lookup keys in
  `apps/web/src/lib/auth-error-message.ts`. They live in `src/rules.ts` so
  there is one copy; restating one anywhere makes server rejections render
  untranslated.
- The better-auth family is pinned as one unit in the workspace catalog. Bump
  core and plugins together — `packages/api` verifies behaviour against these
  internals. Better Auth 1.7.30 carries `patches/better-auth@1.7.30.patch`
  (upstream #12185) so `onAPIError` cannot swallow the sanitized error; drop it
  once a release includes that fix, and re-check `native-auth-email.test.ts`.

## Generated files

None here, but `packages/db/src/schema/auth.ts` is generated **from** this
package's config by `pnpm --filter @my-tuums/db db:generate:auth`. A change to
`additionalFields` or a plugin means regenerating that schema and creating a
migration.

## Verification

| Command                                           | Covers                                          |
| ------------------------------------------------- | ----------------------------------------------- |
| `pnpm --filter @my-tuums/auth lint` / `typecheck` | this package alone                              |
| `pnpm --filter @my-tuums/auth test:unit`          | the six unit suites named below, pure and local |
| `pnpm test:integration`                           | the real behaviour of this instance             |
| `pnpm --filter @my-tuums/api test:unit`           | `src/rules.ts`, through its interface           |

The instance's behaviour is covered by `packages/api`'s integration suites,
which exercise the _production_ instance; `src/rules.ts` is covered by
`packages/api/src/account-rules.test.ts`, a **unit** test, which is itself the
standing proof that the module needs no database, no environment and no
better-auth instance to import.

Six unit suites are owned here, run by `vitest.config.ts`'s single **unit**
project: `src/email.test.ts` (the email HTML rendering), `src/email-delivery.test.ts`
(the Email Service transport contract with synthetic outcomes and fake timers),
`src/profile.test.ts` (the profile-field hook), `src/native.test.ts` (the native
sign-in request rules), `src/social.test.ts` (the unverified-provider refusal) and
`src/request-error.test.ts` (what a failed request reports). The rendering (`EmailCopy`,
`EmailButton`, `MytuumsShell`, `renderBrandedEmail` in `src/email-templates/`) is
the only thing standing between moderator- and user-supplied copy and an email
client's HTML parser, and it is pure — so it belongs in `pnpm test:unit`, which
runs with no database. The tests pin the localized CTA labels, escaped action
`href` values, the absence of visible action URLs in HTML, retention of URLs in
the plain-text fallback, safe quoted-content rendering and OTP emphasis. There is
deliberately no integration project here: delivery behaviour already has one in
`packages/api`, and giving this package a second would hand it a database
dependency its modules do not have. Nothing in the unit project may read the root
`.env`. Email unit tests pass origins explicitly and verify that concurrent
deployments do not share rendering configuration; malformed origins reject instead
of falling back to localhost. The native `apps/server/src/native-auth-email.test.ts`
fixture bundles the real auth factory and renderer with the `workerd` export
condition, then exercises signup, verification and sign-in against an isolated local
Postgres database. Its delivery transport only captures synthetic messages; it is not evidence of
hosted email delivery.

## Further reading

- [docs/architecture.md](../../docs/architecture.md) — auth, sessions, and the build-time versus runtime provider split.
- [docs/security.md](../../docs/security.md) — session, linking and rate-limit controls.
