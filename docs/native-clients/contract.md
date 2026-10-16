# App-client contract

The source of truth for the Android, iOS and desktop apps (passes 2 to 4 of
the native client program). It states what the
server guarantees and links to the code that enforces it; when this file and
the code disagree, the code wins and this file has a bug.

"App client" means one of those apps. The repository uses "native" for the
Cloudflare-native runtime, so identifiers say "app client" or name the
platform.

## 1. Environments and base URLs

| Environment       | Web origin                    | Client surface                       | Notes                                                                 |
| ----------------- | ----------------------------- | ------------------------------------ | --------------------------------------------------------------------- |
| Production        | `https://mytuums.com`         | `https://mytuums.com/api/v1`         | public                                                                |
| Preview           | `https://preview.mytuums.com` | `https://preview.mytuums.com/api/v1` | behind Cloudflare Access; debug builds need an Access service token   |
| Local development | `http://localhost:5173`       | `http://localhost:5173/api/v1`       | `pnpm dev`; Vite proxies `/api/v1`, `/media` and `/events` to `:3001` |

There is one origin per environment. Media paths in responses are relative
(`/media/<key>`) and resolve against the same origin as the API.

## 2. Client identification

Every app request to `/api/v1` sends:

```
X-MyTuums-Client: <platform>/<major>.<minor>.<patch> (<build>)
```

`platform` is `android`, `ios` or `desktop`; for example
`android/1.4.2 (142)`. The header is parsed in `apps/server/src/app-client.ts`.

- A malformed header is refused with HTTP 400 and `data.code` `INVALID_CLIENT_HEADER`.
- A version below its platform's floor is refused with HTTP 426 and
  `data.code` `CLIENT_UPGRADE_REQUIRED`; `data.minimumVersion` names the floor.
  The app shows an upgrade screen. `GET /api/v1/client/config` is never refused,
  so an outdated app can still read it.
- Floors are deployment configuration (`APP_CLIENT_MINIMUM_VERSIONS` in the
  Worker's Wrangler configuration, for example `{"android":"1.2.0"}`), never code.
  `client.config` publishes the current floors.
- The web sends no such header and is never refused.

## 3. Sign-in

Pending in this pass (milestone M2).

## 4. Where a token may be sent

Pending in this pass (milestone M2). Until then `/api/v1` treats every request
as anonymous: it deletes the `Cookie` header before resolving a session.

## 5. Startup sequence

1. `GET /api/v1/client/config` (no token needed): version floors, feature
   flags, the current legal document version and every client-relevant limit.
   It is safe to cache for the length of a session.
2. Account state (milestone M3).
3. Content.

## 6. Errors

Every error body on `/api/v1` is the oRPC OpenAPI envelope, the error object
itself (schema `Error` in `packages/api/openapi.json`):

```json
{
  "defined": false,
  "code": "FORBIDDEN",
  "status": 403,
  "message": "...",
  "data": { "code": "LEGAL_CONSENT_REQUIRED" }
}
```

`code` is the error's class (`UNAUTHORIZED`, `FORBIDDEN`, `BAD_REQUEST`,
`NOT_FOUND`, `TOO_MANY_REQUESTS`, ...). When a client must branch on the reason,
`data.code` carries a stable value from `API_ERROR_CODES` in
`packages/api/src/constants.ts` (also `errorCodes` in
`packages/api/client-constants.json`). Never compare `message`: it is
human-readable and may be translated or reworded.

| `data.code`               | HTTP | Client action                                                            |
| ------------------------- | ---- | ------------------------------------------------------------------------ |
| `LEGAL_CONSENT_REQUIRED`  | 403  | read account state, show the current documents, record acceptance        |
| `ONBOARDING_REQUIRED`     | 403  | read account state, finish onboarding                                    |
| `RANK_SNAPSHOT_INVALID`   | 400  | drop the ranked feed's snapshot and request a fresh first page (Refresh) |
| `RATE_LIMITED`            | 429  | wait `data.retryAfterSeconds`, then retry once                           |
| `CLIENT_UPGRADE_REQUIRED` | 426  | show the upgrade screen; `data.minimumVersion` is the floor              |
| `INVALID_CLIENT_HEADER`   | 400  | a client bug: fix the `X-MyTuums-Client` header                          |

Clients must accept `data.code` values they do not know and fall back to the
error class. Other classes: `UNAUTHORIZED` (401) means the token is missing,
expired or revoked; `NOT_FOUND` is also how hidden content reads (a block,
privacy or removal looks like absence on purpose); `PAYLOAD_TOO_LARGE` (413)
means a body exceeded the published limits.

## 7. Pagination, cursors and ranked feeds

Pending in this pass.

## 8. The event stream

Pending in this pass (milestone M6).

## 9. Push

Pending in this pass (milestone M5).

## 10. Media policy

Pending in this pass (milestone M8).

## 11. Deep links and associated domains

Pending in this pass (milestone M7).

## 12. Account lifecycle

Pending in this pass (milestone M3).

