# Plan 026: Define the user-card projection once and pin that it carries no email

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving on. If a STOP condition occurs, stop and report — do
> not improvise.
>
> **Drift check (run first)**: plans 005 and 011 change `packages/api/src/posts.ts`,
> `packages/api/src/moderation.ts`, `packages/api/src/moderation-queue.ts`; that is expected. Read
> each select site named below in the live code before editing it.

## Status

- **Priority**: P2 · **Effort**: S–M · **Risk**: LOW · **Depends on**: plans 005 and 011 landed
- **Category**: tests + tech-debt · **Findings**: F17 in `plans/README.md`
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

`publicUserColumns` (`packages/api/src/users.ts:56-66`) is the privacy-pinned profile projection,
but the narrower author card `{ id, name, username, displayUsername, image }` has no definition: it
is hand-picked at about 17 select sites across `posts.ts`, `messages.ts`, `notifications.ts`,
`moderation-queue.ts` and `moderation.ts`, and no procedure declares an output schema, so each
select _is_ the response contract. `TESTING_STRATEGY.md` critical behaviour 10 ("no email address
reaches ... an RPC response") is pinned for profiles and search only; messaging and notification
projections have no such test.

## Current state

- `packages/api/src/users.ts:53-66` — `publicUserColumns` and its comment.
- Find the card sites: `git grep -n "displayUsername: .*\.displayUsername" -- packages/api/src`;
  the audit counted `posts.ts:612-618`, `:1122-1128`, `:1325`, `:1415`; `messages.ts:679-685`,
  `:748-754`, `:821-825`, `:1105-1109`; `notifications.ts:177-183`; `moderation-queue.ts:407-413`,
  `:471`, `:740-744`, `:775`, `:798`; `moderation.ts:101-108` (adds `role`), `:553-566` (aliased
  tables). Some sites use aliased tables, so the helper must accept a table.
- The pinned key-set test to copy: `packages/api/src/users.int.test.ts:29-74`.

## Steps

1. Add `export function userCardColumns(u = user)` beside `publicUserColumns` returning exactly
   `{ id, name, username, displayUsername, image }` for the given (possibly aliased) table, and a
   unit or integration test that pins its key set.
2. Replace the hand-written card selects one module per commit (spread the helper; keep any extra
   column a site adds, such as `role`). The inferred router types flow to the web client, so
   `pnpm typecheck` catches an accidental shape change.
3. Add one integration test (in `packages/api/src/messages.int.test.ts` or a new
   packages/api/src/privacy-projection.int.test.ts): two accounts with a message request, an
   accepted conversation and a notification between them; call the read procedures that describe
   the other account (`message.requests`, `message.conversations`, `message.thread`,
   `notification.list`) and assert the serialized results contain neither that account's email nor
   the keys `email` / `emailVerified`.

**Verify** after each step: `pnpm db:test:setup` once, then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/users.int.test.ts src/messages.int.test.ts src/notifications.int.test.ts src/posts.int.test.ts src/moderation.int.test.ts`
→ all pass; `pnpm typecheck` → exit 0.

## Scope

**In scope**: `packages/api/src/users.ts` and the select sites in the five modules named above,
plus the tests.

**Out of scope**: `publicUserColumns` itself; any response field added or removed; the moderation
queue's deliberate narrow projection (`moderation-queue.ts:647-651`) beyond using the helper.

## Done criteria

- [ ] `git grep -c "displayUsername: .*\.displayUsername" -- packages/api/src` is reduced to the
      helper's own definition (plus any site you documented as intentionally different)
- [ ] The integration files above and `pnpm typecheck`, lint, format, docs pass
- [ ] No files outside scope changed

## STOP conditions

- A site's projection differs from the card in a way clients depend on (an extra or missing column).
- The email-absence test finds an email in a response: a live leak — report immediately.
