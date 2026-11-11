# Plan 014: Enforce the browser-safe import boundary with lint rules, and retire the dead guard

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- eslint.config.ts packages/api/vitest.config.ts packages/auth/vitest.config.ts packages/db/src/index.ts CONTEXT.md TESTING_STRATEGY.md packages/api/CONTEXT.md packages/auth/src/rules.ts packages/api/src/constants.ts packages/api/src/roles.ts packages/api/src/badges.ts apps/web/src/lib/auth-validation.ts`
> Plan 013 edits other sentences of `TESTING_STRATEGY.md`; that is expected. Any other change in
> these files since `0c17edd` is a STOP condition until you have compared it with "Current state".

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: `plans/013-correct-stale-agent-docs.md` (both edit `TESTING_STRATEGY.md`)
- **Category**: tech-debt (architecture guardrail)
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

A cross-cutting invariant says the browser-safe subpaths (`@my-tuums/api/constants`, `/badges`,
`/dimensions`, `/post-image`, `/roles`, `@my-tuums/auth/rules`) never import `@my-tuums/db`, and
that they are the only API/auth imports `apps/web` may take. The documents say this is enforced
structurally: "a database import throws at module load in a browser", and the unit projects
"blank `DATABASE_URL` ... so a unit test that grows a database dependency fails immediately". Both
mechanisms are gone: since the move to D1, `@my-tuums/db` is `createDatabase(binding)` and reads
no environment, so importing it throws nowhere and blanking `DATABASE_URL` stops nothing. Today the
boundary holds by review alone — a value import from a package root in `apps/web`, or a browser-safe
module gaining a database import, would silently bundle the router, the schema and Better Auth into
the SPA instead of failing. This plan replaces the dead mechanism with lint rules that fail
`pnpm lint`, removes the no-op environment blanking, and corrects the documents and comments that
describe the old mechanism.

## Current state

- `packages/db/src/index.ts:11-14`:

```ts
/** A request's configured database; importing this module never opens a connection. */
export function createDatabase(binding: D1Database): Database {
  return drizzle(binding, { schema });
}
```

- The no-op guard: `packages/api/vitest.config.ts:7` (`DATABASE_URL: ""` in
  `integrationEnvironment`) and `:20` (`env: { DATABASE_URL: "" }` on the unit project);
  `packages/auth/vitest.config.ts:19-20` (`// Legacy tooling must never inherit a developer's
