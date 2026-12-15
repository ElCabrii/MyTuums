# Plan 001: Run the Postgres suites once per `main` CI run

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `advisor-plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 03e9f63..HEAD -- package.json .github/workflows/ci.yml AGENTS.md TESTING_STRATEGY.md .github/CONTEXT.md docs/operations.md`
> Expected change: PR #475 (asset-handoff removal) edits `ci.yml` (`fetch-depth`),
> `.github/CONTEXT.md` and `docs/operations.md` — ignore those hunks. For anything
> else, compare the "Current state" excerpts against the live files; on a mismatch, STOP.

## Status

- **Priority**: P1
- **Effort**: S
- **Risk**: LOW
- **Depends on**: none
- **Category**: dx
- **Planned at**: commit `03e9f63`, 2026-12-14

## Why this matters

CI runs on one self-hosted runner, one job at a time. In `.github/workflows/ci.yml`
the `Verify` job runs `pnpm verify`, which already runs every Postgres integration
suite (db, api, server, jobs). The separate `Postgres suites` job then runs the same
suites again. Measured on run 49035621413 (the 0.9.0 push to `main`): `Verify` took
23.5 min and `Postgres suites` 19 min, of which roughly 17–19 min is the repeat.
A release pays this twice (PR run and push-to-`main` run), so about 35 runner-minutes
per release are spent re-running identical tests, and production deploys wait for
them. After this plan, `Verify` does static checks, builds and unit tests, and
`Postgres suites` alone owns the database suites — the same tests still run once,
and every check name the deploy gate requires stays.

## Current state

- `package.json:21` — the local completion gate:
  ```json
  "verify": "pnpm build && pnpm lint && pnpm typecheck && pnpm format:check && pnpm docs:check && pnpm test:unit && pnpm --filter @my-tuums/db db:check && pnpm db:test:setup && pnpm test:integration && pnpm openapi:check && pnpm test:native-openapi",
  ```
- `package.json:26` — `test:integration` runs, in order: the db, api and server
  Postgres suites, then `pnpm --filter @my-tuums/jobs test:unit`.
  (The trailing `jobs test:unit` is how local `verify` runs the jobs Workflow test
  with Postgres available; without Postgres env, `test:unit` skips it.)
- `.github/workflows/ci.yml` (job `verify`, ~lines 28–47):
  ```yaml
  verify:
    name: Verify
    ...
      - run: pnpm verify
        env:
          TMPDIR: ${{ runner.temp }}
      - name: OpenAPI file is up to date
        run: pnpm openapi:check
        env:
          TMPDIR: ${{ runner.temp }}
  ```
  The second step is redundant: `pnpm verify` already ends with `pnpm openapi:check`.
- `.github/workflows/ci.yml` (job `postgres`, name `Postgres suites`, ~lines 49–90)
  starts Postgres, then runs: `pnpm --filter @my-tuums/db test:integration`,
  `pnpm --filter @my-tuums/api test:integration`,
  the server suite (turbo `test:integration` filtered to `@my-tuums/server`),
  `pnpm --filter @my-tuums/jobs exec vitest run tests/workflows.test.ts`. These are
  the same suites `test:integration` runs.
- Gates that must keep working:
  - Branch protection on `main` requires checks named `E2E tests`,
    `Docker image builds`, `Verify`.
  - `packages/db/scripts/preview-deploy-checks.ts:46-49` requires, for production,
    `["Verify", "E2E tests", "Docker image builds", "Postgres suites"]`, and for
    preview `["Fast checks", "Postgres suites"]`. Do NOT rename any job.
- Docs that promise `Verify` == `pnpm verify` (must be reworded):
  - `AGENTS.md:87`: "- `pnpm verify` passes. It is exactly what CI's `Verify` job runs;"
  - `TESTING_STRATEGY.md:18`, the sentence starting "`pnpm verify` is byte-for-byte what CI's `Verify` job runs."
  - `.github/CONTEXT.md:28-29` (change map): "Add repository-wide checks to `../package.json`'s `verify` script" and "Keep `verify:fast` and `verify` aligned on their shared checks" — must now name `verify:ci` too.
  - `.github/CONTEXT.md:42`: "- `Verify` runs exactly `pnpm verify`, including Worker artifact and native"
  - `docs/operations.md:345`: "`Verify` (`pnpm verify`), native browser E2E, ..."
- Formatting: never hand-format; run `pnpm format` (repo rule, AGENTS.md).

## Commands you will need

| Purpose                | Command                                                                         | Expected on success                          |
| ---------------------- | ------------------------------------------------------------------------------- | -------------------------------------------- |
| Install                | `pnpm install --offline --frozen-lockfile`                                      | exit 0                                       |
| New CI script, locally | **pnpm verify:ci**                                                              | exit 0 (no Postgres needed)                  |
| Format                 | `pnpm format` then `pnpm format:check`                                          | "All matched files use Prettier code style!" |
| Docs                   | `pnpm docs:check`                                                               | "no problems found"                          |
| YAML sanity            | `python3 -c "import yaml,sys;yaml.safe_load(open('.github/workflows/ci.yml'))"` | exit 0                                       |

## Scope

**In scope** (the only files you should modify):

