# 005: Move every area to REST

**Result:** the remaining 77 API calls use REST, and oRPC is removed.

**Workers:** one app-worker and one frontend-worker per area. **Review:** cyber-worker and qa-worker for each area.

## Order

Small areas come first. Each row is one PR.

| Area                       | Calls | Take care with                                                     |
| -------------------------- | ----- | ------------------------------------------------------------------ |
| Search                     | 3     | blocked and banned people stay hidden                              |
| Notifications and push     | 8     | unread counts; push belongs to one login                           |
| Account, users and follows | 12    | private fields; image uploads; private accounts                    |
| Posts and feeds            | 12    | signed-out reads; uploads; ranked feed pages; instant like updates |
| Videos                     | 5     | resumable uploads; short-lived viewing links                       |
| Messages and groups        | 17    | private media; voice notes; live updates                           |
| Moderation and appeals     | 20    | roles; the one signed-out write; history of actions                |

## Layout

Each area gets `contract.ts` (routes), `routes.ts` (read input, pick fields), `service.ts` (rules) and
`queries.ts` (SQL). Skip `service.ts` for a simple read. Split `post.list` into separate routes for
feeds, profiles, replies and bookmarks.

## For each area

1. List its calls from the former packages/api/src/router.ts and its files. Do not trust a written list.
2. Add the routes and responses. Reuse the existing business code.
3. Switch every web use: data loading, instant updates and error messages. Turn date text into
   dates in one place.
4. Compare the old and new responses in a test, then delete the old call.
5. Update the docs, and test the area on preview.

## Finish

1. Remove `/rpc`, the oRPC packages and the last oRPC tests.
2. Keep the test that lists every route a signed-out visitor can reach.
3. Update `scripts/check-docs.ts`, which still looks for oRPC groups and headings.

## Done when

- A search for oRPC finds nothing in the code.
- `pnpm verify:full` passes, and every main page works on preview.

## Stop if

- A response would contain a field it did not contain before.
- A signed-out visitor could reach something new.
- An old web page, still open during a release, would lose a user's work.
