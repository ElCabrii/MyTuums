# Plan 007: A moderator can open and close a case whose post or account no longer exists

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `advisor-plans/README.md` — unless a reviewer dispatched you and told you
> they maintain the index.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/api/src/moderation-queue.ts packages/api/src/rest/moderation/ packages/api/openapi.json apps/web/src/api/rest-dates.ts apps/web/src/components/moderation/case-dialog.tsx apps/web/src/test/factories.ts`
> If any of these files changed since this plan was written, compare the
> "Current state" excerpts against the live code before proceeding; on a
> mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: M
- **Risk**: LOW–MED (adds one variant to a REST response union; touches the API, the generated client and one web dialog)
- **Depends on**: none
- **Category**: bug
- **Planned at**: commit `132fd0b` (`origin/main`, release 0.10.2), 2026-12-20

## Why this matters

Since release 0.10.2 people can delete their own account. When an account is
purged, its posts are deleted (or turned into author-less "tombstones" when
other people replied), but the **reports** other people filed about that
account or its posts are kept on purpose: `docs/product.md` says "An unresolved
report about a purged account or a tombstoned post stays in the moderation queue
until a moderator resolves it, which starts its 12-month clock."

The queue does list those cases, but opening one fails: the case endpoint
answers 404 ("This post doesn't exist." / "This account doesn't exist.")
because it requires the target row and its author to exist. The web dialog then
shows only an error and a "Try again" button; the Dismiss button lives in the
part of the dialog that never renders. So the moderator can neither read the
reports nor close the case. The case stays in the queue forever, and because
the 12-month deletion clock only starts when a report is resolved, the report
(with its copy of the reported text) is never deleted, which contradicts the
privacy policy. Reporting someone and that person then deleting their account
is an ordinary sequence, so this will happen.

After this plan, such a case opens, shows a short "no longer exists" notice
above the report history, and can be dismissed.

## Current state

### Server

- `packages/api/src/moderation-queue.ts` — `getModerationCase` (starts at line
  402). It loads the reports first (lines 412–428), then builds `target` in an
  inline async function. The **message** branch already tolerates a missing row
  (lines 449–453 and 484–486):

  ```ts
      if (args.targetType === "message") {
        if (reports.length === 0) {
          throw new AppError("NOT_FOUND", { message: "This message doesn't exist." });
        }
        …
        return {
          kind: "message" as const,
          message: row ?? null,
  ```

  The **post** branch (lines 492–511) and the **user** branch (lines 521–534)
  do not:

  ```ts
        .from(post)
        .innerJoin(user, eq(user.id, post.authorId))
        .where(eq(post.id, args.targetId))
        .limit(1);
      if (!targetPost) throw new AppError("NOT_FOUND", { message: "This post doesn't exist." });
  ```

  ```ts
        .from(user)
        .where(eq(user.id, args.targetId))
        .limit(1);
      if (!targetUser) throw new AppError("NOT_FOUND", { message: "This account doesn't exist." });
      return { kind: "user" as const, ...targetUser };
  ```

  `post.author_id` is nullable since migration `0011`: it is null on an
  "account tombstone" (a post of a deleted account that others replied to).
  The inner join on `user` drops such a post, so a tombstoned post also hits
  the 404.

- `resolveModerationCase` in the same file (from line 547) **already works**
  for a gone post or account: it locks whichever users still exist, stamps the
  open reports by `target_type`/`target_id`, and `report.target_id` and
  `moderation_action.target_id` have no foreign key. Its comment at line 559
  says so: "A post's author can be gone; its reports must still be closable."
  Do not change it.

- `packages/api/src/rest/moderation/contract.ts:128-185` — `caseTarget` is
  `z.discriminatedUnion("kind", [ message, post, user ])`; `moderationCaseSchema`
  (lines 186–202) has top-level `targetType` and `targetId` plus `reports`,
  `appeals`, `target`.

- `packages/api/src/rest/moderation/wire.ts:143-196` — `wireCaseTarget` is a
  `switch (target.kind)` with one `case` per variant and no default.

- `packages/api/openapi.json` is generated from the contract
  (`pnpm openapi:generate`; `pnpm openapi:check` fails when it is stale).

### Web

- `apps/web/src/api/generated/` is generated from `openapi.json` by Orval
  (`pnpm --filter @my-tuums/web api:generate`, committed).
- `apps/web/src/api/rest-dates.ts:480-532` — `ModerationCaseDetail` has
  `target: PostCaseTarget | MessageCaseTarget | UserCaseTarget`, and
  `hydrateCaseTarget` handles `user`, then `message`, then treats everything
  else as a post.
- `apps/web/src/components/moderation/case-dialog.tsx`:
  - `CaseDialog` (line 125) renders `<CaseBody detail={caseQuery.data} />` only
    on success; on error it renders an alert with "Try again" (lines 154–168).
  - `CaseBody` (line 198) picks the card by `detail.target.kind` and always
    renders `ReportsSection` and `ActionsSection`.
  - `ActionsSection` (line 828) renders `DismissAction` when there is an open
    report.
  - `DismissAction` (line 1066) takes the ids from the target:

    ```tsx
      const caseTargetId =
        detail.target.kind === "message"
          ? (detail.target.message?.id ?? detail.target.evidence[0]?.snapshot.reportedMessageId ?? null)
          : detail.target.id;
      …
                resolve.mutate({
                  targetType: detail.target.kind,
                  targetId: caseTargetId,
    ```
  ```

  ```
- Messages live in `apps/web/messages/en.json` and `fr.json` (both must have
  the same keys). An existing precedent for this situation on a message case:
  `moderation_case_message_gone` — "The message was deleted along with its
  sender's account; the report's evidence stands below."

### Existing tests you will extend (and must keep passing)

- `packages/api/src/moderation.int.test.ts:1115-1123` — "is NOT_FOUND for a
  target that doesn't exist": a random id **with no reports** must still be a 404. This plan keeps that behaviour.
- `packages/api/src/moderation.int.test.ts:709-722` — "renders a case whose
  target row is gone with a null preview instead of failing": the queue-side
  precedent; it seeds an orphan report with the file's `seedReport` helper
  (line 113). Model the new API test on it.
- `packages/api/src/rest/rest-moderation.int.test.ts:606-622` — parses the case
  route's answer with `moderationCaseSchema`.
- `apps/web/src/components/moderation/case-dialog.test.tsx:348-…` —
  "CaseDialog — dismissing a case"; `renderCase` (line 29) seeds a case into
  the query cache. Model the new web test on it.

### Conventions that apply

- Vocabulary (`docs/product.md`): a **tombstone** is a post kept empty so a
  thread survives; a **purged** account is one hard-deleted after the grace
  period; a **case** is the set of reports about one target.
- REST responses are built from named fields in `wire.ts` and a test parses the
  result with the route's schema (`docs/architecture-target.md`, decision 4).
- Web: strict TypeScript, no hardcoded user-visible strings (Paraglide messages
  only), `apps/web/src/components/ui` is generator-owned (do not edit).
- Never hand-format: run `pnpm format`.

## Commands you will need

| Purpose                   | Command                                                                                                                                                                 | Expected on success            |
| ------------------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------ |
| Install                   | `pnpm install --frozen-lockfile`                                                                                                                                        | exit 0                         |
| Start the test Postgres   | `pnpm db:test:setup` (Docker)                                                                                                                                           | exit 0                         |
| One API integration file  | `pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation.int.test.ts`                                                                          | all pass                       |
| REST moderation file      | `pnpm --filter @my-tuums/api exec vitest run --project integration src/rest/rest-moderation.int.test.ts`                                                                | all pass                       |
| Regenerate the spec       | `pnpm openapi:generate`                                                                                                                                                 | exit 0, `openapi.json` changes |
| Regenerate the web client | `pnpm --filter @my-tuums/web api:generate`                                                                                                                              | exit 0                         |
| Web dialog test           | `pnpm --filter @my-tuums/web exec vitest run src/components/moderation/case-dialog.test.tsx`                                                                            | all pass                       |
| API compatibility         | `git show origin/main:packages/api/openapi.json > /tmp/base-openapi.json && bash scripts/check-api-compat.sh /tmp/base-openapi.json packages/api/openapi.json` (Docker) | exit 0                         |
| Formatting                | `pnpm format`                                                                                                                                                           | exit 0                         |
| Full gate                 | `pnpm verify`                                                                                                                                                           | exit 0                         |

## Scope

**In scope** (the only files you should modify):

- `packages/api/src/moderation-queue.ts`
- `packages/api/src/rest/moderation/contract.ts`
- `packages/api/src/rest/moderation/wire.ts`
- `packages/api/openapi.json` (generated — regenerate, do not hand-edit)
- `packages/api/src/moderation.int.test.ts`
- `packages/api/src/rest/rest-moderation.int.test.ts`
- `apps/web/src/api/generated/**` (generated — regenerate, do not hand-edit)
- `apps/web/src/api/rest-dates.ts`
- `apps/web/src/components/moderation/case-dialog.tsx`
- `apps/web/src/components/moderation/case-dialog.test.tsx`
- `apps/web/messages/en.json`, `apps/web/messages/fr.json`
- `apps/web/src/test/factories.ts` (only if a factory for the new variant is needed)
- `docs/product.md` (one sentence, Step 7)
- `advisor-plans/README.md` (status row)

**Out of scope** (do NOT touch, even though they look related):

- `resolveModerationCase` and every other moderation action — they already work.
- `loadPreviews` in `moderation-queue.ts` (the queue list): a null preview for a
  gone target is existing, tested behaviour.
- The message branch of `getModerationCase`.
- The account-deletion purge, the tombstone trigger and any migration.
- `scripts/native-openapi.jq` and the native generators, unless
  `pnpm test:native-openapi` fails (then STOP).
- `apps/web/src/api/rest-dates.ts` beyond the case-detail type and
  `hydrateCaseTarget` (a rewrite of that file was considered and rejected).

## Git workflow

- Branch: `agent/moderation-case-gone-target`, from the current release branch
  (`release/<version>`); if none is open, from `origin/main`.
- Commit per logical unit (server + spec; web). Message style: plain imperative
  sentence, e.g. `Hide a deactivated member from group chats; their messages read as a deleted account`.
- PRs target the release branch, never `main`. Do NOT push or open a PR unless
  the operator told you to.

## Steps

### Step 1: Reproduce the bug with a failing API test

In `packages/api/src/moderation.int.test.ts`, next to the existing
"is NOT_FOUND for a target that doesn't exist" test (line 1115), add one test
named for the behaviour, for example
`it("opens a case whose post or account is gone, with its reports and an unavailable target", …)`:

1. Create a reporter with `createTestUser()` and a moderator with the file's
   `moderatorUser()` helper.
2. Seed two orphan reports with the file's `seedReport` helper: one
   `("post", randomUUID(), "spam")` and one `("user", randomUUID(), "harassment")`
   (keep the two ids in variables).
3. For each, call `api.moderation.case(contextFor(mod), { targetType, targetId })`
   and assert: `result.target` equals `{ kind: "unavailable" }`,
   `result.reports` has length 1, `result.targetType` and `result.targetId`
   echo the input.
4. Clean up the way neighbouring tests in that `describe` do.

**Verify**: `pnpm db:test:setup && pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation.int.test.ts -t "is gone"`
→ the new test FAILS with `NOT_FOUND`.

### Step 2: Return an "unavailable" target instead of throwing

In `getModerationCase` (`packages/api/src/moderation-queue.ts`):

- Post branch: replace the `if (!targetPost) throw …` line with:

  ```ts
  if (!targetPost) {
    // No row, or an account tombstone (no author): the reports outlive the
    // target and must stay readable and closable (docs/product.md,
    // "Moderation records").
    if (reports.length === 0) {
      throw new AppError("NOT_FOUND", { message: "This post doesn't exist." });
    }
    return { kind: "unavailable" as const };
  }
  ```

- User branch: the same shape with the message `"This account doesn't exist."`.

Keep the inner join in the post branch: a tombstone has no author card to show,
so "unavailable" is the honest answer for it too.

**Verify**: `pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation.int.test.ts -t "is gone"`
→ the Step 1 test now PASSES (it calls the service directly, not the REST
mapping). `pnpm --filter @my-tuums/api typecheck` may fail at this point in
`packages/api/src/rest/moderation/wire.ts` or `packages/api/src/rest/moderation/routes.ts`, because the REST
mapping does not know the new `kind` yet; that is expected and Step 3 fixes it.

### Step 3: Add the variant to the contract and the wire mapping

- `packages/api/src/rest/moderation/contract.ts`: add a fourth member at the
  end of the `caseTarget` union:

  ```ts
    // The post or account is gone (purged, or an author-less tombstone); the
    // case is identified by the top-level targetType and targetId.
    z.object({ kind: z.literal("unavailable") }),
  ```

- `packages/api/src/rest/moderation/wire.ts`: add to `wireCaseTarget`:

  ```ts
      case "unavailable":
        return { kind: target.kind };
  ```

- Regenerate the spec: `pnpm openapi:generate`.

**Verify**:

- `pnpm --filter @my-tuums/api typecheck` → exit 0.
- `pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation.int.test.ts` → all pass, including the Step 1 test and the existing "is NOT_FOUND for a target that doesn't exist".
- `pnpm openapi:check` → exit 0.
- `git diff --stat packages/api/openapi.json` → the file changed, and
  `grep -c '"unavailable"' packages/api/openapi.json` ≥ 1.

### Step 4: Pin the REST answer

In `packages/api/src/rest/rest-moderation.int.test.ts`, in the test around
lines 606–622 that reads cases through the route, add one request for a case
whose target is gone: insert an orphan report (same approach as Step 1; use the
helpers that file already has for seeding reports, or a direct
`db.insert(report)` as `moderation.int.test.ts` does), call
`send(\`${moderation}/cases/post/${orphanId}\`, {}, moderator)`, parse it with
`success(…, moderationCaseSchema)`and assert`found.target`equals`{ kind: "unavailable" }`. Keep the existing 404 assertion for a random id with
no reports.

**Verify**: `pnpm --filter @my-tuums/api exec vitest run --project integration src/rest/rest-moderation.int.test.ts` → all pass.

### Step 5: Check API compatibility

Run the "API compatibility" command from the table.

**Verify**: exit 0. If it exits 1 (oasdiff calls the new union member
breaking), STOP and report the exact output: allowing a breaking change needs
the owner's `api-breaking` label, which is not yours to decide.

Also run `pnpm test:native-openapi` → exit 0.

### Step 6: Teach the web dialog the new variant

1. Regenerate the client: `pnpm --filter @my-tuums/web api:generate`.
2. `apps/web/src/api/rest-dates.ts`:
   - add `type UnavailableCaseTarget = Extract<GetModerationCase200Target, { kind: "unavailable" }>;`
     and export it like its neighbours;
   - widen `ModerationCaseDetail["target"]` and `hydrateCaseTarget`'s return
     type to include it;
   - in `hydrateCaseTarget`, return the target unchanged when
     `target.kind === "unavailable"`, **before** the code that treats the
     remainder as a post.
3. `apps/web/messages/en.json` and `fr.json`: add one key next to
   `moderation_case_message_gone`:
   - en: `"moderation_case_target_gone": "This post or account no longer exists. The reports below are what remains; close the case to finish it."`
   - fr: `"moderation_case_target_gone": "Cette publication ou ce compte n'existe plus. Il ne reste que les signalements ci-dessous ; classez le dossier pour le clore."`
4. `apps/web/src/components/moderation/case-dialog.tsx`:
   - In `CaseBody`, when `detail.target.kind === "unavailable"`, render a
     short notice with `m.moderation_case_target_gone()` where the target card
     would be. Reuse the `Alert`/`AlertTitle` components already imported in
     this file (as the error state at lines 154–168 does), without the
     destructive variant. `ReportsSection` and `ActionsSection` render as usual.
   - In `DismissAction`, take the ids from the case, not the target, for
     non-message cases:

     ```tsx
       const caseTargetId =
         detail.target.kind === "message"
           ? (detail.target.message?.id ?? detail.target.evidence[0]?.snapshot.reportedMessageId ?? null)
           : detail.targetId;
       …
                 resolve.mutate({
                   targetType: detail.targetType,
                   targetId: caseTargetId,
     ```

   - Fix any other place TypeScript now flags because `detail.target` has a
     fourth variant (`ActionsSection` needs no change: its three
     `kind === …` checks simply all miss, leaving only the Dismiss action).
5. `apps/web/src/components/moderation/case-dialog.test.tsx`: add one test in
   "CaseDialog — dismissing a case": seed a case with
   `{ targetType: "post", targetId: "gone-post", reports: [makeOpenReport()], appeals: [], target: { kind: "unavailable" } }`
   (build it from `makeModerationCaseDetail`'s common fields or inline),
   assert the notice text `m.moderation_case_target_gone()` is shown, click the
   `m.moderation_dismiss()` button, and assert the resolve call received
   `targetType: "post"`, `targetId: "gone-post"`, `outcome: "dismissed"`,
   following how the existing dismiss test asserts on `moderationApi`.

**Verify**:

- `pnpm --filter @my-tuums/web typecheck` → exit 0 (run `pnpm build` once first on a fresh clone).
- `pnpm --filter @my-tuums/web exec vitest run src/components/moderation/case-dialog.test.tsx` → all pass, including the new test.
- `grep -c '"moderation_case_target_gone"' apps/web/messages/en.json apps/web/messages/fr.json` → `1` for each file.

### Step 7: Say it in the product doc, format, run the gate

- `docs/product.md`, section "Moderation records" (around line 175): after the
  sentence "An unresolved report about a purged account or a tombstoned post
  stays in the moderation queue until a moderator resolves it, which starts its
  12-month clock.", add: "Its case opens with a notice that the target no
  longer exists, shows the reports, and can only be dismissed."
- Run `pnpm format`, then `pnpm verify`.

**Verify**: both exit 0; `pnpm docs:check` exits 0 (it is part of `verify`).

### Step 8: Look at it in a browser

The repo requires browser verification for UI changes (`AGENTS.md`, "Browser
inspection"). With the local app running (`README.md`, "agent-browser"), sign in
as a moderator, create a report about a post, delete that post's row (or use an
orphan report inserted into the local database), open the case from the queue,
and confirm: the notice shows, the report shows, Dismiss closes it and the case
leaves the queue. Save a screenshot under .github/screenshots/moderation-case-gone-target/.

**Verify**: the screenshot file exists and shows the notice above the report.
If you cannot run a browser, say so in your report instead of skipping silently.

## Test plan

- `packages/api/src/moderation.int.test.ts`: one new test (Step 1) — gone post
  and gone account both answer `target: { kind: "unavailable" }` with their
  reports. The existing no-reports 404 test stays.
- `packages/api/src/rest/rest-moderation.int.test.ts`: one added request
  (Step 4) — the route's answer parses with `moderationCaseSchema`.
- `apps/web/src/components/moderation/case-dialog.test.tsx`: one new test
  (Step 6.5) — notice shown, dismiss sends the case's own type and id.
- No browser spec: nothing here crosses the browser that the component test
  does not see (`TESTING_STRATEGY.md`).

## Done criteria

Machine-checkable. ALL must hold:

- [ ] `pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation.int.test.ts src/rest/rest-moderation.int.test.ts` → all pass
- [ ] `pnpm --filter @my-tuums/web exec vitest run src/components/moderation/case-dialog.test.tsx` → all pass
- [ ] `pnpm openapi:check` exits 0 and `grep -c '"unavailable"' packages/api/openapi.json` ≥ 1
- [ ] `bash scripts/check-api-compat.sh /tmp/base-openapi.json packages/api/openapi.json` exits 0
- [ ] `pnpm verify` exits 0
- [ ] `git status --short` shows only files from the in-scope list (plus the screenshot)
- [ ] `advisor-plans/README.md` status row for 007 updated

## STOP conditions

Stop and report back (do not improvise) if:

- The excerpts in "Current state" do not match the live code.
- The API compatibility check reports a breaking change (Step 5).
- `pnpm test:native-openapi` fails after the spec change.
- Making the web compile seems to need edits outside the in-scope list, or a
  change to how `resolveModerationCase` works.
- You find that a tombstoned post **should** show its remaining content to
  moderators (a product question this plan answers "no" to, because a tombstone
  has empty content and no author).

## Maintenance notes

- **For the reviewer**: check that a random id with no reports still answers
  404 (the route must not become an oracle that turns any id into a 200), and
  that the dismiss call uses the case's `targetType`/`targetId`.
- If a "user" or "post" case later needs to show a deleted target's last known
  state, the report's own snapshot (`snapshotContent`, already in `reports`) is
  where that evidence lives; do not resurrect target rows.
- The same `innerJoin(user, …)` exists in `loadPreviews` (queue list). It
  yields `preview: null` for these cases, which the queue already renders; if
  the queue ever needs a "target gone" label, it can read it from a null
  preview without a contract change.
- A reported **message** whose sender was purged already works through the
  message branch; nothing here changes it.
