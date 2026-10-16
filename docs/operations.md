# Operations

Production and preview run entirely on Cloudflare. The production release and
the temporary Railway rollback retention window are recorded in
[the production migration record](cloudflare-production-migration.md). The
earlier migration documents are historical evidence, not active runbooks.

## Configuration

The hosted environments use explicit Wrangler configurations:

| Environment | App config                              | Jobs config                           | Link fetcher                                  | Branding                                  |
| ----------- | --------------------------------------- | ------------------------------------- | --------------------------------------------- | ----------------------------------------- |
| Preview     | `apps/server/wrangler.preview.jsonc`    | `apps/jobs/wrangler.preview.jsonc`    | `apps/link-fetcher/wrangler.preview.jsonc`    | none                                      |
| Production  | `apps/server/wrangler.production.jsonc` | `apps/jobs/wrangler.production.jsonc` | `apps/link-fetcher/wrangler.production.jsonc` | `apps/branding/wrangler.production.jsonc` |

The unqualified Wrangler files use `mytuums-build-*` names, no public routes,
and local D1/R2 identities. They exist for builds, generated types and local
maintenance. They are not a third hosted environment.

The Worker entrypoints validate each hosted origin, database, media bucket,
Stream namespace and Access mode as one tuple. Never mix resource bindings
between environments. Runtime credentials are encrypted Worker secrets; no
credential belongs in Wrangler vars, browser build inputs, source control or
operator output.

## Local development

Install dependencies, build generated assets, and validate the local database:

```bash
pnpm install
pnpm build
pnpm db:test:setup
```

`pnpm dev` serves the app at `http://localhost:3001`, the Vite client at
`http://localhost:5173`, and branding at `http://localhost:5174`. The native app
and jobs runtime share persistent local D1/R2/Workflow state under the
apps/server/.wrangler/development directory. Development captures email at
`http://localhost:3001/__dev/emails`; it does not deliver externally.

`pnpm jobs:dev` queues one local maintenance run. There is no local Cron.
OAuth, real Stream encoding and IGDB sync require hosted-provider verification.
`pnpm test:e2e` uses a separate disposable native stack and synthetic external
providers, so local development and CI cannot mutate preview or production.

## Cloudflare deployment

Production serves `mytuums.com` and `about.mytuums.com`. Preview serves
`preview.mytuums.com` behind Cloudflare Access. Workers.dev and version preview
URLs remain disabled. Each environment owns separate app/jobs Workers, D1,
private EU R2, Stream namespace, Workflows, Durable Objects, and a private
rich-link Container. Cloudflare Email Service sends application mail.

Hosted deployments normally run from GitHub Actions after an eligible push.
For an operator fallback, use a clean checkout of the target's admitted branch
whose exact commit has successful `Fast checks` for preview, or `Verify`,
`E2E tests` and `Docker image builds` for production. Provide the target's
public Vite inputs and run:

```bash
pnpm --filter @my-tuums/db deploy:preview --target=preview
pnpm --filter @my-tuums/db deploy:preview --target=production
```

The command derives the target origin and analytics build flag, builds the
repository, applies committed D1 migrations, deploys and verifies the link
fetcher, then deploys jobs and the application. Production also deploys
branding. Both hosted jobs Workers keep their minute Cron schedule so durable
video, notification and game-sync recovery continues after deployment.

GitHub Actions runs that same command after the target's required checks
pass for the exact pushed commit. `main` targets production and
`release/**` targets preview. Deployments for each environment are serialized,
and an in-progress push deployment is never cancelled halfway through. The
repository Actions configuration requires a `CLOUDFLARE_API_TOKEN` secret with
access to deploy the account's Workers, Container, Workflows, routes and D1
migrations, plus a public `VITE_GOOGLE_CLIENT_ID` repository variable. Runtime
application secrets remain on their Workers in Cloudflare.

Never run the full snapshot importer against an environment accepting writes.
Normal releases use incremental committed migrations. The retired migration
candidate and proof-of-concept targets must not be recreated or selected by
operator commands.

## Build-time and runtime configuration

Vite embeds public `VITE_*` values into the browser bundle. The typed contract
in `apps/web/src/vite-env.d.ts` is checked against this list:

<!-- docs:check=vite-build-inputs -->

