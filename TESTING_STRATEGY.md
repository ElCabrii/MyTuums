# Testing strategy

What MyTuums tests, where, and how to decide whether a new test should exist.

The goal is not coverage. It is **confidence per unit of maintenance cost and
feedback time**. A suite developers trust and run is worth more than a larger
one they skip.

The application API contract is REST at `/api/v1`; HTTP gates and error
envelopes are tested through REST, while `/rpc` remains reserved as a 404.

## Verification levels

| Level         | Command            | Needs                                                        | Use it                                                    |
| ------------- | ------------------ | ------------------------------------------------------------ | --------------------------------------------------------- |
| **fast**      | `pnpm test:unit`   | local workerd for the native fixtures                        | while editing                                             |
| **branch CI** | `pnpm verify:fast` | Node, build tools and Docker (`pnpm build` builds the image) | release-branch pushes and PRs targeting non-main branches |
| **PR**        | `pnpm verify`      | Docker, local workerd/Postgres/R2                            | before you call the work done                             |
| **full**      | `pnpm verify:full` | `verify`'s needs plus Chromium                               | before a release, or when a change crosses the browser    |

CI's `Verify` job runs `pnpm verify:ci`, which is `pnpm verify` without the Postgres suites; the `Postgres suites` job runs those, so together they cover `pnpm verify`. Narrower still
while iterating: `pnpm --filter @my-tuums/web exec vitest run src/atoms/like.test.ts`.

Every PR checks OpenAPI compatibility; branch CI runs
`bash scripts/generate-native-clients.sh` when its inputs are modified; see
[.github/CONTEXT.md](.github/CONTEXT.md).

