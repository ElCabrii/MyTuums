# MyTuums

MyTuums is a social app with posts, replies, likes, follows, profiles, search,
private messages and moderation with appeals. It runs on Cloudflare: Workers,
PlanetScale Postgres and R2, with preview and production environments.

This README is about developing it. What the product _does_ is
[docs/product.md](docs/product.md); if you are an AI coding agent, start at
[AGENTS.md](AGENTS.md).

## Stack

| Layer    | Tech                                                                         |
| -------- | ---------------------------------------------------------------------------- |
| Monorepo | pnpm 12 + Turborepo, Node 24, TypeScript strict everywhere                   |
| Web      | React 19, Vite, TanStack Router, Jotai, TanStack Query, Paraglide, shadcn/ui |
| Server   | Cloudflare Worker: auth, API, private media and SPA on one origin            |
| API      | REST API (`/api/v1`) over Drizzle and Postgres, R2 media                     |
| Auth     | better-auth: password, OAuth, two-factor, passkeys, One Tap                  |
| Data     | PlanetScale Postgres, Drizzle ORM, committed migrations                      |
| Hosting  | Workers, private EU R2, Stream, Images, Email Service and Workflows          |

## Prerequisites

Docker must be running for the private Cloudflare link-fetcher image build. The
application, database and background jobs use Workers, Postgres and Workflows.

- Node 24 (`.nvmrc`) and pnpm 12
- Chromium and its system libraries for browser tests

## Setup

```bash
pnpm install
pnpm build
pnpm db:test:setup
pnpm test:e2e
```

Tests provision isolated local Postgres/R2 and need no cloud credentials; only
`pnpm build` needs Docker (the link-fetcher container image). E2E uses synthetic
Access, email and Stream transport and owns ports `:3101` / `:5273`. It does not
prove hosted provider availability.

