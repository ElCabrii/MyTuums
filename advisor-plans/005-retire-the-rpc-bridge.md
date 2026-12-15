# Plan 005: Retire the `/rpc` bridge and the oRPC layer

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `advisor-plans/README.md`. This plan is TWO pull requests (Part A, then
> Part B); open Part B only after Part A is merged.
>
> **Drift check (run first)**: `git diff --stat 03e9f63..HEAD -- packages/api/src/procedures.ts packages/api/src/router.ts packages/api/src/routers packages/api/src/errors.ts packages/api/src/maintenance.ts apps/server/worker/api.ts apps/server/src/worker-request-handler.ts`
> Expect changes only from plans 001–004; anything else touching these files is a STOP.

## Status

- **Priority**: P3 (date-gated)
- **Effort**: L
- **Risk**: MED
- **Depends on**: plan 004 merged (the web no longer imports `AppRouter`). Not before **2026-12-28** — see "Gate".
- **Category**: tech-debt
- **Planned at**: commit `03e9f63`, 2026-12-14

## Why this matters

Release 0.9.0 (deployed 2026-12-12) moved every API area to REST at `/api/v1`.
The old oRPC transport at `/rpc` stays mounted only so browser tabs opened on the
pre-REST bundle keep working (TRD.md Decisions, 2026-12-12; the restored routers are
marked `shortcut: legacy oRPC bridge`). It is a second HTTP surface — its own body
caps, error envelopes, CSRF/CORS plugin and maintenance classification — plus about
1,800 lines of thin router wrappers (`packages/api/src/routers/*`, `router.ts`,
`procedures.ts`) that duplicate the REST routes' gates. Worse, ~71 test files drive
business logic through `call(appRouter...)`, so the integration suite is tied to a
layer no production client uses. Removing it leaves one surface to secure and test.

## Gate (when to start)

