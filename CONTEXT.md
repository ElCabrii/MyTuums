# Repository context

The repository map for MyTuums. Use the routing table to reach the context that
owns a change; use `docs/` for cross-package architecture, product behavior,
operations, and security.

## Repository

MyTuums — a Twitter-style social app (posts, replies, likes, bookmarks,
follows, profiles, messages, moderation) with real authentication. pnpm 12 +
Turborepo on Node 24, TypeScript strict everywhere. It runs on Cloudflare
(Workers, PlanetScale Postgres, R2, Durable Objects, Workflows, Stream, one Container). The
environments are `local`, `preview` and `production`; deploys and resource
identities are in [docs/operations.md](docs/operations.md).

| Workspace                  | Package                     | Owns                                                              |
| -------------------------- | --------------------------- | ----------------------------------------------------------------- |
| `apps/web`                 | `@my-tuums/web`             | React 19 + Vite SPA, TanStack Router, Jotai                       |
| `apps/branding`            | `@my-tuums/branding`        | the public landing site served at about.mytuums.com               |
| `apps/server`              | `@my-tuums/server`          | Cloudflare application Worker and native maintenance CLIs         |
| `apps/link-fetcher`        | `@my-tuums/link-fetcher`    | private Cloudflare Container for guarded rich-link HTTP           |
| `apps/jobs`                | `@my-tuums/jobs`            | Cloudflare Workflows, video processing, Cron recovery and pruning |
| `packages/api`             | `@my-tuums/api`             | REST API (`/api/v1`), business rules, media, moderation           |
| `packages/auth`            | `@my-tuums/auth`            | the single better-auth instance                                   |
| `packages/db`              | `@my-tuums/db`              | Drizzle schema, migrations, test-database guards                  |
| `packages/observability`   | `@my-tuums/observability`   | what may be logged: safe events, errors, routes, client beacon    |
| `packages/gaming-contract` | `@my-tuums/gaming-contract` | vendored RPC contract with the private MyTuums-Gaming service     |
| `e2e`                      | `@my-tuums/e2e`             | Playwright journeys over the real stack                           |

## Context routing

