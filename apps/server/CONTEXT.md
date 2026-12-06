# apps/server context

## Responsibility

The Cloudflare application Worker serves auth, oRPC, private media and the built
SPA on one origin. Native runtime ownership and detailed invariants live in
[worker/CONTEXT.md](worker/CONTEXT.md). Resource identities and deploys:
[docs/operations.md](../../docs/operations.md). Node runs only local development,
tests and the maintenance CLIs.

## Start here

| File                                | Owns                                                                                                                                                                                    |
| ----------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `worker/index.ts`                   | binding/config validation, application initialization, DO exports                                                                                                                       |
| `worker/application.ts`             | native auth/API/media composition                                                                                                                                                       |
| `worker/api.ts`                     | the oRPC fetch adapter and per-request auth context                                                                                                                                     |
| `worker/media.ts`                   | private R2 delivery and Images variants                                                                                                                                                 |
| `worker/message-hub.ts`             | the per-user SSE hub Durable Object (issue #408)                                                                                                                                        |
| `worker/rate-limit-counter.ts`      | the API rate-limit Durable Object (`RateLimitCounter`)                                                                                                                                  |
| `worker/auth-rate-limit-counter.ts` | Better Auth's separate counter (`AuthRateLimitCounter`)                                                                                                                                 |
| `worker/link-transport.ts`          | outbound link fetches through the private `LINK_FETCHER` service                                                                                                                        |
| `src/worker-request-handler.ts`     | the Hono app: route order, admission middleware, body admission, response headers                                                                                                       |
| `src/worker-response-headers.ts`    | native CSP, cache and response headers                                                                                                                                                  |
| `src/worker-document.ts`            | bounded HTML transformation and metadata                                                                                                                                                |
| `src/public-heads.ts`               | per-route crawler heads for the SPA document                                                                                                                                            |
| `src/access.ts`                     | fixed issuer/audience Access JWT verification                                                                                                                                           |
| `wrangler*.jsonc`                   | build, preview and production bindings and observability                                                                                                                                |
| `src/development-server.ts`         | `pnpm dev`: the loopback app/jobs stack (`worker/development.ts`, `src/development-platform.ts`, or the Postgres twins `worker/development-pg.ts` and `src/development-platform-pg.ts`) |
| `src/development-maintenance.ts`    | `pnpm jobs:dev`: queues one local maintenance run                                                                                                                                       |
| `src/e2e-server.ts`                 | disposable local native E2E composition                                                                                                                                                 |
| `src/games-sync.ts`                 | guarded D1 CLI that queues GameSyncWorkflow intent                                                                                                                                      |

## Change map

- HTTP gates or headers: native handler/header modules, native tests, E2E HTTP contracts.
  A new route goes in the Hono app in its place in the route order, and the
  order table in [docs/architecture.md](../../docs/architecture.md#http-route-order-and-access-gates)
  changes with it.
- The message-event stream (`GET /events/messages`, session-gated between
  `/media` and the page gate): `worker/message-hub.ts`, the
  `streamMessageEvents` dependency in `src/worker-request-handler.ts`, the
  `MESSAGE_HUB` binding in every `wrangler*.jsonc` (migration tag `v2`), and
  the `messageNotifier` service wired from `createMessageNotifier`.
- Binding/configuration: entrypoint and Wrangler config; regenerate Worker types.
- Email/runtime dependency compatibility: `src/native-auth-email.test.ts` and its
  fixture in `worker/tests`; React Email must select its `workerd` export.
- Deployable artifact: `build:worker`, native application/branding artifact tests,
  and the CI-gated deployment command in `packages/db/scripts/deploy-preview.ts`.
- Admin commands and migrations: `../../packages/db/scripts` and its context.
- Crawler heads for public pages: `src/public-heads.ts` (the SQL is
  `public-post-head.ts` / `public-game-head.ts` in `packages/api`).
- Background processing: `../jobs/CONTEXT.md`; no encoding or Cron in this Worker.

## Invariants

- Exact-host admission precedes all routes/assets. Preview requires a verified
  Access JWT; only the fixed production origin can use public mode.
  workers.dev and preview URLs stay disabled; application auth remains underneath.
- Auth admin endpoints are denied before Better Auth dispatch. Moderation flows
  only through the API's hierarchy and audit guards.
- Bound declared and actual bodies before framework parsing. Auth rate limiting
  runs before its lazy body stream is read; large RPC admission checks sessions.
  Reading an RPC body has a total 120-second deadline; a stalled upload answers
  408 and frees the large-upload slot. Unexpected API failures log one
  content-free `api_failed` event (request ID, matched procedure, error class
  name, database code only when it looks like one).
- Hono routes and middleware run in registration order, which is the HTTP route
  order. Four Hono defaults are overridden and pinned by
  `src/worker-request-handler.test.ts`: `getPath` returns the canonical path
  (the default keeps `%2F` and trailing slashes); `onError` replaces the default
  that logs the raw error; the outermost middleware clears `c.res` before
  replacing it (Hono otherwise copies the old response's headers over the new
  ones); and HEAD runs the GET route with its body stripped. Do not use
  `hono/body-limit` (it trusts a declared length) or `c.req.param` for media keys.
- Both rate-limit counters use separate SQLite Durable Objects. Failed counter
  access must not grant admission; no raw caller identifiers belong in logs.
- Media authorization runs before storage access and again before delivery.
  Media responses are private/no-store; no public R2 URL bypasses authorization.
  Eligible immutable R2 image bytes additionally serve from the Workers Cache
  API behind those same two authorizations (issue #405); see
  [worker/CONTEXT.md](worker/CONTEXT.md) for the cache-key and fallback rules.
- No runtime migration or data import. Each environment fixes its own D1/R2 pair.
- Requests carry generated IDs. Logs must exclude capabilities, user content and
  provider errors; dependency logging still requires its deployment audit.

## Verification

Build the SPA first, then `pnpm --filter @my-tuums/server build:worker`. Use
scoped Vitest files while iterating (`test:pure` runs the project that needs no
workerd), `typecheck:worker` for native binding code and `pnpm verify` for the
repository gate. Artifact tests need completed app and branding builds; never
rebuild their assets during a test run.

`pnpm dev` runs `src/development-server.ts` through
`src/development-platform-pg.ts` and `worker/development-pg.ts` (or the D1
`development-platform.ts`/`worker/development.ts` pair when `DEV_DATABASE=d1`):
a separate loopback-only app/jobs composition. The Postgres path starts the
`packages/db/compose.dev.yml` container, migrates and seeds `mytuums_development`
on its first run, and keeps R2 and captured mail under `.wrangler/development`;
E2E state and hosted configuration are never loaded.
`src/development-platform.test.ts` checks the D1 admission, account/mail
persistence and maintenance cleanup across app/jobs storage;
`src/development-pg.test.ts` covers the Postgres create/migrate/seed-once
lifecycle, its guards, and the same entry answers. Provider limits and reset
instructions are in [operations](../../docs/operations.md#local-development).

`worker/index.ts` validates native bindings; `.env.example` contains public
browser build inputs only.
