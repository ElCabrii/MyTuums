# Plan 010: Refuse client-written avatar and banner URLs

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- packages/auth/src/profile.ts packages/auth/src/index.ts packages/api/src/auth.int.test.ts packages/auth/CONTEXT.md`
> Plan 001 changes `profile.ts`, `index.ts` and `auth.int.test.ts` (the display-name rule); those
> changes are expected. Any other change in these files since `0c17edd` is a STOP condition until
> you have compared it with the "Current state" excerpts.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: MED
- **Depends on**: `plans/001-bound-display-name.md` (same hook files; land it first)
- **Category**: security (privacy)
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

`user.image` and `user.bannerImage` hold either an app-managed `/media/<key>` path or an absolute
URL an OAuth provider gave at sign-up. The Better Auth hook that guards client writes accepts **any**
absolute http(s) URL up to 4 KiB, on every create and update. So any signed-in account can call
`/update-user` (or sign up through the API) with an avatar or banner on a host it controls; the web
app renders the value verbatim as an `<img src>` and the CSP allows `img-src https:`. From then on,
every browser that shows that account — feeds, threads, an unaccepted message request, search, the
moderation case view — sends its IP address, user agent and viewing time to that host, and the
image itself never passes the upload validators and can be swapped after a moderator has looked.
The web app never writes these columns through `/update-user` (images go through the upload
procedure, which writes with Drizzle and bypasses the hooks), and this configuration has no Better
Auth flow that writes `image` on update. After this plan: updates refuse any non-blank image or
banner; email sign-up refuses them; only the OAuth/One Tap create paths may store a provider avatar
URL; nobody can store a banner URL.

## Current state

- `packages/auth/src/profile.ts:70-111` — the accepting validator (comment abridged):

```ts
/**
 * `image` and `bannerImage` hold one of exactly two things: an absolute URL an
 * OAuth provider gave us at sign-up, or a `/media/<key>` path pointing at this
 * app's own object storage.
 * ...
 */
