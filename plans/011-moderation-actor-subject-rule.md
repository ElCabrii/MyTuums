# Plan 011: Apply the actor-versus-subject rule to post moderation, appeal review and case resolution

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- packages/api/src/moderation.ts packages/api/src/moderation-post.ts packages/api/src/moderation-actions.ts packages/api/src/moderation-queue.ts packages/api/src/appeal-review.ts packages/api/src/roles.ts packages/api/src/moderation.int.test.ts docs/security.md docs/product.md`
> Plan 004 changes `moderation-user.ts` and adds tests to `moderation.int.test.ts`; those are
> expected. Any other change in these files since `0c17edd` is a STOP condition until you have
> compared it with the "Current state" excerpts.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED
- **Depends on**: none (plan 004 touches neighbouring tests; either order works)
- **Category**: security (moderation authority)
- **Planned at**: commit `0c17edd`, 2026-11-10
- **Owner decision applied**: post targets are rank-guarded, as `docs/security.md:65-66` states.
  If `plans/README.md` records a different decision for finding F14, STOP before Step 3.

## Why this matters

The repository's first critical behaviour is "nobody acts at or above their own rank; nobody acts
on themselves" (`TESTING_STRATEGY.md`), and `docs/security.md` says post and account moderation
"check target state and rank inside D1 write batches". Account actions (suspend, ban, role) do.
Post actions, appeal review and case resolution do not compare the moderator with the person the
action is about:

- a moderator whose post a colleague removed can restore it themselves, or appeal it through the
  removed-post stub and then overturn their own appeal;
- any moderator can remove or restore a post written by staff or an admin;
- a moderator can uphold an appeal against a sanction on an account they could not sanction
  (for example staff suspended by an admin), closing that single, final review;
- a reported moderator can open the case about themselves — which lists every reporter's id — and
  resolve it, emailing each reporter a resolution.

Everything is audit-logged, but nothing prevents it. After this plan the same rule holds on every
moderation path: the actor may not be the subject, and on post and appeal paths the actor must
outrank the subject account, enforced inside the D1 batch and mapped to `FORBIDDEN`.

## Current state

- Rank helpers, `packages/api/src/roles.ts:30-50`: `roleRank(role)` is the index in `USER_ROLES`
  (`user` → `moderator` → `staff` → `admin`); `canManageRole(actorRole, targetRole)` is
  `roleRank(actorRole) > roleRank(targetRole)` — strictly greater, so it also covers acting on
  yourself and on peers.
- The account path's in-batch guard to copy, `packages/api/src/moderation-user.ts:30-33`:

```ts
const manageable = sql`${roleRank(args.actorRole)} > coalesce((
    select key from json_each(${JSON.stringify(USER_ROLES)})
    where value = coalesce(${user.role}, 'user')
  ), -1)`;
