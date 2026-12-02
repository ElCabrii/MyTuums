# 004: REST foundation

**Result:** games works through REST, from the database to the web page. The other areas stay on oRPC.

**Workers:** app-worker, then frontend-worker. **Review:** cyber-worker, then qa-worker.

## Steps

1. **Contract.** Put route definitions in `packages/api`, in files with no server code. Keep the
   lint rule that protects the web app. Do not add a new package.
2. **Rules shared by all routes.** Build as Hono middleware: signed-in check, legal consent,
   onboarding, roles, and rate limits (still using the Durable Objects).
3. **Errors.** One format and a fixed list of codes. Replace the 143 oRPC error sites with one
   `AppError` class in a single mechanical change. Unexpected errors never show details.
4. **Safety for cookies.** A write that uses a cookie must come from our own site. Test it for JSON
   and for file uploads.
5. **OpenAPI file.** Generate it and commit it. CI fails if it is out of date.
6. **Web client.** Try Orval first: it makes TanStack Query code and handles uploads. Test one photo
   post. If it fails, try `openapi-typescript`, which may warn about this repo's TypeScript.
7. **Games.** Move its 5 calls, switch the web app over, and delete its oRPC code.

## Route rules

- Paths are plural nouns, such as /api/v1/games/{slug}.
- `GET` never changes data. `PUT` and `DELETE` are safe to repeat.
- Lists return `items` and `nextCursor`.
- Dates are ISO 8601 text. Files use multipart form data.
- Hidden content answers 404, the same as content that does not exist.
- A signed-out visitor can read games today. Keep that.

## Done when

- Games works on preview with no oRPC call.
- Every games response is tested against its schema, signed in and signed out.
- The OpenAPI file produces a client that compiles for Swift, Kotlin and Rust.

## Stop if

- The web app loses type checks on API data.
- A generated native client cannot handle file uploads or errors.
