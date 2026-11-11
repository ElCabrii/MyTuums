# Plan 013: Correct the agent-facing statements the code contradicts

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- docs/security.md docs/architecture.md docs/product.md TESTING_STRATEGY.md scripts/check-docs.ts`
> Plans 005 and 011 edit other sentences of `docs/security.md` and `docs/product.md`; those are
> expected. Re-read each sentence this plan quotes before replacing it; if one no longer matches,
> treat it as a STOP condition for that sentence only.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none (run before plan 014, which owns the `DATABASE_URL` statements)
- **Category**: docs
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

This repository is built to be worked on by agents: `AGENTS.md` sends every task through
`CONTEXT.md` and the documents it routes to, `TESTING_STRATEGY.md` lists the critical behaviours
"the suite exists for", and `pnpm docs:check` exists to keep documents truthful. Several statements
in those documents now contradict the code. An agent that defends critical behaviour 4 as written
would re-impose a blanket 401 on `/media` and break public permalink media; one that reads the
security document's lock description would look for row locks D1 does not have; one looking for
the redirect rule by its documented name finds nothing. And `pnpm docs:check`, the command the
verification matrix gives for documentation changes, fails on a fresh clone before any build. This
plan corrects each statement to what the code does, and makes `docs:check` pass on a fresh clone.
Documentation and the checker's allowlist only — no behaviour changes.

## Current state

Each item: the stale text (quoted), and the code that contradicts it.

1. `docs/security.md:207-212` (Redirects): "`sanitizeRedirect` in `apps/web/src/lib/redirect.ts`
   accepts only a value that starts with a single `/`, contains no whitespace, is at most 2048
   characters, and does not point back at an auth page." The function is
   `sanitizeDestination` (`apps/web/src/lib/redirect.ts:22`); it also refuses any backslash
   (`redirect.ts:26-29`, because browsers treat `\` as `/` in special URLs).
2. `docs/security.md:544-557` (Moderation authority): "Every effect — forward and inverse — reads
   its guard `FOR UPDATE` inside its own transaction ..." and "Appeal intake and manual reversal
   lock the contested `moderation_action` row before touching appeals. Holding that stable row
   ...". D1 is SQLite: there is no `FOR UPDATE` and no row lock. The code evaluates each guard
   inside the same D1 batch as its writes, and D1 serializes the batch
   (`docs/architecture.md:420-426`; for example `packages/api/src/appeal-review.ts:141-160`,
   `packages/api/src/moderation-user.ts:59-62`). `restoreRoleEffect` and `setRoleEffect` exist
   (`packages/api/src/moderation-actions.ts:116`, `:132`); keep those names.
3. `docs/architecture.md:229-231`: "`VITE_SOCIAL_PROVIDERS`, which Vite inlines into the bundle
   **at build time** — inside the Docker build, via `ARG`." There is no Docker application build
   any more (`CI no longer builds a Node image`, `docs/architecture.md:633`); the value comes from
   the deployment environment: the deploy jobs set `VITE_SOCIAL_PROVIDERS` and
   `VITE_GOOGLE_CLIENT_ID` (`.github/workflows/ci.yml`, `.github/workflows/ci-fast.yml`, the
   `Deploy the verified Cloudflare stack` steps) for `pnpm --filter @my-tuums/db deploy:preview`.
4. `TESTING_STRATEGY.md:42-44` (critical behaviour 4): "... `/media` demands a session before it
   parses a key." Since 0.4.0 `/media` is session-optional: an anonymous caller is authorized per
   key as a null viewer (no owner exemption, no moderator bypass), and a presented session that
   cannot be read fails closed with 503 (`docs/security.md:421-428`;
   `apps/server/src/worker-request-handler.ts:263-279`).
5. `TESTING_STRATEGY.md:117-133` — the table "what is currently there and why" lists 22 of the 34
   specs in `e2e/tests/specs/`. Missing: `action-bar`, `analytics-consent`, `changelog`, `games`,
   `games-favorites`, `message-groups`, `message-hold`, `message-media`, `messages`,
   `responsiveness`, `video-player`, `video-upload`. Reasons from their own headers, to confirm by
   reading each file: action-bar — hit areas are a CSS composition only a real viewport can see;
   analytics-consent — a real browser emits no analytics event before opt-in; games — the public
   directory driven as an anonymous visitor; games-favorites — the favorite journey across pages;
   message-groups — live membership changes reconcile two open panes without a reload;
   message-media — canvas to multipart, MediaRecorder to audio playback, tus to a processing
   message; messages — a first message landing as a request across two sessions;
   video-upload — the composer preflight reads real container metadata and uploads resumably.
   `changelog`, `message-hold`, `responsiveness` and `video-player` have no header comment; read
   them and state the browser-only property each proves (touch timing on a mobile viewport, layout
   at real widths, media-element playback ownership, the version-change dialog).
6. `docs/product.md:38-39`: "OAuth sign-ups ... `/welcome` claims both before the account can be
   used, then offers two-factor once." The offer is dormant: nothing raises `offerTwoFactorAtom`
   since issue #172 (`apps/web/src/atoms/onboarding.ts:17-31`); two-factor is offered from Settings.
7. `docs/product.md:10-12`: "**The site is private with one public surface** — everything except
   the auth/legal pages and the `/post/<id>` permalinks requires a session". The game directory is
   public too (`docs/product.md:492-493`: "Both are open to signed-out visitors";
   `docs/security.md:50`).
8. `docs/product.md:85-86`: "there is no trending, no tag ranking, no suggested tags and no tag
   follow" — while `:510-512` says the composer suggests a game's full key for a partial tag. The
   first sentence means recommended tags; say so.
9. `pnpm docs:check` on a fresh clone reports
   `CONTEXT.md: code span apps/branding/src/paraglide names a path that does not exist`: the
   directory is generated by the branding build (listed in `CONTEXT.md` "Generated files"), but
   `GENERATED_PATHS` in `scripts/check-docs.ts:156-162` lists only `apps/web/src/paraglide`
   (`ABSENT_PATH_ALLOWLIST` is built from it at line 165). CI passes only because it builds first.

## Commands you will need

| Purpose    | Command                                | Expected on success                                 |
| ---------- | -------------------------------------- | --------------------------------------------------- |
| Docs check | `pnpm docs:check`                      | `docs:check — N Markdown files, no problems found.` |
| Format     | `pnpm format` then `pnpm format:check` | exit 0                                              |
| Full gate  | `pnpm verify`                          | exit 0                                              |

## Scope

**In scope** (the only files you should modify):

- `docs/security.md` (items 1 and 2 only)
- `docs/architecture.md` (item 3 only)
- `TESTING_STRATEGY.md` (items 4 and 5 only)
- `docs/product.md` (items 6–8 only)
- `scripts/check-docs.ts` (item 9: one array entry)

**Out of scope** (do NOT touch, even though they look related):

- Every statement about `DATABASE_URL` or the "database import throws" mechanism
  (`CONTEXT.md:72-77`, `TESTING_STRATEGY.md:83-86`, `packages/api/CONTEXT.md:849-852`) — owned by
  `plans/014-lint-browser-safe-import-boundary.md`.
- Deleting or trimming any browser spec. If a missing spec has no browser-only reason, list it in
  your report instead.
- The historical migration records `docs/cloudflare-*.md`.

## Git workflow

- Branch: `advisor/013-correct-stale-agent-docs`
- Commit style: conventional, e.g. `docs: correct statements the code contradicts`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Make the checker pass on a fresh clone

Add `"apps/branding/src/paraglide",` to `GENERATED_PATHS` in `scripts/check-docs.ts`, directly
after `"apps/web/src/paraglide",`.

**Verify**: on a checkout where the branding Paraglide output does not exist (it is git-ignored;
`ls apps/branding/src/paraglide` fails), `pnpm docs:check` → "no problems found".

### Step 2: Security document

- Item 1: rename `sanitizeRedirect` to `sanitizeDestination` and add "contains no backslash" to
  the rule list.
- Item 2: rewrite the two bullets so they describe guarded D1 batches: each effect's guard is
  evaluated inside the same D1 batch as its writes, D1 serializes the batch, so of two concurrent
  restores only one can pass and log; the role overturn re-checks the contested grant inside the
  batch (`restoreRoleEffect`); appeal intake and manual reversal guard on the contested action's
  current state inside their batches. Keep the warning that moving a guard out of the batch
  re-opens the race.

**Verify**: `pnpm docs:check` → no problems.

### Step 3: Architecture, testing strategy, product

- Item 3: replace "inside the Docker build, via `ARG`" with "from the deployment environment
  (`VITE_*` values the deploy jobs pass to the ordered deployment command)".
- Item 4: rewrite the end of critical behaviour 4 to the current rule (see Current state).
- Item 5: add one table row per missing spec, in the table's existing two-column format, grouping
  related specs as the existing rows do.
- Items 6–8: correct the three product sentences (dormant 2FA offer reachable from Settings; the
  game directory as the second public surface; "no recommended tags" with a pointer to the
  composer's game-key suggestions).

**Verify**: `pnpm docs:check` → no problems;
`for s in $(ls e2e/tests/specs | sed 's/\.spec\.ts$//'); do grep -q "\`$s\`" TESTING_STRATEGY.md || echo "missing: $s"; done`
→ prints nothing.

### Step 4: Format and full gate

**Verify**: `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- No tests: documentation only, plus one allowlist entry in the docs checker, whose own inline
  self-tests run on every `pnpm docs:check`.
- The shell loop in Step 3 is the check that the spec table is complete.

## Done criteria

- [ ] `pnpm docs:check` reports no problems, with and without a branding build present
- [ ] `git grep -n "sanitizeRedirect" -- docs` prints nothing
- [ ] `git grep -n "FOR UPDATE" -- docs/security.md` prints nothing
- [ ] `git grep -n "via \`ARG\`" -- docs/architecture.md` prints nothing
- [ ] `git grep -n "demands a session before it parses a key" -- TESTING_STRATEGY.md` prints nothing
- [ ] The Step 3 loop prints nothing
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- A quoted sentence no longer exists in the live document (another plan may have rewritten it).
- Correcting a statement would require stating a behaviour you cannot confirm from the code paths
  cited in Current state.
- A spec in `e2e/tests/specs/` has no browser-only reason you can state — report its name.

## Maintenance notes

- A cheap follow-up: teach `scripts/check-docs.ts` to fail when a file in `e2e/tests/specs/` is
  missing from `TESTING_STRATEGY.md`'s table, so the table cannot drift again.
- Reviewers: check every rewritten sentence against the code reference given in Current state;
  this plan must not change behaviour or tests.