- `VITE_SOCIAL_PROVIDERS`
- `VITE_GOOGLE_CLIENT_ID`
- `VITE_GOOGLE_ANALYTICS`
- `VITE_WEB_ORIGIN`

`VITE_SOCIAL_PROVIDERS` must agree with the credentials configured on the app
Worker. `VITE_GOOGLE_CLIENT_ID` is Google's public client identifier for One
Tap. `VITE_WEB_ORIGIN` controls metadata and copied links and is derived by the
deployment command. `VITE_GOOGLE_ANALYTICS` is also derived from the target
Worker's `GOOGLE_ANALYTICS` setting; `enabled` exposes the consent UI and
connects it to the same-origin Zaraz runtime. The public GA4 measurement ID
lives in Cloudflare's zone-level Zaraz tool configuration instead of the browser
bundle.

The `mytuums.com` Zaraz configuration uses automatic script injection, disables
automatic history tracking, and fires one GA4 page-view action only for the
custom `MyTuumsPageview` event. It has no automatic page-load trigger or
Cloudflare consent-purpose gate; the app's six-month consent decision is the
single gate. The app strips query strings before it emits the event, and its
consent controller is the only code allowed to emit `MyTuumsPageview`.

Runtime secrets include authentication, OAuth, Stream, IGDB and appeal-signing
credentials. The app and jobs Workers share the same independently generated
`APPEAL_TOKEN_SECRET`; `BETTER_AUTH_SECRET` stays app-only. Changing a runtime
secret cannot alter values already baked into the browser bundle.

### Sign in with Apple

Optional; the app Worker registers Apple only when all four secrets are set,
and refuses to start with some but not all of them:

| Secret                | Value                                                               |
| --------------------- | ------------------------------------------------------------------- |
| `APPLE_CLIENT_ID`     | the Services ID for the web flow (for example `com.mytuums.web`)    |
| `APPLE_TEAM_ID`       | the ten-character Apple Developer team ID                           |
| `APPLE_KEY_ID`        | the Sign in with Apple key's ten-character ID                       |
| `APPLE_PRIVATE_KEY`   | that key's `.p8` file contents (PKCS #8 PEM)                        |
| `APPLE_APP_BUNDLE_ID` | optional: the iOS bundle ID, accepted as an ID-token audience later |

The Worker mints Apple's client secret (an ES256 JWT valid 150 days, under
Apple's six-month limit) from the key at startup, so nothing rotates by hand.
In Apple's developer portal, register the Services ID's return URL as
`https://<origin>/api/auth/callback/apple` and its domain. Then add `apple` to
`VITE_SOCIAL_PROVIDERS` in `.github/workflows/ci.yml` and to the expected value
in `packages/db/scripts/deploy-preview.ts`, which pins the provider list.

Apple users may hide their address behind `privaterelay.appleid.com`. Mail to
those addresses (verification, deletion confirmation, moderation notices) is
delivered only after the sending domain `mytuums.com` and the sender
`noreply@mytuums.com` are registered with Apple's private email relay service
(Certificates, Identifiers & Profiles, Services, Sign in with Apple for Email
Communication), with SPF and DKIM passing. Apple sends a user's name only on
their first authorization.

### App associations

The app Worker serves `/.well-known/assetlinks.json` and
`/.well-known/apple-app-site-association` from the `APP_ASSOCIATIONS` var in
`wrangler.<env>.jsonc`. The values are public app identities, not secrets:

```json
{
  "android": [
    {
      "packageName": "com.mytuums.app",
      "sha256CertFingerprints": ["AA:BB:...:FF"]
    }
  ],
  "apple": ["ABCDE12345.com.mytuums.app"]
}
```

List the Play App Signing key's SHA-256 digest (Play Console, App integrity),
plus the upload key if sideloaded release builds must verify. Apple entries are
`<team ID>.<bundle ID>`. The Worker refuses to start on a malformed value. An
empty list answers 404 for that file. Only production can be verified, because
Google and Apple fetch the files from their own servers and Access blocks
preview. After deploying, check with Google's Digital Asset Links tester and
`https://app-site-association.cdn-apple.com/a/v1/mytuums.com` (Apple's CDN
caches for up to a day).

## Worker artifacts

`pnpm build` builds both frontends and runs Wrangler deployment dry runs for the
application, branding, jobs and link-fetcher Workers. It does not deploy.
Configuration changes require regenerated Worker bindings:

