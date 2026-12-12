# Backend migration plans

The goal and decisions are in [the target page](../docs/architecture-target.md).
Follow the order below. The table design is in
[postgres-design](../docs/postgres-design.md).

| Order | Plan                          | Result                                     | Needs owner's OK         | Status                                                          |
| ----- | ----------------------------- | ------------------------------------------ | ------------------------ | --------------------------------------------------------------- |
| 1     | [001](001-hono-shell.md)      | Hono handles requests; users see no change | no                       | DONE (4d9a0c1)                                                  |
| 2     | [007](007-fix-today.md)       | Known problems are fixed                   | no                       | DONE (7c43c8c, 7e07221)                                         |
| 3     | [008](008-safer-base.md)      | Packages, tests and deploys are ready      | no                       | DONE except Better Auth (waits for upstream #12183)             |
| 4     | [002](002-postgres-code.md)   | The code and tests run on Postgres         | no                       | DONE (refactor/remove-d1)                                       |
| 5     | [003](003-postgres-switch.md) | Preview, then production, use Postgres     | **yes, at each step**    | DONE (d3d84a0)                                                  |
| 6     | [004](004-rest-foundation.md) | REST works end to end for games            | no                       | DONE (#458)                                                     |
| 7     | [005](005-rest-areas.md)      | All areas use REST; oRPC is gone           | no                       | DONE (#459–#472) except removing `/rpc`, kept for pre-REST tabs |
| 8     | [006](006-native-apps.md)     | Native apps can sign in and use the API    | **yes, before starting** | TODO                                                            |

Status is one of TODO, IN PROGRESS, BLOCKED (with the reason) or DONE (with the commit).

## Rules for every plan

- Work on a branch and open a PR into the current release branch, never `main`.
- **A push to `main` updates production.** Only the owner decides when that happens.
- **A push to a release branch updates preview**, including its database.
- No new backend features until plan 005 is done.
- Before a PR is ready: `pnpm verify` passes, the docs match the code, and the lead has read the diff.
- Run `pnpm verify:full` before a PR that changes the browser or the database.
- Changes to login, user input, secrets or permissions also need a security review.
- If a stop condition in a plan is met, stop and tell the lead.
- Never put a password or connection string in code, logs, chat or a PR.