- `package.json` (scripts only)
- `.github/workflows/ci.yml` (the `verify` job only)
- `AGENTS.md`, `TESTING_STRATEGY.md`, `.github/CONTEXT.md`, `docs/operations.md` (the sentences listed above)

**Out of scope** (do NOT touch):

- `test:integration` and `verify` themselves — `pnpm verify` stays the full local
  gate; developers have no separate Postgres job.
- `.github/workflows/ci-fast.yml` — branch CI already splits the work correctly.
- Job names, `needs:` lists, and `preview-deploy-checks.ts` — the deploy gate and
  branch protection depend on exact names.
- The `Postgres suites` job steps.

## Git workflow

- Branch: `advisor/001-ci-postgres-once`
- One commit, conventional style as in the repo, e.g.
  `ci: run the Postgres suites only in their own job on main`
- Open a PR into `main` only if the operator instructed it.

## Steps

### Step 1: Add a `verify:ci` script

In `package.json`, add next to `verify`:

```json
"verify:ci": "pnpm build && pnpm lint && pnpm typecheck && pnpm format:check && pnpm docs:check && pnpm test:unit && pnpm --filter @my-tuums/db db:check && pnpm openapi:check && pnpm test:native-openapi",
```

It is `verify` minus `pnpm db:test:setup && pnpm test:integration`.

**Verify**: **pnpm verify:ci** → exit 0. Also
`node -e "const s=require('./package.json').scripts; if(s['verify:ci']!==s.verify.replace(' && pnpm db:test:setup && pnpm test:integration',''))process.exit(1)"` → exit 0.

### Step 2: Point the `Verify` job at it and drop the duplicate step

In `.github/workflows/ci.yml`, job `verify`: change `- run: pnpm verify` to
the new script **pnpm verify:ci** (keep its `env`), and delete the whole
"OpenAPI file is up to date" step. Keep `name: Verify` unchanged.

**Verify**: the YAML sanity command → exit 0; `grep -n "verify:ci" .github/workflows/ci.yml` → one match;
`grep -c "openapi:check" .github/workflows/ci.yml` → `0`.

### Step 3: Correct the docs

Reword, keeping each file's style:

- `AGENTS.md:87` → "- `pnpm verify` passes. CI splits the same checks: `Verify` runs **pnpm verify:ci** (everything except the Postgres suites) and `Postgres suites` runs the database suites;"
- `TESTING_STRATEGY.md:18` sentence → "CI's `Verify` job runs **pnpm verify:ci**, which is `pnpm verify` without the Postgres suites; the `Postgres suites` job runs those, so together they cover `pnpm verify`."
- `.github/CONTEXT.md:42` → "- `Verify` runs **pnpm verify:ci** (`pnpm verify` minus the Postgres suites, which the `Postgres suites` job owns), including Worker artifact and native" (keep the rest of the bullet).
- `.github/CONTEXT.md:28-29` → "Add repository-wide checks to `../package.json`'s `verify` script, and to `verify:ci` unless they need Postgres." and "Keep `verify:fast`, `verify:ci` and `verify` aligned on their shared checks".
- `docs/operations.md:345` → replace "`Verify` (`pnpm verify`)" with "`Verify` (**pnpm verify:ci**)".

Then `pnpm format`.

**Verify**: `pnpm docs:check` → no problems; `pnpm format:check` → clean;
`grep -rn "exactly what CI's \`Verify\`\|byte-for-byte what CI" AGENTS.md TESTING_STRATEGY.md` → no matches.

## Test plan

No new tests: this changes which job runs existing tests, not which tests exist.
The gate is CI on the PR: all four required jobs green. (Expected, not a gate: `Verify`
drops from ~23 min to roughly 5–7 min; report the measured time in the PR.)

## Done criteria

- [ ] **pnpm verify:ci** exits 0 locally
- [ ] `package.json` `verify` and `test:integration` are byte-identical to before
- [ ] `.github/workflows/ci.yml` has no `openapi:check` step and `Verify` runs **pnpm verify:ci**
- [ ] Job names unchanged: `grep -n "name: Verify\|name: Postgres suites\|name: E2E tests\|name: Docker image builds" .github/workflows/ci.yml` → 4 matches
- [ ] `pnpm docs:check` and `pnpm format:check` pass
- [ ] Only the in-scope files are modified (`git status`)
- [ ] `advisor-plans/README.md` row for 001 updated

## STOP conditions

- `preview-deploy-checks.ts` no longer lists `Postgres suites` for production (then
  removing integration from `Verify` would let a deploy skip the database suites).
- The `postgres` job in `ci.yml` no longer runs all four suites listed above.
- **pnpm verify:ci** fails on a step that `pnpm verify` passes on the same commit (e.g. a
  `test:unit` project that silently needed the Postgres started by `db:test:setup`).
- The `deploy-production` job's `needs:` (`grep -n "needs:" .github/workflows/ci.yml`) no
  longer lists `postgres`.

## Maintenance notes

- A new Postgres-backed suite must be added to BOTH `test:integration` (local gate)
  and the `postgres` job in `ci.yml`; `verify:ci` deliberately excludes them.
- Reviewer: confirm the deploy gate's required checks and branch protection still
  cover the database suites through `Postgres suites`.
- Deferred: re-running the full suite on the push to `main` after the PR already
  passed is a deploy-safety design choice (the deploy verifies the exact commit);
  not changed here.
