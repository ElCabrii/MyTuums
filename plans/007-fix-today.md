# 007: Fix today's problems

**Result:** known backend problems are fixed before the move to Postgres.

**Worker:** app-worker. **Review:** cyber-worker, then qa-worker. Start after plan 001 merges.

| Problem                                      | Where                                                                        | Fix                                                                    | Status                       |
| -------------------------------------------- | ---------------------------------------------------------------------------- | ---------------------------------------------------------------------- | ---------------------------- |
| Unexpected API errors are not logged         | `apps/server/worker/api.ts`                                                  | Log request ID, route and error type. Never log the message or values. | LEFT: overlaps the Hono work |
| A moderator can shorten a suspension         | `packages/api/src/moderation-user.ts`                                        | Moderators may only extend. Staff may shorten. Fix `docs/product.md`.  | DONE (4f81fc5)               |
| No limit on unfinished video uploads         | `packages/api/src/video-uploads.ts`                                          | Allow 3 per account. Test two requests at once.                        | DONE (4a1dbd1)               |
| A slow large upload blocks others            | `apps/server/src/worker-request-handler.ts`, or where plan 001 moved it      | Add a total time limit that works on a slow phone.                     | LEFT: overlaps the Hono work |
| A busy preview service looks like a bad link | `apps/server/worker/link-transport.ts`, `packages/api/src/link-card-http.ts` | Retry after one minute. Keep 7 days for links that are really bad.     | DONE (53626c5)               |
| Missed image-cache reads are not recorded    | `apps/server/worker/media.ts`                                                | Record them, but not the image key or the user.                        | DONE (4109e60)               |
| A fourth open tab reconnects again and again | `apps/server/worker/message-hub.ts`                                          | Raise the limit to 20 streams.                                         | DONE (72603d5)               |

Add one failing test before each fix.

## Done when

- Every row has a test, and `pnpm verify:full` passes.

## Stop if

- A fix needs a product choice that is not in this table.
