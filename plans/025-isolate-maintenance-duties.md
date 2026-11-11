# Plan 025: Isolate minute-maintenance duties and stop endless restarts of stale recovery runs

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- apps/jobs/src/index.ts apps/jobs/tests packages/api/src/jobs.ts apps/jobs/CONTEXT.md`
> Any change in these files is a STOP condition until compared with "Current state".

## Status

- **Priority**: P2 · **Effort**: M · **Risk**: MED · **Depends on**: none · **Category**: bug
- **Finding**: F19 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

`MaintenanceWorkflow`'s minute branch runs nine `step.do` duties in sequence
(`apps/jobs/src/index.ts:226-308`); each catch rethrows a content-free error and nothing wraps the
sequence, so the first duty that exhausts its retries ends the run and the later duties — video
deadline expiry, upload expiry, Stream cleanup, browser push — do not run for the whole incident
(an R2 or D1 outage with one expired upload is enough). `apps/jobs/CONTEXT.md:36-37` promises
"Minute recovery expires overdue work even if its Workflow is absent or terminated". Meanwhile Cron
inserts a new `recover-<scheduledTime>` intent every minute (`apps/jobs/src/index.ts:319-320`) and
`monitorDispatchedJobs` (`packages/api/src/jobs.ts:109-145`) restarts every errored intent with a
backoff capped at an hour and no ceiling: under a persistent failure 1,440 intents a day keep
restarting and crowd its 50-per-tick budget.

## Current state

Read `apps/jobs/src/index.ts` (the `MaintenanceWorkflow` class and the scheduled handler),
`packages/api/src/jobs.ts` (`monitorDispatchedJobs`, `jobIntentInsert`), `apps/jobs/CONTEXT.md`
("Invariants"), and the tests `apps/jobs/tests/workflows.test.ts` (real Workflows in workerd;
`pnpm --filter @my-tuums/jobs test:unit` builds first) and the jobs integration tests in
`packages/api` (`git ls-files 'packages/api/src/job*.int.test.ts'`).

## Steps

1. **Duty isolation**: run each minute duty so that a failure is recorded and the remaining duties
   still run, then fail the instance at the end if any duty failed (so monitoring still sees an
   errored run). Log one content-free event per failed duty (`{ event: "maintenance_duty_failed",
duty: "<step name>" }` — step names only, never error contents). Keep each duty's own `step.do`
   options (timeouts, retries) unchanged. Add a Workflow test where one early duty throws and assert
   the later duties still ran. **Verify**: `pnpm --filter @my-tuums/jobs test:unit` → all pass.
2. **Restart ceiling for minute recovery**: in `monitorDispatchedJobs`, retire (delete) an errored
   `maintenance` intent whose id starts with `recover-` once its attempts reach 3, instead of
   restarting it — each minute files a fresh one, so nothing is lost — and log
   `{ event: "job_retired", jobId, kind }`. Leave video, game-sync, inventory and prune intents
   restarting as today. Add an integration test with a fake workflow that reports `errored`.
   **Verify**: `pnpm db:test:setup`, then the jobs integration test file(s) → all pass.
3. **Docs**: update `apps/jobs/CONTEXT.md` (duties run independently; stale `recover-*` intents are
   retired after three failed restarts). **Verify**: `pnpm docs:check` → no new problem.

## Scope

**In scope**: `apps/jobs/src/index.ts`, `packages/api/src/jobs.ts`, their tests,
`apps/jobs/CONTEXT.md`.

**Out of scope**: the video, game-sync, prune and inventory branches; Cron cadence; step retry
policies.

## Done criteria

- [ ] Jobs unit and the jobs integration tests pass with the new tests
- [ ] Lint, typecheck, format, docs pass; no files outside scope changed

## STOP conditions

- Workflows' `step.do` cannot be caught and continued inside `run` in the local runtime (the test
  shows the instance ending at the first failure regardless).
- An existing test asserts that errored `recover-*` intents restart indefinitely.