```

- Post path, `packages/api/src/moderation-post.ts:29-37` — the batch guards on post state only, and
  accepts an optional `when`:

```ts
export function postModerationStatements(db: Database, args: PostModeration, when?: SQL) {
  const actionId = crypto.randomUUID();
  const live = and(eq(post.id, args.postId), sql`${post.deletedAt} is null`, when);
  const changed = and(
    live,
    args.operation === "remove"
      ? sql`${post.removedAt} is null`
      : sql`${post.removedAt} is not null`,
  );
```

Its `snapshot` selects `authorId`, `content`, `removedAt`, `deletedAt`, `attachmentCount`
(lines 39–49). `moderatePost(db, args)` (lines 145–158) calls it **without** `when` and maps
refusals (`NOT_FOUND`, author-deleted, already removed). `postModerationStatements` is also used
by appeal review's inverse (`appeal-review.ts:73-84`, passing `when = eligible`).

- Callers: `packages/api/src/moderation.ts:334-351` (`removePost`) and `:354-367` (`restorePost`)
  are `moderatorProcedure`s that pass `{ postId, actorId: context.user.id, reason | note }` to the
  wrappers in `packages/api/src/moderation-actions.ts:202-226`, which call `removePostEffect`
  (`:61-73`) / `restorePostEffect` (`:147-156`), which call `moderatePost`. No caller passes the
  actor's role.
- Appeal review, `packages/api/src/appeal-review.ts`:
  - `reviewSnapshot` (lines 25–47) selects `status`, `appellantId`, the action columns, the action
    state and `role: user.role` from a left join of `user` on `moderationAction.targetUserId`;
  - `assertOpenReview` (lines 52–58) refuses a missing appeal, a closed one, and
    `row.action.actorId === actorId` ("You can't review your own action.") — nothing about the
    appellant;
  - the batch guard `eligible` (lines 141–147):

```ts
const eligible = sql`exists (select 1 from ${appeal}
    inner join ${moderationAction} on ${moderationAction.id} = ${appeal.actionId}
    where ${appeal.id} = ${input.appealId} and ${appeal.status} = 'open'
      and ${moderationAction.id} = ${initial.action.id}
      and ${moderationAction.actorId} is not ${input.actorId}
      and (${moderationActionState.latest})
      and (${input.outcome === "overturned" ? moderationActionState.current : sql`1`}))`;
```

- only the overturn path checks rank, and only for user targets (lines 225–236,
  `canManageRole(input.actorRole, snapshot.role ?? "user")`).
- Case resolution, `packages/api/src/moderation-queue.ts`: `case` (lines 327–347) returns every
  report's `reporterId`; `resolve` (lines 537–608) stamps the open reports and logs
  `case_resolved` with `context.user.id` only as the actor. For a message case, `resolve` already
  resolves the sender with `messageCaseSender(context.db, input.targetId)` (line ~550).
- Tests: `packages/api/src/moderation.int.test.ts:1781-1806` ("the rank guard refuses moderators
  acting on moderators, staff, admins, or themselves") and `:3259-3300` ("an overturn cannot
  restore a rank above the reviewer's own") are the patterns; helpers in the same file:
  `moderatorUser()`, `staffUser()`, `adminUser()` (lines 57–76), `latestAction(...)` (line 151),
  `appealLink(...)` (line 183). The signed-in removed-post appeal path is pinned at `:3303`
  ("the signed-in stub path: the author appeals their own removed post"); copy its call shape for
  a moderator appealing their own removed post.
- Documents to align: `docs/security.md:65-66` and the "Moderation authority" section
  (`:539-558`); `docs/product.md:670-671` ("reviewed by any moderator **except the one who took
  the original action**").

## Commands you will need

| Purpose          | Command                                                                                                                                                              | Expected on success |
| ---------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------- |
| Install          | `pnpm install`                                                                                                                                                       | exit 0              |
| Test database    | `pnpm db:test:setup`                                                                                                                                                 | exit 0              |
| Moderation suite | `pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation.int.test.ts`                                                                       | all pass            |
| Related suites   | `pnpm --filter @my-tuums/api exec vitest run --project integration src/appeal-review.int.test.ts src/moderation-post.int.test.ts src/moderation-effects.int.test.ts` | all pass            |
| Lint / types     | `pnpm lint` then `pnpm typecheck`                                                                                                                                    | exit 0              |
| Docs             | `pnpm docs:check`                                                                                                                                                    | no new problem      |
| Format / gate    | `pnpm format` then `pnpm verify`                                                                                                                                     | exit 0              |

## Scope

**In scope** (the only files you should modify):

- `packages/api/src/moderation-post.ts`
- `packages/api/src/moderation-actions.ts` (thread the actor's role through the two post wrappers)
- `packages/api/src/moderation.ts` (pass `actorRole` from `removePost` / `restorePost`)
- `packages/api/src/appeal-review.ts`
- `packages/api/src/moderation-queue.ts` (`case` and `resolve` only)
- `packages/api/src/moderation.int.test.ts`
- `docs/security.md`, `docs/product.md` (the sentences named above)

**Out of scope** (do NOT touch, even though they look related):

- `packages/api/src/moderation-user.ts` — account actions already enforce the rule (plan 004
  changes its `ban` guard separately).
- The moderation queue listing (`queue`) — a self case may still appear in the list; it can no
  longer be opened or resolved by its subject.
- Who may overturn a staff-only sanction (a moderator overturning a permanent ban): an open owner
  question, recorded in Maintenance notes; do not change it here.
- Web UI. The procedures already surface `FORBIDDEN` to the moderation dialogs.

## Git workflow

- Branch: `advisor/011-moderation-actor-subject-rule`
- Commit per step, conventional style, e.g. `fix(api): refuse moderating your own post`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Write the failing tests

Add a `describe("actor versus subject", ...)` block to `packages/api/src/moderation.int.test.ts`
with these tests (each builds its own users with the file's helpers):

1. A moderator cannot remove their own post, and cannot restore their own post after staff
   removed it → both `FORBIDDEN` with message `"You can't moderate your own post."`; the post's
   `removedAt` is unchanged and no new `moderation_action` row exists.
2. A moderator cannot remove a staff member's post (`FORBIDDEN`), while staff can remove a
   moderator's post.
3. A moderator whose post staff member S1 removed opens an appeal through the signed-in stub path
   and cannot review it (`FORBIDDEN`, `"You can't review your own appeal."`); another moderator
   cannot overturn it either (rank: a moderator does not outrank a moderator author); a second
   staff member S2 (not S1, who took the action) can.
4. An admin suspends a staff member; the staff member appeals; a moderator `upheld` review →
   `FORBIDDEN`; another admin's `upheld` review succeeds.
5. A moderator reported by two users cannot open `moderation.case` for their own account
   (`FORBIDDEN`) or `resolve` it (`FORBIDDEN`, `"You can't resolve a case about yourself."`); the
   same holds for a report against their post; another moderator can resolve both.

**Verify**: `pnpm db:test:setup`, then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation.int.test.ts` →
every new test FAILS (the actions succeed today); every existing test passes.

### Step 2: Post actions — the actor may not be the author, and must outrank them

1. In `packages/api/src/moderation-post.ts`, export a guard built like `manageable`:

```ts
/** The post's author is not the actor, and the actor outranks the author's current role. */
export function actorMayModeratePost(actorId: string, actorRole: string): SQL {
  return sql`${post.authorId} is not ${actorId} and ${roleRank(actorRole)} > coalesce((
    select key from json_each(${JSON.stringify(USER_ROLES)})
    where value = coalesce((select ${user.role} from ${user} where ${user.id} = ${post.authorId}), 'user')
  ), -1)`;
}
```

(import `roleRank`, `USER_ROLES`, `canManageRole` from `"./roles.js"` and `user` from
`@my-tuums/db/schema`). Add
`authorRole: sql<string | null>\`(select ${user.role} from ${user} where ${user.id} = ${post.authorId})\``   to the snapshot select.
2. Give`moderatePost`an optional`actor?: { id: string; role: string }`and pass
  `actor ? actorMayModeratePost(actor.id, actor.role) : undefined`as`when`. After the
   `NOT_FOUND` and author-deleted refusals, add:

```ts
if (actor && target.authorId === actor.id)
  throw new ORPCError("FORBIDDEN", { message: "You can't moderate your own post." });
if (actor && !canManageRole(actor.role, target.authorRole ?? "user"))
  throw new ORPCError("FORBIDDEN");
```

3. In `packages/api/src/moderation-actions.ts`, add `actorRole: string` to the `args` of
   `removePostEffect`, `restorePostEffect`, `removePost` and `restorePost`, and pass
   `{ id: args.actorId, role: args.actorRole }` as `actor` to `moderatePost`.
4. In `packages/api/src/moderation.ts`, pass `actorRole: context.user.role ?? "user"` from both
   procedures (the same expression `suspendUser` uses at line ~404).

**Verify**: the moderation suite → tests 1 and 2 pass; `pnpm typecheck` → exit 0.

### Step 3: Appeal review — exclude the appellant; require rank for both outcomes

In `packages/api/src/appeal-review.ts`:

0. Add `post` to the existing `@my-tuums/db/schema` import (the file already imports `appeal`,
   `moderationAction` and `user`) and `roleRank`, `USER_ROLES` beside `canManageRole` from
   `"./roles.js"`.
1. Add `postAuthorRole` to `reviewSnapshot`:
   `sql<string | null>\`(select ${user.role} from ${user} where ${user.id} = (select ${post.authorId} from ${post} where ${post.id} = ${moderationAction.targetPostId}))\``.
2. In `assertOpenReview`, after the original-actor refusal, add
   `if (row.appellantId === actorId) throw new ORPCError("FORBIDDEN", { message: "You can't review your own appeal." });`.
3. In `reviewAppeal`, right after `assertOpenReview(initial, input.actorId)`, refuse when the
   reviewer does not outrank the subject, for **both** outcomes:

```ts
const subjectRole = initial.action.targetType === "user" ? initial.role : initial.postAuthorRole;
if (!canManageRole(input.actorRole, subjectRole ?? "user")) throw new ORPCError("FORBIDDEN");
```

4. Extend `eligible` with the same two conditions inside the batch:
   `and ${appeal.appellantId} is not ${input.actorId}` and a rank predicate on the subject's current
   role, where the subject is `coalesce(${moderationAction.targetUserId}, (select ${post.authorId} from ${post} where ${post.id} = ${moderationAction.targetPostId}))`
   (copy the `manageable` shape from `moderation-user.ts:30-33`).

**Verify**: the moderation suite → tests 3 and 4 pass, and the existing appeal tests (for example
`:2395` "signed-out appeal ... reviewed by a different moderator, overturns and restores the
post", `:3259`) still pass; the related-suites command → all pass.

### Step 4: Case view and resolution — not about yourself

In `packages/api/src/moderation-queue.ts`, add a small helper
`async function caseSubjectId(db, targetType, targetId): Promise<string | null>` that returns the
user id for a user target, `post.authorId` for a post target, and `messageCaseSender(db, targetId)`
for a message target. In `case` and in `resolve`, before any other work, refuse with
`new ORPCError("FORBIDDEN", { message: "You can't resolve a case about yourself." })` when it equals
`context.user.id` (use the same message for both; `case` may also say "open").

**Verify**: the moderation suite → test 5 passes; all existing queue and case tests pass.

### Step 5: Align the documents, then the full gate

- `docs/security.md:65-66`: keep the sentence and add that post moderation compares the actor with
  the post's author (never the author, must outrank them).
- `docs/security.md` "Moderation authority": add a bullet — nobody moderates their own post,
  reviews their own appeal, or opens or resolves a case about themselves; appeal review requires
  the reviewer to outrank the account concerned for both outcomes.
- `docs/product.md:670-671`: "reviewed by any moderator except the one who took the original
  action, the appellant themselves, and anyone who does not outrank the account concerned".

**Verify**: `pnpm docs:check` → no new problem; `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- Five new integration tests in `packages/api/src/moderation.int.test.ts` (self post actions,
  post rank, own appeal and post-author rank on review, uphold rank on user targets, self cases).
- Existing rank, appeal, race and rollback suites must stay green; they are the regression net for
  the shared statement builders.

## Done criteria

- [ ] The moderation suite exits 0 with the five new tests listed
- [ ] The related-suites command exits 0
- [ ] `git grep -n "You can't review your own appeal" -- packages/api/src/appeal-review.ts` prints
      one line
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- `plans/README.md` records an owner decision that post targets are **not** rank-guarded: then do
  Steps 1, 2 (self rule only), 3 (appellant rule only) and 4, and report.
- An existing test asserts that a moderator may act on a staff or admin post, or review an appeal
  about a higher-ranked account — that is a recorded decision; report its title.
- Adding the guard to `eligible` changes the outcome of an existing race test (two reviewers, a
  manual restore racing an overturn) — the guards must not alter which concurrent request wins.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Open owner question, deliberately not changed: a moderator may overturn an appeal against a
  staff-imposed **ban** on an ordinary user (the inverse `unban` is rank-checked against the user,
  not against the staff-only nature of bans). If that should require staff, it is a one-line
  extension of Step 3's predicate.
- Reports against admins can still be resolved by other admins (the case rule is self-only, not
  rank-based), so they never become unresolvable.
- Reviewers: check every new refusal is enforced inside the batch (`when` / `eligible`) as well as
  mapped from the snapshot, and that `postModerationStatements`' default (`when` undefined) is
  unchanged for callers other than the manual paths.