Start Part B no earlier than 2026-12-28: two weeks after the 0.9.0 deploy, and
after the asset-handoff removal (PR #475) already made such old tabs 404 on any
unvisited page. Part A (test re-pointing) can start any time after plan 004.

## Current state

- oRPC routers: `packages/api/src/routers/` (11 files, ~1,315 lines), `router.ts`
  (30 lines; exports `appRouter`, `AppRouter`), the `videoRouter` export in
  `videos.ts`, `procedures.ts` (352 lines).
- Still used OUTSIDE the routers (must move before deleting `procedures.ts`):
  - `containsNul` — `packages/api/src/rest/middleware.ts:14` (`import { containsNul } from "../procedures.js";`)
  - Tests importing helpers from `procedures.js`: `input-nul.test.ts` and
    `client-ip.int.test.ts` (`NUL_QUERY_PROCEDURES`, `publicRateLimit`) — they test the
    oRPC guards and are deleted with them in Part B (REST has its own NUL and
    rate-limit middleware tests in `src/rest/`).
  - `rateLimitCapability` — `packages/api/src/appeal-intake.ts:9` and `packages/api/src/rest/moderation/routes.ts:32`
- `packages/api/src/errors.ts:26-39`:
  ```ts
  export class AppError<
    TCode extends AppErrorCode = AppErrorCode,
    TData = unknown,
  > extends ORPCError<TCode, TData> {
    constructor(code: TCode, options?: ORPCErrorOptions<TData>) {
      super(code, options as never);
    }
    get details(): TData {
      return this.data;
    }
  }
  ```
  plus `failureDetails` (~line 77) checking `cause instanceof ORPCError`. Other
  `ORPCError` uses: `videos.ts:1,37`, `post-reactions.ts:1,136`, `follow-lifecycle.ts:1,55`,
  `testing/harness.ts:22,~940` (test helper), and a comment in `image.ts:76`.
  REST reads `error.code`, `error.status`, `error.message`, `error.data`/`details`
  (`packages/api/src/rest/server.ts` `restOnError`, `errors.ts` `restErrorBody`).
- Exports of the router: `packages/api/src/index.ts:7` and `packages/api/src/cloudflare-app.ts:2` (`export { appRouter, type AppRouter } from "./router.js";`).
- Server: `apps/server/worker/api.ts` (71 lines, `RPCHandler` + `CORSPlugin` + `SimpleCsrfProtectionHandlerPlugin`); in `apps/server/src/worker-request-handler.ts`:
  `ORPCError` import (line 3), `handleRpc` in the deps interface (~24; also implemented in `apps/server/worker/tests/http-entry.ts:24`),
  `appealPath = "/rpc/moderation/appealOpen"` (~53), the oRPC-shaped 413 (~128–131),
  the `/rpc` branch of the maintenance write check (~144–146) and its 503 envelope
  (~171–176), the `app.all("/rpc/*", ...)` route (~441–463), and `/rpc` in the
  reserved-prefix 404. Constants `RPC_MAX_BODY_BYTES`, `RPC_SMALL_BODY_BYTES`
  (`packages/api/src/constants.ts`) and `largeRpcInFlight` are still used by REST
  uploads — keep them (renaming is optional and out of scope).
- `packages/api/src/maintenance.ts` (130 lines): `READ_PROCEDURES` (~48) and
  `WRITE_PROCEDURES` (~104) classify oRPC procedure names; REST uses the HTTP method.
- Tests tied to oRPC: ~71 files (`grep -rl "appRouter\|from \"@orpc/server\"" packages/api/src apps/server e2e --include=*.ts`),
  largest `packages/api/src/moderation.int.test.ts` (~3,978 lines, ~297 `call(` uses),
  `messages.int.test.ts`, `posts.int.test.ts`, `id-sweep.int.test.ts`,
  `message-groups.int.test.ts`; `router.int.test.ts`, `procedures.int.test.ts`;
  server `native-rpc-media.test.ts`, `apps/server/worker/api.test.ts`, and `/rpc` cases in
  `native-maintenance.test.ts` and `worker-request-handler.test.ts`; e2e
  `e2e/tests/api/{rpc-contract,cors,headers,page-gate}.spec.ts`.
- The REST test helper to drive routes over HTTP: `packages/api/src/testing/rest.ts`
  (`restRequest(path, init, testUser?, services?)`). Pattern: `packages/api/src/rest/rest-messages.int.test.ts`.
- Dependencies: `@orpc/server` in `packages/api/package.json:127` and `apps/server/package.json:28`; `@orpc/client` pinned `1.14.13` in `apps/server/package.json:35`.

## Commands you will need

| Purpose            | Command                                                                   | Expected       |
| ------------------ | ------------------------------------------------------------------------- | -------------- |
| Install            | `pnpm install --offline --frozen-lockfile`                                | exit 0         |
| Typecheck / lint   | `pnpm typecheck` / `pnpm lint`                                            | exit 0         |
| Postgres for tests | `pnpm db:test:setup` (Docker) … `pnpm --filter @my-tuums/db db:test:down` | ready / exit 0 |
| API integration    | `pnpm --filter @my-tuums/api test:integration`                            | all pass       |
| Full gate          | `pnpm verify`                                                             | exit 0         |
| E2E                | `pnpm test:e2e`                                                           | all pass       |
| Format             | `pnpm format`, `pnpm format:check`                                        | clean          |

## Scope

**In scope**: everything listed in "Current state", the tests named there, `TRD.md`
(API contract section + one Decisions entry), `docs/architecture.md`,
`docs/security.md`, `TESTING_STRATEGY.md`, the `CONTEXT.md` files that describe oRPC.

**Out of scope**: REST route behaviour and the OpenAPI contract (no response may
change); `apps/web` (plan 004 owns it); renaming `RPC_*` constants; the D1 copy tool.

## Git workflow

- Part A branch `advisor/005a-tests-off-orpc`; Part B branch `advisor/005b-remove-rpc`.
- Many small commits are fine (one per test file or area). Conventional style, e.g. `test(api): drive moderation tests through services`.

## Steps — Part A (re-point tests; no production code removed)

### Step A1: Move the two shared helpers out of `procedures.ts`

Create **packages/api/src/input-guards.ts** exporting `InputTree` and `containsNul`
(moved verbatim), and add `rateLimitCapability` to `packages/api/src/rate-limit.ts`
(moved verbatim, with its imports). Re-export both from `procedures.ts` for now so
the routers still compile. Update the three non-router importers to the new paths.

**Verify**: `pnpm --filter @my-tuums/api typecheck` → exit 0;
`grep -rn "procedures.js" packages/api/src/rest packages/api/src/appeal-intake.ts` → empty.

### Step A2: Re-point each oRPC-driven test at services or REST

For each test file using `call(appRouter.x.y, input, { context })`: call the service
function the router handler calls, or the REST route via `restRequest` when the test
asserts HTTP behaviour (status, error code, gates). Worked example — the router
handler for `post.like` (`packages/api/src/routers/posts.ts:299-309`) does
`addPostReaction(context.db, { postId: input.postId, actorId: context.user.id, kind: "like" })`
after its gates and returns `{ postId, likeCount, viewerHasLiked: true }`;
so `call(appRouter.post.like, { postId }, { context: contextFor(alice) })` becomes the
REST call `restRequest(`/api/v1/posts/${postId}/likes`, { method: "PUT" }, alice)` if the
test checks gates/status, or the direct service call if it checks data only. Always
open the router handler to find the real function and argument order.
Before and after each file run `grep -c "expect(" <file>` and record both numbers in
PR A; any drop needs a one-line reason.
Delete tests whose only purpose is oRPC-vs-REST parity in `packages/api/src/rest/rest-*.int.test.ts`
(the REST response schema assertions there stay). Work file by file, largest first,
running that file's tests after each.

**Verify** after each file: `pnpm --filter @my-tuums/api exec vitest run --project integration <file>` → pass (Postgres running).
At the end: `grep -rlE "appRouter|from \"@orpc/server\"" packages/api/src --include=*.ts | grep -v "routers/\|router\.ts\|router.int\|procedures\|input-nul\|client-ip.int\|testing/harness\|errors.ts\|videos.ts\|post-reactions\|follow-lifecycle\|index.ts\|cloudflare-app"` → empty;
`pnpm --filter @my-tuums/api test:integration` → all pass. Open PR A.

## Steps — Part B (remove the bridge; after the Gate date and Part A merged)

### Step B1: Remove the server surface

Delete `apps/server/worker/api.ts`, `apps/server/worker/api.test.ts`, `apps/server/src/native-rpc-media.test.ts`;
remove from `worker-request-handler.ts` every item listed in "Current state" for
`/rpc` (keep `/rpc` in the reserved 404 so stale clients get a clean 404); drop
`handleRpc` from the deps and its wiring in `apps/server/worker/application.ts`
(`grep -rn handleRpc apps/server` — includes `apps/server/worker/tests/http-entry.ts`).
The signed-out REST appeal keeps its own "declared length required" branch (~line 481);
confirm `worker-request-handler.test.ts` still asserts 411 for a lengthless
`POST /api/v1/appeals` after removing `appealPath`, else STOP. Remove `/rpc` cases from server tests and the
four e2e API specs (keep any CORS/header assertion by re-pointing it at `/api/v1`).

**Verify**: `grep -rn "/rpc\|handleRpc\|ORPCError" apps/server --include=*.ts | grep -v "reserved"` → only the reserved-prefix 404;
`pnpm --filter @my-tuums/server typecheck` → exit 0.

### Step B2: Remove the API layer

Delete `packages/api/src/routers/`, `router.ts`, `router.int.test.ts`,
`procedures.ts`, `procedures.int.test.ts`, `input-nul.test.ts`, `client-ip.int.test.ts`
(after confirming `src/rest/` tests cover NUL refusal and the IP rate-limit key), the `videoRouter` block in `videos.ts`,
and the `appRouter`/`AppRouter` exports in `index.ts` and `cloudflare-app.ts`.
Reduce `maintenance.ts` to what REST and the jobs Worker use (`isWritesBlocked`,
messages and constants); delete `READ_PROCEDURES`/`WRITE_PROCEDURES` and their test.

**Verify**: `pnpm --filter @my-tuums/api typecheck` → exit 0.

### Step B3: Make `AppError` independent of oRPC

Rewrite `AppError` as `class AppError<TCode, TData> extends Error` with readonly
`code`, `status` (same code→status table oRPC used: BAD_REQUEST 400, UNAUTHORIZED
401, FORBIDDEN 403, NOT_FOUND 404, CONFLICT 409, PRECONDITION_FAILED 412,
TOO_MANY_REQUESTS 429, PAYLOAD_TOO_LARGE 413, NOT_IMPLEMENTED 501,
SERVICE_UNAVAILABLE 503, INTERNAL_SERVER_ERROR 500 — confirm against
`APP_ERROR_CODES` in `packages/api/src/rest/codes.ts` and the current REST tests), `data`, and the
`details` getter; default `message` to the code's current default text (read a REST
test that asserts default messages). Replace `instanceof ORPCError` with
`instanceof AppError` in `errors.ts`, `videos.ts`, `post-reactions.ts`,
`follow-lifecycle.ts`, `packages/api/src/testing/harness.ts` and tests; reword the `image.ts:76` comment.
For default messages, read `packages/api/src/rest/rest-games.int.test.ts` and
`rest-users.int.test.ts` (they assert error bodies) and match them. Remove `@orpc/server` / `@orpc/client` from
`packages/api` and `apps/server` package.json; `pnpm install --offline`.

