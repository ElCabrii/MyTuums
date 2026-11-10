# Plan 001: Bound the display name on the server and in both forms

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- packages/auth/src/rules.ts packages/auth/src/profile.ts packages/auth/src/index.ts apps/web/src/lib/auth-validation.ts apps/web/src/lib/auth-error-message.ts apps/web/messages/en.json apps/web/messages/fr.json packages/api/src/account-rules.test.ts packages/api/src/auth.int.test.ts apps/web/src/lib/auth-validation.test.ts`
> If any of these changed since this plan was written, compare the "Current state" excerpts
> against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

The display name (`user.name`) has no length bound anywhere on the server. Better Auth 1.6.25
accepts `name: z.string()` at sign-up and any key/value pair at update-user, and this repository's
user hooks validate the bio, images and preferences but never the name. One account can therefore
store a display name close to the 1 MiB auth request cap, and every response that joins that
account — feed rows, threads, search results, DM lists, notifications, group member arrays and the
moderation queue — repeats it once per row, for every viewer. The team already recognised this
exact amplification for `image`/`bannerImage` and bounded those (`packages/auth/CONTEXT.md`, "
`image`/`bannerImage` provider URLs are bounded"); the name rides the same joins. After this plan,
the name is bounded at 50 UTF-16 code units: update-user refuses a longer one, sign-up shortens an
over-long provider- or API-supplied name instead of failing, and both browser forms explain the
limit before submitting.

## Current state

- `packages/auth/src/rules.ts` — the one browser-safe module holding every account rule (handle,
  date of birth, bio, preferences, rejection strings). It has **no imports and must not gain any**
  (its header explains why). The bio rule is the pattern to copy, at lines 318–339:

```ts
// --------------------------------------------------------------------------
// Bio
// --------------------------------------------------------------------------

/**
 * Short enough to stay a one-line strapline rather than a second post.
 *
 * Counted in UTF-16 code units rather than grapheme clusters, matching what
 * `String.length` gives the enforcing hook. An emoji costing two is a rough
 * edge, but it is one both the counter and the check share — which is the
 * property that matters.
 */
export const BIO_MAX_LENGTH = 160;

/** Rejection for a bio over {@link BIO_MAX_LENGTH}. */
export const BIO_TOO_LONG_MESSAGE = "Your bio must be 160 characters or fewer.";