```bash
pnpm --filter @my-tuums/server types
pnpm --filter @my-tuums/jobs types
pnpm --filter @my-tuums/branding types
pnpm --filter @my-tuums/link-fetcher types
```

Native artifact tests execute the built application, branding assets and real
Workflow classes in workerd. External Access, mail, Stream, IGDB and rich-link
networking use local fixtures in tests; hosted smoke checks cover provider
integration after deployment.

## Migrations

Schema changes use generated and committed D1 migrations:

```bash
pnpm db:generate
pnpm --filter @my-tuums/db db:check
pnpm db:test:setup
```

Apply migrations locally by default, or select one hosted environment
explicitly:

```bash
pnpm db:migrate
pnpm db:migrate --remote --environment=preview
pnpm db:migrate --remote --environment=production
```

The maintenance adapter refuses `--remote` for local and refuses preview or
production without `--remote`. It validates the exact app/D1/R2 tuple before
opening bindings and never loads `.env`. Migrations use Drizzle's committed
ledger and run before deployment, never at Worker startup.

Historical PostgreSQL migrations remain comparison material. They are not
executed by the Cloudflare runtime.

## Observability

Hosted Worker configurations enable observability and source maps. The app and
link fetcher redact query strings because authentication and appeal URLs can
contain capabilities. Automatic invocation logs remain disabled on the public
HTTP Workers; application failures emit content-free events with request IDs.

`/health` checks the environment's D1 connection. Production is public; preview
health is behind the same Access policy as the application. Use Cloudflare
Workers logs, Workflow instance state, D1 metrics, R2 metrics and Stream status
for hosted diagnosis.

## CI checks

GitHub Actions runs `Fast checks` (`pnpm verify:fast`) on `release/**` pushes
and PRs targeting branches other than `main`. It keeps build, lint, types,
formatting, docs, migration metadata and the API/auth/db/link-fetcher unit suites
plus web's Node tests. Its five-minute timeout includes setup; runner queue time
and the subsequent preview deployment are outside that budget. A timeout fails
the check rather than accepting an incomplete suite.

PRs targeting `main` and pushes to `main` run all three release checks:
`Verify` (`pnpm verify`), native browser E2E, and the private Container image build.
DOM, native Worker/Workflow and D1 integration tests remain in that full suite.
All tests use local or disposable D1/R2
resources and synthetic provider transports. Only the branch-gated deployment
jobs receive the Cloudflare token after those checks pass; verification jobs do
not receive deployment credentials.

Before deployment, the command confirms `Fast checks` for preview or all three
release checks for production passed on the exact clean commit. If newer
required checks for that commit are queued or
running, it waits up to thirty minutes before any build, migration or deployment.
Failed or cancelled checks still stop deployment. Eligible pushes to `main` deploy production;
eligible pushes to `release/**` deploy preview. Other branches do not deploy.

## Maintenance

All operator commands default to the persistent local resource pair. Hosted
work always names the environment and includes `--remote`:

```bash
pnpm db:promote <username> <moderator|staff|admin>
pnpm db:grant:founder <username>
pnpm games:seed
pnpm games:sync
pnpm games:add 55220
pnpm --filter @my-tuums/api reconcile:media
pnpm --filter @my-tuums/api prune:notifications --retention-days=90

pnpm games:sync --remote --environment=preview
pnpm games:sync --remote --environment=production
pnpm games:add 55220 --remote --environment=production
pnpm --filter @my-tuums/api reconcile:media --remote --environment=preview
pnpm --filter @my-tuums/api prune:notifications --retention-days=90 --apply --remote --environment=production
```

`games:sync` records an intent; the selected jobs Worker's scheduled recovery
dispatches it. `games:add <igdb-id>` publishes one game immediately through the
same fenced publisher (it hydrates from IGDB, so `IGDB_CLIENT_ID` and
`IGDB_CLIENT_SECRET` must be set in the environment — the command falls back to
exactly those two keys of the root `.env`, and never loads anything else from
that file), and the added game then becomes a known id the daily sync keeps
refreshing.

