# Plan 009: Patch the link fetcher's HTTP stack for the October 2026 undici advisories

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/link-fetcher/Dockerfile apps/link-fetcher/tsup.config.ts apps/link-fetcher/package.json packages/api/package.json apps/server/package.json packages/api/src/link-card-node.ts`
> If any of these changed since this plan was written, compare the "Current state" excerpts
> against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW–MED
- **Depends on**: none (plan 005 narrows who can reach the fetcher; either order works)
- **Category**: security (dependencies)
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

The private link-fetcher Container is the one component that talks to attacker-chosen servers by
design: it fetches the pages and images behind link previews. It runs undici in two layers — the
connection `Agent` comes from the npm `undici` package (locked at 7.29.0, bundled into the image by
tsup), and the `fetch()` that drives it is Node's built-in fetch, i.e. the undici copy bundled with
the image's Node release (24.20.0). Advisories published between 2026-09-28 and 2026-10-27 affect
both. The most direct one, GHSA-xjj6-f33q-929c (high), lets a single malicious response with more
than five content codings crash the Node process running `fetch()`, even when the caller catches
the rejection; others cover unbounded decompression and unhandled errors in decompression paths.
Any signed-in member can point the fetcher at such a server by posting a link, and today any
anonymous caller can too (plan 005). The fix is to run patched undici in both layers: npm undici
≥ 7.30.1, and a Node 24 base image whose bundled undici is ≥ 7.30.1.

Not affected, and therefore not the reason for this plan: GHSA-2m5v-pch6-74hx (TLS bypass) needs a
function-valued `tls` option; the fetcher passes its options through `connect`, which the advisory
states is unaffected.

## Current state

- `apps/link-fetcher/Dockerfile:1` — `FROM node:24.20.0-bookworm-slim@sha256:ba849c60be29959425b8734d57b8b4b7d56f98edd9504c9af091d5281095a71e`
  (then `WORKDIR /app`, copies the bundled server.cjs, `USER node`, `CMD ["node", "server.cjs"]`).
- `apps/link-fetcher/tsup.config.ts` — bundles `apps/link-fetcher/src/server.ts` for `node24` with
  `noExternal: ["@my-tuums/api", "undici", "zod"]`, so the npm undici that `packages/api` resolves
  is inside the bundled server.cjs.
- `packages/api/src/link-card-node.ts:6` imports `Agent` from `undici`; `:74` builds
  `new Agent({ connect: { lookup: createConnectValidatedLookup() } })`; `:120` calls the **global**
  `fetch(url, guardedInit)` with that agent as `dispatcher`. The comments at `:104-118` record why
  the global fetch is used deliberately (undici's own `Response` type is not assignable to the
  global one). Keep that design.
- Declared ranges: `packages/api/package.json:105` and `apps/server/package.json:30` both read
  `"undici": "^7.29.0"`. The lockfile resolves `undici@7.29.0` for them (and `undici@8.10.0` for a
  development tool; see Out of scope).
- CI's `Docker image builds` job (`.github/workflows/ci.yml`) runs
  `pnpm --filter @my-tuums/link-fetcher exec tsup`, `docker build --tag mytuums-link-fetcher-ci apps/link-fetcher`
  and `docker run --rm --network none --entrypoint node mytuums-link-fetcher-ci --check /app/server.cjs`.
- Repository rule for action and image pins: pin the exact version and digest
  (`.github/CONTEXT.md`, "Every action is pinned to a full commit SHA"; the Dockerfile follows the
  same practice with a digest).

## Commands you will need

| Purpose                 | Command                                                                                                                 | Expected on success         |
| ----------------------- | ----------------------------------------------------------------------------------------------------------------------- | --------------------------- |
| Install                 | `pnpm install`                                                                                                          | exit 0                      |
| Locked undici versions  | `grep -n "^  undici@" pnpm-lock.yaml`                                                                                   | lists the resolved versions |
| Link-fetcher unit tests | `pnpm --filter @my-tuums/link-fetcher test:unit`                                                                        | all pass                    |
| API link tests          | `pnpm db:test:setup` then `pnpm --filter @my-tuums/api exec vitest run --project integration src/link-card.int.test.ts` | all pass                    |
| API unit tests          | `pnpm --filter @my-tuums/api exec vitest run --project unit src/link-card-http.test.ts`                                 | all pass                    |
| Bundle                  | `pnpm --filter @my-tuums/link-fetcher exec tsup`                                                                        | exit 0                      |
| Image                   | `docker build --tag mytuums-link-fetcher-ci apps/link-fetcher`                                                          | exit 0                      |
| Bundled Node's undici   | `docker run --rm --network none --entrypoint node mytuums-link-fetcher-ci -p process.versions.undici`                   | prints a version ≥ 7.30.1   |
| Lint / types / gate     | `pnpm lint`, `pnpm typecheck`, `pnpm format`, `pnpm verify`                                                             | exit 0                      |

Docker must be running for the image steps (as `README.md` requires for builds).

## Scope

**In scope** (the only files you should modify):

- `packages/api/package.json` (the `undici` range)
- `apps/server/package.json` (the `undici` range)
- the lockfile, only through `pnpm install` (never edit pnpm-lock.yaml by hand)
- `apps/link-fetcher/Dockerfile` (the `FROM` line)

**Out of scope** (do NOT touch, even though they look related):

- `packages/api/src/link-card-node.ts` — no code change; keep the global fetch.
- The `undici@8.x` copy pulled in by development tooling (Wrangler/Miniflare); it is not deployed.
  Note its version in your report only.
- Better Auth, zod and sharp advisories — recorded as not reachable in `plans/README.md`.

## Git workflow

- Branch: `advisor/009-patch-link-fetcher-undici`
- One commit, conventional style, e.g. `fix(deps): patch undici for the link fetcher`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Raise the npm undici range

In `packages/api/package.json` and `apps/server/package.json`, change `"undici": "^7.29.0"` to
`"undici": "^7.30.1"` (keep the entry in whichever section it is in today). Run `pnpm install`.

**Verify**: `grep -n "^  undici@" pnpm-lock.yaml` → the 7.x entry is `7.30.1` or later and no
`undici@7.29.0` entry remains; `pnpm --filter @my-tuums/link-fetcher test:unit` → all pass;
`pnpm --filter @my-tuums/api exec vitest run --project unit src/link-card-http.test.ts` → all pass.

### Step 2: Move the Container to a Node 24 image with patched bundled undici

Find the newest `node:24.*-bookworm-slim` tag (`docker pull node:24-bookworm-slim` then
`docker run --rm node:24-bookworm-slim node -p "process.version + ' ' + process.versions.undici"`).
If its `process.versions.undici` is 7.30.1 or later, resolve the exact tag's digest
(`docker inspect --format '{{index .RepoDigests 0}}' node:24-bookworm-slim`) and replace the
`FROM` line with `FROM node:<exact 24.x.y>-bookworm-slim@sha256:<digest>`.

**Verify**: `pnpm --filter @my-tuums/link-fetcher exec tsup` → exit 0;
`docker build --tag mytuums-link-fetcher-ci apps/link-fetcher` → exit 0;
`docker run --rm --network none --entrypoint node mytuums-link-fetcher-ci --check /app/server.cjs`
→ exit 0; the bundled-undici command from the table → prints 7.30.1 or later.

### Step 3: Run the link boundary suites and the full gate

**Verify**: `pnpm db:test:setup`, then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/link-card.int.test.ts` → all
pass (this includes the real-transport loopback and rebinding pins); then `pnpm format` and
`pnpm verify` → exit 0.

