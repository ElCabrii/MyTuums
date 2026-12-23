# packages/observability context

## Responsibility

The one place that decides what MyTuums writes to Cloudflare Logs and Issues.
Every Worker, the link-fetcher Container and the browser can import it, so it has
no runtime dependency and uses only Web APIs.

## Start here

| File                  | Owns                                                                    |
| --------------------- | ----------------------------------------------------------------------- |
| `src/events.ts`       | the event type, the emitter, `reportBackendFailure`                     |
| `src/errors.ts`       | an error's class, SQLSTATE, app code and status                         |
| `src/route.ts`        | the words a logged route may contain                                    |
| `src/database.ts`     | failed and slow query events                                            |
| `src/client-error.ts` | the `POST /monitoring` body: limits, fields, parser                     |
| `src/opaque.ts`       | what counts as an ID, a token or a file name (internal to this package) |

## Change map

| Change                         | Where                                                             |
| ------------------------------ | ----------------------------------------------------------------- |
| A new route should be readable | add its fixed words to `src/route.ts`; until then they log as `*` |
| A new browser error area       | `CLIENT_ERROR_AREAS` in `src/client-error.ts`                     |
| Log from a plain Node process  | pass a sink that writes `JSON.stringify(event)`                   |

## Invariants

- No message, stack, SQL, bound value, URL, storage key, email or handle is
  logged. See [docs/security.md](../../docs/security.md#configuration-and-secrets).
- Lists name what may be shown, never what to hide.
- Telemetry never throws into its caller and never changes a result or an error.
- Files import only their siblings; `eslint.config.ts` enforces it.

## Verification

`pnpm --filter @my-tuums/observability test`. `src/privacy.test.ts` plants a
secret of each kind in every field; add new kinds to its `SECRETS`.