After publication, daily and manual game syncs translate descriptions into French
using the jobs Worker's `AI` binding and
[Workers AI's m2m100 model](https://developers.cloudflare.com/workers-ai/models/m2m100-1.2b/).
Apply the translation-table migration before deploying the app and jobs Workers.
Preview and production set `GAME_TRANSLATION_ENABLED=true`; the local build sets
it to `false` and disables remote AI access. No extra API key is needed. Hosted
inference consumes the account's Workers AI allowance/billing; synthetic tests
make no provider calls.

The first run backfills at most 6,250 descriptions in 25-row steps; larger
backlogs continue on subsequent syncs. Later runs translate only missing or
changed summaries. Workflow output includes `translations.translated`, `failed`
and `hasMore`; failed descriptions retry on the next sync (or another
`pnpm games:sync` in the selected environment). Catalog publication succeeds
independently of item translation failures. French pages fall back to English
until a translation matches the current source. Setting the jobs variable to
`false` stops new inference while retaining stored translations. Review hosted
samples when changing the model or sentence segmentation.

Descriptions are translated sentence by sentence, splitting long sentences at word
boundaries into at most 300-character requests, because the model can skip sentences
or silently cut off longer translations. All chunks
must succeed within the description's 30-second deadline before anything is saved;
paragraph breaks are retained.

`reconcile:media` always binds the selected database and its
matching private bucket. Notification pruning is a dry run unless `--apply` is
present. Promotion remains bootstrap-only after the first admin exists, and
founder grants enforce the three-holder cap atomically.

Retain exports and recovery artifacts outside the repository because they can
contain sessions and verification capabilities. D1 recovery does not restore
R2 objects, Stream videos, Workflow history or Durable Object state; coordinate
those systems before allowing writes to a restored database.

## Browser push delivery

Browser notifications use the existing minute maintenance Workflow and session-bound
D1 subscriptions. Configure the environment's VAPID secrets before enabling the
feature; see [browser notification operations](browser-notifications.md#configuration-and-rollout)
for generation, rollout order, retries and hosted-device verification.

## App push delivery

Native app push is optional and off by default. The jobs Worker sends; the app
Worker only accepts registrations for the channels it advertises.

| Worker      | Setting               | Kind   | Value                                                                    |
| ----------- | --------------------- | ------ | ------------------------------------------------------------------------ |
| Jobs        | `FCM_SERVICE_ACCOUNT` | secret | a Google service-account JSON key with the Firebase Cloud Messaging role |
| Jobs        | `APNS_TEAM_ID`        | secret | the ten-character Apple Developer team ID                                |
| Jobs        | `APNS_KEY_ID`         | secret | the APNs authentication key's ID                                         |
| Jobs        | `APNS_PRIVATE_KEY`    | secret | that key's `.p8` file contents (PKCS #8 PEM)                             |
| Jobs        | `APNS_TOPIC`          | secret | the iOS app's bundle ID                                                  |
| Application | `APP_PUSH_CHANNELS`   | var    | a JSON array of enabled channels, `[]`, `["fcm"]` or `["fcm","apns"]`    |

APNs needs all four `APNS_*` values or it is skipped. Use one APNs key for both
gateways: each registration carries its own `sandbox` or `production`
environment. Set the jobs secrets first, deploy, then list the channel in the
environment's `wrangler.<env>.jsonc` `APP_PUSH_CHANNELS`, so no app registers a
token nothing can deliver to. Turning a channel off later stops new
registrations; queued pushes for a channel without credentials are dropped.

The app Worker's `PUSH_DISPATCH` service binding calls the jobs Worker's
`PushDispatch` entrypoint right after a message is sent; the minute
maintenance pass delivers notifications and retries. To try a credential before
enabling a channel, from a machine holding it outside the repository:

```sh
pnpm --filter @my-tuums/api send:test-push fcm /path/service-account.json <device-token>
pnpm --filter @my-tuums/api send:test-push apns /path/apns.json <device-token> sandbox
```

`apns.json` holds `{ teamId, keyId, privateKeyPath, topic }`. APNs is HTTP/2
only: it works from the deployed Worker and from this Node script, not from
local `wrangler dev` (see the contract's question 1).

## Messaging rollback before 0.6.0

Apply migrations 0015/0016 through the normal pre-deploy workflow. They discard
unreleased encrypted test messages and keys, preserve plaintext history, and
queue attachment cleanup through the existing triggers. The matching Worker
and SPA send and read plain message text over HTTPS. The earlier encryption
Worker cannot run against this schema; roll forward with the matching build.
`MESSAGE_RECOVERY_KEYRING` is unused and can be removed from hosted environments
after deployment. No messaging secret is needed for new environments.
