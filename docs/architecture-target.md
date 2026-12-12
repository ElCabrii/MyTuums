# Target architecture

Where the backend is going. The Hono HTTP layer (plan 001) and the Postgres
move (plans 002 and 003) and the REST move (plans 004 and 005) are done; only
removing the old `/rpc` mount and the native apps (plan 006) remain. Today's system is in
[architecture.md](architecture.md), and the work is in [the plans](../plans/README.md).
Delete this page when the last plan is done.

## Goal

One backend on Cloudflare that every client can use: the web app now, and
native iPhone, Android and desktop apps later. The web app keeps its look and
features.

## What changes

| Part            | Today                                                        | Target                                                                     |
| --------------- | ------------------------------------------------------------ | -------------------------------------------------------------------------- |
| API             | ~~oRPC at `/rpc`~~ **done** (mount kept for pre-REST tabs)   | REST at `/api/v1`, described by an OpenAPI file — done                     |
| Web API client  | ~~oRPC client~~ **done**                                     | client generated from the OpenAPI file — done                              |
| Database        | ~~D1 (SQLite)~~ **done**                                     | Postgres on PlanetScale through its PgBouncer pool (port 6432, TLS) — done |
| Local database  | ~~local D1~~ **done**                                        | Postgres in Docker — done                                                  |
| Everything else | Workers, R2, Stream, Workflows, Durable Objects, Better Auth | same                                                                       |

## Decisions

1. **One address.** The same Worker serves the web app and the API. This keeps
   cookies simple and needs no cross-site setup.
2. **One API.** The web app uses the same API as future native apps. oRPC is
   removed at the end.
3. **Route definitions come first.** Each route is written once with
   `@hono/zod-openapi`. The OpenAPI file is generated from it.
4. **Responses are shaped by hand-picked fields.** The library checks what comes
   in, but not what goes out. Each route must build its response from named fields,
   and a test must check the result against the route's schema.
5. **Dates are text.** oRPC sends real date objects. REST sends ISO 8601 text.
6. **One error format.** `{ "error": { "code", "message", "details" } }`.
   Clients read `code`, never `message`.
7. **Postgres uses the `pg` driver.** Workers connect directly to PlanetScale's
   PgBouncer pool.
8. **One database client per request or Workflow step.** Never one shared by the whole
   Worker: a connection opened in one request cannot be used by another.
9. **PgBouncer keeps transaction pooling.** Never rely on session state; every
   read must see the latest data.
10. **Nothing is reused from PR #438.** The owner chose a fresh start. oRPC stays only until
    each area has moved to REST.

## Main risks

| Risk                                                               | Answer                                                                                      |
| ------------------------------------------------------------------ | ------------------------------------------------------------------------------------------- |
| D1 runs writes one at a time. Postgres runs them at the same time. | Review every batch. Use constraints or row locks, and add a test with two requests at once. |
| No procedure declares its output today.                            | Write a response schema for each one, and test it.                                          |
| Private fields leak in a response.                                 | Decision 4, plus a security review for every area.                                          |
| Postgres returns counts as text.                                   | Convert them in the query, and test it.                                                     |
| Too many database connections.                                     | Production allows 25 direct connections. Keep PgBouncer pooled and below that.              |
| Data is lost during the move.                                      | Stop writes, copy, compare every table, and only then switch.                               |