PostgreSQL target here.` / `env: { DATABASE_URL: "" },`). No unit test imports a database
  harness today (`git grep -l "testing/harness\|testing/runtime\|@my-tuums/db/testing" -- 'packages/api/src/*.test.ts' 'packages/auth/src/*.test.ts' | grep -v int.test`
  prints nothing); the `*.int.test.ts` name filter is the real unit/integration split.
- Documents restating the dead mechanism:
  - `CONTEXT.md:72-78` — "... must never import `@my-tuums/db`; the web app imports them, and a
    database import throws at module load in a browser."
  - `TESTING_STRATEGY.md:83-87` — "Must pass with **no database reachable**. This is structural,
    not a convention: `packages/api/vitest.config.ts` and `packages/auth/vitest.config.ts` blank
    `DATABASE_URL` for their unit projects, so a unit test that grows a database dependency fails
    immediately and by name — on a developer's machine as well as in CI."
  - `packages/api/CONTEXT.md:849-852` — "The unit project blanks `DATABASE_URL`, so a unit test that
    reaches for the database fails by name ..."
- Source comments restating it (rewrite the reason, keep the rule): `packages/api/src/constants.ts:4-5`
  and `:270-271`, `packages/api/src/roles.ts:15-17`, `packages/api/src/badges.ts:5-7`,
  `packages/auth/src/rules.ts:19-24`, `apps/web/src/lib/auth-validation.ts:9-10`,
  `e2e/support/db.ts:20` and `:225`.
- The lint setup: one flat config, `eslint.config.ts` at the root, covers every workspace
  (`eslint .` in each package resolves to it). It uses `typescript-eslint` (`tseslint.config(...)`)
  and has no import-restriction rule today. Its last block (lines ~48–86) sets the parser and three
  typed rules. `@typescript-eslint/no-restricted-imports` supports `paths` and `patterns` entries
  with `allowTypeImports: true`, and gitignore-style negation (`!`) inside a pattern `group`.
- What `apps/web` imports today (all allowed): `@my-tuums/api/constants`, `/dimensions`, `/roles`,
  `/post-image`, `/badges`, `@my-tuums/auth/rules`, and one type-only root import,
  `import type { AppRouter } from "@my-tuums/api";` at `apps/web/src/lib/orpc.ts:6` (kept erased by
  `verbatimModuleSyntax`). `apps/web/build-inject-plugin.ts:3` imports `@my-tuums/api/constants`.
- The browser-safe modules' own imports: `constants.ts`, `badges.ts`, `dimensions.ts`, `roles.ts`
  and `packages/auth/src/rules.ts` import nothing; `post-image.ts` imports `"./constants.js"`,
  `"./dimensions.js"`, `"./post-image-validation.js"`; `post-image-validation.ts` imports
  `"./constants.js"`.

## Commands you will need

| Purpose       | Command                            | Expected on success |
| ------------- | ---------------------------------- | ------------------- |
| Install       | `pnpm install`                     | exit 0              |
| Build         | `pnpm build`                       | exit 0              |
| Lint          | `pnpm lint`                        | exit 0              |
| Web lint only | `pnpm --filter @my-tuums/web lint` | exit 0              |
| API lint only | `pnpm --filter @my-tuums/api lint` | exit 0              |
| Unit tests    | `pnpm test:unit`                   | all pass            |
| Docs          | `pnpm docs:check`                  | no new problem      |
| Format / gate | `pnpm format` then `pnpm verify`   | exit 0              |

## Scope

**In scope** (the only files you should modify):

- `eslint.config.ts`
- `packages/api/vitest.config.ts`, `packages/auth/vitest.config.ts` (remove the `DATABASE_URL`
  entries only)
- `CONTEXT.md`, `TESTING_STRATEGY.md`, `packages/api/CONTEXT.md` (the sentences quoted above)
- Comment-only edits in `packages/api/src/constants.ts`, `packages/api/src/roles.ts`,
  `packages/api/src/badges.ts`, `packages/auth/src/rules.ts`, `apps/web/src/lib/auth-validation.ts`,
  `e2e/support/db.ts`

**Out of scope** (do NOT touch, even though they look related):

- `oxlint.config.ts` and `tools/oxlint/anti-slop/**` (vendored, generator-owned).
- Any import in application code — every current import is allowed; if the new rule flags one,
  that is a STOP condition, not something to rewrite.
- `packages/api/src/igdb-credentials.ts` and `packages/api/scripts/add-game.ts` comments about the
  root `.env` (a separate clean-up).

## Git workflow

- Branch: `advisor/014-lint-browser-safe-import-boundary`
- Commit per step, conventional style, e.g. `build(lint): enforce the browser-safe import boundary`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Add the web-side rule

Append a block to the `tseslint.config(...)` list in `eslint.config.ts`:

```ts
  // The browser-safe boundary (CONTEXT.md, "The browser-safe subpaths stay
  // dependency-free"): apps/web may take only these subpaths of the API and
  // auth packages, plus types from the API root. A value import of a package
  // root would bundle the router, the schema and Better Auth into the SPA.
  {
    files: ["apps/web/**/*.{ts,tsx}"],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          paths: [
            { name: "@my-tuums/api", allowTypeImports: true, message: "apps/web may import only types from the API root; use a browser-safe subpath for values." },
            { name: "@my-tuums/auth", message: "apps/web may import only @my-tuums/auth/rules." },
            { name: "@my-tuums/db", message: "apps/web must never import the database package." },
          ],
          patterns: [
            {
              group: ["@my-tuums/api/*", "!@my-tuums/api/constants", "!@my-tuums/api/badges", "!@my-tuums/api/dimensions", "!@my-tuums/api/post-image", "!@my-tuums/api/roles"],
              message: "apps/web may import only the browser-safe API subpaths.",
            },
            { group: ["@my-tuums/auth/*", "!@my-tuums/auth/rules"], message: "apps/web may import only @my-tuums/auth/rules." },
            { group: ["@my-tuums/db/*"], message: "apps/web must never import the database package." },
          ],
        },
      ],
    },
  },
