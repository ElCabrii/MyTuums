# Plan 004: Refuse a repeated permanent ban instead of superseding the open appeal

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- packages/api/src/moderation-user.ts packages/api/src/moderation-actions.ts packages/api/src/moderation.ts packages/api/src/moderation.int.test.ts`
> If any of these changed since this plan was written, compare the "Current state" excerpts
> against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: security (moderation integrity)
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

`moderation.banUser` on an account that is **already permanently banned** changes no account
state, yet it writes a second `user_banned` audit row, sends the ban email again, and stamps the
user's open appeal `superseded` — so the appeal link the user received stops working ("A newer
moderation action has superseded this one"). A double submit, a retry after a timeout or two staff
members acting on the same case each leave a duplicate audit row and a dead appeal, against the
repository's own rule that the audit log is truthful (`TESTING_STRATEGY.md` critical behaviour 2).
Worse, the staff member whose ban is under appeal is barred from reviewing it, but can dispose of
the pending appeal by re-issuing the same ban. Every sibling operation already refuses its no-op
(a suspension of a permanently banned account, an unban of an unbanned account, a role change to
the role already held, a removal of a removed post). After this plan a repeated permanent ban is a
`BAD_REQUEST` that writes nothing; suspension-to-ban upgrades keep working.

## Current state

- `packages/api/src/moderation-user.ts:28-62` — `userModerationStatements` builds the guarded D1
  batch. `manageable` is the rank guard; each operation narrows `permitted` with a state guard —
  except `ban`:

```ts
  let permitted: SQL = manageable;
  let action: SQL;
  let details: SQL = sql`'{}'`;
  switch (args.operation) {
    case "suspend":
      permitted = sql`${manageable} and not (coalesce(${user.banned}, 0) and ${user.banExpires} is null)`;
      action = sql`'user_suspended'`;
      details = sql`json_object('durationSeconds', ${args.durationSeconds})`;
      break;
    case "ban":
      action = sql`'user_banned'`;
      break;
    case "unban":
      permitted = sql`${manageable} and ${user.banned}`;
```

`target = and(eq(user.id, args.userId), permitted, when)` gates the appeal closure (lines 69–93,
`status: "superseded"` for suspend/ban when `closeAppeals` is set), the audit insert, the notice,
the session delete, the report stamps, the user update and the email insert — every effect is
keyed on the audit row existing, so a false `permitted` writes nothing at all.

- `packages/api/src/moderation-user.ts:198-231` — `moderateUser` runs the batch, then maps refusals
  from the pre-batch `snapshot` (`target`). The sibling refusal to copy:

```ts
if (args.operation === "suspend" && target.banned && !target.banExpires)
  throw new ORPCError("BAD_REQUEST", {
    message: "This account is permanently banned. Unban it before suspending.",
  });
```

- `packages/api/src/moderation-actions.ts:243-250` — `banUser` calls `banUserEffect(context, args,
true)` (closeAppeals) then delivers pending emails; it is the only caller.
- `packages/api/src/moderation.ts:414-433` — `banUser` is a `staffProcedure` with the `moderate`
  rate limit.
- Tests to copy: `packages/api/src/moderation.int.test.ts:1822-1850` ("refuses a permanently banned
  account — the sentence stays permanent") — uses `createTestUser()`, the local helpers
  `staffUser()` / `moderatorUser()` (lines 57–76), `call(appRouter.moderation.banUser, ...)`,
  `contextFor(...)` and asserts on `anonContext.db`. Appeal helpers in the same file:
  `latestAction(actionCode, targetType, targetId)` (line 151) and
  `appealLink(actionId, userId)` (line 183); opening an appeal is
  `call(appRouter.moderation.appealOpen, { token, reason }, { context: anonContext })` (see
  lines 2753–2770). Emails are observable through `vi.mocked(testEmailSender.send)` (line 1702).

## Commands you will need

| Purpose            | Command                                                                                             | Expected on success |
| ------------------ | --------------------------------------------------------------------------------------------------- | ------------------- |
| Install            | `pnpm install`                                                                                      | exit 0              |
| Test database      | `pnpm db:test:setup`                                                                                | exit 0              |
| Moderation suite   | `pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation.int.test.ts`      | all pass            |
| User effects suite | `pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation-user.int.test.ts` | all pass            |
| Lint / types       | `pnpm lint` then `pnpm typecheck`                                                                   | exit 0              |
| Format / full gate | `pnpm format` then `pnpm verify`                                                                    | exit 0              |

## Scope

**In scope** (the only files you should modify):

- `packages/api/src/moderation-user.ts`
- `packages/api/src/moderation.int.test.ts`

**Out of scope** (do NOT touch, even though they look related):

- Re-suspension: re-suspending a suspended account deliberately extends the clock and supersedes
  the old appeal (documented at `packages/api/src/moderation.ts:393-394`, pinned by the test at
  `moderation.int.test.ts:2754`). Leave it.
- Suspended-to-banned upgrades: banning an account that is suspended (has an expiry) must keep
  working and keep superseding the suspension's appeal.
- The appeal intake rule in `packages/api/src/appeal-intake.ts`.

## Git workflow

- Branch: `advisor/004-refuse-repeated-permanent-ban`
- Commit style: conventional, e.g. `fix(api): refuse a repeated permanent ban`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Write the failing test

In `packages/api/src/moderation.int.test.ts`, next to the test at line 1822, add
`it("refuses a repeated permanent ban: one audit row, one email, the appeal stays open", ...)`:

1. `victim = await createTestUser()`, `staff = await staffUser()`, `otherStaff = await staffUser()`.
2. `staff` bans the victim; `const first = await latestAction("user_banned", "user", victim.id)`.
3. The victim opens an appeal with `appealLink(first!.id, victim.id)`.
4. Record `const emailsBefore = vi.mocked(testEmailSender.send).mock.calls.length`.
5. `otherStaff` calls `banUser` again → expect rejection
   `{ code: "BAD_REQUEST", message: "This account is already permanently banned." }`.
6. Assert: exactly one `moderation_action` row with `action = 'user_banned'` and
   `targetUserId = victim.id`; the appeal's `status` is still `"open"`; the email count is
   unchanged; the user row still has `banned: true`, `banExpires: null` and the first `banReason`.

Add a second test: a **suspended** account is still upgraded to a permanent ban. A moderator
(`moderatorUser()`) suspends the victim with `suspendUser` and `durationSeconds: 3600`, the victim
opens an appeal against that suspension, then staff calls `banUser`: the ban succeeds, the user row
has `banExpires: null`, and the suspension's appeal becomes `superseded`. This pins that the new
guard is "permanently banned", not "banned".

**Verify**: `pnpm db:test:setup`, then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation.int.test.ts`
→ the first new test FAILS (the second ban succeeds); the second new test passes.

### Step 2: Add the state guard and the refusal

In `packages/api/src/moderation-user.ts`:

1. In the `ban` case, add the guard that mirrors `suspend`'s:

```ts
    case "ban":
      permitted = sql`${manageable} and not (coalesce(${user.banned}, 0) and ${user.banExpires} is null)`;
      action = sql`'user_banned'`;
      break;
```

2. In `moderateUser`, after the `FORBIDDEN` rank check and beside the `suspend` refusal, add:

```ts
if (args.operation === "ban" && target.banned && !target.banExpires)
  throw new ORPCError("BAD_REQUEST", { message: "This account is already permanently banned." });
```

The rank check must stay first, so a lower-ranked caller still gets `FORBIDDEN`.

**Verify**: the command from Step 1 → both new tests pass and every existing test in the file
passes; then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation-user.int.test.ts`
→ all pass.

### Step 3: Full gate

**Verify**: `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- New integration tests in `packages/api/src/moderation.int.test.ts`: the repeated-ban refusal
  (no audit row, no email, appeal open, state unchanged) and the suspension-to-ban upgrade.
- Pattern: the "refuses a permanently banned account" test at line 1822.

## Done criteria

- [ ] `pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation.int.test.ts`
      exits 0 with both new tests listed
- [ ] `grep -n "already permanently banned" packages/api/src/moderation-user.ts` prints one line
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- An existing test expects a second ban of a permanently banned account to succeed (for example
  as a way to change the ban reason): that would make this a product decision, not a bug.
- The web moderation UI treats a `BAD_REQUEST` from `banUser` as an unexpected failure in a way
  that breaks a browser spec (`e2e/tests/specs/moderation.spec.ts`); report the spec and step.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Changing a ban's reason is not supported by this plan; if staff need it, it should be an
  explicit, audited operation rather than a re-ban.
- Reviewers: confirm the guard is in `permitted` (so the batch writes nothing) and the refusal is
  mapped from the snapshot after the rank check, exactly like `suspend`.
