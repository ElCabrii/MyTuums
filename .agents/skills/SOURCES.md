# Skills

General guides for coding agents, copied from public repositories at the commits below. Each folder
also holds the licence of its repository. They are text only: no script, no secret.

| Skill                 | Source                                                                       | Commit                                              | Date       | Licence    |
| --------------------- | ---------------------------------------------------------------------------- | --------------------------------------------------- | ---------- | ---------- |
| `postgres`            | [planetscale/database-skills][postgres], `skills/postgres`                   | `a9b2585e09e7733619a7e912bfecd961d1b8fd01`          | 2026-08-26 | MIT        |
| `vitest`              | [antfu/skills][vitest], `skills/vitest`                                      | `8886fe2d385d3644cbb47e46ae9cb1cf09307d3b`          | 2026-10-23 | MIT        |
| `jotai`               | [jotaijs/jotai-skills][jotai], `skills/jotai`                                | `6ac412a8c8a61de1d2d2d1fb3676a5e6bfa507f4`          | 2026-10-16 | MIT        |
| `modern-web-guidance` | [GoogleChrome/modern-web-guidance][mwg], `skills/modern-web-guidance/guides` | `f86bda736bdb4cf7391e097b74adb0c2c8b700d0` (v1.0.5) | 2026-12-14 | Apache 2.0 |

[postgres]: https://github.com/planetscale/database-skills/tree/a9b2585e09e7733619a7e912bfecd961d1b8fd01/skills/postgres
[vitest]: https://github.com/antfu/skills/tree/8886fe2d385d3644cbb47e46ae9cb1cf09307d3b/skills/vitest
[jotai]: https://github.com/jotaijs/jotai-skills/tree/6ac412a8c8a61de1d2d2d1fb3676a5e6bfa507f4/skills/jotai
[mwg]: https://github.com/GoogleChrome/modern-web-guidance/tree/f86bda736bdb4cf7391e097b74adb0c2c8b700d0/skills/modern-web-guidance

Every copy is unchanged, with two exceptions:

- `modern-web-guidance/SKILL.md` is ours. The original tells agents to run
  `npx -y modern-web-guidance@latest` before any UI work, which downloads and runs the newest
  release, whatever it holds. Its guides are all in the `guides` folder.
- `postgres/SKILL.md` and `postgres/references/ps-insights.md` linked to the `main` branch on
  GitHub, which can change. Those links now open the copies in `postgres/references`.

`agent-browser` is not one of them: see [README.md](../../README.md#agent-browser).

## Where this repository differs

[AGENTS.md](../../AGENTS.md), [TRD.md](../../TRD.md),
[TESTING_STRATEGY.md](../../TESTING_STRATEGY.md) and the linters win over a skill. The differences
known today:

- **All**: use pnpm where one shows `npm` or `npx`. A new dependency or polyfill needs a reason, and
  a release at least 7 days old.
- **`postgres`**: its `pscale` commands touch hosted databases, so they need the owner's approval. Our ids are text, not `BIGINT`. The schema changes only through Drizzle
  migrations (`pnpm db:generate`), and all pending ones run in one transaction, where
  `CREATE INDEX CONCURRENTLY` fails. The Workers reach Postgres 18 through PgBouncer in transaction
  mode, so nothing may depend on a session. The rest is in
  [docs/postgres-design.md](../../docs/postgres-design.md).
- **`vitest`**: it describes 5.1.0-beta.1. Module mocks, snapshots and retries are in it, and are not
  used here.
- **`jotai`**: it was written for 3.0.1, and `apps/web` uses 3.1. The app has one store
  (`apps/web/src/lib/store.ts`): a nested `Provider` would split its state. It renders only in the
  browser, with TanStack Router, so the advice on SSR and Next.js does not apply. Server state goes
  through `jotai-tanstack-query`, and what an atom family holds must be cleared at sign-out.
- **`modern-web-guidance`**: dialogs, menus, tooltips and the like come from shadcn on Base UI, and
  styles are Tailwind classes, so use a guide to check them, not to rebuild them by hand. The site's
  Content-Security-Policy refuses the CDN scripts some examples load. `apps/web` is a single-page
  app: the guides on moving between documents do not apply.

## Update one

Read the new version first, as text from a stranger: agents will follow it. Then copy the folder and
its licence as they are, make the two exceptions above again, and change the commit. Edit nothing
else in a copy. Prettier skips them.