**Verify**: `grep -rn "@orpc\|ORPCError" packages apps e2e --include=*.ts --include=*.json | grep -v node_modules` → empty;
`pnpm openapi:check` → up to date (the contract must not change); `pnpm verify` → exit 0; `pnpm test:e2e` → pass
(needs Docker and Chromium; if they are unavailable, say so in PR B and rely on CI's `E2E tests` job).

### Step B4: Docs and TRD

Update `TRD.md` (API contract: `/rpc` gone) with a Decisions line
`<date> — Remove the /rpc bridge and oRPC — two weeks after 0.9.0, old tabs already 404 on unvisited chunks — rejected: keeping a second transport`;
rewrite the oRPC sections of `docs/architecture.md`, `docs/security.md`,
`TESTING_STRATEGY.md` and the `CONTEXT.md` files; `pnpm docs:check`. Open PR B.

## Test plan

Part A keeps every behavioural assertion, moving it to the service or REST layer;
count assertions per file before/after and note them in PR A. Part B adds no tests;
`pnpm verify` and `pnpm test:e2e` are the proof, and `openapi.json` must be byte-identical.

## Done criteria

- [ ] No `@orpc/*` dependency, import or `ORPCError` reference anywhere outside `node_modules`
- [ ] `packages/api/src/routers`, `router.ts`, `procedures.ts`, `apps/server/worker/api.ts` deleted
- [ ] `pnpm openapi:check` up to date with no diff to `packages/api/openapi.json`
- [ ] `pnpm verify` and `pnpm test:e2e` pass
- [ ] TRD.md updated with a Decisions entry; `pnpm docs:check` passes
- [ ] `advisor-plans/README.md` row for 005 updated

## STOP conditions

- Plan 004 is not merged (`grep -rn AppRouter apps/web/src` is non-empty).
- Starting Part B before the gate: `[ "$(date +%F)" \> "2026-12-27" ] || echo TOO_EARLY` prints TOO_EARLY.
- Starting Part B before PR A is merged (`git log --oneline origin/main | grep -i 005a` is empty).
- The operator has not confirmed production `/rpc` traffic is negligible (the executor cannot see
  production logs; ask).
- A REST response body, status or error code changes (any REST integration test or `openapi.json` diff).
- A test assertion cannot be expressed without oRPC (report which one).
- The `AppError` status/message table you derive disagrees with an existing REST test.

## Maintenance notes

- After this, `largeRpcInFlight` / `RPC_*` names are historical; renaming them is a
  safe follow-up once nothing else is in flight.
- Reviewer: Part A is the risky part — check assertion counts per file did not drop.
