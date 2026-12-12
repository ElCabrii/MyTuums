# TRD — MyTuums

## Purpose & scope

A gaming-oriented social network supporting posts, feeds, profiles,
relationships, private messaging, game discovery and moderation.

The current client is the web application. Native clients are planned.

## Stack

- Node 24, pnpm 12, Turborepo, strict TypeScript.
- React 19, Vite, TanStack Router, Jotai, TanStack Query.
- shadcn/ui and Paraglide.
- Hono on Cloudflare Workers.
- Better Auth with Drizzle ORM and PlanetScale Postgres.

Intentional deviations from the default stack:

- oRPC currently supplies the typed API. The documented migration
  target is REST/OpenAPI, not Connect/Protobuf.
- Direct PlanetScale PgBouncer connections replace Hyperdrive
  because measured preview latency was substantially lower.
- Server-sent events through Durable Objects provide message
  invalidation rather than WebSockets.
- Sessions are database-backed without a cookie cache, allowing
  immediate revocation. Durable Objects provide hosted rate limits.

## Architecture

- apps/web: authenticated SPA and public application pages.
- apps/branding: separate public landing site.
- apps/server: application Worker, routing and HTTP boundaries.
- apps/jobs: background Workflows, recovery and scheduled maintenance.
- apps/link-fetcher: isolated rich-link fetching Container.
- packages/api: business logic and procedures.
- packages/auth: authentication configuration and account rules.
- packages/db: schema, migrations and database tooling.

The application and API share one origin. Postgres is authoritative.
External provider operations remain outside database transactions.

See CONTEXT.md and docs/architecture.md for detailed boundaries.

## API contract

