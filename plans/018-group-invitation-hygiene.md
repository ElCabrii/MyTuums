# Plan 018: Hide dead and blocked group invitations from Message requests

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- packages/api/src/messages.ts packages/api/src/message-groups.ts packages/api/src/message-groups.int.test.ts docs/security.md docs/product.md`
> Other plans edit unrelated sentences of the two documents; any change to the two source files is
> a STOP condition until compared with "Current state".

## Status

- **Priority**: P2 · **Effort**: S · **Risk**: MED · **Depends on**: none · **Category**: bug + security
- **Findings**: F30, F34 in `plans/README.md` · **Planned at**: commit `0c17edd`, 2026-11-10
- **Owner decision applied (F34)**: an invitation whose inviter is blocked in either direction
  with the invitee is hidden from the invitee, silently. The inviter's call still succeeds, so the
  block is not revealed. Joining a group that contains a blocked account through another member's
  invitation keeps the documented confirmation flow.

## Why this matters

- **F30**: when the last joined member leaves a group, each pending invitation stays in the
  invitees' Message requests and request count, but joining is refused (a join needs at least one
  joined member, `packages/api/src/message-groups.ts:226`). The invitee sees a request that can
  only be declined.
- **F34**: the requests list and the request count exempt `kind = 'group'` rows from the block
  filter (`packages/api/src/messages.ts:771-777`, `:901`, `:924-935`), and `createGroup` / `invite`
  never check blocks. So an account the invitee has blocked can push a group name (up to 80
  characters of its choosing), its own name and avatar into the blocker's requests up to thirty
  times a day; the blocker cannot report it (`packages/api/src/moderation.ts:208-213` refuses
  reports across a block).

## Current state

- `packages/api/src/messages.ts:760-780` — the requests page query, filtered by
  `eq(conversationParticipant.userId, me)`, `status = 'pending'`, membership `joined|invited`, and
  the condition `(conversation.kind = 'group' or not blockedBetween(me, otherOfConversation(me)))`.
- `packages/api/src/messages.ts:895-940` — the unread/request count; the request part counts the
  same pending rows with the same group exemption (read the exact lines before editing).
- `packages/db/src/schema/app.ts:1217-1218` — `conversation_participant.invited_by` and
  `invited_at` record who invited whom (`message-groups.ts` sets `invitedBy: me`).
- `blockedBetween(a, b)` is the existing SQL helper used in both queries.
- Tests: `packages/api/src/message-groups.int.test.ts` (block confirmation, invitation budgets,
  ten-member race) — use its setup helpers.

## Steps

### Step 1: Failing tests

In `packages/api/src/message-groups.int.test.ts` add:

1. "the last member leaving retires the group's pending invitations from requests": A creates a
   group inviting B; A leaves; B's `message.requests` no longer lists it and the request count
   does not include it.
2. "an invitation from a blocked inviter is hidden from the invitee": B blocks A; A creates a group
   inviting B (the call succeeds); B's requests list and count do not show it. Repeat with A
   blocking B.
3. "an invitation from an unblocked member still shows when another member is blocked": B blocked C;
   A (not blocked) invites B to a group containing C → B sees the invitation, and joining still
   requires confirmation as today.

**Verify**: `pnpm db:test:setup`, then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/message-groups.int.test.ts`
→ tests 1 and 2 FAIL, test 3 passes.

### Step 2: Filter both queries

For group rows, require (a) at least one joined participant:
`exists (select 1 from conversation_participant j where j.conversation_id = <conversation.id> and j.membership = 'joined')`,
and (b) no block in either direction between the viewer and `conversationParticipant.invitedBy`
when it is not null. Apply the same two conditions in the requests list and in the request count,
so the badge never counts what the list hides. Keep the one-to-one branch unchanged.

**Verify**: the Step 1 command → all tests in the file pass; then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/messages.int.test.ts` → all
pass.

### Step 3: Document

Add one sentence each to `docs/security.md` ("Group messaging membership") and `docs/product.md`
(group invitations): invitations from an account blocked in either direction are not shown, and a
group with no joined members drops out of Message requests.

**Verify**: `pnpm docs:check` → no new problem.

## Scope

**In scope**: `packages/api/src/messages.ts` (the two queries), `packages/api/src/message-groups.int.test.ts`,
the two document sentences.

**Out of scope**: `createGroup`, `invite`, `join`, `depart` behaviour; the invitation budgets;
moderation report rules; any migration.

## Done criteria

- [ ] Both integration files pass with the three new tests
- [ ] Lint, typecheck, format and docs checks pass; no files outside scope changed

## STOP conditions

- `invited_by` can be null for rows the requests list shows (for example rows created by
  `createGroup`): handle null as "no inviter block" and note it; STOP only if the column is absent.
- A test asserts that blocked-inviter invitations appear — that would be a recorded decision.