| If the change is about                                     | Go to                                                                                                                        |
| ---------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| UI, routes, client state, i18n copy, theme                 | [apps/web/CONTEXT.md](apps/web/CONTEXT.md)                                                                                   |
| The public landing site at `about.mytuums.com`             | [apps/branding/CONTEXT.md](apps/branding/CONTEXT.md)                                                                         |
| HTTP routing, config validation, headers, Worker runtime   | [apps/server/CONTEXT.md](apps/server/CONTEXT.md)                                                                             |
| Cloudflare background execution and scheduled recovery     | [apps/jobs/CONTEXT.md](apps/jobs/CONTEXT.md)                                                                                 |
| Outbound rich-link networking                              | [apps/link-fetcher/CONTEXT.md](apps/link-fetcher/CONTEXT.md)                                                                 |
| Business rules, REST API routes, moderation, media/storage | [packages/api/CONTEXT.md](packages/api/CONTEXT.md)                                                                           |
| Browser push (subscriptions, delivery, keys)               | [packages/api/CONTEXT.md](packages/api/CONTEXT.md), [docs/browser-notifications.md](docs/browser-notifications.md)           |
| Video upload, processing, playback                         | [docs/videos.md](docs/videos.md), [apps/jobs/CONTEXT.md](apps/jobs/CONTEXT.md)                                               |
| Sign-in, OAuth providers, sessions, auth email             | [packages/auth/CONTEXT.md](packages/auth/CONTEXT.md)                                                                         |
| Native app sign-in, bearer tokens                          | [docs/native-auth.md](docs/native-auth.md), [packages/auth/CONTEXT.md](packages/auth/CONTEXT.md)                             |
| Account deletion (request, cancel, purge, emails)          | [docs/product.md](docs/product.md#account-deletion), [packages/api/CONTEXT.md](packages/api/CONTEXT.md)                      |
| Logged events, error details, the client error beacon      | [packages/observability/CONTEXT.md](packages/observability/CONTEXT.md)                                                       |
| Schema, migrations, test databases                         | [packages/db/CONTEXT.md](packages/db/CONTEXT.md)                                                                             |
| Linked gaming accounts, the MyTuums-Gaming RPC contract    | [packages/gaming-contract/CONTEXT.md](packages/gaming-contract/CONTEXT.md), [packages/db/CONTEXT.md](packages/db/CONTEXT.md) |
| End-to-end journeys                                        | [e2e/CONTEXT.md](e2e/CONTEXT.md)                                                                                             |
| Workflows, CI jobs                                         | [.github/CONTEXT.md](.github/CONTEXT.md)                                                                                     |
| Repository lint and TypeScript tooling                     | root configs, `package.json`, `tools/oxlint/`                                                                                |

Cross-package questions — how the pieces fit, what a request does end to end —
are answered in [docs/architecture.md](docs/architecture.md).

## Cross-cutting invariants

Only invariants that span packages live here. Package-local invariants belong
to the owning context.

- **The TypeScript 7 CLI and TypeScript 6 API compatibility package are both
  intentional.** `@typescript/native` supplies the `tsc` binary used by every
  typecheck, while dependencies named `typescript` resolve to
  `@typescript/typescript6` for tools such as typescript-eslint that still load
  the compiler API. Do not collapse them until those tools support the
  TypeScript 7 API.
- **One origin in production.** The server serves the built SPA, because
  `apps/web/src/api/rest-client.ts` resolves requests against `window.location.origin`
  and uploaded images are stored as relative `/media/` paths. Split them
  across origins and the API calls and every image break together.
- **The signed-out allowlist has exactly one definition.**
  `packages/api/src/constants.ts` owns `SIGNED_OUT_PATHS` (exact paths) and
  the `/post/` and `/games/` prefix rules behind `isSignedOutPath`; the server's page gate
  and the client's `useRequireSignedIn` both read that. Duplicating it lets
  the two gates disagree and bounce a visitor between them forever.
- **The browser-safe subpaths stay dependency-free.**
  `@my-tuums/api/constants`, `@my-tuums/api/badges`,
  `@my-tuums/api/dimensions`, `@my-tuums/api/post-image`,
  `@my-tuums/api/roles`, `@my-tuums/api/rest/schema`,
  `@my-tuums/auth/rules` and `@my-tuums/auth/native` must never import
  `@my-tuums/db`; the web app imports them, and `eslint.config.ts` enforces
  both halves: apps/web may import only these subpaths (plus types from the
  API root), and these modules may not import server, database or runtime
  packages. `rest/schema` (the API error body) is the one that also imports
  `@my-tuums/auth/rules`, and `rest/codes` is its only sibling import. The rest
  of `packages/api/src/rest` is not web-importable: `rest/contract` alone would
  add every route's schemas and Drizzle to the first download.
  Those subpaths are the only imports `apps/web` may take from the API/auth
  packages. `@my-tuums/observability` is browser-safe as a whole: it has no
  runtime dependency and may import only its own files.
- **Auth-owned user fields are written through the auth client only.**
  `packages/auth`'s database hooks enforce their user-field rules; an API
  route writing them bypasses validation. The duplicated handle columns
  have one additional database invariant: the triggers in
  `packages/db/drizzle-pg/0001_triggers.sql` derive both lowercase
  values from `username` on every write, so a direct writer or a Worker version
  still running during a rollout cannot split them.
- **The client's provider list and the server's credentials must agree.**
  `VITE_SOCIAL_PROVIDERS` is baked into the bundle at build time and the
  browser cannot see server env. The deploy command pins it to
  `google,discord,twitch`, and the app Worker refuses to start without all three
  credential pairs.
- **Rate limiting is not uniform.** Most policies key on `user:<id>`; the
  signed-out appeal path keys on the capability the caller presented. See
  [docs/security.md](docs/security.md).
- **Destructive database helpers refuse any database not ending in `_test`.**
- **Migrations run before the Workers are replaced, never at Worker startup.**
  The deployment command applies them once per release.
- **A Postgres database owns its whole R2 bucket namespace.** Image reconciliation
  deletes every listed object the database does not reference, so a database/bucket
  pair mismatch destroys media. Keep database, bucket and Stream namespace
  isolated by environment; maintenance CLIs validate the tuple.
- **The account rules have exactly one definition.**
  `packages/auth/src/rules.ts` (`@my-tuums/auth/rules`) owns the handle bounds,
  charset and lowercase normalization, the date-of-birth parse and age
  comparison, the bio limit, the preference lists, and every English rejection
  string. The browser forms, the better-auth hooks and plugin config, and
  `usernameInput` in `packages/api/src/users.ts` all read it. Those strings are
  also the keys of `apps/web/src/lib/auth-error-message.ts`; restate one
  anywhere and server rejections render untranslated.

## Generated files

These artifacts are generator-owned. Run the generator and commit its output
(or nothing where the artifact is git-ignored).

| Artefact                                             | Produced by                                                               |
| ---------------------------------------------------- | ------------------------------------------------------------------------- |
| `apps/web/src/routeTree.gen.ts`                      | the TanStack Router Vite plugin (git-ignored)                             |
| `apps/web/src/paraglide`                             | `pnpm --filter @my-tuums/web paraglide` (git-ignored)                     |
| `apps/web/src/api/generated`                         | `pnpm --filter @my-tuums/web api:generate` (Orval, committed)             |
| `apps/branding/src/paraglide`                        | `pnpm --filter @my-tuums/branding paraglide` (git-ignored)                |
| `packages/db/src/schema/auth.ts`                     | `pnpm --filter @my-tuums/db db:generate:auth`                             |
| `packages/api/src/unicode-case-folding.generated.ts` | `pnpm --filter @my-tuums/api generate:case-folding`, then `pnpm format`   |
| `packages/api/src/search-folding.generated.ts`       | `pnpm --filter @my-tuums/api generate:search-folding`, then `pnpm format` |
| `packages/db/drizzle-pg`                             | `pnpm db:generate` (committed, applied before Worker deployment)          |
| `apps/link-fetcher/worker/worker-configuration.d.ts` | `pnpm --filter @my-tuums/link-fetcher types`, then `pnpm format`          |
| `apps/jobs/worker-configuration.d.ts`                | `pnpm --filter @my-tuums/jobs types`, then `pnpm format`                  |
| `apps/branding/worker/worker-configuration.d.ts`     | `pnpm --filter @my-tuums/branding types`, then `pnpm format`              |
| `apps/server/worker/worker-configuration.d.ts`       | `pnpm --filter @my-tuums/server types`, then `pnpm format`                |

The two git-ignored web artefacts are why `lint` and `typecheck` depend on
`build` in `turbo.json`: `tsc` cannot resolve a route target or a message
function until one build has run.

## Verification matrix

The levels (`test:unit`, `verify:fast`, `verify`, `verify:full`), what each
needs and which CI job runs which are in
[TESTING_STRATEGY.md](TESTING_STRATEGY.md#verification-levels); the CI jobs and
deploy gates are in [docs/operations.md](docs/operations.md#ci-checks). Use the
narrowest level that can see your change while you iterate, and `pnpm verify`
before you call the work done.

| Change touches                | Run                                                               |
| ----------------------------- | ----------------------------------------------------------------- |
| one file                      | `pnpm --filter <pkg> exec vitest run <path>`                      |
| pure logic, atoms, components | `pnpm test:unit`                                                  |
| procedures, queries, schema   | `pnpm db:test:setup` then `pnpm test:integration`                 |
| a user journey                | `pnpm test:e2e` (slow; use only for end-to-end proof)             |
| Worker or SPA artifact        | `pnpm build`, then native artifact tests through `pnpm test:unit` |
| documentation                 | `pnpm docs:check`                                                 |

What belongs in which suite, and when a test deserves to exist at all:
[TESTING_STRATEGY.md](TESTING_STRATEGY.md).

## Further reading

- [README.md](README.md) — human setup and commands.
- [docs/architecture.md](docs/architecture.md) — boundaries and executable flows.
- [docs/product.md](docs/product.md) — implemented behaviour and vocabulary.
- [docs/operations.md](docs/operations.md) — environments, resource identities, deploys, CI.
- [docs/security.md](docs/security.md) — trust boundaries and sensitive invariants.
- [docs/native-auth.md](docs/native-auth.md) — native app sign-in and bearer tokens.
- [docs/videos.md](docs/videos.md) — video upload, processing and playback.
- [docs/browser-notifications.md](docs/browser-notifications.md) — browser push.
- [TESTING_STRATEGY.md](TESTING_STRATEGY.md) — the test portfolio and its rules.
