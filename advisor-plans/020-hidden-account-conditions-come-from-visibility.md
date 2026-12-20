# Plan 020: "Is this account deactivated or banned" is written once, in `visibility.ts`, and every query uses it

> **Executor instructions**: Follow the steps in order and run every
> verification. This is a no-behaviour-change refactor of SQL conditions: each
> replacement must be exactly equivalent, including for NULL. If a STOP
> condition occurs, stop and report.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/api/src/visibility.ts packages/api/src/message-shared.ts packages/api/src/messages.ts packages/api/src/message-groups.ts packages/api/src/transactions.ts packages/api/src/push-delivery.ts packages/api/src/moderation-retention.ts`

## Status

- **Priority**: P3 · **Effort**: S · **Risk**: LOW–MED (SQL conditions on message and push paths) · **Depends on**: none · **Category**: tech-debt
- **Planned at**: commit `132fd0b`, 2026-12-20

## Why this matters

An account can be hidden for two reasons: a ban in force, or a pending
deletion ("deactivated"). `packages/api/src/visibility.ts` defines both
conditions once (`bannedOf`, `deactivatedOf`) and `packages/api/CONTEXT.md`
calls each "one predicate". But several queries write the same conditions by
hand. When account deletion was added, each of those sites had to be found and
edited; a missed one leaks a hidden account (for example into a group's member
list or a message's recipient check). After this plan, a new hidden state is
added in one file.

## Current state

The definitions (`packages/api/src/visibility.ts:36-56`):

```ts
export function bannedOf(u: Pick<UserVisibilityColumns, "banned" | "banExpires">) {
  return sql<boolean>`(
  ${u.banned} and (${u.banExpires} is null or ${u.banExpires} > clock_timestamp())
)`.mapWith(Boolean);
}
export const effectivelyBanned = bannedOf(user);

export function deactivatedOf(u: Pick<UserVisibilityColumns, "deletionRequestedAt">) {
  return sql<boolean>`(${u.deletionRequestedAt} is not null)`.mapWith(Boolean);
}
export const deactivated = deactivatedOf(user);
```

Both take Drizzle columns: the `user` table or a Drizzle alias of it
(`alias(user, "name")` from `drizzle-orm/pg-core`).

Hand-written copies (find them all yourself with
`grep -rn "deletion_requested_at\|deletionRequestedAt\|ban_expires\|banExpires" packages/api/src --include=*.ts | grep -v "\.test\.ts"`
and judge each; these are the ones known at the planned commit):

| Site                            | What is written                                                                                                               | Kind                                                                  |
| ------------------------------- | ----------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------- |
| `messages.ts:206`               | `"user".deletion_requested_at is null` (unaliased `"user"`)                                                                   | drop-in: `not ${deactivated}`                                         |
| `message-groups.ts:46`          | `from "user" where id = any(…) and deletion_requested_at is null`                                                             | drop-in                                                               |
| `message-groups.ts:132`         | `"user".deletion_requested_at is null`                                                                                        | drop-in                                                               |
| `transactions.ts:90` and `:146` | `deletion_requested_at is not null as deactivated` in a select list                                                           | drop-in: `${deactivated} as deactivated`                              |
| `message-shared.ts:28`          | `from "user" closed where closed.id = … and closed.deletion_requested_at is not null`                                         | raw alias `closed`                                                    |
| `message-shared.ts:95`          | `inner join "user" u … and u.deletion_requested_at is null`                                                                   | raw alias `u`                                                         |
| `native-auth.ts:~113`           | `sql\`${user.deletionRequestedAt} is not null\`` in a select                                                                  | drop-in: `deactivated` (skip if another open change already did it)   |
| `moderation-retention.ts:31`    | `subject.banned and (subject.ban_expires is null or subject.ban_expires > clock_timestamp())`                                 | raw alias `subject`, equals `bannedOf`                                |
| `push-delivery.ts:92-93`        | `(not coalesce(recipient.banned, false) or (recipient.banExpires is not null and recipient.banExpires <= clock_timestamp()))` | **NOT equivalent** to `not bannedOf(recipient)` when `banned` is NULL |

