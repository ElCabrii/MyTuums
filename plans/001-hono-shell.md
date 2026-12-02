# 001: Hono handles requests

**Result:** Hono replaces the hand-written routing. oRPC, D1 and the web app stay the same.

**Worker:** app-worker. **Review:** cyber-worker, then qa-worker.

## Read first

- `apps/server/CONTEXT.md` and `apps/server/worker/CONTEXT.md`
- `apps/server/src/worker-request-handler.ts` and its tests
- The "HTTP route order" section of [architecture](../docs/architecture.md)

## Steps

1. Add `hono` to `apps/server`.
2. Move the routes to Hono in the same order. Keep oRPC mounted at `/rpc`.
3. Turn the shared checks into middleware: host, Access, path, client address, body size and response headers.
4. Delete the old routing. Do not keep both.
5. Update the docs that describe routing.

## Must not change

- Unknown hosts get 404. Preview checks Access before anything else.
- `/api/auth/admin` always gets 404.
- Unknown `/api` and `/rpc` paths never return the web page.
- Body limits apply to what is actually received, not only the declared size.
- If the session check is down, pages still load, but API and media are refused.
- Media keys reach their permission check without being cleaned up first.

## Done when

- The existing request tests pass **without weaker checks**.
- The login, feed, upload, message-stream and media journeys pass on preview.

## Stop if

- A rule above cannot be kept in Hono.
- A test must be removed or loosened to pass.
