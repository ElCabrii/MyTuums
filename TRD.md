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

2026-12-12 — Post REST contract (plan 005 area 4), additive beside oRPC:

- Ranked feeds are snapshot resources: `POST /api/v1/feeds/{feed}/snapshots`
  builds one, `GET` resumes it by cursor or snapshot id, so GET never writes.
- The link card is `GET /api/v1/link-cards` (cache only, public) and
  `POST` (fetch on a miss, signed-in only), replacing one oRPC call that
  fetched or not by session.
- Reactions are idempotent `PUT`/`DELETE` pairs; multipart `POST /api/v1/posts`
  shares the profile-image large-body admission and slot.

## Open questions

- Is REST/OpenAPI still the intended long-term API contract?
- When can historical D1 migration tooling be retired?
- What measurable performance and availability targets apply?
