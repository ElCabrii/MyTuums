# 006: Ready for native apps

**Result:** a native app can sign in, use the API and be told to update.

**Do not start** until the first app is planned and the owner agrees.

**Worker:** app-worker. **Review:** cyber-worker, for every part.

## Steps

1. **Sign-in — done.** Design it first. A password, Google, Discord, Twitch or passkey login must all
   work, and the app must never see the password. Better Auth's bearer plugin is one option,
   but its docs warn that careless use is unsafe.
2. **Tokens — done** (server and web; apps store the token per [native-auth.md](../docs/native-auth.md#what-the-app-must-do)). Store them safely on the device. Let people see and end each login. Never accept
   a token on web pages or login-admin routes.
3. **Sign in with Apple.** Check Apple's rules at that time. This needs a paid Apple account.
4. **Links and passkeys.** Serve the two files that connect each app to our site.
5. **Notifications.** Add Apple and Google delivery next to browser notifications. Messages keep
   private content out of notifications.
6. **Versions — done.** The server can refuse an app that is too old with a typed 426 response.
7. **Safe changes — done.** The `API compatibility` workflow ([.github/CONTEXT.md](../.github/CONTEXT.md)) blocks a change that would break an app already installed.
8. **Account deletion — done.** Owner decision (2026-12-19): delete after a 30-day grace period. `POST /api/v1/me/deletion` works with a bearer token; signing in during the grace period is the only way to cancel (the `DELETE` was removed before release). Lifecycle: [docs/product.md](../docs/product.md#account-deletion); client duties: [docs/native-auth.md](../docs/native-auth.md#account-deletion).

9. **Live updates.** Compare today's streams with sleeping WebSockets on cost before choosing.

## Done when

- A small test app on one platform can sign in, read the feed, post a photo, receive a
  notification and sign out.
- Ending a login on the website stops the app at its next request.

## Stop if

- A token could be used on a route made only for the web.