## 13. Shared resources

| Resource                               | What it carries                                                | Regenerate with                                                     |
| -------------------------------------- | -------------------------------------------------------------- | ------------------------------------------------------------------- |
| `packages/api/openapi.json`            | the OpenAPI 3.1 document for `/api/v1`, every request/response | `pnpm --filter @my-tuums/api generate:contract`, then `pnpm format` |
| `packages/api/client-constants.json`   | limits, the legal version and the error-code list              | the same command                                                    |
| `apps/web/messages/en.json`, `fr.json` | the translation catalogs                                       | hand-edited (milestone M8 documents the conventions)                |

`pnpm verify` runs `pnpm contract:check`, which fails when either generated file
no longer matches the router. CI's "API contract compatibility" job runs
`scripts/check-contract-compatibility.sh` (oasdiff 1.33.0, checksum-pinned)
against the previous release's document and fails on any breaking change.

### Evolution rules

The surface evolves additively within v1: fields, procedures and enum values
are added, never removed, renamed or retyped. A breaking change means
`/api/v2` alongside v1. Therefore clients must:

- ignore fields they do not know;
- accept enum values they do not know. Response enums are published as open
  strings with their current values in `x-known-values`; request enums stay
  closed because the server validates them;
- treat a missing key and `null` the same for every property marked
  `x-nullable: true`. Those are nullable object references; the server always
  sends the key, but they are published as optional because
  swift-openapi-generator drops `anyOf: [$ref, null]` properties;
- accept a `data.code` they do not know.

### How the document is built

`packages/api/src/client-contract.ts` runs oRPC's OpenAPI generator with the
Zod 4 converter over the router, filtered by
`packages/api/src/client-surface.ts`. Every procedure has an `.output()`
schema; shared shapes are named components (`CONTRACT_COMPONENTS` in
`packages/api/src/outputs.ts`), and oRPC validates every response against its
schema at runtime, so a response cannot drift from the document. Operations use
POST with a JSON body (`client.config` is GET). Uploads accept
`multipart/form-data`; file parts are `application/octet-stream`. Operation IDs
are the camel-cased procedure path (`post.list` → `postList`). Dates are
ISO 8601 strings.

## 14. Generator choices and flags

Smoke-tested on 2026-10-16: each client was generated from the committed
document and compiled. No generated client code is committed.

| Platform | Generator                                                     | Flags                                                                                                                                                                                                   | Built with                          |
| -------- | ------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ----------------------------------- |
| Kotlin   | openapi-generator 7.26.0, `-g kotlin`                         | `library=jvm-ktor`, `serializationLibrary=kotlinx_serialization`, `enumUnknownDefaultCase=true`, `enumPropertyNaming=UPPERCASE`, `--schema-mappings AuditDetails=kotlinx.serialization.json.JsonObject` | Gradle 8.14.3, Kotlin 2.4.0, JDK 21 |
| Swift    | swift-openapi-generator 1.14.1 (build plugin), runtime 1.13.1 | `generate: [types, client]`, `accessModifier: public`, `namingStrategy: idiomatic`                                                                                                                      | Swift 6.4.1                         |
| Rust     | openapi-generator 7.26.0, `-g rust`                           | `library=reqwest`, `supportAsync=true`; Cargo features `--no-default-features --features rustls`                                                                                                        | rustc 1.99.1                        |

Known generator limitations:

- Kotlin: `enumPropertyNaming=UPPERCASE` is required because the enum value
  `name` (`game.list`'s `sort`) collides with Kotlin's built-in `Enum.name`.
  Free-form `AuditDetails` needs the `JsonObject` mapping because
  kotlinx.serialization cannot serialize `Map<String, Any?>`.
- Kotlin: the two `kind`-tagged unions (`QueuePreview`, `CaseTarget`, both on
  moderator-only procedures) generate a merged sealed class that the variant
  classes do not extend. An app that implements moderation must hand-write a
  `kind`-dispatching serializer for them. Swift (an enum with associated values)
  and Rust (`#[serde(tag = "kind")]`) handle them correctly.
- Rust: `x-nullable` references become `Option<Option<Box<T>>>`; treat both
  `None` levels as absent.
- Progenitor (Rust) was not used: it reads OpenAPI 3.0 only, and oRPC emits 3.1.

## 15. Decisions and answers

Pending in this pass. Recorded deviations from the pass-1 guide so far:

- **Error codes live in `data.code`.** The guide's example codes are used
  verbatim. `INVALID_CLIENT_HEADER` was added for a malformed client header.
- **`moderation.appealOpen` is not on `/api/v1`.** Its smaller body ceiling and
  declared-length rule are tied to the `/rpc` path, and appeals open in the
  browser (see the deep-link table, milestone M7).
- **`client.config` builds from `baseProcedure`.** It must load before sign-in
  and for a session that owes consent, which `publicReadProcedure` refuses; it
  reads nothing about its caller.

## 16. Known gaps and deferred work

Pending in this pass.