function assertProviderImage<Value>(value: Value): void {
  if (isBlank(value)) return;
  const image = stringFieldValue(value);
  if (image === null) {
    throw new APIError("BAD_REQUEST", { message: MANAGED_IMAGE_MESSAGE });
  }
  if (image.length > PROVIDER_IMAGE_MAX_URL_LENGTH) {
    throw new APIError("BAD_REQUEST", { message: MANAGED_IMAGE_MESSAGE });
  }
  let parsed: URL;
  try {
    parsed = new URL(image);
  } catch {
    throw new APIError("BAD_REQUEST", { message: MANAGED_IMAGE_MESSAGE });
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new APIError("BAD_REQUEST", { message: MANAGED_IMAGE_MESSAGE });
  }
}
```

- `packages/auth/src/profile.ts:134-138` — the refusal helper used for the original-image columns
  (reuse it):

```ts
function assertNoClientOriginalImageWrite<Value>(value: Value): void {
  if (!isBlank(value)) {
    throw new APIError("BAD_REQUEST", { message: MANAGED_IMAGE_MESSAGE });
  }
}
```

- `packages/auth/src/profile.ts:154-172` — `validateProfileFieldsHook(user)` calls
  `assertProviderImage(user.image)` and `assertProviderImage(user.bannerImage)` for every write.
- `packages/auth/src/index.ts:47-67` and `:78-85` — `validateUserWrite(user)` calls
  `validateProfileFieldsHook(user)`; `validateUserCreate(user, context)` calls `validateUserWrite`
  then `validateLegalAcceptanceHook(user, context)`. Registration at about `:297-318`:
  `create: { before: validateUserCreate, ... }` and `update: { before: validateUserWrite }`.
  (After plan 001, `validateUserCreate` also truncates `name`; keep that.)
- The create path's endpoint is visible through the hook context: `packages/auth/src/legal.ts:21`
  types it as `{ path?: string } | null` and `:53` checks `context?.path !== "/sign-up/email"`.
  OAuth callbacks and One Tap are the other create paths; Better Auth 1.6.25's One Tap and
  callback both create users through `handleOAuthUserInfo` with the provider's `picture`/`image`.
- In this configuration nothing in Better Auth writes `image` on **update**:
  `overrideUserInfoOnSignIn` and `account.accountLinking.updateUserInfoOnLink` are not set
  (`git grep -n "overrideUserInfo\|updateUserInfoOnLink" -- packages/auth/src` prints nothing).
- `packages/api/src/auth.int.test.ts:932-957` — the test to invert, "rejects an image or banner URL
  long enough to amplify every feed row, and accepts one exactly at the bound"; it currently
  expects `updateUser({ image: atBound })` to resolve.
- Readers that render the value: `apps/web/src/components/user-avatar.tsx:73-79`
  (`src = user?.image`), with CSP `img-src 'self' https: blob:` at
  `apps/server/src/worker-response-headers.ts:30`. Existing tests that set provider URLs through
  Drizzle (bypassing hooks) — `packages/api/src/images.int.test.ts:407`,
  `packages/api/src/profile-media.int.test.ts:188`, `:232` — must keep passing.
- `packages/auth` has its own Vitest unit suite (`packages/auth/src/email.test.ts` is an
  exemplar); run it with `pnpm --filter @my-tuums/auth test:unit`.

## Commands you will need

| Purpose           | Command                                                                                                                  | Expected on success |
| ----------------- | ------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| Install           | `pnpm install`                                                                                                           | exit 0              |
| Auth unit tests   | `pnpm --filter @my-tuums/auth test:unit`                                                                                 | all pass            |
| Test database     | `pnpm db:test:setup`                                                                                                     | exit 0              |
| Auth integration  | `pnpm --filter @my-tuums/api exec vitest run --project integration src/auth.int.test.ts`                                 | all pass            |
| Media integration | `pnpm --filter @my-tuums/api exec vitest run --project integration src/profile-media.int.test.ts src/images.int.test.ts` | all pass            |
| Lint / types      | `pnpm lint` then `pnpm typecheck`                                                                                        | exit 0              |
| Format / gate     | `pnpm format` then `pnpm verify`                                                                                         | exit 0              |

## Scope

**In scope** (the only files you should modify or create):

- `packages/auth/src/profile.ts`
- `packages/auth/src/index.ts`
- packages/auth/src/profile.test.ts (create)
- `packages/api/src/auth.int.test.ts`
- `packages/auth/CONTEXT.md` (the `image`/`bannerImage` bullet)

**Out of scope** (do NOT touch, even though they look related):

- The CSP `img-src` directive — narrowing it to provider hosts is a separate, riskier follow-up.
- Existing rows in hosted databases (see Maintenance notes for the read-only check to hand to the
  owner). Do not write a migration.
- The upload and removal procedures in `packages/api/src/users.ts` and
  `packages/api/src/profile-media.ts`.

## Git workflow

- Branch: `advisor/010-refuse-client-avatar-urls`
- Commit per step, conventional style, e.g. `fix(auth): refuse client-written profile image URLs`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Give the profile hook an image-write policy

In `packages/auth/src/profile.ts`:

1. Export `type ImageWritePolicy = "provider" | "none";`.
2. Change the signature to
   `validateProfileFieldsHook(user: ProfileFieldWrite, imagePolicy: ImageWritePolicy): Promise<void>`.
3. Replace the two `assertProviderImage` calls with:

```ts
if (imagePolicy === "provider") assertProviderImage(user.image);
else assertNoClientImageWrite(user.image);
// No provider supplies a banner; every client banner write is refused.
assertNoClientImageWrite(user.bannerImage);
```

4. Rename `assertNoClientOriginalImageWrite` to `assertNoClientImageWrite` (update its two
   existing call sites for the original columns) and rewrite its doc comment: no client may write
   any image column through Better Auth; the upload procedure writes them through Drizzle.
5. Update the doc comment above `assertProviderImage`: it now runs only on the OAuth/One Tap
   create paths.

Create packages/auth/src/profile.test.ts with unit tests of `validateProfileFieldsHook` (export
it from `profile.ts` if it is not already importable): `"provider"` accepts an https avatar at
`PROVIDER_IMAGE_MAX_URL_LENGTH`, refuses one over it and refuses `bannerImage`; `"none"` refuses
any non-blank `image` or `bannerImage` and accepts `null`, `""` and absence; every refusal carries
the message `"Profile images are set by uploading a file."`.

**Verify**: `pnpm --filter @my-tuums/auth test:unit` → all pass (new file included);
`pnpm --filter @my-tuums/auth typecheck` fails only at the call site in `index.ts` (fixed next).

### Step 2: Choose the policy per path in `packages/auth/src/index.ts`

- `validateUserWrite` takes `imagePolicy: ImageWritePolicy` and passes it on.
- Register the update hook as `update: { before: (user) => validateUserWrite(user, "none") }`.
- In `validateUserCreate`, pass
  `context?.path === "/sign-up/email" ? "none" : "provider"` (the context's type comes from
  `validateLegalAcceptanceHook`'s second parameter, as today).

**Verify**: `pnpm typecheck` → exit 0.

### Step 3: Invert and extend the integration tests

In `packages/api/src/auth.int.test.ts`, replace the test at lines 932–957 with:

1. "refuses any image or banner URL written through update-user, and lets a clear through":
   `updateUser({ image: "https://cdn.example.test/a.png" })` and the same for `bannerImage` reject
   with `"Profile images are set by uploading a file."`; `updateUser({ image: null })` resolves.
2. "refuses an image at email sign-up": build `signUpBody({})`, set
   `body.image = "https://cdn.example.test/a.png"`, expect `auth.api.signUpEmail({ body })` to
   reject with the same message.

Keep every other test in `describe("profile field rules")` unchanged.

**Verify**: `pnpm db:test:setup`, then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/auth.int.test.ts` → all
pass; then the media integration command from the table → all pass.

