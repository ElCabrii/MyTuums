# Plan 025: A routine deploy cannot lift a write freeze

> **Executor instructions**: Investigate first (step 1), then implement the
> smallest option that holds. This is deploy tooling: change nothing in any
> hosted environment, run no deploy, and use dry-run modes only.
>
> **Needs the owner's approval before merge** (deploy safety).

## Status

- **Priority**: P1 · **Effort**: S–M · **Risk**: MED (deploy path) · **Depends on**: none · **Category**: bug
- **Planned at**: the release branch with plans 006–021 merged, 2026-12-20 (second audit pass)

## Why this matters

Before copying or restoring a database, an operator sets `MAINTENANCE_MODE` to
`writes-blocked` on the app and jobs Workers: API writes answer 503 and the
jobs Cron writes nothing. The variable is passed on every deploy, and the
deploy command's own default is `off`:

- `packages/db/scripts/deploy.ts:496`: `maintenance: { type: "string", default: "off" }` (same in `deploy-preview.ts`).
- `packages/db/scripts/worker-deploy.ts`: every Worker deploy gets `--var MAINTENANCE_MODE:${maintenance}`.
- CI deploys never pass the flag: `.github/workflows/ci.yml` (production, on a push to `main`) and `ci-fast.yml` (preview, on a push to `release/**`) both run `pnpm --filter @my-tuums/db deploy:preview --target=…`.

So any merge that lands during a freeze redeploys both Workers with writes
open, while the copy or restore is still running. `docs/operations.md`
("Write maintenance mode") claims the opposite: "a deploy during the copy
cannot reopen writes".

## Current state to read

- `packages/db/scripts/deploy.ts`, `deploy-preview.ts`, `worker-deploy.ts`,
  `preview-deploy-checks.ts`, `deploy-health.ts`, `target.ts` and their tests
  (`*.test.ts` beside them, `packages/db/src/deploy*.test.ts`).
- How the running app exposes the mode: search `MAINTENANCE_MODE` in
  `apps/server` and `packages/api/src/maintenance*.ts`, and what `/health` and
  `/live` return (`apps/server/src/worker-request-handler.ts`).
- `docs/operations.md` sections "Cloudflare deployment" and "Write maintenance mode".
- `.github/CONTEXT.md` (deploy gates).

## Steps

1. **Find how the deploy can learn the live mode** without new credentials.
   Options to evaluate, in order of preference:
   a. the live site already reports it (for example in the `/health` body or a
   response header), and the deploy already calls `/health` (see
   `deploy-health.ts`);
   b. `wrangler` can read the deployed Worker's variables with the token the
   deploy already has;
   c. neither: the app would need to expose the mode on `/health` (a small,
   public, non-sensitive field) first.
2. **Implement**: when `--maintenance` is NOT given explicitly, the deploy
   reads the live mode of the target environment; if it is `writes-blocked`,
   the deploy stops before changing anything, with a message telling the
   operator to pass `--maintenance=writes-blocked` (deploy and keep the freeze)
   or `--maintenance=off` (lift it on purpose). An explicit flag is always
   obeyed. A first deploy to an environment with no live Worker, or an
   unreachable site, must be handled deliberately: decide from how
   `deploy-health.ts` treats an unreachable site today and state the choice
   (failing closed is right when the site is reachable but the mode cannot be
   determined; a brand-new environment has nothing to protect).
3. **Tests**: unit tests beside the existing deploy tests for: explicit flag
   obeyed; no flag + live `off` → proceeds with `off`; no flag + live
   `writes-blocked` → refuses before any migration or Worker deploy; live mode
   unknown → the behaviour chosen in step 2.
4. **Docs**: correct `docs/operations.md` ("Write maintenance mode") to say
   exactly what now holds, including that CI deploys stop during a freeze and
   how to deploy on purpose during one; update `.github/CONTEXT.md` if it
   describes the deploy gate. Add one `TRD.md` Decisions log entry.
5. Dry-run the deploy command for preview with whatever dry-run flag the
   script has, to show the new check runs before migrations. Do not deploy.

## Scope

**In scope**: `packages/db/scripts/deploy*.ts`, `worker-deploy.ts`, their
tests, the docs above, `TRD.md`; for option (c) only, the one field on
`/health` and its test.

**Out of scope**: the CI workflow files unless the chosen option cannot work
without a flag there; what `writes-blocked` blocks; any hosted resource.

## Done criteria

- [ ] the four unit cases pass
- [ ] `grep -n "cannot reopen writes" docs/operations.md` → the sentence is now true or gone
- [ ] no deploy was run; the PR says so
- [ ] the PR body has "Needs the owner's approval" and `TRD.md changes (needs approval)`

## STOP conditions

- Learning the live mode needs a credential or permission the deploy does not have.
- The check would have to run after migrations have started.
