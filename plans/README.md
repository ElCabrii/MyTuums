# Backend migration plans

The goal and decisions are in [the target page](../docs/architecture-target.md).
Do the plans in order.

| Plan                          | Result                                     | Needs owner's OK         | Status      |
| ----------------------------- | ------------------------------------------ | ------------------------ | ----------- |
| [001](001-hono-shell.md)      | Hono handles requests; users see no change | no                       | IN PROGRESS |
| [002](002-postgres-code.md)   | The code and tests run on Postgres         | no                       | TODO        |
| [003](003-postgres-switch.md) | Preview, then production, use Postgres     | **yes, at each step**    | TODO        |
| [004](004-rest-foundation.md) | REST works end to end for games            | no                       | TODO        |
| [005](005-rest-areas.md)      | All areas use REST; oRPC is gone           | no                       | TODO        |
| [006](006-native-apps.md)     | Native apps can sign in and use the API    | **yes, before starting** | TODO        |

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
