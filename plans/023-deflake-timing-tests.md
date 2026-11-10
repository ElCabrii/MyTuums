# Plan 023: Remove the timing races from the message-hold spec and the link-card deadline tests

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- e2e/tests/specs/message-hold.spec.ts packages/api/src/link-card-http.test.ts apps/web/src/components/message-hold-actions.tsx`
> Any change in these files is a STOP condition until compared with "Current state".

## Status

- **Priority**: P3 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: tests
- **Finding**: F28 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

`apps/web/src/components/message-hold-actions.tsx:73-76` opens the message actions after a 500 ms
hold. The positive cases in `e2e/tests/specs/message-hold.spec.ts:51-55` and `:74-80` send
touchStart, sleep 600 ms with `page.waitForTimeout(600)`, then touchEnd and expect the dialog: 100 ms
of slack between a test-process sleep and a page timer. A slow main thread cancels the hold and the
spec fails; CI's single Playwright retry (`e2e/playwright.config.ts:25-31`) hides it, against
`TESTING_STRATEGY.md`'s rule not to fix flakes with retries. `packages/api/src/link-card-http.test.ts:463-486`
races a 20 ms deadline against a 50 ms timer, and `:515-541` waits a fixed 100 ms for a cancellation
at about 80 ms — the same shape in the fast gate.

## Steps

1. **Spec**: in each positive case, keep the touch held until the dialog is visible —
   `await expect(actions).toBeVisible()` (or the dialog locator) _before_ sending touchEnd — and
   remove the fixed `waitForTimeout(600)` there. Keep fixed waits only in negative cases (waiting
   longer than 500 ms there cannot cause a false failure). Do not change the component.
2. **Deadline tests**: give the two link-card tests a wide ratio (for example a 20 ms deadline
   against a 1 000 ms timer, and await the cancellation signal instead of a fixed sleep) or fake
   timers, keeping what each asserts.
3. **Verify** the unit change: `pnpm --filter @my-tuums/api exec vitest run --project unit src/link-card-http.test.ts`
   → passes 5 times in a row (`for i in 1 2 3 4 5; do ... || break; done`).
4. **Verify** the spec if the E2E stack runs in this container: `pnpm build`, then
   `PLAYWRIGHT_BROWSERS_PATH=/opt/pw-browsers pnpm --filter @my-tuums/e2e e2e -- --grep "hold" --trace off`
   → passes. If the browser or stack cannot start here, record the exact error in NOTES and rely on
   CI; the spec change is mechanical.

## Scope

**In scope**: `e2e/tests/specs/message-hold.spec.ts`, `packages/api/src/link-card-http.test.ts`.

**Out of scope**: the Playwright retry setting, the component's 500 ms timer.

## Done criteria

- [ ] No `waitForTimeout` remains in a positive hold case
- [ ] The link-card unit file passes five consecutive runs; lint, typecheck, format pass
- [ ] No files outside scope changed

## STOP conditions

- Holding until visible changes what a positive case proves (for example the dialog only appears
  after touchEnd by design): report instead of reshaping the test.
