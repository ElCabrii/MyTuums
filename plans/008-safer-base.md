# 008: A safer base

**Result:** packages, tests and deploys are ready for Postgres.

**Worker:** app-worker. **Review:** cyber-worker for packages and login. Use one PR per part.

## Packages

1. **Better Auth stays on 1.6.25 for now.** Tried 1.7.29: when an error happens it can log SQL and
   password-reset tokens, because it ignores our error cleaner (upstream #12183). Try again when that
   is fixed. The known 1.6.25 advisories need magic links, OAuth proxy, device login or database
   rate limits, and this app uses none of them. Never skip the 7-day wait for new packages.
2. Update Zod, which has a known security issue.
3. Pin the tool that generates the auth tables. Today it runs with no fixed version.
4. Remove `undici` and `better-auth` from `apps/server`, and `dotenv-cli` from `e2e`, if still unused.
   Make `sharp` a development package.

## Tests to add before moving

- Signed-out people cannot read private posts, threads or link cards.
- Every route checks sign-in, legal consent and onboarding.
- No response contains an email address unless it should.
- Every page of conversations, message requests and follow requests, with equal times.
- A sent message's text cannot change. Move this test out of `messages-migration.int.test.ts`.
- Text containing the NUL character is refused politely.

## Deploys

1. Run the database tests before preview deploys.
2. Deploy the link fetcher before database changes, because it does not use the database.
3. Show the error code of a failed migration, and nothing else. D1 applies all waiting migrations
   together or none, so naming the file would mean giving that up.
4. Every database change must also work with the previous version of the app.
5. After a deploy, check `/health`.

## Delete

- The old Postgres-to-D1 converter and its test
- `adminProcedure`, `insertNotification` and the unused video types

## Done when

- `pnpm verify:full` passes, and login works on preview with every method.

## Stop if

- The Better Auth update needs a table change that production cannot take safely.