### Step 4: Document the rule and run the full gate

Rewrite the `image`/`bannerImage` bullet in `packages/auth/CONTEXT.md`: client writes of either
column through Better Auth are refused on update and on email sign-up; only the OAuth/One Tap
create paths may store a provider avatar URL (bounded by `PROVIDER_IMAGE_MAX_URL_LENGTH`); enabling
`overrideUserInfoOnSignIn` or `updateUserInfoOnLink` would need the update policy revisited.

**Verify**: `pnpm docs:check` → no new problem; `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- Unit (new packages/auth/src/profile.test.ts): both policies, every column, the exact message.
- Integration (`packages/api/src/auth.int.test.ts`): update refuses image and banner URLs and
  allows clearing; email sign-up refuses an image.
- Existing provider-URL fixtures written through Drizzle keep passing (they never touch the hook).

## Done criteria

- [ ] `pnpm --filter @my-tuums/auth test:unit` exits 0 with the new test file
- [ ] `pnpm --filter @my-tuums/api exec vitest run --project integration src/auth.int.test.ts`
      exits 0 with both new tests listed
- [ ] `git grep -n "assertNoClientOriginalImageWrite" -- packages/auth/src` prints nothing
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- `git grep -n "overrideUserInfo\|updateUserInfoOnLink" -- packages/auth/src` prints anything: a
  Better Auth flow then legitimately writes `image` on update and this plan's update policy would
  break sign-in.
- The hook context's `path` is not `"/sign-up/email"` for email sign-up in the live Better Auth
  version (the existing legal-consent tests in `auth.int.test.ts` would show it).
- Any browser spec writes an image through `authClient.updateUser`
  (`git grep -n "updateUser" -- apps/web/src e2e` and look for `image`).
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Rows written before this change keep their values. Hand the owner this read-only check to run
  against each hosted database before deciding whether to clear anything:
  `select id, image, banner_image from user where (image is not null and image not like '/media/%') or (banner_image is not null and banner_image not like '/media/%') limit 200;`
  Provider avatars (Google, Discord, Twitch hosts) are expected in `image`; any `banner_image`
  outside `/media/` was written by a client.
- Follow-up: once provider hosts are known, narrowing CSP `img-src` from `https:` to `'self'`,
  `blob:` and those hosts would remove the class of issue at the browser.
- Reviewers: confirm the update hook is registered with `"none"` and that the create hook only
  grants `"provider"` off the email sign-up path.
