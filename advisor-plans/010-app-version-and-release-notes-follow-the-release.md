# Plan 010: The app shows the version it actually is, with release notes, and a release cannot ship without both

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `advisor-plans/README.md` — unless a reviewer dispatched you and told you
> they maintain the index.
>
> **Before anything else**: this plan needs three answers from the owner
> (section "Owner decisions"). If they are not recorded there, STOP and ask.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- package.json apps/web/package.json apps/web/changelog apps/web/vite.config.ts e2e/tests/specs/changelog.spec.ts .github/workflows/ci.yml`
> If any of these changed since this plan was written, compare the "Current
> state" excerpts against the live files before proceeding; on a mismatch,
> treat it as a STOP condition. If `apps/web/package.json` no longer says
> `0.6.2`, someone already bumped it: STOP and report.

## Status

- **Priority**: P2
- **Effort**: S
- **Risk**: LOW
- **Depends on**: owner decisions below
- **Category**: bug
- **Planned at**: commit `132fd0b` (`origin/main`, release 0.10.2), 2026-12-20

## Owner decisions (answer before starting)

Write the answer after each arrow. The recommended answer is what the steps
below implement; a different answer to 1 or 3 is a STOP condition (the plan
would need rewriting), a different answer to 2 only changes the text you paste.

1. **Does the version shown in the app follow the release number?**
   Recommended: **yes** — `package.json` and `apps/web/package.json` carry the
   number of the release branch (`release/0.10.3` ships `0.10.3`). →
2. **Release-notes text** for this release, in English and French. A draft is
   in Step 2; edit it or approve it. →
3. **Guard**: may CI refuse a release PR into `main` when the version does not
   match the release branch, or when that version has no release notes?
   Recommended: **yes**. It means every release has notes, even a one-line
   "maintenance release" note. →

## Why this matters

The web app shows its version in the footer and opens a "What's new" dialog
once per version. Both read `version` from `apps/web/package.json` at build
time. That field still says `0.6.2`, set on 2026-10-05. Since then eight
releases went to production (0.7.0 through 0.10.2, per the `release/*` branches
and the "Release 0.x.y" PRs #454–#509), and none changed it. So today:

- the footer of the live site says `v0.6.2`;
- every new visitor and every new device is shown the 0.6.2 notes ("Talk
  together in groups") as "What's new";
- nobody was told about what actually shipped, including self-service account
  deletion in 0.10.2.

Nothing checks the number, and the release procedure has no step for it, so it
will drift again after a one-off fix. This plan sets the version, adds notes,
and adds one CI step so a release PR cannot merge with a stale version.

## Current state

- `package.json:3` and `apps/web/package.json:4`: `"version": "0.6.2",`.
  Last change: commit `647529e` (2026-10-05, "feat: add private group chats in 0.6.2").
- `apps/web/vite.config.ts:28` and `:45-50` — the only readers:

  ```ts
  const changelog = loadBuiltChangelog(path.resolve(import.meta.dirname, "changelog"), pkg.version);
  …
      __APP_VERSION__: JSON.stringify(pkg.version),
      // Release notes are repository-owned Markdown, compiled here so the
      // browser ships neither a parser nor notes from any other version.
      __APP_CHANGELOG__: JSON.stringify(changelog),
  ```

- `apps/web/changelog/` holds `0.5.0`, `0.6.0`, `0.6.1` and `0.6.2`, each as
  `<version>.en.md` and `<version>.fr.md`. The newest, `0.6.2.en.md`, in full:

  ```md
  ## Talk together in groups

  MyTuums 0.6.2 adds private group conversations for up to ten people.

  - Create a named group from Messages and invite people to join.
  - Join to see the full conversation history, including when returning after leaving.
    …
  ```

  `apps/web/src/build/changelog.ts` compiles only the file whose name matches
  the version and **fails the build** on raw HTML or a non-http(s) link. Plain
  Markdown only.

- `apps/web/CONTEXT.md:206-212` states the rule: "**Release notes travel with
  their release.** Vite compiles only `changelog/<version>.<locale>.md`
  matching `package.json` … `ChangelogDialog` shows it once per version and
  device … A missing file advances the stored version silently".

- `e2e/tests/specs/changelog.spec.ts` (runs in the `E2E tests` CI job) reads
  the version from `apps/web/package.json` and expects the dialog
  `What's new in v<version>`, the text `MyTuums <version>` inside the notes,
  and `v<version>` in the footer. So after a bump, notes for that version
  **must exist and must contain the literal text `MyTuums <version>`**, or this
  spec fails.

- `e2e/support/fixtures.ts:26-28` seeds "already seen" with the same package
  version for every other spec; it needs no change.

- `.github/workflows/ci.yml` runs on PRs into `main` and pushes to `main`. Its
  `verify` job (lines 28–43):

  ```yaml
  verify:
    name: Verify
    runs-on: self-hosted
    timeout-minutes: 60
    steps:
      - uses: actions/checkout@d23441a48e516b6c34aea4fa41551a30e30af803 # v6.1.0
        with:
          persist-credentials: false
      - uses: pnpm/setup@703c52620218391530e48b9e8870d5c0082e1b9b # v2.1.0
        with:
          runtime: node@24
          cache: true
          require-lockfile: true
      - run: pnpm verify:ci
        env:
          TMPDIR: ${{ runner.temp }}
  ```

  Release PRs come from a branch named `release/<MAJOR.MINOR.PATCH>` (for
  example PR #509, `release/0.10.2` → `main`).

- Conventions that apply:
  - `.github/CONTEXT.md`: "Every action is pinned to a full commit SHA", "Do
    not replace these filters with skipped jobs sharing the required check
    names". This plan adds a **step** to an existing job; it adds no job and no
    action.
  - Workflow changes are documented in `.github/CONTEXT.md` and
    `docs/operations.md` ("CI checks").
  - Never hand-format: run `pnpm format`.
  - Rules for every plan (`plans/README.md`): work on a branch, PR into the
    current release branch, never `main`.

## Commands you will need

| Purpose                    | Command                                                                                                                                                            | Expected on success |
| -------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------ | ------------------- |
| Install                    | `pnpm install --frozen-lockfile`                                                                                                                                   | exit 0              |
| Build (compiles the notes) | `pnpm build`                                                                                                                                                       | exit 0              |
| Changelog unit tests       | `pnpm --filter @my-tuums/web exec vitest run src/build/changelog.test.ts src/lib/changelog.test.ts`                                                                | all pass            |
| Changelog browser spec     | `pnpm --filter @my-tuums/e2e e2e tests/specs/changelog.spec.ts` (the script builds the web app, then runs Playwright; `e2e/CONTEXT.md` lists what the stack needs) | 1 passed            |
| Formatting                 | `pnpm format`                                                                                                                                                      | exit 0              |
| Docs check                 | `pnpm docs:check`                                                                                                                                                  | exit 0              |
| Full gate                  | `pnpm verify`                                                                                                                                                      | exit 0              |

## Scope

**In scope** (the only files you should modify):

- `package.json` (the `version` field only)
- `apps/web/package.json` (the `version` field only)
- `apps/web/changelog/<version>.en.md`, `apps/web/changelog/<version>.fr.md` (create)
- `.github/workflows/ci.yml` (one added step in the `verify` job)
- `.github/CONTEXT.md`, `docs/operations.md` (one sentence each)
- `advisor-plans/README.md` (status row)

`<version>` is the number of the release branch your PR targets (the branch
`release/<version>`). If you were told to work from `main` with no release
branch open, STOP and ask which version to use.

**Out of scope** (do NOT touch, even though they look related):

- `apps/web/src/lib/app-version.ts`, `changelog.ts`, the dialog component and
  their tests: the mechanism is correct; only its input is stale.
- `apps/web/vitest.config.ts`'s stand-in `__APP_VERSION__` of `"0.0.0"`.
- `e2e/tests/specs/changelog.spec.ts`.
- Other workspaces' `version` fields (`0.0.0` / `0.5.0`): nothing reads them.
- Older changelog files.
- `pnpm-lock.yaml` (a version field change does not alter it; if it changes,
  something else happened — STOP).
- The release skill outside this repository; mention it in your report instead
  (see Maintenance notes).

## Git workflow

- Branch: `agent/app-version-follows-release`, from the current release branch.
- One commit for the version and notes, one for the CI step and docs. Message
  style: plain imperative sentence, e.g. `Show the release's own version and notes in the app`.
- PR into the release branch, never `main`. Do NOT push or open a PR unless the
  operator told you to.

## Steps

### Step 1: Set the version

Set `"version"` to `<version>` in `package.json` and `apps/web/package.json`.

**Verify**: `node -p "require('./package.json').version + ' ' + require('./apps/web/package.json').version"`
→ prints `<version> <version>`; `git diff --stat` lists exactly those two files.

### Step 2: Add the release notes

Create `apps/web/changelog/<version>.en.md` and `<version>.fr.md` with the
owner's text (decision 2). The draft below covers what changed for people since
0.6.2; replace `<version>` with the real number. Keep the sentence containing
`MyTuums <version>` — the browser spec looks for it.

`<version>.en.md`:

```md
## Your account, your choice

MyTuums <version> lets you delete your account yourself and see where you are signed in.

- Delete your account from Settings, under Account. It is hidden straight away and deleted after 30 days.
- Changed your mind? Sign in again within those 30 days and the deletion is cancelled.
- Replies other people wrote under your posts stay readable; your own post shows as deleted.
- Settings, under Security, lists every place you are signed in. End any login you do not recognise.
```

`<version>.fr.md`:

```md
## Votre compte, votre choix

MyTuums <version> vous permet de supprimer vous-même votre compte et de voir où vous êtes connecté.

- Supprimez votre compte depuis Paramètres, section Compte. Il est masqué immédiatement, puis supprimé au bout de 30 jours.
- Vous changez d’avis ? Reconnectez-vous dans ces 30 jours et la suppression est annulée.
- Les réponses écrites par d’autres sous vos publications restent lisibles ; votre publication apparaît comme supprimée.
- Paramètres, section Sécurité, liste tous les endroits où vous êtes connecté. Mettez fin à toute connexion que vous ne reconnaissez pas.
```

Before using the draft, check each claim against `docs/product.md` (sections
"Account deletion" and "Accounts and authentication") and the Settings pages'
real labels in `apps/web/messages/en.json` / `fr.json`; use the app's own words
for section names. Do not add anything the product docs do not state.

**Verify**: `pnpm build` → exit 0 (the build fails on raw HTML or a bad link in
the notes); `pnpm --filter @my-tuums/web exec vitest run src/build/changelog.test.ts src/lib/changelog.test.ts` → all pass.

### Step 3: Prove it in the browser spec

Run the "Changelog browser spec" command.

**Verify**: `1 passed`. If the e2e stack cannot run on your machine, say so in
your report and rely on the `E2E tests` CI job; do not skip the check silently.

### Step 4: Add the release-PR guard (only if decision 3 is "yes")

In `.github/workflows/ci.yml`, in the `verify` job, add this step directly
after the `pnpm/setup` step and before `- run: pnpm verify:ci`:

```yaml
- name: Release branch, app version and release notes agree
  if: github.event_name == 'pull_request' && startsWith(github.head_ref, 'release/')
  env:
    HEAD_REF: ${{ github.head_ref }}
  run: |
    expected="${HEAD_REF#release/}"
    actual="$(node -p "require('./apps/web/package.json').version")"
    root="$(node -p "require('./package.json').version")"
    if [ "$actual" != "$expected" ] || [ "$root" != "$expected" ]; then
      echo "::error::release/$expected ships app version $actual (root $root). Set both package.json versions to $expected."
      exit 1
    fi
    for locale in en fr; do
      if [ ! -s "apps/web/changelog/$expected.$locale.md" ]; then
        echo "::error::apps/web/changelog/$expected.$locale.md is missing or empty."
        exit 1
      fi
    done
```

The branch name reaches the script through `env`, never by writing
`${{ … }}` inside `run:` (that would let a branch name inject shell).

Then add one sentence each to:

- `.github/CONTEXT.md`, under "Invariants", next to the `Verify` bullet: the
  `Verify` job refuses a PR from `release/<version>` into `main` unless both
  `package.json` versions equal `<version>` and
  `apps/web/changelog/<version>.{en,fr}.md` exist.
- `docs/operations.md`, section "CI checks": the same rule, as a release
  requirement ("a release PR needs its version and release notes").

**Verify**:

- `git diff .github/workflows/ci.yml` shows only the added step.
- Simulate both outcomes locally from the repository root:
  - `HEAD_REF=release/<version> bash -c '<the run block above>'` → exit 0, no output.
  - `HEAD_REF=release/9.9.9 bash -c '<the run block above>'` → exit 1 with the "ships app version" error.
- `pnpm docs:check` → exit 0.

### Step 5: Format and run the full gate

Run `pnpm format`, then `pnpm verify`.

**Verify**: both exit 0; `git status --short` shows only in-scope files.

## Test plan

- No new test files. The existing `e2e/tests/specs/changelog.spec.ts` already
  asserts the three things this plan fixes (dialog title, notes text, footer)
  against whatever version `apps/web/package.json` declares; Step 3 runs it.
- The CI step is exercised by the two local simulations in Step 4 and, for
  real, by the next release PR.

## Done criteria

Machine-checkable. ALL must hold:

- [ ] `node -p "require('./apps/web/package.json').version"` and `node -p "require('./package.json').version"` both print `<version>`
- [ ] `ls apps/web/changelog/<version>.en.md apps/web/changelog/<version>.fr.md` → both exist
- [ ] `grep -c "MyTuums <version>" apps/web/changelog/<version>.en.md apps/web/changelog/<version>.fr.md` → `1` each
- [ ] `pnpm build` exits 0
- [ ] `pnpm verify` exits 0
- [ ] if decision 3 is "yes": `grep -c "Release branch, app version and release notes agree" .github/workflows/ci.yml` → `1`
- [ ] `git status --short` shows only files from the in-scope list
- [ ] `advisor-plans/README.md` status row for 010 updated

## STOP conditions

Stop and report back (do not improvise) if:

- The "Owner decisions" section has no answers, or answer 1 or 3 differs from
  the recommendation.
- `apps/web/package.json` is no longer at `0.6.2`.
- There is no open `release/<version>` branch to take the number from.
- `pnpm build` fails on the notes after you have removed any HTML and checked
  the links.
- The changelog browser spec fails for a reason other than the notes' text.
- The CI step would need a new job, a new action or a secret.

## Maintenance notes

- **For the owner**: the release procedure (the `mytuums-release` skill, outside
  this repository) has no "set the version and write the notes" step; that is
  how the number fell eight releases behind. Add the step there. With decision
  3 = yes, CI enforces it from then on.
- With the guard, every release needs notes. For a release with nothing
  user-visible, one honest line is enough ("MyTuums 0.x.y is a maintenance
  release: nothing changes for you."). If popping a dialog for that is
  unwanted, the alternative is to let such releases ship without notes: the
  dialog already stays closed when the file is missing, but then
  `e2e/tests/specs/changelog.spec.ts` must stop expecting the dialog on those
  releases and the guard must drop its notes check. That is a product decision,
  deliberately not taken here.
- **For the reviewer**: check the notes against the product docs, in both
  languages; they are shown to every visitor, signed in or not. Check that the
  workflow step reads the branch name from `env`.
- The version also drives the "beta" tag in the header
  (`apps/web/src/lib/app-version.ts`: below 0.5 is alpha, 0.5 up to 1.0 is
  beta). Moving from 0.6.2 to 0.10.x keeps "beta" — `0.10` is minor version
  ten, not one. No change needed; mentioned so nobody "fixes" it.