/** Whether a bio fits. Callers decide whether to trim first — the two sides differ, deliberately. */
export function isBioWithinLimit(bio: string): boolean {
  return bio.length <= BIO_MAX_LENGTH;
}
```

- `packages/auth/src/profile.ts` — the Better Auth hook for editable profile fields.
  `ProfileFieldWrite` (lines 50–58) lists `bio`, `image`, `bannerImage`, `imageOriginal`,
  `bannerImageOriginal`, `themePreference`, `localePreference` — no `name`. The hook body
  (lines 154–172) starts:

```ts
export function validateProfileFieldsHook(user: ProfileFieldWrite): Promise<void> {
  // Measured untrimmed, unlike the browser's counterpart: what this hook is
  // about to store is exactly what arrived, so that is what has to fit.
  if (!isBlank(user.bio)) {
    const bio = stringFieldValue(user.bio);
    if (bio === null || !isBioWithinLimit(bio)) {
      throw new APIError("BAD_REQUEST", { message: BIO_TOO_LONG_MESSAGE });
    }
  }

  assertProviderImage(user.image);
```

`isBlank` and `stringFieldValue` are local helpers defined at lines 60–68 of the same file.

- `packages/auth/src/index.ts` — composes the hooks. `validateUserWrite` (lines 47–67) runs the
  date-of-birth and profile hooks and returns `{ data: { username, displayUsername } }` when a
  handle is written, else `{ data: {} }`. `validateUserCreate` (lines 78–85) is the create hook:

```ts
const validateUserCreate = async (
  user: AuthUserWrite & Parameters<typeof validateLegalAcceptanceHook>[0],
  context: Parameters<typeof validateLegalAcceptanceHook>[1],
): ReturnType<typeof validateUserWrite> => {
  const normalized = await validateUserWrite(user);
  await validateLegalAcceptanceHook(user, context);
  return normalized;
};
```

The hooks are registered at lines ~297–318: `create: { before: validateUserCreate, after: ... }`
and `update: { before: validateUserWrite }`. `AuthUserWrite` (lines 41–45) is built from the
parameter types of `validateDateOfBirthHook` and `validateProfileFieldsHook`, so adding `name` to
`ProfileFieldWrite` adds it to `AuthUserWrite`.

- `apps/web/src/lib/auth-validation.ts:115-118` — the browser rule shared by `/register` and the
  profile editor (`apps/web/src/atoms/profile-edit.ts:34`):

```ts
export function validateDisplayName(rawName: string): string | null {
  if (!rawName.trim()) return "Display Name is required.";
  return null;
}
```

`validateBio` just below it (lines 128–130) shows the client convention: trim, then measure with
the shared predicate from `@my-tuums/auth/rules`.

- `apps/web/src/lib/auth-error-message.ts` — maps each English server/client rule string to a
  translated message. Entry pattern (line 28):
  `"Your bio must be 160 characters or fewer.": () => m.validation_bio_length(),`
- `apps/web/messages/en.json:172` and `apps/web/messages/fr.json:172` — the bio strings
  (`"validation_bio_length"`). The `m.*` functions are generated from these JSON files by Paraglide
  at build time; never hand-edit generated output under `apps/web/src/paraglide`.
- Tests to copy:
  - `packages/api/src/account-rules.test.ts:227-241` — `describe("bio limit", ...)` unit tests of
    the rules module (runs in the database-less unit project).
  - `packages/api/src/auth.int.test.ts:918-931` — `it("rejects a bio over the limit and accepts one
exactly at it", ...)` inside `describe("profile field rules")`, using the file's `signUp()`
    helper (line 127) and `auth.api.updateUser({ body, headers })`.
  - `packages/api/src/auth.int.test.ts:82-125` — `signUpBody(overrides)` builds a sign-up body with
    `name: "Vitest User"`; tests may mutate the returned `body` before calling
    `auth.api.signUpEmail({ body })`. `db` and the `user` table are already imported (lines 1, 23).
  - `apps/web/src/lib/auth-validation.test.ts:38` — the existing display-name test constants.

Conventions: the rules module states a rule once (constant + message + predicate); the hook turns a
violation into `APIError("BAD_REQUEST", { message })` with the exact English string; the browser
measures the trimmed value, the hook the stored value; the web error table is keyed by the exact
English string. TypeScript strict; never disable a lint rule.

## Commands you will need

| Purpose                | Command                                                                                  | Expected on success |
| ---------------------- | ---------------------------------------------------------------------------------------- | ------------------- |
| Install                | `pnpm install`                                                                           | exit 0              |
| Build (generates i18n) | `pnpm build`                                                                             | exit 0              |
| Rules unit tests       | `pnpm --filter @my-tuums/api exec vitest run --project unit src/account-rules.test.ts`   | all pass            |
| Test database          | `pnpm db:test:setup`                                                                     | exit 0              |
| Auth integration tests | `pnpm --filter @my-tuums/api exec vitest run --project integration src/auth.int.test.ts` | all pass            |
| Web validation tests   | `pnpm --filter @my-tuums/web exec vitest run src/lib/auth-validation.test.ts`            | all pass            |
| Lint / types           | `pnpm lint` then `pnpm typecheck`                                                        | exit 0              |
| Format                 | `pnpm format` then `pnpm format:check`                                                   | exit 0              |
| Full gate              | `pnpm verify`                                                                            | exit 0              |

Run everything from the repository root on Node 24 (`.nvmrc`) with pnpm 12.

## Scope

**In scope** (the only files you should modify):

- `packages/auth/src/rules.ts`
- `packages/auth/src/profile.ts`
- `packages/auth/src/index.ts`
- `apps/web/src/lib/auth-validation.ts`
- `apps/web/src/lib/auth-error-message.ts`
- `apps/web/messages/en.json`, `apps/web/messages/fr.json`
- `packages/api/src/account-rules.test.ts`, `packages/api/src/auth.int.test.ts`,
  `apps/web/src/lib/auth-validation.test.ts`
- `packages/auth/CONTEXT.md` (one bullet, Step 5)

**Out of scope** (do NOT touch, even though they look related):

- `image`/`bannerImage` validation in `packages/auth/src/profile.ts` — plan 010
  (`plans/010-refuse-client-avatar-urls.md`) changes it; do not combine the two.
- The handle rules (`USERNAME_*`) — a separate, already-enforced rule.
- Any database migration or CHECK constraint. Existing long names are grandfathered: an update that
  does not include `name` must keep passing.
- Generated Paraglide output under `apps/web/src/paraglide` — regenerated by `pnpm build`.

## Git workflow

- Branch: `advisor/001-bound-display-name`
- Commit per step or logical unit, conventional-commit style as in `git log` (for example
  `fix(auth): bound the display name length`; the repository uses `feat:`, `fix:`, `ci:`).
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: State the rule once in `packages/auth/src/rules.ts`

Add a "Display name" section directly above the "Bio" section, with no new imports:

```ts
/**
 * Long enough for a full name, short enough that every feed row, thread and
 * DM list repeating it stays cheap. Counted in UTF-16 code units, like the bio.
 */
export const NAME_MAX_LENGTH = 50;

/** Rejection for a display name over {@link NAME_MAX_LENGTH}. */
export const NAME_TOO_LONG_MESSAGE = "Your display name must be 50 characters or fewer.";

/** Whether a display name fits. Callers decide whether to trim first. */
export function isNameWithinLimit(name: string): boolean {
  return name.length <= NAME_MAX_LENGTH;
}

/**
 * A name shortened to the bound, for the create path only (OAuth and One Tap
 * sign-ups must not fail on a long provider name). Never ends on half of a
 * surrogate pair.
 */
export function truncateName(name: string): string {
  if (isNameWithinLimit(name)) return name;
  const cut = name.slice(0, NAME_MAX_LENGTH);
  return /[\uD800-\uDBFF]$/.test(cut) ? cut.slice(0, -1) : cut;
}
```

Add `describe("display name limit", ...)` to `packages/api/src/account-rules.test.ts`, modelled
on `describe("bio limit")`: empty and exactly-50 pass, 51 fails; `truncateName` returns a short
name unchanged, returns exactly 50 units for a long ASCII name, and returns 49 units when the 50th
unit would be the first half of an emoji (e.g. `"x".repeat(49) + "😀"`); and the message contains
`String(NAME_MAX_LENGTH)` (pattern: the existing `rejection messages` test at line 300).

**Verify**: `pnpm --filter @my-tuums/api exec vitest run --project unit src/account-rules.test.ts`
→ all pass, including the new cases.

### Step 2: Enforce it on update in `packages/auth/src/profile.ts`

1. Add `name?: BetterAuthFieldValue;` to `ProfileFieldWrite`.
2. Import `isNameWithinLimit` and `NAME_TOO_LONG_MESSAGE` from `"./rules.js"` beside the existing
   bio imports.
3. In `validateProfileFieldsHook`, directly after the bio block, add the same shape:

```ts
if (!isBlank(user.name)) {
  const name = stringFieldValue(user.name);
  if (name === null || !isNameWithinLimit(name)) {
    throw new APIError("BAD_REQUEST", { message: NAME_TOO_LONG_MESSAGE });
  }
}
```

Measure the untrimmed value (same comment as the bio block). Absence must stay a pass.

**Verify**: `pnpm --filter @my-tuums/auth typecheck` → exit 0.

### Step 3: Shorten instead of refusing on create in `packages/auth/src/index.ts`

Change `validateUserCreate` so the create path truncates before validating, and returns the
shortened name in `data` only when it changed:

```ts
const name = typeof user.name === "string" ? truncateName(user.name) : user.name;
const normalized = await validateUserWrite({ ...user, name });
await validateLegalAcceptanceHook(user, context);
return name === user.name ? normalized : { data: { ...normalized.data, name } };
```

Import `truncateName` from `"./rules.js"`. Do not change `validateUserWrite` or the
`update: { before: validateUserWrite }` registration: updates must refuse, not shorten.

**Verify**: `pnpm typecheck` → exit 0.

### Step 4: Pin the server behaviour in `packages/api/src/auth.int.test.ts`

Inside `describe("profile field rules")`, add two tests modelled on the bio test:

1. `it("rejects a display name over the limit and accepts one exactly at it", ...)`:
   `auth.api.updateUser({ body: { name: "x".repeat(NAME_MAX_LENGTH + 1) }, headers })` rejects
   with exactly `"Your display name must be 50 characters or fewer."`; `"x".repeat(NAME_MAX_LENGTH)`
   resolves.
2. `it("shortens an over-long name at sign-up instead of refusing the account", ...)`: build
   `const { email, body } = signUpBody({});`, set `body.name = "x".repeat(NAME_MAX_LENGTH + 25)`,
   call `await auth.api.signUpEmail({ body })`, then read
   `db.select({ name: user.name }).from(user).where(eq(user.email, email))` and expect
   `"x".repeat(NAME_MAX_LENGTH)`.

Import `NAME_MAX_LENGTH` from `@my-tuums/auth/rules` (the file already imports from it at
lines 16–21).

**Verify**: `pnpm db:test:setup` → exit 0; then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/auth.int.test.ts` → all
pass, including the two new tests.

### Step 5: Tell the browser forms, and translate the message

1. In `apps/web/src/lib/auth-validation.ts`, extend `validateDisplayName`:

```ts
export function validateDisplayName(rawName: string): string | null {
  const name = rawName.trim();
  if (!name) return "Display Name is required.";
  return isNameWithinLimit(name) ? null : NAME_TOO_LONG_MESSAGE;
}
```

importing both from `@my-tuums/auth/rules` (that subpath is the only auth import the web app
may take). Update the function's doc comment to mention the length rule. 2. Add `"validation_display_name_length"` to `apps/web/messages/en.json` (value: `"Your display
   name must be 50 characters or fewer."`) and to `apps/web/messages/fr.json` (value: `"Votre nom
   affiché ne doit pas dépasser 50 caractères."`), placed next to `validation_display_name_required`. 3. Add `"Your display name must be 50 characters or fewer.": () => m.validation_display_name_length(),`
to `validationMessages` in `apps/web/src/lib/auth-error-message.ts`, next to the
`"Display Name is required."` entry. 4. Add a case to `apps/web/src/lib/auth-validation.test.ts`: a 51-character name returns the
message, a 50-character name with surrounding spaces returns `null`. 5. In `packages/auth/CONTEXT.md`, next to the `image`/`bannerImage` bullet (around line 117), add
one bullet: the display name is bounded by `NAME_MAX_LENGTH` in `packages/auth/src/rules.ts`; update-user
refuses a longer name, the create path shortens it with `truncateName` so OAuth sign-ups never
fail on a provider name.

**Verify**: `pnpm build` → exit 0 (regenerates the message functions); then
`pnpm --filter @my-tuums/web exec vitest run src/lib/auth-validation.test.ts` → all pass; then
`pnpm --filter @my-tuums/web exec vitest run src/lib/auth-error-message.test.ts` → all pass.

### Step 6: Full gate

**Verify**: `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- Unit (`packages/api/src/account-rules.test.ts`): bound inclusive at 50, 51 refused, truncation
  keeps surrogate pairs whole, message names the bound.
- Integration (`packages/api/src/auth.int.test.ts`): update-user refuses 51 and accepts 50 (the
  adapter is wired); sign-up stores a truncated name (create path shortens).
- Web unit (`apps/web/src/lib/auth-validation.test.ts`): the form rejects 51 after trimming.
- Existing tests must stay green, in particular "lets an unrelated partial update through".

## Done criteria

- [ ] `pnpm verify` exits 0
- [ ] `grep -n "NAME_MAX_LENGTH = 50" packages/auth/src/rules.ts` prints one line
- [ ] `grep -n "NAME_TOO_LONG_MESSAGE" packages/auth/src/profile.ts` prints at least one line
- [ ] `grep -n "validation_display_name_length" apps/web/messages/en.json apps/web/messages/fr.json apps/web/src/lib/auth-error-message.ts`
      prints three lines
- [ ] The two new integration tests and the new unit cases exist and pass
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- The code at the locations in "Current state" does not match the excerpts.
- Returning `{ data: { name } }` from the create hook does not change the stored name (the
  sign-up test in Step 4 fails with the long name stored): Better Auth's merge behaviour differs
  from this plan's assumption.
- Any existing test, fixture or E2E seed uses a display name longer than 50 characters
  (`grep -rn "name: \"" e2e/support packages/api/src/testing` to check); report the location
  instead of shortening it.
- The owner wants a different bound than 50 — change only the constant and both translated
  strings, nothing else.
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Existing accounts with longer names keep them until they next edit their name. If the owner
  wants every stored name bounded, that is a separate, data-only plan (a one-off query to count
  `length(name) > 50` in preview and production first).
- Reviewers: check the hook measures the untrimmed value and the form the trimmed one (the same
  deliberate split as the bio), and that no message string differs between `rules.ts`,
  `en.json` and `auth-error-message.ts`.
- `plans/010-refuse-client-avatar-urls.md` edits the same hook file; land this plan first.