`verify:fast` runs builds, static checks, migration metadata checks and
`pnpm test:fast`: the API/auth/db/link-fetcher unit suites, the server pure
project (no workerd) and web's Node project. DOM, native Worker/Workflow,
browser and Container checks run on PRs targeting `main` and pushes
to `main`. The Postgres API integration suite cannot fit the five-minute fast budget,
so branch CI runs it as its own `Postgres suites` job, and it stays part of
the full suite too. A push whose files a pull request already passed with is not
tested again ([reused results](docs/operations.md#reused-results)). This changes
when tests run, not which tests exist; local
completion still requires `pnpm verify`. Job names, timeouts and deploy gates:
[operations](docs/operations.md#ci-checks).

## Critical behaviours

These are what the suite exists for. If a change puts one of them at risk, it
needs a test; if a test does not defend one of them (or something like them),
it probably should not exist.

1. **Authorization and the moderation hierarchy.** Nobody acts at or above
   their own rank; nobody acts on themselves; `/api/auth/admin/*` stays 404'd
   so the moderation REST routes (`/api/v1`) are the only path to a moderation action.
2. **The audit log is append-only and truthful.** Every effect latches its guard
   in the same atomic transaction; concurrent inverse actions log exactly one row and send
   exactly one email; a rollback leaves no row, no state change and no mail.
3. **Appeals cannot be replayed or aimed at a superseded action.**
4. **Media authorization.** A viewer can resolve a display object they are
   allowed to see and never someone else's untouched original; blocks and bans
   remove access; `/media` is session-optional: an anonymous caller is authorized
   per key as a null viewer (no owner exemption, no moderator bypass), and a
   presented session that cannot be read fails closed with 503.
5. **Uploads cannot carry script.** Types are sniffed from bytes, not trusted
   from the declaration; SVG is refused on both sides.
6. **Session and page gates.** A signed-out visitor is redirected with their
   destination preserved and never into a loop; the gate fails open on a
   database blip rather than mass-signing-out.
7. **Onboarding and legal consent gates** hold every API route, including
   accounts that arrived through OAuth with nothing to gate on.
8. **Request-body caps** are enforced before the API buffers a body, for declared and
   chunked framing alike, with the signed-out appeal surface keeping its own
   lower ceiling.
9. **No open redirects** out of `?redirect=`.
10. **The privacy projection.** No email address reaches a rendered page or an
    API response.
11. **The deployment artefact boots.** The Worker serves the SPA, answers
    `/health` against a real database, redirects the page gate, and registers
    the configured OAuth providers. Hosted provider exchange remains a separate check.

## Target architecture

Derived from this codebase's risk profile, not from a pyramid ratio.

### Unit — `*.test.ts(x)`, no I/O

**Where the rules live.** Pure logic, state transitions, parsing and encoding
edge cases we own, Jotai atoms, and component behaviour that is observable
through the accessibility tree.

In `apps/web` the file's extension is its environment declaration, enforced by
two Vitest projects: `*.test.ts` runs under Node (`test:node`), `*.test.tsx`
under jsdom, and the rare non-React test that genuinely owns document
behaviour (canvas, `document.head`, `window.location`) is named
`*.dom.test.ts` to join the jsdom project. A `.test.ts` that reaches for a
browser API fails loudly instead of silently gaining jsdom — and Node's setup
provides no `window`, so production code that starts depending on browser
globals cannot hide behind the test environment. When a rendered behaviour is
already owned by the atom/helper underneath it, the component test only proves
its wiring (see `paginated-state.test.tsx` vs its consumers).

Must pass with **no database reachable**. The `*.int.test.ts` file name is what
moves a test into the integration project, and no unit test may import a
database harness (`@my-tuums/db/testing`, `packages/api/src/testing/harness.ts`)
— reviewers reject one.

`apps/server`'s tests belong here too: they drive the Worker request handler
with Web `Request` objects, which is where the routing order, the body caps, the
page gate and the security headers are pinned.

### Integration — `*.int.test.ts` in `packages/api`

**Where the boundary lives.** A real local Postgres database, the real Better Auth instance,
the real REST routes and services. Reach for it when the property _is_ the boundary:
atomic transactions, latched guards, keyset pagination, visibility predicates,
cascades, rate-limit tiers, the auth database hooks.

Do not re-enumerate domain edge cases here that a unit test already owns.

Object storage is the one boundary deliberately faked (`testStorage` in the
harness): the Postgres domain suite owns no provider resources, and
"the row points at the object we wrote" needs no bucket.

### Contract — `e2e/tests/api/*`

**Where the wire lives.** No browser, no auth state, runs in about a second
and a half for the whole project: security headers, CSP, CORS, the API error
envelope, the media and page gates over real HTTP.

This is the cheapest layer that can see the assembled server. Prefer it over a
browser spec whenever the assertion is about a response rather than a screen.

### End-to-end — `e2e/tests/specs/*`

**Deliberately scarce.** A browser journey earns its place only when the thing
being proved genuinely crosses the browser: a real WebAuthn ceremony, a real
TOTP challenge round trip, a canvas re-encode landing in a bucket, an
optimistic cache surviving a navigation, a CSS composition at a real viewport
width, or an axe scan.

What is currently there and why it is there:

| Spec                                                                                     | Why no cheaper layer can do it                                                                                                                                                                                                                            |
| ---------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `auth`, `welcome`, `legal-consent`, `email-verification`, `password-reset`               | the gates compose across navigations and real redirects                                                                                                                                                                                                   |
| `two-factor`                                                                             | a real WebAuthn authenticator and a live TOTP round trip                                                                                                                                                                                                  |
| `compose`, `thread`, `like`, `repost`, `bookmark`, `follow`, `feed`, `search`, `profile` | optimistic cache patches, ordering and layout in a real browser                                                                                                                                                                                           |
| `notifications`                                                                          | the unread badge and mark-read journey across two live sessions                                                                                                                                                                                           |
| `email-change`                                                                           | the emailed link surviving the sign-in, the click on each page, and Settings showing the new address from the refreshed session                                                                                                                           |
| `account-deletion`                                                                       | the dialog, the login ending, and the sign-in that cancels it saying so through a cookie the server sets                                                                                                                                                  |
| `native-sign-in`                                                                         | an app's sign-in through the system browser: a real redirect to its loopback address, and the web ending that login                                                                                                                                       |
| `settings`                                                                               | a canvas re-encode reaching a real bucket and coming back through `/media`; a provider link refused by the real server coming back to Settings with its reason                                                                                            |
| `moderation`                                                                             | report → queue → remove → appeal across two signed-in people                                                                                                                                                                                              |
| `messages`, `message-groups`                                                             | a first message landing as a request across two sessions; live membership changes reconciling two open panes without a reload                                                                                                                             |
| `message-media`, `video-upload`                                                          | canvas to multipart, MediaRecorder to audio playback, tus to a processing message; the composer preflight reading real container metadata and uploading resumably                                                                                         |
| `message-hold`                                                                           | touch timing on a mobile viewport: a hold, not a tap or scroll, opens message actions                                                                                                                                                                     |
| `games`, `games-favorites`                                                               | the public directory driven as an anonymous visitor; the favorite journey across pages                                                                                                                                                                    |
| `steam-gaming`                                                                           | leaving for Steam and coming back to link an account, the owner's numbers on a game's page, then a second person opening the shared library with its achievements and a game in a post, until the achievements are turned off and the account is unlinked |
| `riot-gaming`                                                                            | leaving for Riot and coming back to link an account, then a second person opening its matches and a post losing its match when the account is unlinked                                                                                                    |
| `dota2-gaming`                                                                           | turning Dota 2 on for a linked Steam account and showing it, then a second person seeing its matches and a post losing its match when it is turned off                                                                                                    |
| `faceit-gaming`                                                                          | leaving for FACEIT and coming back to link an account, then a second person seeing its level and matches and a post losing its CS2 match when the account is unlinked                                                                                     |
| `action-bar`, `responsiveness`                                                           | hit areas and layout at real viewport widths, which jsdom cannot see                                                                                                                                                                                      |
| `video-player`                                                                           | media-element playback ownership and fullscreen layout                                                                                                                                                                                                    |
| `analytics-consent`                                                                      | a real browser emits no analytics event before opt-in                                                                                                                                                                                                     |
| `changelog`                                                                              | the announced release popping up once, never signed out or on a new device, and the footer version opening the notes                                                                                                                                      |
| `a11y`, `csp`, `i18n`, `theme`                                                           | properties of a rendered document                                                                                                                                                                                                                         |

### Native runtime and artifact tests

The actual Wrangler application/branding bundles and Vite assets execute in
workerd; the jobs suite executes real compiled Workflows with Postgres/R2. This is the
deployment-boundary coverage; CI's `Docker image builds` job only builds and
smoke-checks the link-fetcher Container image. Email builders also run with React
Email's workerd export to catch bundling regressions.
These tests use local runtime I/O and synthetic providers; they do not prove
hosted Stream codec fidelity or Email Service delivery. They run through the
existing `test:unit` orchestration despite being runtime integration checks.

`pnpm test:unit` runs one workspace task at a time (`--concurrency=1`): the
native workerd/Postgres/R2 suites and the web suite contend, and an R2 pagination test
timed out when they ran together.

## When does a test deserve to exist?

Write it if it protects at least one of these:

- a critical business invariant;
- a public API or externally observable contract;
- an important integration boundary;
- a security, authorization, concurrency, transactional or data-integrity
  property;
- a regression that actually happened and could plausibly happen again;
- domain logic complex enough that several plausible implementations are wrong;
- a critical user journey no cheaper layer can establish.

Do **not** write it because it raises coverage, exercises a line, tests a
method, or completes a checklist.

Before writing, ask: **"if I subtly broke this behaviour, would an important
test fail?"** If an existing one would, you are about to write a duplicate.

## Rules for coding agents

Short on purpose. Follow them.

- Do not add a test for every new function. Add one when a listed protection
  applies.
- Do not optimise for coverage percentage. There is no target and there will
  not be one.
- Test externally observable behaviour, not private helpers, call order, or
  intermediate state.
- Prefer regression tests for bugs that actually happened. Name the issue in
  the test name or a comment.
- Prefer the smallest test that can catch the failure. When fixing a bug, first
  find the cheapest reliable level at which the regression reproduces.
- Do not duplicate an assertion across layers. If the rule is already pinned in
  `packages/auth/src/rules.ts`'s tests, do not re-prove it through a browser.
- Do not mock something merely because mocking is easy. Test the real boundary
  where the boundary is the point.
- Do not add an E2E test when a narrow integration or `e2e/tests/api` test gives
  the same confidence.
- Do not add snapshot tests for structured behaviour that can be asserted
  explicitly.
- Do not add a fixture or factory until repeated setup genuinely justifies it.
  Test code must stay simpler than the production code it guards.
- Do not fix a flaky test with a retry. Fix the source, or quarantine it
  explicitly with a comment saying why.
- Run the smallest relevant test set while iterating; run `pnpm verify` before
  declaring the work complete.
- For a critical user-facing change, verify the real behaviour end to end when
  the environment permits it.

### Fixtures in `packages/api`

`createTestUser` mints an account and a session through
`@my-tuums/auth/testing`, which costs about 95ms. `createPasswordTestUser`
goes through production sign-up and sign-in and costs about 430ms — two scrypt
hashes. Use the second **only** when a password being accepted or refused is
the assertion; there are currently seven calls, in
`account-deletion.auth.int.test.ts`, `moderation.int.test.ts` and
`rest-native.int.test.ts`. Everywhere else the account is a premise, and
`auth.int.test.ts` is where sign-up itself is under test.

## Further reading

- [.github/CONTEXT.md](.github/CONTEXT.md) — the CI jobs and their invariants.
- [CONTEXT.md](CONTEXT.md#verification-matrix) — which command to run for which change.
