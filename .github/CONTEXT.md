# .github context

## Responsibility

Three verification workflows and one deployment path. `workflows/ci-fast.yml`
(`Fast checks`, `Postgres suites`, and `Native clients`)
runs on `release/**` pushes and PRs targeting non-`main` branches;
`workflows/ci.yml` (`Verify`, `E2E tests`, `Docker image builds`, `Postgres suites`)
runs on PRs targeting `main` and pushes to `main`. `workflows/api-compat.yml`
checks API compatibility on every PR, including PRs targeting `main`. After the target's checks pass, a
`release/**` push deploys preview and a `main` push deploys production, both
through `packages/db/scripts/deploy-preview.ts`. A push whose files a pull request
already passed with skips the suites and deploys. Pull requests only verify. Which
job covers which test level is in
[TESTING_STRATEGY.md](../TESTING_STRATEGY.md#verification-levels); the deploy
gates and the operator fallback are in
[docs/operations.md](../docs/operations.md#ci-checks).

## Start here

| File                       | Owns                                                            |
| -------------------------- | --------------------------------------------------------------- |
| `workflows/ci.yml`         | full verification for main PRs/pushes and production deployment |
| `workflows/ci-fast.yml`    | fast branch verification and preview deployment                 |
| `workflows/api-compat.yml` | OpenAPI compatibility for every pull request                    |
| `actions/`                 | shared setup and Postgres suites                                |
| `workflows/opencode.yml`   | comment-triggered agent, separate from CI                       |
| `../docs/operations.md`    | CI jobs, deploy gates and the operator fallback                 |

## Change map

- Add repository-wide checks to `../package.json`'s `verify` script, and to
  `verify:ci` unless they need Postgres.
- Keep `verify:fast`, `verify:ci` and `verify` aligned on their shared checks; `verify:fast`
  swaps the heavy suites for `test:fast` (composition in
  [TESTING_STRATEGY.md](../TESTING_STRATEGY.md#verification-levels)).
- Change browser setup in the `e2e` job and `../e2e/CONTEXT.md` together.
- Update an action by resolving its full commit and retaining the version comment.
- Change which pull request results a push may reuse in
  `../packages/db/scripts/preview-deploy-checks.ts`; `../packages/db/scripts/reuse-proof.ts`
  asks it for the workflows and the deploy asks it again. A suite added to either
  workflow must be added to its list there.
- Change deployment ordering and branch admission in
  `../packages/db/scripts/deploy.ts`; the workflow only selects the target
  after the required checks pass. CI never passes `--maintenance`: the deploy
  reads the live mode and stops while writes are frozen
  ([operations](../docs/operations.md#write-maintenance-mode)).

## Invariants

- Every action is pinned to a full commit SHA. Checkout uses
  `persist-credentials: false`. Jobs get `contents: read`; only `reuse` and the
  deploys also read actions, checks and pull requests.
- A push runs no suite when a pull request into that branch already passed with
  the same files: the merge commit's tree equals the PR head's tree, the head contains every parent of
  that commit, the base was not retargeted, deleted or rewritten after those runs,
  a run is at least as recent as the PR, and every `pull_request` run of the expected
  workflow on that head succeeded with each suite's check from GitHub Actions
  successful (`Fast checks`, `Postgres suites` and `Native clients` for preview;
  `Verify`, `E2E tests`, `Docker image builds` and `Postgres suites` for
  production). Anything else, including an API error, runs everything. So a PR
  merged while behind its base, or a direct push, is tested again.
- Every job that `needs: reuse` keeps `!cancelled()` in its `if`. Pull requests
  skip `reuse`, and a job skipped with it would pass as a required check. A
  cancelled run reports those jobs as `cancelled`, which does not pass.
  `../packages/db/scripts/preview-deploy-checks.test.ts` reads both workflows for this.
- `Native clients` is never skipped: `main` requires it, and the release PR gets
  it from the push run on its head. A reused run succeeds without generating.
- `Verify` runs `pnpm verify:ci` (`pnpm verify` minus the Postgres suites, which
  the `Postgres suites` job owns), including Worker artifact and native
  Workflow checks. Builds precede lint/typecheck because Vite generates sources.
  On a PR from `release/<version>`, a step after checkout and setup, before
  `pnpm verify:ci`, fails unless both `package.json`
  versions equal `<version>` and `apps/web/changelog/<version>.{en,fr}.md` hold notes (frontmatter alone does not count);
  the branch name reaches the script through `env`, never inside `run:`.
- `Native clients` runs `bash scripts/generate-native-clients.sh` (Swift, Kotlin
  and Rust generation, compilation and smoke tests) only when the spec, native
  transform, generator/test scripts or smoke sources change. It cleans old and
  generated clients on the shared runner. The native clients decode an unknown
  error `code`, and a new value in a success answer, instead of failing: Swift through
  the generator's `enumUnknownDefaultCase`, Kotlin and Rust through an open string that
  `scripts/native-openapi.jq` substitutes for the enum, so both are additive for
  installed apps. A one-value enum stays closed, because it tells the variants of a
  union apart. The canonical spec keeps the exact enums.
- `API compatibility` compares the PR's spec with its base using oasdiff and
  reports breaking changes. Errors fail unless the PR has `api-breaking`;
  adding or removing a label reruns the compatibility workflow. Its own tests
  exercise compatible, breaking, overridden and invalid specs. Labeling is an explicit exception,
  not a substitute for reviewing the impact on installed clients.
- Branch filters select the two workflows. Do not merge them, or add to
  `ci-fast.yml` a skippable job named `Verify`, `E2E tests` or
  `Docker image builds`: a release push tests the release PR's head commit, and
  a skip there would pass the required check without running it.
- `E2E tests` builds the SPA before starting its disposable Worker/Postgres/R2 stack.
  It uses synthetic Access/mail/Stream providers and never loads bucket secrets.
- All verification jobs use the self-hosted runner; Node jobs use Node 24 and the frozen pnpm
  lockfile; the reuse and deploy jobs use GitHub-hosted `ubuntu-latest`. Browser system
  libraries must already be installed on the self-hosted runner, and its Actions
  runner must be 2.327.1 or newer for the Node 24 action majors.
- `Fast checks` has a five-minute timeout, including checkout and dependency
  setup. `Verify` and `Native clients` have 60 minutes,
  `Postgres suites` 75 (each command in `actions/postgres-suites` also has its own
  `timeout`), `E2E tests` and `Docker image builds` 30. Runner queue time and
  deployment are outside the fast-check budget; a timeout fails the check and
  blocks preview deployment. Confirm successful timings on the actual runner.
  Workflow concurrency is scoped by
  event type and PR number or branch name. New commits cancel older runs of the
  same PR without cancelling a push run. Active pushes finish because cancellation
  during migrations or a multi-Worker deployment could leave an environment on
  mixed versions; newer pushes to the same branch wait for the active run.
  The self-hosted runner executes one job at a time, so `Fast checks` and
  `Postgres suites` queue behind each other. The deploy gate's thirty-minute
  wait still covers one newer branch run of that commit; a second queued run is
  outside it and fails the deployment instead of proceeding.
  The runner has 4 CPUs and 15 GiB. Jobs are safe to run side by side except
  `E2E tests`, whose app ports are fixed in `../e2e`: `db:test:setup` takes free
  host ports for Postgres and PgBouncer when `PG_TEST_PORT=0`, under a per-run
  Compose project, and the image check runs by image id.
  `actions/setup` points `TMPDIR` at the runner-owned temporary directory, avoiding the host
  `/tmp` quota that previously caused SQLite write failures during badge tests.
  Turbo explicitly passes `TMPDIR` through its strict environment filter; setting
  it only on the workflow step does not reach nested Worker tests. Playwright reports survive test failure and expire after seven days.
- `Docker image builds` builds the private link-fetcher Container image and
  checks that its non-root user can read the generated bundle. It keeps its
  historical name because branch protection requires it.
- The comment-triggered `opencode` workflow retains its own authorization and
  provider configuration and is separate from CI. It downloads one pinned
  OpenCode release, checks its SHA-256 and runs the upstream action's one command
  itself, because that action, even pinned, installs the newest release of the day
  beside the provider key. It starts only
  when an owner, member or collaborator comment begins with `/oc` or
  `/opencode` as a whole leading token (the bare command or the command followed
  by a space); a command appearing elsewhere in a comment does not start it.
  Runs are serialized per issue or pull request by the `opencode-<number>`
  concurrency group without cancelling a run in progress. Its write authority
  comes from the action's GitHub App token (OIDC `id-token: write`), not from
  the job's read-only `permissions:` block.
- Production and preview deployments have separate concurrency groups. Different
  release branches therefore serialize writes to the one preview environment.
  The branch workflow waits for `Native clients` as well as `Fast checks` and
  `Postgres suites` before preview deployment; the manual deploy command still
  checks the latter two on the exact commit, or their reuse proof when CI skipped
  them. That command proves the reuse itself and trusts no job output. It also
  refuses a commit that is no longer the branch's tip on GitHub, so re-running an
  older run fails at its deploy job.
  The deploy jobs use the repository's `CLOUDFLARE_API_TOKEN` secret and public
  `VITE_GOOGLE_CLIENT_ID` variable. The preview deploy also gets the Access service
  token `CF_ACCESS_CLIENT_ID` / `CF_ACCESS_CLIENT_SECRET`, to read `/health`.
  Runtime Worker secrets stay in Cloudflare.

## Verification

Run `pnpm verify:fast`, `pnpm verify` and `pnpm test:e2e` locally as appropriate.
Validate workflow YAML and compare its commands with those scripts. Hosted CI
execution is a separate check once the branch is pushed; local success does not
prove the runner is available.
