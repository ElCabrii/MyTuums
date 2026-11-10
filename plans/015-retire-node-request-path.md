# Plan 015: Retire the undeployed Node request path after porting its live contracts

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/server/src apps/server/vitest.config.ts apps/server/package.json apps/web/build-inject-plugin.ts apps/web/pwa-plugin.ts apps/web/src/lib/promote-print-stylesheet.ts e2e/tests/specs/csp.spec.ts packages/api/src/constants.ts docs/security.md TESTING_STRATEGY.md packages/api/CONTEXT.md`
> Plans 013 and 014 edit other sentences of `docs/security.md`, `TESTING_STRATEGY.md`,
> `packages/api/CONTEXT.md` and comments in `packages/api/src/constants.ts`; those are expected.
> Any change under `apps/server/src` since `0c17edd` is a STOP condition until you have compared it
> with "Current state".

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW
- **Depends on**: none; the owner selected this for planning on 2026-11-10 (finding F16). Before
  deleting anything, Step 1 re-confirms that nothing loads these modules.
- **Category**: tech-debt
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

Production serves HTTP through the Worker handler (`createWorkerRequestHandler`). The Node
request handler from the Railway era is still in `apps/server/src` with its helpers and tests, but
nothing deployed, nothing in development and nothing in E2E loads it: 2,227 source lines, and 124
of the 171 test call sites under `apps/server/src`. Those tests pin behaviour production does not
have — an edge-secret gate, a 25-request in-flight cap where the Worker uses one, Railway client
identity — while `pnpm test:unit` reports them green as "the server's request handling". Live
comments still send CSP changes to the dead `response-decorators.ts`, and one past change had to be
made twice. The Railway retention window ended on 2026-09-26, the production record authorised
"removal of legacy Node server, Docker and PostgreSQL runtime files", and the Node entry point is
already gone, so this code is not a rollback path. This plan first ports every still-valid contract
that only the dead suites pin onto the Worker handler, then deletes the modules and their tests and
corrects the comments and documents that point at them.

## Current state

- Dead modules (paths below are written without code formatting where this plan deletes them, so
  the docs checker keeps passing after Step 4; each is imported only by the others in this list and
  by its own test; verified with
  `git grep`): `apps/server/src/request-handler.ts:453` (901 lines; `createRequestHandler` is there),
  `response-decorators.ts` (600), `static-files.ts` (434), `error-observation.ts` (129),
  `observability.ts` (104), `compression.ts` (34), `branding-host.ts` (25).
- Their tests: `request-handler.test.ts` (76 tests), `response-decorators.test.ts` (18),
  `static-files.test.ts` (16), `error-observation.test.ts` (5), `observability.test.ts` (7),
  `compression.test.ts` (2).
- Live handler and its suite: `apps/server/src/worker-request-handler.ts:190`
  (`createWorkerRequestHandler`), composed by `apps/server/worker/application.ts:14` and
  `apps/server/worker/tests/http-entry.ts:1`; `apps/server/src/worker-response-headers.ts` builds
  the security headers and CSP (no unit test of its own). `apps/server/src/worker-request-handler.test.ts`
  (14 tests) uses a `fixture(overrides)` factory over `WorkerRequestDependencies` and a
  `request(path, init)` helper (lines 14–79); the native suites (`apps/server/src/native-*.test.ts`)
  run the built Worker in workerd; `e2e/tests/api/{page-gate,headers,health,cors,rpc-contract}.spec.ts`
  test the assembled server over HTTP.
- Candidate contracts pinned only by the dead suite (titles from `request-handler.test.ts`; confirm
  each in Step 2): `/health` is an exact match (line 288); the `__Secure-` session cookie prefix is
  recognised (345); encoded `/post` and `/games` spellings stay gated (407, 438); the bare `/post`
  path is gated (450); a static asset is not gated while signed out (461); a non-GET/HEAD request to
  a page path is not gated (474); `/media` strips the query string and decodes percent-escapes
  before the key check (1198, 1213); a write verb on `/media` is refused (1339); every request gets
  an `x-request-id` (1383); an unhandled exception becomes a 500 (1366).
- Not production behaviour — do not port: the edge-secret gate (`describe` at line 170), the
  in-flight cap of 25 (1004–1056), Railway/direct-ingress identity (1482, 1494), presigned media
  redirects (1131–1151, the Worker streams bytes), socket destruction (1418), the Node branding-host
  dispatch (491–576; production branding is its own Worker).
- Live references to the dead files: `apps/web/build-inject-plugin.ts:53`, `:87`;
  `apps/web/pwa-plugin.ts:96`; `apps/web/src/lib/promote-print-stylesheet.ts:8`;
  `e2e/tests/specs/csp.spec.ts:7`, `:26`; `packages/api/src/constants.ts:850` — all name
  the dead response-decorators module (apps/server/src/response-decorators.ts) as the CSP source; the live CSP is
  `apps/server/src/worker-response-headers.ts`. Also the dead request-handler module is named
  at `packages/api/CONTEXT.md:305`.
- Documents: `docs/security.md:32-33` ("The old Railway edge-secret gate belongs only to retained
  Node transport helpers and their tests") and `:235-236` ("Legacy Node transport tests retain
  Railway/edge-secret/socket-address contracts"); `TESTING_STRATEGY.md:89-91` ("they drive the real
  request handler against socket stubs").
- Production record: `docs/cloudflare-production-migration.md:6` (retain source data until
  2026-09-26) and `:22-23` (removal of legacy Node server files authorised).

## Commands you will need

| Purpose            | Command                                                                             | Expected on success                   |
| ------------------ | ----------------------------------------------------------------------------------- | ------------------------------------- |
| Install, build     | `pnpm install` then `pnpm build`                                                    | exit 0                                |
| Live handler tests | `pnpm --filter @my-tuums/server exec vitest run src/worker-request-handler.test.ts` | all pass                              |
| Server unit tests  | `pnpm --filter @my-tuums/server test:unit`                                          | all pass                              |
| Server types       | `pnpm --filter @my-tuums/server typecheck`                                          | exit 0                                |
| API contract specs | `pnpm --filter @my-tuums/e2e e2e -- --project=api`                                  | all pass (if the E2E stack runs here) |
| Lint / docs        | `pnpm lint` then `pnpm docs:check`                                                  | exit 0 / no new problem               |
| Format / gate      | `pnpm format` then `pnpm verify`                                                    | exit 0                                |

## Scope

**In scope** (the only files you should modify, create or delete):

- Delete: the seven dead modules and six dead test files listed above.
- Modify: `apps/server/src/worker-request-handler.test.ts` (ported contracts);
  apps/server/src/worker-response-headers.test.ts (create, for ported header/CSP contracts).
- Comment-only edits: `apps/web/build-inject-plugin.ts`, `apps/web/pwa-plugin.ts`,
  `apps/web/src/lib/promote-print-stylesheet.ts`, `e2e/tests/specs/csp.spec.ts`,
  `packages/api/src/constants.ts`.
- Documents: `docs/security.md` (`:32-33`, `:235-236`), `TESTING_STRATEGY.md` (`:89-91`),
  `packages/api/CONTEXT.md` (`:305`).

**Out of scope** (do NOT touch, even though they look related):

- `packages/api/src/link-card-node.ts` and the link fetcher — that "Node transport" is live.
- `apps/server/src/{development-platform,development-server,e2e-server,games-sync,development-maintenance,access,public-heads,worker-document}.ts` — live dev, E2E and Worker modules.
- Any change to the Worker handler's behaviour. If a ported contract fails against it, that is a
  STOP condition (it may be a real production gap), not something to fix here.
- The legacy S3 adapters in `packages/api` — `plans/016-retire-legacy-s3-media-adapters.md`.

## Git workflow

- Branch: `advisor/015-retire-node-request-path`
- Commit per step, conventional style, e.g. `test(server): pin page-gate contracts on the Worker handler`,
  then `refactor(server): remove the undeployed Node request path`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Re-confirm that nothing loads the dead modules

**Verify**: for each of `request-handler`, `response-decorators`, `static-files`,
`error-observation`, `observability`, `compression`, `branding-host`, run
`git grep -n "from \"\./<name>.js\"\|/src/<name>.js\"" -- apps packages e2e scripts`
(substitute the name; exclude matches inside the seven files and their tests) → no other importer.
`git grep -n "createRequestHandler" -- apps packages e2e scripts` → only the dead files.

### Step 2: Map every dead test to a live equivalent, a port, or "not production"

Write a three-column checklist (in your report, not in the repository) of every `it(...)` title in
the six dead test files: the live test that already pins it (in `worker-request-handler.test.ts`,
`native-*.test.ts` or `e2e/tests/api/*.spec.ts`), or "port", or "not production" (the categories
in Current state). Read the live assertion before marking a title as covered.

**Verify**: every title has exactly one classification; the "port" list includes at least the
candidates from Current state that you could not match to a live assertion.

### Step 3: Port the uncovered contracts

Add each "port" contract to `worker-request-handler.test.ts` as a new `it(...)` using the existing
`fixture()` and `request()` helpers (for example an exact `/health` match: `request("/health?x=1")`
must not reach `pingDb`'s route; the `__Secure-better-auth.session_token` cookie must be treated as
a session cookie). Header and CSP contracts from `response-decorators.test.ts` that apply to the
live headers go into a new apps/server/src/worker-response-headers.test.ts against
`workerResponseHeaders(...)`.

**Verify**: `pnpm --filter @my-tuums/server exec vitest run src/worker-request-handler.test.ts` →
all pass, including the ported tests; the new headers test file → all pass.

### Step 4: Delete the dead modules and tests

Delete the seven modules and six test files.

**Verify**: `pnpm --filter @my-tuums/server typecheck` → exit 0;
`pnpm --filter @my-tuums/server test:unit` → all pass; `pnpm build` → exit 0.

### Step 5: Repoint comments and documents

- Replace the path apps/server/src/response-decorators.ts with `apps/server/src/worker-response-headers.ts`
  in the comments listed in Current state; in `e2e/tests/specs/csp.spec.ts` name the new headers
  test file instead of `response-decorators.test.ts`.
- `docs/security.md:32-33` and `:235-236`: remove the sentences about retained Node transport
  helpers and their tests (the Railway database retention sentence stays).
- `TESTING_STRATEGY.md:89-91`: "they drive the Worker request handler with Web `Request` objects,
  which is where the routing order, the body caps, the page gate and the security headers are
  pinned".
- `packages/api/CONTEXT.md:305`: replace the path apps/server/src/request-handler.ts with
  `apps/server/worker/media.ts` (the live media resolver).

**Verify**: `git grep -n "response-decorators\|request-handler.ts\b" -- apps packages e2e docs TESTING_STRATEGY.md CONTEXT.md | grep -v worker-request-handler`
→ prints nothing; `pnpm docs:check` → no new problem.

### Step 6: Full gate

**Verify**: `pnpm lint`, `pnpm format`, then `pnpm verify` → exit 0.

## Test plan

- Ported contracts (Step 3) on the live handler and headers, chosen by the Step 2 mapping.
- Deleted: 124 test call sites that exercised undeployed code.
- Regression net: the live handler suite, the native Worker suites and `e2e/tests/api`.

## Done criteria

- [ ] None of the seven module files exists (`ls apps/server/src/request-handler.ts` fails, and so on)
- [ ] The Step 5 `git grep` prints nothing
- [ ] `pnpm --filter @my-tuums/server test:unit` exits 0 and includes the ported tests
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- Step 1 finds any importer outside the dead set (including a script, a Wrangler config or a
  Dockerfile).
- A ported contract fails against the Worker handler: that is a production gap to report, with the
  title and the observed behaviour — do not change the handler in this plan.
- The owner indicates the Node path must be kept (for example for an operator procedure on the
  retained Railway data).

## Maintenance notes

- After this lands, `plans/README.md` finding F24 (run the pure server tests in the fast gate) gets
  simpler: the remaining Node-only server tests are the live handler's.
- Reviewers: read the Step 2 mapping in the executor's report and spot-check three "covered"
  claims against the live assertions; deleting a test whose contract has no live equivalent is the
  one real risk of this plan.