Run `pnpm dev` for the local app at `http://localhost:5173` (Vite, proxying the
Worker on `:3001`) and branding at `http://localhost:5174`. Local development
uses Postgres 18 in Docker (`packages/db/compose.dev.yml`, `127.0.0.1:55434`,
named volume `mytuums-dev-data`, database `mytuums_development`); the command
starts the container, waits for it, migrates and seeds a new database, then runs
the app and local jobs on it. Password accounts, posts, images and captured email
persist in that database and the local R2 binding; no cloud credentials are
needed. Open `http://localhost:3001/__dev/emails` for verification links.
`pnpm dev:db:down` stops the database and `pnpm dev:db:reset` drops and recreates
it after a typed confirmation. See [operations](docs/operations.md#local-development) for
persistence and provider limits.

## Agent browser

Agents use [agent-browser](https://agent-browser.dev/) for local UI inspection
and browser bug reproduction. The discovery skill lives in
`.agents/skills/agent-browser`; usage instructions come from the installed CLI.
Install the machine-level tooling (validated with version 0.37.0):

```bash
npm install -g agent-browser@0.37.0 --allow-scripts=agent-browser
agent-browser install
agent-browser skills get core
```

On Linux, use `agent-browser install --with-deps` if browser libraries are
missing. On Ubuntu, a downloaded Chrome may report "No usable sandbox".
Install official Google Chrome and set `executablePath` to
`/opt/google/chrome/chrome` in `~/.agent-browser/config.json` so it uses
Ubuntu's existing Chrome sandbox policy. Keep this machine-specific path out
of project configuration and keep the browser sandbox enabled.

Use a unique session name for your task and pass it on every command:

```bash
agent-browser --session mytuums-example open http://localhost:5173
agent-browser --session mytuums-example snapshot -i
agent-browser --session mytuums-example screenshot /tmp/mytuums-example.png
agent-browser --session mytuums-example errors
agent-browser --session mytuums-example close
```

Keep the hostname
`localhost` consistent for auth cookies and passkeys. Use development accounts
and non-production data; keep saved auth state and captures in the ignored
`.agent-browser/` directory or outside the repository. Inspect changed flows
with fresh snapshots after page changes. Repeatable regression checks remain
in the existing test suites; see [E2E context](e2e/CONTEXT.md).

## Common commands

| Command                                                         | What it does                                                                                               |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------- |
| `pnpm dev` · `pnpm jobs:dev`                                    | the local stack · queue one maintenance Workflow in it                                                     |
| `pnpm dev:db:down` · `pnpm dev:db:reset`                        | stop the local Postgres container · drop and recreate its development database after a typed confirmation  |
| `pnpm build`                                                    | production builds and Wrangler dry runs across the workspace                                               |
| `pnpm lint` · `pnpm typecheck`                                  | Oxlint, ESLint and TypeScript across the workspace                                                         |
| `pnpm format`                                                   | Prettier write; checked separately from `pnpm lint`                                                        |
| `pnpm test:unit` · `pnpm verify:fast` · `pnpm verify`           | narrowest to widest local gate; levels in [TESTING_STRATEGY.md](TESTING_STRATEGY.md#verification-levels)   |
| `pnpm db:test:setup` then `pnpm test:integration`               | API integration suites against ephemeral local databases                                                   |
| `pnpm test:e2e` · `pnpm verify:full`                            | Playwright on its own ports · `verify` plus Playwright                                                     |
| `pnpm db:generate` · `pnpm db:migrate`                          | generate a Postgres migration · apply it to the selected database                                          |
| `pnpm docs:check`                                               | validate the docs against the code                                                                         |
| `pnpm push:keys <path>`                                         | create a VAPID key file ([browser notifications](docs/browser-notifications.md#configuration-and-rollout)) |
| `pnpm --filter @my-tuums/api exec vitest run src/image.test.ts` | one test file (same shape for web)                                                                         |

Package-level database commands: `pnpm --filter @my-tuums/db db:check`,
`db:generate:auth`, `db:rehearse:recovery` (local Postgres recovery rehearsal) and
`deploy:preview --target=preview|production`, the one deployment implementation (CI
runs it; the operator fallback is in [operations](docs/operations.md#cloudflare-deployment)).

Maintenance commands: `games:*` and `reconcile:media` default to the local Postgres
database and R2, and hosted use names `--remote --environment=preview|production`.
`db:promote`, `db:grant:founder` and `prune:notifications` always need
`--environment` and refuse `--remote`. See
[operations](docs/operations.md#maintenance).

## Repository layout

| Path                       | What lives there                                                                     |
| -------------------------- | ------------------------------------------------------------------------------------ |
| `apps/web`                 | the SPA: file routes in `src/routes`, Jotai state in `src/atoms`, i18n in `messages` |
| `apps/server`              | the application Worker (auth, API, media, SPA assets), Durable Objects, dev tooling  |
| `apps/jobs`                | the jobs Worker: minute Cron, Workflows (video, game sync, maintenance)              |
| `apps/link-fetcher`        | the private Worker + Container that fetches link-preview targets                     |
| `apps/branding`            | the public landing site served at `about.mytuums.com`                                |
| `packages/api`             | REST API routes, business rules, moderation, media, rate limiting, browser push      |
| `packages/auth`            | the single better-auth instance and its providers, email and hooks                   |
| `packages/db`              | Drizzle schema, committed Postgres migrations, maintenance and deploy CLIs           |
| `packages/observability`   | what may be logged to Cloudflare, shared by every Worker and the browser             |
| `packages/gaming-contract` | the vendored RPC contract with the private MyTuums-Gaming service                    |
| `e2e`                      | the Playwright suite                                                                 |
| `docs`                     | architecture, product, operations, security, videos, browser notifications           |
| `scripts`                  | repository tooling (`check-docs.ts`, `create-push-keys.ts`)                          |
| `tools/oxlint`             | vendored repository-local Oxlint plugins                                             |
| `.agents/skills`           | vendored guides for coding agents, listed in `SOURCES.md` beside them                |

Every application and package directory carries its own `CONTEXT.md` — the
authoritative map, boundaries, invariants, and verification guidance for that area.

## Conventions

Three rules are not negotiable, and a change that trips one should fix the
code rather than the config:

- **UI is shadcn only** — add components with the shadcn CLI, never another
  component library or a hand-rolled styled primitive.
- **Shared client state is Jotai atoms**, not `useState`/`useEffect`.
- **The strict TypeScript, ESLint, and Oxlint anti-slop configs are deliberate.**

The repository guardrails are in [AGENTS.md](AGENTS.md); their architectural
reasons and owning source files are in [CONTEXT.md](CONTEXT.md).

## Documentation

| Document                                                       | Answers                                            |
| -------------------------------------------------------------- | -------------------------------------------------- |
| [AGENTS.md](AGENTS.md)                                         | how should an agent work in this repository?       |
| [CONTEXT.md](CONTEXT.md)                                       | where does this change go?                         |
| [docs/architecture.md](docs/architecture.md)                   | how do the pieces fit and what happens at runtime? |
| [docs/product.md](docs/product.md)                             | what does the app do, and what do we call it?      |
| [docs/operations.md](docs/operations.md)                       | how do I run, deploy and maintain it?              |
| [docs/security.md](docs/security.md)                           | what is exposed, and what must not break?          |
| [docs/native-auth.md](docs/native-auth.md)                     | how does a native app sign in and call the API?    |
| [docs/videos.md](docs/videos.md)                               | how do videos upload, process and play?            |
| [docs/browser-notifications.md](docs/browser-notifications.md) | how does browser push work and get configured?     |
| [TESTING_STRATEGY.md](TESTING_STRATEGY.md)                     | does this change need a test, and at which layer?  |
| [SECURITY.md](SECURITY.md)                                     | how do I report a vulnerability?                   |
