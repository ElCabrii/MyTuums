# Backend migration plans

The D1 → Postgres and oRPC → REST migrations are done. This folder keeps the two
plans with work left; the finished ones are history. The goal and decisions are
in [the target page](../docs/architecture-target.md), the table design in
[postgres-design](../docs/postgres-design.md). Current improvement work is in
[`advisor-plans/`](../advisor-plans/README.md).

## Open

| Plan                      | Result                                  | Needs owner's OK         | Status                                                                                                              |
| ------------------------- | --------------------------------------- | ------------------------ | ------------------------------------------------------------------------------------------------------------------- |
| [005](005-rest-areas.md)  | All areas use REST at `/api/v1`         | no                       | DONE (#459–#472) except removing `/rpc`, kept for pre-REST tabs; removal is advisor plan 005, not before 2026-12-28 |
| [006](006-native-apps.md) | Native apps can sign in and use the API | **yes, before starting** | TODO                                                                                                                |

## Done (history)

The full text of each plan is in git history, for example
`git show ad05285:plans/003-postgres-switch.md`.

| Plan | Result                                     | Done in                                                                                   |
| ---- | ------------------------------------------ | ----------------------------------------------------------------------------------------- |
| 001  | Hono handles requests; users see no change | #445 (4d9a0c1)                                                                            |
| 007  | Known problems are fixed                   | #446 (7c43c8c, 7e07221)                                                                   |
| 008  | Packages, tests and deploys are ready      | #448, #450; Better Auth 1.7.30 carries a temporary patch for upstream #12183 (fix #12185) |
| 002  | The code and tests run on Postgres         | `refactor/remove-d1`, released in #454                                                    |
| 003  | Preview, then production, use Postgres     | #454 (d3d84a0), production switch 2026-12-06; #455                                        |
| 004  | REST works end to end for games            | #458                                                                                      |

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