**The NULL trap.** `user.banned` is nullable (`boolean default false`). For a
row whose `banned` is NULL, `bannedOf` is NULL, so `not bannedOf(...)` is NULL
and a `where` drops the row; `push-delivery.ts` deliberately treats NULL as
"not banned" with `coalesce`. A test pins the NULL behaviour of the shared
predicate (`packages/api/src/visibility.test.ts`, the `nullBan` user). So the
push site is a different rule, not a copy: do not replace it; add a one-line
comment there saying why it differs, and report it.

## Scope

**In scope**: the files in the table (except `push-delivery.ts`, comment
only), `packages/api/src/visibility.ts` only if a site needs a helper that is
genuinely missing, and `packages/api/CONTEXT.md` if it lists where the
predicates are used.

**Out of scope**: any change in behaviour, including the NULL behaviour; the
schema (`banned` stays nullable here); test files (the existing integration
suites are the proof); block and privacy predicates; `account-deletion.ts`
(its `update … where deletion_requested_at is null` is a write guard, not a
visibility condition) and `packages/db`.

## Steps

1. Run the grep above and classify every hit as: already uses the shared
   predicate; drop-in replacement; raw alias; write guard or column list (leave);
   different rule (leave, comment). Put the table in the PR body.
2. Replace the drop-in sites with `deactivated` / `not ${deactivated}` /
   `bannedOf(user)`. For each, check the rendered SQL is the same condition
   (the predicate renders the fully qualified column `"user"."deletion_requested_at"`;
   make sure the statement's `from "user"` is unaliased so that name resolves).
3. Raw-alias sites: replace the raw alias with a Drizzle alias
   (`const closed = alias(user, "closed")`, then `deactivatedOf(closed)`,
   `${closed.id}` and `from ${closed}`) only where the statement stays as
   readable as before. If a site becomes harder to read, leave it and add a
   comment pointing at `deactivatedOf` / `bannedOf` as the rule it restates.
4. Verify: `pnpm --filter @my-tuums/api typecheck`, then the integration suites
   that exercise these paths:
   `pnpm --filter @my-tuums/api exec vitest run --project integration src/messages.int.test.ts src/message-groups.int.test.ts src/account-deletion.int.test.ts src/account-deletion.auth.int.test.ts src/rest/rest-messages.int.test.ts src/rest/rest-account-deletion.int.test.ts src/moderation-retention.int.test.ts src/rest/rest-native.int.test.ts src/push.int.test.ts`
   plus every database-backed messages and moderation suite
   (`ls packages/api/src | grep -E "^(messages|moderation|visibility|privacy|push)\."`).
   **Verify**: all pass with no test edited.
5. `pnpm format`, then the repo gate your operator specified.

## Done criteria

- [ ] `grep -rn "deletion_requested_at is\|deletionRequestedAt} is" packages/api/src --include=*.ts | grep -v "\.test\.ts" | grep -v "visibility.ts\|account-deletion.ts"` → only sites listed in the PR body as deliberately left, each with a comment
- [ ] no test file changed (`git diff --stat` shows none)
- [ ] `pnpm openapi:check` exit 0
- [ ] the integration suites in step 4 pass

## STOP conditions

- A replacement changes a query's result in any test.
- A site's condition differs subtly from the shared predicate (NULL handling,
  clock function `now()` vs `clock_timestamp()`, an extra clause): leave it,
  comment it, report it. Do not "fix" the difference here.

## Maintenance notes

- Reviewer: compare each replaced condition with the predicate's SQL by eye;
  the only acceptable diff is qualification and parentheses.
- Follow-up for the owner (not done here): `user.banned` being nullable is why
  two spellings of "not banned" exist. A migration that backfills NULL to false
  and makes the column NOT NULL would remove the three-valued logic; it is a
  data-model change and needs approval.