```

**Verify**: `pnpm build` then `pnpm --filter @my-tuums/web lint` → exit 0. Then prove it bites:
temporarily add `import { appRouter } from "@my-tuums/api";` to the top of
`apps/web/src/lib/orpc.ts`, run the web lint, confirm it FAILS with the new message, and remove the
line (`git diff --stat -- apps/web/src/lib/orpc.ts` → prints nothing).

### Step 2: Add the module-side rule

Append a second block:

```ts
  // The browser-safe modules themselves must not reach server code; their own
  // relative imports stay within this list.
  {
    files: [
      "packages/api/src/{constants,badges,dimensions,post-image,post-image-validation,roles}.ts",
      "packages/auth/src/rules.ts",
    ],
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["@my-tuums/*", "drizzle-orm", "drizzle-orm/*", "better-auth", "better-auth/*", "node:*", "cloudflare:*"],
              message: "Browser-safe modules must not import server, database or runtime packages.",
            },
          ],
        },
      ],
    },
  },
```

**Verify**: `pnpm --filter @my-tuums/api lint` and `pnpm --filter @my-tuums/auth lint` → exit 0.
Prove it bites: temporarily add `import { user } from "@my-tuums/db/schema";` to
`packages/api/src/roles.ts`, confirm the API lint FAILS, then remove it
(`git diff --stat -- packages/api/src/roles.ts` → prints nothing).

### Step 3: Remove the no-op environment blanking

Delete `DATABASE_URL: ""` from `integrationEnvironment` and the unit project's `env` in
`packages/api/vitest.config.ts` (drop the now-empty `env` key), and the comment plus
`env: { DATABASE_URL: "" },` in `packages/auth/vitest.config.ts`.

**Verify**: `pnpm test:unit` → all pass; `pnpm db:test:setup` then `pnpm test:integration` → all
pass.

### Step 4: Correct the documents and comments

- `CONTEXT.md:72-78`: replace "and a database import throws at module load in a browser" with
  "and `eslint.config.ts` enforces both halves: apps/web may import only these subpaths (plus types
  from the API root), and these modules may not import server, database or runtime packages".
- `TESTING_STRATEGY.md:83-87`: replace the `DATABASE_URL` paragraph with: unit tests must pass with
  no database reachable; the `*.int.test.ts` file name is what moves a test into the integration
  project, and no unit test may import a database harness (`@my-tuums/db/testing/d1`,
  `"./testing/runtime.js"`, `"./testing/harness.js"`) — reviewers reject one.
- `packages/api/CONTEXT.md:849-852`: the same correction in one sentence.
- Source comments listed in Current state: replace "the `DATABASE_URL` check throws on import" with
  the real reason (a database import would bundle server code into the browser; the lint rule in
  `eslint.config.ts` refuses it). Do not change any code in those files.

**Verify**: `git grep -n "DATABASE_URL" -- CONTEXT.md TESTING_STRATEGY.md packages/api/CONTEXT.md packages/api/src/constants.ts packages/api/src/roles.ts packages/api/src/badges.ts packages/auth/src/rules.ts apps/web/src/lib/auth-validation.ts e2e/support/db.ts`
→ prints nothing; `pnpm docs:check` → no new problem.

### Step 5: Full gate

**Verify**: `pnpm format` then `pnpm verify` → exit 0.

## Test plan

- No new test files. The two temporary-import checks in Steps 1 and 2 prove each rule fails on a
  violation; `pnpm lint` (part of `pnpm verify`) keeps enforcing them.
- The unit and integration suites prove removing the blanking changed nothing.

## Done criteria

- [ ] `pnpm lint` exits 0
- [ ] Steps 1 and 2's temporary violations made lint fail (state both in your report)
- [ ] `git grep -n "no-restricted-imports" -- eslint.config.ts` prints two lines
- [ ] `git grep -n "DATABASE_URL" -- packages/api/vitest.config.ts packages/auth/vitest.config.ts`
      prints nothing
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- The new rules flag an existing import in `apps/web` or in a browser-safe module — report the file
  and import instead of changing it.
- `@typescript-eslint/no-restricted-imports` in the installed typescript-eslint version rejects
  `allowTypeImports` or negated `group` entries (lint crashes with a schema error).
- Removing the `DATABASE_URL` blanking makes any unit test fail.

## Maintenance notes

- The module-side rule checks direct imports only; a browser-safe module that imports a relative
  file which itself imports server code would pass. Add any new file in a browser-safe module's
  import closure to the second block's `files` list.
- A new browser-safe subpath must be added in three places: the package's `exports`, the allowlist
  in the first block, and the `files` list in the second block. Reviewers should look for all three.
