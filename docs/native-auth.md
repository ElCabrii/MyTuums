# Native app sign-in

How an iPhone, Android or desktop app signs a person in and then calls the REST
API. The app opens the system browser, the person signs in on the website as
usual, and the app receives a login of its own. The app never sees a password,
a passkey or a social-login token.

**Source of truth:** `packages/auth/src/native.ts` (the rules),
`packages/api/src/native-auth.ts` and `packages/api/src/rest/native/`
(the two endpoints), `apps/server/src/worker-request-handler.ts` (where a bearer
token is accepted), `apps/web/src/components/native-authorize-page.tsx` (consent).

## The flow

This is [RFC 8252](https://www.rfc-editor.org/rfc/rfc8252) (OAuth for native
apps) with [PKCE](https://www.rfc-editor.org/rfc/rfc7636).

```text
 App                    System browser                       Server
  |  make verifier V, challenge C = base64url(SHA-256(V)), state S
  |--- open /native/authorize?platform&redirect_uri&code_challenge=C
  |                       &code_challenge_method=S256&state=S&device_name -->|
  |                       |  not signed in? normal /login (password, Google,
  |                       |  Discord, Twitch, passkey, two-factor), then back
  |                       |  consent: "Sign in to the MyTuums app on <device>?"
  |                       |--- Allow: POST /api/v1/native/authorizations ---->|
  |                       |      (browser cookie, same origin, CSRF-checked)  |
  |                       |<-- { redirectUrl: redirect_uri?code=K&state=S } --|
  |<-- redirect_uri?code=K&state=S (custom scheme or loopback) ---|
  |  check S, then
  |--- POST /api/v1/native/sessions { code: K, code_verifier: V, redirect_uri } -->|
  |<-- { token, expiresAt } --------------------------------------------------|
  |--- Authorization: Bearer <token>  on /api/v1/* and /media/* ------------->|
```

Cancel redirects to `redirect_uri?error=access_denied&state=S` without calling
the server.

Approving needs a browser login from the last 10 minutes. Otherwise the server
answers 403 `FORBIDDEN` ("Sign in again to approve this app.") and the consent
page offers "Sign in again", which signs out and returns through `/login` to the
same authorize URL. For a desktop app the page also shows the loopback address
the code will be sent to.

## Endpoints

| Endpoint                             | Caller                 | Notes                                                                                                                                                                |
| ------------------------------------ | ---------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `GET /native/authorize`              | the system browser     | A web page. Validates the parameters with the server's own rules and refuses an invalid request before showing a button.                                             |
| `POST /api/v1/native/authorizations` | the signed-in web page | Cookie only, from a session under 10 minutes old; a bearer token is refused (403). Rate limit 10 per minute per account. Returns the redirect URL carrying the code. |
| `POST /api/v1/native/sessions`       | the app, no cookie     | Exchanges the code. Rate limit 20 per minute per client address. Returns `{ token, expiresAt }`.                                                                     |

Errors reuse the existing codes: `BAD_REQUEST` (unknown, used, expired or
mismatched code, all with one message), `FORBIDDEN` (the account is banned),
`TOO_MANY_REQUESTS`. The error-code enum is closed and has no native-only value.

The exchange checks the account twice: a deactivated account (deletion pending) is
refused before the login is created, and the check repeats once it exists. A deletion
request that commits in the gap gets the generic `BAD_REQUEST` (no token, no new-login
email, no session left). A ban in the gap fails the exchange because the database
(`session_refuse_banned`) refuses the session insert; that surfaces as a server error,
and a retry gets the generic refusal because the code is spent.

### The authorization code

256 random bits, shown once in the redirect, stored only as a hash. It lives 60
seconds, works once (the row is deleted before anything else is checked, so a
wrong verifier also spends it), and is bound to the account, the PKCE challenge,
the redirect URI and the platform. Redeeming it needs the verifier and the same
`redirect_uri` that was authorized.

### `redirect_uri` allow-list

Checked before the consent screen and again when the code is issued. Anything
else is refused.

| Platform         | Allowed                                                                                                                  |
| ---------------- | ------------------------------------------------------------------------------------------------------------------------ |
| `ios`, `android` | exactly `mytuums://auth/callback` (`NATIVE_APP_REDIRECT_URIS`; no query, fragment or other path)                         |
| `desktop`        | `http://127.0.0.1:<port>/<path>` or `http://[::1]:<port>/<path>`, port 1 to 65535, path of plain segments (RFC 8252 7.3) |

`localhost` is refused (RFC 8252 section 8.3): a hosts file or resolver can point it
at another machine. So are userinfo, queries, fragments, `..`, encoded
characters and lookalike hosts such as `127.0.0.1.evil.com`. `state` is 1 to
256 printable ASCII characters; `device_name` is optional, at most 64
characters, with no control or bidirectional-format characters and no link
(`https://…`), since the sign-in email repeats it.

Adding a custom scheme or a universal link is a code change to
`NATIVE_APP_REDIRECT_URIS`, reviewed like any other security rule.

## The bearer token

`token` is the signed session token (`<session token>.<signature>`). Send it as
`Authorization: Bearer <token>`. It is a normal Better Auth session, stored in
the `session` table next to the browser's, with `client_platform` and
`device_name` filled in. The bare session token without the signature is not
accepted: `list-sessions` shows raw tokens to the web app. The token never
appears in a `/api/auth` response (the Worker strips Better Auth's
`set-auth-token` header), so a web page cannot read one.

A native login lasts 30 days and is extended to 30 days from now on use, at
most once a day; `expiresAt` in the exchange response is the first expiry.
Browser sessions are unchanged (7 days, refreshed by Better Auth). An app unused
for 30 days gets 401 and starts the flow again. An account keeps at most 10
native logins: when an eleventh is issued the oldest ends, and that app gets 401
at its next request.

Two pieces keep the 30 days: `createNativeSession` stores the expiry, and
`slideNativeSession` (after each session read, skipped while writes are
blocked) extends it. Better Auth's own refresh only runs on
`GET /api/auth/get-session`, in the last 6 days of a 7-day window, and writes 7 days, so `databaseHooks.session.update.before`
in `packages/auth/src/index.ts` rewrites that write to 30 days for a native
session. The tests are in `rest-native.int.test.ts`.

### The new-login email

Each successful `POST /api/v1/native/sessions` emails the account owner once
("New sign-in to the MyTuums app", French "Nouvelle connexion à l'app
MyTuums"): the platform, the device name if given, the time in UTC, and a link
to Settings, Security, Logins (`/settings/account`) to end it. The language is
the account's saved preference, English otherwise (the app sends no cookie). It
never contains the token, the code or an address. It is sent after the session
is committed; a failed send is logged as `native_sign_in_email_failed` (no
recipient or content) and never fails the exchange. Codes are issued at most
10 per minute per account, which also bounds the mail one account can trigger.

### Where a token works

Better Auth's `bearer()` plugin accepts the header on every endpoint it
reaches, so the Worker decides where it is allowed
(`bearerAllowed` in `worker-request-handler.ts`, route order step 2b):

| Accepted                                               | Refused with 403 (`FORBIDDEN`)                                                                                                                                                                                              |
| ------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `/api/v1/*` except the paths on the right              | `POST /api/v1/native/authorizations`, `POST /api/v1/me/email-change` and its `/approval`, `/approval/check` and `/confirmation`, every page and asset, `/events/messages`, `/api/auth/admin/*` (404 first)                  |
| `/media/*`                                             | the rest of `/api/auth/*`: sign-up and sign-in, password, email and profile changes, two-factor, passkeys, account linking, account deletion, `list-sessions`, `revoke-session`, `revoke-sessions`, `revoke-other-sessions` |
| `GET /api/auth/get-session`, `POST /api/auth/sign-out` |                                                                                                                                                                                                                             |

A request that carries a session cookie and a bearer token is refused with 400
(`BAD_REQUEST`), never resolved in favour of either. An app should not keep a
cookie jar for the API origin: a token sent as the session cookie counts as signed
out on `/api/v1/*` and `/media/*` (401 where a login is needed) and gets 403 on
`/api/auth/*`, except on `get-session` and `sign-out`. A refused request does not
extend the login. A request without a cookie is not subject to the cross-site write
check, which exists to protect cookies.

### Ending a login

A login is a database row and the session cookie cache is off, so deleting the
row stops the app at its next request (401). The person can do it from
Settings, Security, Logins; a password reset, a ban and "sign out everywhere"
delete it too. The app can end its own login with `POST /api/auth/sign-out`.
On a 401 the app should discard its token and start the flow again.

## What the app must do

- Generate a fresh 32-byte random verifier for every attempt (43 to 128
  characters from `A-Za-z0-9-._~`), derive the `S256` challenge, and keep the
  verifier in memory only. Generate `state` the same way and compare it on
  return; abandon the attempt on a mismatch.
- Use the system browser (`ASWebAuthenticationSession`, Android Custom Tabs, the
  default browser on desktop), never an embedded web view: a web view would let
  the app see the password and cannot use the person's saved passkeys.
- Desktop: listen on `127.0.0.1` (or `::1`) on a random free port, accept one
  request, then close the listener.
- Store the token in the operating system's credential store: the iOS Keychain
  (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`), the Android Keystore
  (an encrypted preference whose key lives in the Keystore), or the OS keyring
  on desktop (`keyring` crate: Keychain, Credential Manager, Secret Service).
  Never in preferences, files, logs or the clipboard.
- Send `X-MyTuums-Client: <platform>/<semver>` so the
  [version gate](../TRD.md#api-contract) can ask an old app to update.

## Account deletion

App stores require deleting an account inside the app. A signed-in app calls
`POST /api/v1/me/deletion` with `{ "confirm": true }` (the app should make the
person type their handle first). The login must be under ten minutes old, else
the answer is 403 `FORBIDDEN` with the message "Sign in again to delete your
account."; the app then runs the sign-in flow above again and retries. On success
the account is deactivated and every login of it, the app's included, ends at
once, so the app should discard its token and show the returned `scheduledFor`
date. Signing in again (through the browser, as always) before that date cancels
the deletion; there is no cancel call. A moderator, staff member or admin gets
403 `FORBIDDEN` "Hand back your moderation role first." and cannot delete the
account until the role is removed. Rules and what is deleted: [docs/product.md](product.md#account-deletion).

## Not covered

Sign in with Apple (needs a paid Apple account), the app-link association files
(they need app identifiers), push notifications and a native message stream are
later steps of [plan 006](../plans/006-native-apps.md).
