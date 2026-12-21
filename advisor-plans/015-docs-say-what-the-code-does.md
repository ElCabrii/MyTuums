# Plan 015: The documents no longer state six things the code contradicts

> **Executor instructions**: Follow the steps in order and run every
> verification. Each item is a small text edit; verify each claim against the
> code before changing the text. If a STOP condition occurs, stop and report.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- plans TRD.md docs/security.md docs/architecture-target.md packages/api/src/rate-limit.ts packages/api/src/visibility.ts`

## Status

- **Priority**: P3 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: docs
- **Planned at**: commit `132fd0b`, 2026-12-20

## Why this matters

Agents and people plan from these documents (`AGENTS.md` makes `TRD.md` and the
context files the source of truth). Each item below is a statement that is now
false; the worst one tells a native-app developer that an API call exists which
was removed before release.

## Items (file, what it says, what is true, how to check)

1. `plans/006-native-apps.md:22` says "`POST` and `DELETE /api/v1/me/deletion`
   work with a bearer token". Only `POST` exists; `TRD.md` (2026-12-20) records
   that `DELETE /api/v1/me/deletion` was removed before release and that
   signing in is the only way to cancel. Check:
   `grep -n '"/api/v1/me/deletion"' -A3 packages/api/openapi.json` shows only `post`.
   Fix the sentence.
2. `plans/README.md` lists plan 006 with status `TODO`. In
   `plans/006-native-apps.md`, steps 1, 2, 6 and 8 are marked done. Change the
   status to say which steps are done and which remain (3 Sign in with Apple,
   4 links and passkeys, 5 notifications, 7 safe changes — check step 7 against
   `.github/workflows/api-compat.yml`, which already blocks breaking API
   changes: if it does what step 7 asks, mark step 7 done in the plan file too
   — and 9 live updates). Keep "needs owner's OK".
3. `TRD.md:10-11`: "The approved baseline is `main` at `c42a723`, before REST.
   The API contract below tracks the migration on the release/0.9.0 branch."
   The migration is finished and released. Replace with one sentence saying the
   document describes `main` as released (do not name a commit that will go
   stale again).
4. `TRD.md`, section "Open questions": two dated decision entries
   ("2026-12-19 — Native clients decode unknown error codes…" and
   "2026-12-19 — Native sessions last 30 days sliding…") sit below the open
   questions. Move both, unchanged, into "Decisions log" in date order with the
   other 2026-12-19 entries. Also remove the open question "Is REST/OpenAPI
   still the intended long-term API contract?" only if the Decisions log
   already answers it (the 2026-12-12 "Record existing architecture" entry
   records REST/OpenAPI as the target) — if you remove it, say so in the PR's
   `TRD.md changes (needs approval)` section.
5. `docs/security.md:604-607` says a private profile's "search rows" are hidden
   from non-followers. `docs/product.md:575` says "Private accounts appear in
   user search and the typeahead like any other account — only their posts are
   hidden from non-followers", and the code agrees
   (`packages/api/src/search.ts:61` filters with `visibleUser` only). Fix
   `docs/security.md` to match, and fix the comment on `privateUserHiddenOf` at
   `packages/api/src/visibility.ts:158` ("(lists, search)" → what it is really
   used for: check its callers with `grep -rn "privateUserHidden" packages/api/src`).
6. `packages/api/src/rate-limit.ts:292` comment: "Requesting or cancelling an
   account deletion." There is no cancel call. Reword to "Requesting".
7. `docs/architecture-target.md` says "Delete this page when the last plan is
   done" and its table shows every row done except native apps. Leave it (plan
   006 is still open); only fix a statement in it if it is false.

## Scope

**In scope**: exactly the files named in the items, plus fixes that
`pnpm docs:check` demands as a consequence.

**Out of scope**: `advisor-plans/**` (the team lead maintains it), rewriting or
restructuring any document, renaming `RPC_*` identifiers or the `RPC_TARGET`
variable (another plan), behaviour changes of any kind.

## Steps

1. For each item, run its check, then make the edit.
2. `pnpm format`, `pnpm docs:check`.
   **Verify**: exit 0.
3. Run the repo gate your operator specified.

## Done criteria

- [ ] `grep -n "DELETE /api/v1/me/deletion" plans/006-native-apps.md` → no match claiming it works
- [ ] `grep -n "c42a723" TRD.md | head -1` → no longer in "Purpose & scope"
- [ ] in `TRD.md`, nothing follows the "Open questions" list except open questions
- [ ] `grep -n "search rows" docs/security.md` → no match
- [ ] `pnpm docs:check` and `pnpm format:check` exit 0
- [ ] the PR body has a `TRD.md changes (needs approval)` section

## STOP conditions

- A check shows the document is right and this plan is wrong: skip that item
  and report it.
- An edit would change a recorded decision's meaning rather than its placement.