## Test plan

- No new tests: the change is a dependency and base-image bump. The existing boundary suites —
  `apps/link-fetcher/src/handler.test.ts` (redirects, cookie isolation, private-address refusal,
  byte caps) and `packages/api/src/link-card.int.test.ts` (real transport against a loopback
  server) — are the regression net, plus the image check in Step 2.

## Done criteria

- [ ] `grep -n "^  undici@7" pnpm-lock.yaml` shows only versions ≥ 7.30.1
- [ ] `grep -n "^FROM node:24" apps/link-fetcher/Dockerfile` shows a tag newer than 24.20.0 with a
      `@sha256:` digest
- [ ] The bundled-undici `docker run` command prints ≥ 7.30.1
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- No published Node 24 image bundles undici ≥ 7.30.1 yet. Do the Step 1 bump alone, commit it, and
  report: the remaining options (wait for the Node security release, or switch the transport to
  npm undici's own `fetch` with a type adapter) are an owner decision because they change a
  documented design choice in `link-card-node.ts`.
- `pnpm install` changes the resolved version of anything other than undici in a way that fails a
  test; report the package and version.
- The image builds but `node --check /app/server.cjs` fails.

## Maintenance notes

- The Dockerfile digest pins the bundled Node — and therefore the global `fetch` — so future undici
  advisories need a base-image bump as well as a lockfile bump. Consider adding the Dockerfile to
  whatever dependency-update automation the repository adopts.
- Reviewers: confirm the global-fetch design is untouched and that the bumped image still runs as
  the non-root `node` user.
