# Plan 008: One account that cannot be purged no longer blocks every later account purge

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `advisor-plans/README.md` — unless a reviewer dispatched you and told you
> they maintain the index.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/api/src/account-deletion.ts packages/api/src/account-deletion.int.test.ts apps/jobs/src/index.ts apps/jobs/CONTEXT.md`
> If any of these files changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `132fd0b` (`origin/main`, release 0.10.2), 2026-12-20

## Why this matters

When someone asks to delete their account, MyTuums promises (privacy policy,
confirmation email, `docs/product.md`) that the account is deleted 30 days
later. A background duty that runs every minute does it: it reads the ten
accounts whose date has passed, oldest first, and deletes them one after the
other. If deleting **one** of them fails with anything other than a deadlock,
the error leaves the whole function, the nine accounts behind it are not
touched, and the next minute starts with the same account at the front of the
list again. One account that cannot be deleted (for example a very large one
whose delete runs into the 30-second query limit, or one that trips a
constraint inside the delete trigger) therefore stops every later deletion,
for everyone, with nothing but a generic "duty failed" log line. After this
plan, a failing account is skipped and counted, the rest of the batch is
purged, and the failure is logged as its own event.

## Current state

- `packages/api/src/account-deletion.ts:139-166` — the purge:

  ```ts
  export async function purgeDeletedAccounts(
    db: PgDatabase,
    limit = 10,
  ): Promise<{ purged: number; hasMore: boolean }> {
    const due = await db.execute<{ id: string }>(sql`
      select id from "user"
      where deletion_scheduled_for is not null and deletion_scheduled_for <= ${clock}
      order by deletion_scheduled_for, id
      limit ${limit + 1}`);
    let purged = 0;
    for (const { id } of due.rows.slice(0, limit)) {
      const removed = await withTransactionRetry(() =>
        db.transaction(async (tx) => {
          const result = await tx.execute<{ id: string }>(sql`
            delete from "user"
            where id = ${id} and deletion_scheduled_for is not null
              and deletion_scheduled_for <= ${clock}
            returning id`);
          // Opaque reset and two-factor challenges hold the id as their value.
          if (result.rows.length > 0)
            await tx.execute(sql`delete from verification where value = ${id}`);
          return result.rows.length;
        }),
      );
      purged += removed;
    }
    return { purged, hasMore: due.rows.length > limit };
  }
  ```

  `withTransactionRetry` (`packages/api/src/transactions.ts:52`) replays only
  SQLSTATE `40P01` (deadlock) and `40001` (serialization failure), three
  attempts; "Anything else, and a third refusal, reaches the caller unchanged".

- `apps/jobs/src/index.ts:304-336` — the caller, inside the minute maintenance
  Workflow. `duty` catches a failed step, records its name and continues with
  the other duties; the run throws at the end if any duty failed (line 423):

  ```ts
        const failedDuties: string[] = [];
        const duty = async (
          name: string,
          ...rest: [callback: Duty] | [config: WorkflowStepConfig, callback: Duty]
        ) => {
          try {
            if (rest.length === 1) await step.do(name, rest[0]);
            else await step.do(name, rest[0], rest[1]);
          } catch {
            failedDuties.push(name);
            console.error({ event: "maintenance_duty_failed", duty: name });
          }
        };
        …
        await duty("purge-deleted-accounts", { timeout: "2 minutes" }, async () => {
          try {
            return await withDb(this.env, (db) => purgeDeletedAccounts(db));
          } catch {
            throw new Error("Account purge is temporarily unavailable.");
          }
        });
  ```

  ```ts
  if (failedDuties.length > 0)
    throw new Error(`Maintenance duties failed: ${failedDuties.join(", ")}.`);
  ```

  Job queries time out after 30 seconds (`JOB_QUERY_TIMEOUT_MILLIS = 30_000`,
  line 79).

- Other callers of `purgeDeletedAccounts`: only tests, all in
  `packages/api/src/account-deletion.int.test.ts` (lines 68, 81, 86, 87, 98
  assert the exact return value with `toEqual({ purged: …, hasMore: … })`;
  lines 127, 173, 196, 231 ignore it). `packages/api/src/cloudflare-jobs.ts:9`
  re-exports it for the jobs Worker.

- `apps/jobs/CONTEXT.md:71-77` describes the duty: "`purge-deleted-accounts`
  hard-deletes at most ten accounts whose `deletion_scheduled_for` has passed,
  re-checking the deadline in each delete, and returns only counts."

- Conventions that apply:
  - Logs are content-free events: `console.error({ event: "snake_case_name", … })`
    with ids or counts only, never user content (see `packages/api/src/video-uploads.ts:149`,
    `apps/jobs/src/index.ts:314`). Workflow step results "contain counts only".
  - Integration tests use the real local Postgres; each test file has its own
    database (`packages/api/src/testing/runtime.ts`). No mocks of the database.
  - `TESTING_STRATEGY.md`: when fixing a bug, reproduce it at the cheapest
    reliable level first and name the behaviour in the test.
  - Never hand-format: run `pnpm format`.

## Commands you will need

| Purpose                 | Command                                                                                              | Expected on success |
| ----------------------- | ---------------------------------------------------------------------------------------------------- | ------------------- |
| Install                 | `pnpm install --frozen-lockfile`                                                                     | exit 0              |
| Start the test Postgres | `pnpm db:test:setup` (Docker)                                                                        | exit 0              |
| The purge tests         | `pnpm --filter @my-tuums/api exec vitest run --project integration src/account-deletion.int.test.ts` | all pass            |
| API package checks      | `pnpm --filter @my-tuums/api lint && pnpm --filter @my-tuums/api typecheck`                          | exit 0              |
| Jobs package checks     | `pnpm --filter @my-tuums/jobs lint && pnpm --filter @my-tuums/jobs typecheck`                        | exit 0              |
| Jobs Workflow test      | `pnpm --filter @my-tuums/jobs test:unit` (needs the test Postgres)                                   | all pass            |
| Formatting              | `pnpm format`                                                                                        | exit 0              |
| Full gate               | `pnpm verify`                                                                                        | exit 0              |

`pnpm lint` and `pnpm typecheck` need one `pnpm build` first on a fresh clone.

## Scope

**In scope** (the only files you should modify):

- `packages/api/src/account-deletion.ts`
- `packages/api/src/account-deletion.int.test.ts`
- `apps/jobs/src/index.ts` (the `purge-deleted-accounts` duty only)
- `apps/jobs/CONTEXT.md` (one sentence)
- `advisor-plans/README.md` (status row)

**Out of scope** (do NOT touch, even though they look related):

- `withTransactionRetry` and `packages/api/src/transactions.ts` — its "never
  hide a real deadlock" rule is deliberate.
- The `duty` helper and every other duty in `apps/jobs/src/index.ts`.
- `requestAccountDeletion`, `queueDeletionReminders`, and the migrations
  (`0010`–`0012`), including the tombstone trigger.
- `user.deletion_scheduled_for`: never move it. The date is a promise
  ("stored so a later change of the constant never moves a promised date",
  `TRD.md`).
- The order of the batch (`order by deletion_scheduled_for, id`) and its size.

## Git workflow

- Branch: `agent/purge-isolates-failures`, from the current release branch
  (`release/<version>`); if none is open, from `origin/main`.
- One commit is enough. Message style: plain imperative sentence, e.g.
  `Purge moderation records twelve months after their decision`.
- PRs target the release branch, never `main`. Do NOT push or open a PR unless
  the operator told you to.

## Steps

### Step 1: Reproduce the bug with a failing test

In `packages/api/src/account-deletion.int.test.ts`, inside
`describe("purging deactivated accounts", …)`, add:

```ts
it("purges the rest of the batch when one account cannot be deleted", async () => {
  const stuck = await createTestUser();
  const behind = await createTestUser();
  await schedule(stuck.id, -2);
  await schedule(behind.id, -1);
  // A database-side failure for exactly one account, the way a constraint
  // or a statement timeout inside the delete would surface.
  await db.execute(sql`
      create function refuse_stuck_purge() returns trigger language plpgsql as $$
      begin raise exception 'stuck account'; end $$`);
  await db.execute(
    sql.raw(`create trigger refuse_stuck_purge before delete on "user"
        for each row when (old.id = '${stuck.id}') execute function refuse_stuck_purge()`),
  );
  try {
    expect(await purgeDeletedAccounts(db)).toEqual({ purged: 1, failed: 1, hasMore: false });
    expect(await exists(behind.id)).toBe(false);
    expect(await exists(stuck.id)).toBe(true);
  } finally {
    await db.execute(sql`drop trigger refuse_stuck_purge on "user"`);
    await db.execute(sql`drop function refuse_stuck_purge()`);
  }
});
```

Add `sql` to the file's `drizzle-orm` import (`import { eq, inArray, sql } from "drizzle-orm";`).
`stuck.id` comes from the test's own fixture, never from input, which is why
interpolating it into the trigger's `when` clause is acceptable here (a trigger
`when` clause cannot take a bind parameter). If the repo's lint rules refuse
`sql.raw` in a test, STOP and report rather than disabling the rule.

**Verify**: `pnpm db:test:setup && pnpm --filter @my-tuums/api exec vitest run --project integration src/account-deletion.int.test.ts -t "cannot be deleted"`
→ the test FAILS because `purgeDeletedAccounts` rejects with "stuck account".

### Step 2: Isolate each account's failure

In `packages/api/src/account-deletion.ts`, change `purgeDeletedAccounts` so
that:

- the return type is `Promise<{ purged: number; failed: number; hasMore: boolean }>`;
- each account's `withTransactionRetry(…)` call sits in its own `try`/`catch`;
  on a caught error, increment `failed` and continue with the next account;
- nothing else changes: same query, same order, same per-account transaction,
  same `verification` cleanup.

Target shape of the loop:

```ts
let purged = 0;
let failed = 0;
for (const { id } of due.rows.slice(0, limit)) {
  try {
    purged += await withTransactionRetry(() =>
      db.transaction(async (tx) => {
        /* unchanged body */
      }),
    );
  } catch {
    // One account that cannot be deleted must not stop the ones behind it.
    // The caller reports the count; the account stays first in line and is
    // tried again on the next run.
    failed += 1;
  }
}
return { purged, failed, hasMore: due.rows.length > limit };
```

Extend the function's doc comment with one sentence saying a failing account is
skipped and counted, and stays due.

Then update the five existing exact-value assertions in the test file (lines
68, 81, 86, 87, 98) to include `failed: 0`.

**Verify**: `pnpm --filter @my-tuums/api exec vitest run --project integration src/account-deletion.int.test.ts`
→ all pass, including the Step 1 test.

### Step 3: Report failures from the duty

In `apps/jobs/src/index.ts`, change only the `purge-deleted-accounts` duty's
callback so a batch with failures is logged and marks the maintenance run as
failed, exactly as a failed duty does today, without discarding the work done:

```ts
await duty("purge-deleted-accounts", { timeout: "2 minutes" }, async () => {
  try {
    const result = await withDb(this.env, (db) => purgeDeletedAccounts(db));
    if (result.failed > 0) {
      // Counts only: which accounts failed is read from the database.
      console.error({ event: "account_purge_failed", failed: result.failed });
      failedDuties.push("purge-deleted-accounts");
    }
    return result;
  } catch {
    throw new Error("Account purge is temporarily unavailable.");
  }
});
```

Do not throw when `failed > 0`: a thrown step is retried by the Workflow
runtime, and each retry would spend up to 30 seconds on the same account again.

**Verify**: `pnpm --filter @my-tuums/jobs lint && pnpm --filter @my-tuums/jobs typecheck` → exit 0;
`pnpm --filter @my-tuums/jobs test:unit` → all pass (the existing Workflow test
"purges accounts past their grace period and sends the reminder once through
the maintenance Workflow" still passes).

### Step 4: Document, format, run the gate

- `apps/jobs/CONTEXT.md`, in the "Account deletion" bullet (around lines
  71–77): after "and returns only counts", add that an account whose delete
  fails is skipped and counted (`failed`), logged as `account_purge_failed`,
  fails that maintenance run, and is tried again every minute until it
  succeeds, without holding back the accounts behind it.
- Run `pnpm format`, then `pnpm verify`.

**Verify**: both exit 0; `git status --short` lists only in-scope files.

## Test plan

- New test in `packages/api/src/account-deletion.int.test.ts` (Step 1): one
  account's delete is refused by the database, the account behind it is still
  purged, and the result reports `purged: 1, failed: 1`.
- Five existing assertions gain `failed: 0`.
- No new jobs test: the duty change is a log line and a list push around an
  already-tested call; the existing Workflow test proves the happy path still
  runs through the real Workflow.
- Verification: the "purge tests" and "Jobs Workflow test" commands above.

## Done criteria

Machine-checkable. ALL must hold:

- [ ] `pnpm --filter @my-tuums/api exec vitest run --project integration src/account-deletion.int.test.ts` → all pass, including "purges the rest of the batch when one account cannot be deleted"
- [ ] `grep -n "failed" packages/api/src/account-deletion.ts` shows the new counter and return field
- [ ] `grep -n "account_purge_failed" apps/jobs/src/index.ts` → exactly one match
- [ ] `pnpm --filter @my-tuums/jobs test:unit` → all pass
- [ ] `pnpm verify` exits 0
- [ ] `git status --short` shows only files from the in-scope list
- [ ] `advisor-plans/README.md` status row for 008 updated

## STOP conditions

Stop and report back (do not improvise) if:

- `purgeDeletedAccounts` or the duty no longer match the excerpts above.
- The Step 1 test does not fail before Step 2 (the bug is not what this plan
  describes).
- A lint rule refuses the test's trigger setup or the bare `catch`.
- `purgeDeletedAccounts` has gained callers other than the jobs duty and the
  test file (`grep -rn purgeDeletedAccounts --include=*.ts apps packages`), so
  the changed return shape would reach code this plan did not read.
- You are tempted to change `deletion_scheduled_for`, the batch order or
  `withTransactionRetry` to "fix" a stuck account.

## Maintenance notes

- **Known limit, accepted here**: failing accounts keep their place at the
  front of the queue and each uses one of the ten slots per minute. Ten or more
  accounts that all fail at once would still stall the purge. That is now
  visible (`account_purge_failed` with a count, and a failed maintenance run
  every minute) instead of silent. If it ever happens, the fix is to find out
  why those deletes fail, not to skip them for good: a skipped account is a
  broken deletion promise.
- **For the reviewer**: the `failedDuties.push` happens inside the step
  callback. If the Workflow instance restarts after the step completed, the
  callback is not re-run and that minute's run reports success; the next
  minute's run reports the failure again. That is acceptable for a
  once-a-minute duty and avoids a step retry.
- If the purge later moves to its own Workflow or gets per-account steps,
  keep the two properties this plan pins: one failure does not block others,
  and a failure is counted and logged without user content.
- Related finding not handled here: the three-day reminder email is marked as
  sent when it is queued and its outbox row expires after one day, so an email
  outage longer than a day loses the reminder (see "Findings not yet planned"
  in `advisor-plans/README.md`).
