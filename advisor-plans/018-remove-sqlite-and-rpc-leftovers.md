# Plan 018: No SQLite-era dead code remains, and REST body limits are no longer named after the removed RPC layer

> **Executor instructions**: Follow the steps in order and run every
> verification. Part B is a pure rename: behaviour must not change. If a STOP
> condition occurs, stop and report.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/db/scripts/migration-failure.ts packages/auth/schema.config.ts packages/api/src/constants.ts apps/server/src/worker-request-handler.ts apps/web/vite.config.ts`

## Status

- **Priority**: P3 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: tech-debt
- **Planned at**: commit `132fd0b`, 2026-12-20

## Why this matters

The database moved from D1 (SQLite) to Postgres and the API from oRPC to REST;
both migrations are finished (`TRD.md`, 2026-12-18). A few pieces still speak
the old language: a helper that parses SQLite error codes and is used by
nothing, a schema-generation config that imports the SQLite driver, and the
names of the REST body-size limits, which still say "RPC". Each one makes a
reader think a second database or transport still exists.

## Current state

**A. Dead SQLite code**

- `packages/db/scripts/migration-failure.ts` exports `migrationFailureCode`,
  which matches `SQLITE_…` codes. Its only importer is its own test
  `packages/db/scripts/migration-failure.test.ts`
  (`grep -rn "migration-failure\|migrationFailureCode" packages apps scripts --include=*.ts --include=*.json | grep -v node_modules`
  → only those two files).
- `packages/auth/schema.config.ts:1`: `import { drizzle } from "drizzle-orm/sqlite-proxy";`
  while the adapter below it is `drizzleAdapter(database, { provider: "pg" })`.
  The proxy never runs a query (its callback rejects). It is the input of
  `pnpm --filter @my-tuums/db db:generate:auth`, which writes
  `packages/db/src/schema/auth.ts`.
- `packages/db/scripts/patch-auth-schema.ts:2` has a comment mentioning SQLite.

**B. RPC-era names** (occurrences at the planned commit; find them all with
`grep -rn "RPC_MAX_BODY_BYTES\|RPC_SMALL_BODY_BYTES\|largeRpcInFlight\|WORKER_LARGE_RPC_CAPACITY\|RPC_TARGET\|rpcTarget" --include=*.ts --include=*.tsx --include=*.md --include=*.example --include=*.json --include=*.yml . | grep -v node_modules | grep -v advisor-plans`):

| Old name                    | New name                     | Defined in                                                            |
| --------------------------- | ---------------------------- | --------------------------------------------------------------------- |
| `RPC_MAX_BODY_BYTES`        | `LARGE_BODY_MAX_BYTES`       | `packages/api/src/constants.ts`                                       |
| `RPC_SMALL_BODY_BYTES`      | `SMALL_BODY_MAX_BYTES`       | `packages/api/src/constants.ts`                                       |
| `WORKER_LARGE_RPC_CAPACITY` | `WORKER_LARGE_BODY_CAPACITY` | `apps/server/src/worker-request-handler.ts`                           |
| `largeRpcInFlight`          | `largeBodiesInFlight`        | `apps/server/src/worker-request-handler.ts`                           |
| `RPC_TARGET` / `rpcTarget`  | `API_TARGET` / `apiTarget`   | `apps/web/vite.config.ts`, `.env.example`, `e2e/playwright.config.ts` |

Users of these names: `apps/server/src/worker-request-handler.ts` and its
test, `apps/server/src/native-http.test.ts`, `apps/server/worker/media.ts`,
`packages/api/src/r2-storage.ts`, `packages/api/src/image.test.ts`,
`packages/api/src/rest/rest-users.int.test.ts`, `e2e/tests/api/headers.spec.ts`,
`docs/architecture.md`, `README.md`/`docs/operations.md` if they mention the
dev proxy variable.

`TRD.md` mentions `RPC_MAX_BODY_BYTES` and `largeRpcInFlight` inside dated
Decisions log entries (2026-12-12). Those entries are history: do NOT edit
them. Instead add one new entry recording the rename.

`@my-tuums/api/constants` is a browser-safe subpath imported by the web app;
check `apps/web/src` for the constants too.

## Scope

**In scope**: the files above; a new `TRD.md` Decisions log entry.

**Out of scope**: `packages/db/src/schema-parity.test.ts` (kept on purpose: it
is the inventory that stops a table or column from appearing or disappearing
by accident, even though it is phrased in D1 terms);
`packages/api/src/directory-storage.ts` and `packages/api/src/tools.test.ts`
(another plan); any `*.test.ts` under `packages/api/src` other than the two
listed for the rename; comment-only "as D1 did" wording elsewhere; the values
of the limits; existing `TRD.md` log entries.

## Steps

1. **A1.** Run the grep in "Current state". **Verify**: only the two
   `migration-failure` files match. Delete both.
   **Verify**: `pnpm --filter @my-tuums/db test:unit` passes.
2. **A2.** In `packages/auth/schema.config.ts`, import `drizzle` from
   `drizzle-orm/pg-proxy` instead. Regenerate:
   `pnpm --filter @my-tuums/db db:generate:auth`, then `pnpm format`.
   **Verify**: `git diff --stat packages/db/src/schema/auth.ts` is empty (the
   generated schema must be byte-identical), and
   `pnpm --filter @my-tuums/db db:check` exit 0. If the schema changes, revert
   this step and report it (STOP for A2 only). Fix the SQLite wording in the
   `patch-auth-schema.ts` comment if the code it describes no longer handles
   SQLite; if the script still contains live SQLite handling, report it.
3. **B.** Rename each identifier everywhere the grep finds it, including test
   names and comments, except inside existing `TRD.md` Decisions log entries.
   Add one `TRD.md` Decisions log entry (today's date): the body-limit
   constants and the dev-proxy variable were renamed from `RPC_*` because the
   RPC layer was removed on 2026-12-18; values and behaviour unchanged;
   earlier entries keep the old names.
   **Verify**: the grep prints only `TRD.md` lines inside 2026-12-12 entries;
   `pnpm build`, `pnpm lint`, `pnpm typecheck` exit 0.
4. Tests: `pnpm test:unit`; with the shared test database,
   `pnpm --filter @my-tuums/api exec vitest run --project integration src/rest/rest-users.int.test.ts`
   and the server Postgres project as your operator specified.
5. `pnpm format`, `pnpm docs:check`, then the repo gate your operator specified.

## Done criteria

- [ ] `ls packages/db/scripts/migration-failure.ts` → no such file
- [ ] `grep -rn "sqlite" packages/auth/schema.config.ts` → no output
- [ ] `git diff <base>..HEAD --stat -- packages/db/src/schema/auth.ts packages/db/drizzle-pg` → empty
- [ ] the rename grep matches only historical `TRD.md` entries
- [ ] `pnpm openapi:check` exit 0 (no contract change)
- [ ] the PR body has a `TRD.md changes (needs approval)` section

## STOP conditions

- `migrationFailureCode` has another importer.
- Switching the proxy import changes the generated auth schema.
- A renamed name is part of a public interface outside this repository (a
  documented environment variable used by deploy configuration: check
  `apps/*/wrangler*.jsonc` and `.github/workflows/*.yml` for `RPC_TARGET`; if
  found there, leave `RPC_TARGET` alone and report).

## Maintenance notes

- Reviewer: this must be a no-behaviour-change PR; the diff of
  `worker-request-handler.ts` should contain renames only.