- /rpc: current typed oRPC application API.
- /api/auth/*: Better Auth HTTP endpoints.
- /media/*: authorized media delivery.
- /events/messages: authenticated SSE invalidations.
- /live and /health: operational health endpoints.

The planned replacement is /api/v1 with generated OpenAPI clients.
See docs/architecture-target.md.

## Data model

Drizzle owns the Postgres schema and committed migrations.
Better Auth owns its generated authentication tables.

Application entities cover posts, relationships, messages,
moderation, notifications, games, media and background jobs.

Enforce ownership, uniqueness and transactional invariants in
Postgres. Cleanup obligations survive deletion of their owners.
Apply retention rules documented in docs/product.md.

D1 is no longer an application runtime. Its frozen migration
fixtures support the historical copy and equivalence tooling.

## Auth & security

Better Auth supports verified password authentication, OAuth,
passkeys and two-factor authentication.

Enforce authorization and moderation roles server-side.
Validate media access, isolate outbound fetching and keep
credentials in deployment secrets, never in source.

See docs/security.md for the full security contract.

## Infrastructure

Cloudflare Workers, Durable Objects, Workflows, R2, Stream,
Images, Email Service, Workers AI and an isolated Container.

PlanetScale Postgres through TLS-protected PgBouncer.
Separate local, preview and production resources.

Apply committed migrations before replacing Workers.
Never share destructive maintenance targets across environments.

## Non-functional requirements

- English and French localization.
- Accessible, responsive web interfaces.
- Bounded resource usage and paginated collections.
- Immediate session revocation and private media authorization.
- No production credentials or resources in automated tests.

## Testing & verification

Vitest unit, integration and native Worker tests.
Playwright HTTP and browser journeys against isolated resources.

- pnpm verify:fast — fast development checks.
- pnpm verify — standard CI verification, including Postgres.
- pnpm verify:full — standard verification plus E2E.

Follow TESTING_STRATEGY.md. Verify UI changes in a browser.

## Decisions log

2026-12-12 — Record existing architecture:

- Retain Hono and Postgres as the implemented backend foundation.
- Retain direct PgBouncer rather than Hyperdrive based on latency.
- Retain database-backed sessions rather than cached sessions
  to preserve immediate revocation.
- Record REST/OpenAPI as the existing migration target for
  shared web and future native clients.
- Preserve the single-origin application architecture.

2026-12-12 — Ranked feeds are snapshot resources: `POST /api/v1/feeds/{feed}/snapshots` builds one and `GET` resumes it by cursor or snapshot id; the POST answers 503 in maintenance mode, and the web falls back to the chronological feed — building a snapshot inserts rows, so a GET would write and maintenance would let a write through, as oRPC did by classifying `post.list` as a read — rejected: classifying the POST as a read.

2026-12-12 — The link card is `GET /api/v1/link-cards` (cache only, public) plus `POST /api/v1/link-cards` (fetches on a miss, signed in) — one oRPC call fetched or not depending on the session, and a GET must not write or dial out — rejected: one GET whose side effects depend on the session.

2026-12-12 — Likes, reposts and bookmarks are `PUT`/`DELETE` pairs on `/api/v1/posts/{postId}/{likes|reposts|bookmarks}` — repeating either is safe and returns the same result, as the route rules require — rejected: `POST` action endpoints.

2026-12-12 — Post writes carry `refuseBanned` — consistency with the other REST areas; a user with a ban in force gets 403 "Your account is banned." where the oRPC post router had no such check; reads keep today's gates — rejected: copying the oRPC gap.

2026-12-12 — The REST feed routes accept only the filter combinations the UI sends (the feeds, profile, replies and bookmarks surfaces are separate routes) — oRPC's one `list` refused many combinations at runtime, which separate routes make unrepresentable — rejected: one `/posts` route with every filter and the same refinements.

2026-12-12 — Multipart `POST /api/v1/posts` shares the profile-image PUT's large-body admission (session gate, `RPC_MAX_BODY_BYTES`, the one `largeRpcInFlight` slot), and both refuse a cross-site cookie request before the session lookup — post images need the upload ceiling and one slot bounds memory; the cross-site refusal keeps a forged request from holding the slot — rejected: a second slot or ceiling, and raising the small cap for all REST bodies.

2026-12-12 — Moderation and appeals are twenty REST routes at `/api/v1`: `POST /reports`, `GET`/`PUT`/`DELETE /me/blocks[/{userId}]`, `POST /appeals`, `GET /appeals/previews`, `POST /appeals/{appealId}/reviews`, and under `/moderation` the cases (list, one, `…/resolutions`), `posts/{postId}/removals|restorations`, `link-card-purges`, `users/{userId}/suspensions|bans|unbans|role-changes`, `team-members`, `users?q=` and `actions` (the audit log) — one consistent `POST`-to-a-plural-noun scheme covers creates and named actions, including the repeat-safe ones (`POST /reports` and `restorations` answer the same on a repeat); only block/unblock are `PUT`/`DELETE`, because they are state toggles; the preview is a `GET` so it stays a read in maintenance mode — rejected: `PUT`/`DELETE` for named actions (several refuse a repeat), a `GET` with a request body, a `POST` for the preview.

2026-12-12 — `POST /api/v1/appeals` is the one signed-out moderation route: no session middleware, the emailed HMAC token in the body, the same `report:appeal:<nonce|actionId>` budget as `moderation.appealOpen` (charged for a removed-post appeal only after the caller is proven the author), and the Worker answers 411 (REST error envelope) for a lengthless body and 413 above the small cap, as it does for `/rpc` — a banned user cannot sign in, so the link must work without a session, and one shared budget keeps the two surfaces from doubling the allowance — rejected: a session gate, an IP-keyed budget, a separate REST budget.

2026-12-12 — Moderation REST routes keep the oRPC gate order and add no `refuseBanned`; the three unpaginated lists (blocks, team, user search) keep `{ items }` with no `nextCursor`; the audit log `details` names its five typed fields (the untyped `messageTargetId` is no longer echoed) — a ban revokes every session so the check could never fire and a banned appellant must still be heard, and a response must not gain a field the contract never carried — rejected: `refuseBanned` on moderation routes, new pagination, echoing untyped `details`.

## Open questions

- Is REST/OpenAPI still the intended long-term API contract?
- When can historical D1 migration tooling be retired?
- What measurable performance and availability targets apply?
