# Plan 004: Remove the dead oRPC client from the web app and derive post types from REST

> **Executor instructions**: Follow this plan step by step. Run every
> verification command and confirm the expected result before moving to the
> next step. If anything in the "STOP conditions" section occurs, stop and
> report — do not improvise. When done, update the status row for this plan
> in `advisor-plans/README.md`.
>
> **Drift check (run first)**: `git diff --stat 03e9f63..HEAD -- apps/web/src/lib apps/web/src/api/rest-dates.ts apps/web/package.json apps/web/vite.config.ts`
> If `apps/web/src/lib/orpc.ts` or `apps/web/src/api/rest-dates.ts` changed, compare with the excerpts
> below; on a mismatch, STOP.

## Status

- **Priority**: P2
- **Effort**: M
- **Risk**: LOW (runtime code is unreferenced; typecheck catches every type move)
- **Depends on**: none. Plan 005 (server `/rpc` removal) depends on THIS plan.
- **Category**: tech-debt
- **Planned at**: commit `03e9f63`, 2026-12-14

## Why this matters

Since release 0.9.0 the web app talks to the API only through the generated REST
client (`apps/web/src/api/generated`, mutator `apps/web/src/api/rest-client.ts`). Yet
`apps/web/src/lib/orpc.ts` still builds a live oRPC client at module load, ships
three `@orpc/*` packages, keeps a type-level dependency on the server's oRPC router
(`AppRouter` from `@my-tuums/api`), and derives the app's core `Post`, `PostListPage`,
`Thread` and `LinkCard` types from that router. 12 test files still install fake
oRPC clients that nothing calls. This plan deletes the oRPC client and its test
seams, gives those four types a REST source, and renames the module (which now only
holds type aliases and one retry rule) so its name stops claiming a transport the
app no longer uses. It also unblocks deleting the server's oRPC routers (plan 005):
today, deleting `packages/api/src/routers/posts.ts` would break every web post type.

## Current state

- `apps/web/src/lib/orpc.ts` (≈195 lines):
  - lines 1–6 import `createORPCClient`, `ORPCError` (`@orpc/client`),
    `SimpleCsrfProtectionLinkPlugin`, `RPCLink`, `createTanstackQueryUtils`,
    `RouterClient` (`@orpc/server`) and `type AppRouter` (`@my-tuums/api`);
  - lines 49–63 build `link`, `export let client = createORPCClient<RouterClient<AppRouter>>(link);`
    and `export let orpc = createTanstackQueryUtils(client);`;
  - lines 70–82: `installTestClient` and `installTestOrpc` (test seams);
  - lines 88–95:
    ```ts
    export type PostListPage = Awaited<ReturnType<typeof client.post.list>>;
    export type Post = PostListPage["items"][number];
    export type Thread = Awaited<ReturnType<typeof client.post.thread>>;
    export type LinkCard = NonNullable<Awaited<ReturnType<typeof client.post.linkCard>>["card"]>;
    ```
  - lines 97–178: type re-exports from `@/api/rest-dates` and `@/api/generated/model` (keep all of them);
  - lines 182–195: `retryUnlessClientError(failureCount, error)` — treats
    `ORPCError || RestApiError` with status 400–499 as non-retryable.
- No non-test file reads the `client` or `orpc` VALUES from `@/lib/orpc` (verify:
  `grep -rlE 'import \{[^}]*\b(client|orpc)\b[^}]*\} from "@/lib/orpc"' apps/web/src | grep -v '\.test\.'` → empty;
  a plain `client.` grep has false positives from `authClient.` and comments).
- 73 imports read types/`retryUnlessClientError` from `@/lib/orpc` (`grep -rn 'from "@/lib/orpc"' apps/web/src | wc -l`).
- `apps/web/src/api/rest-dates.ts`:
  - line 50: `import type { Post, PostListPage, Thread } from "@/lib/orpc";`
  - `hydrateFeedPost(item: PostItem | BookmarkedPost): Post` (≈188–199) and
    `hydratePost(item: GetApiV1SearchPosts200ItemsItem): Post` (≈174–185) end with
    `} as Post;` and a SAFETY comment; `hydratePostPage(...)` (≈205–221) ends with `as PostListPage`;
    `hydrateThread(thread: GetPostThread200): Thread` (≈223–229).
  - Generated types available in `@/api/generated/model`: `PostItem` (feed row,
    `repostedBy` typed), `BookmarkedPost`, `PostPage`, `RankedPostPage`,
    `PostReplyPage`, `BookmarkedPostPage`, `GetPostThread200`, `GetLinkCard200Card`.
- Test files that install fake oRPC clients (each imports `createTanstackQueryUtils`
  from `@orpc/tanstack-query` and calls `installTestOrpc`/`installTestClient`):
  `apps/web/src/atoms/composer.test.ts`, `apps/web/src/atoms/reply-composer.test.ts`,
  `src/components/{delete-post-dialog,edit-post-dialog,header,home-page,post-card,post-composer,post-link-card,profile-posts,share-dialog,thread-page}.test.tsx`.
  Their atoms now use REST (`apps/web/src/test/post-rest.ts` and `installTestRestFetch` in
  `apps/web/src/api/rest-client.ts` are the REST seams already in use next to them).
- `apps/web/src/lib/orpc.test.ts` (141 lines) tests `retryUnlessClientError` with `ORPCError` cases.
- `apps/web/package.json`: lines 26–27 `"@orpc/client"`, `"@orpc/tanstack-query"` (dependencies), line 54 `"@orpc/server"` (devDependencies).
- `apps/web/vite.config.ts` ≈153–158: a dev proxy entry `"/rpc": { target: rpcTarget, changeOrigin: true }`.
- Repo rules: shared client state in Jotai atoms; strict TS and anti-slop lint must
  stay intact (no `eslint-disable`, no `@ts-` suppressions); `pnpm format` is the
  only formatter (AGENTS.md).

## Commands you will need

| Purpose                             | Command                                                                                           | Expected on success   |
| ----------------------------------- | ------------------------------------------------------------------------------------------------- | --------------------- |
| Install                             | `pnpm install --offline --frozen-lockfile` (after editing package.json: `pnpm install --offline`) | exit 0                |
| Generated messages (fresh worktree) | `pnpm --filter @my-tuums/web paraglide`                                                           | exit 0                |
| Web typecheck                       | `pnpm --filter @my-tuums/web typecheck`                                                           | exit 0                |
| Web tests                           | `pnpm --filter @my-tuums/web test:unit`                                                           | all pass (≈143 files) |
| Lint                                | `pnpm lint`                                                                                       | exit 0                |
| Format                              | `pnpm format` then `pnpm format:check`                                                            | clean                 |
| Build                               | `pnpm --filter @my-tuums/web build`                                                               | exit 0                |

## Suggested executor toolkit

- `vercel-react-best-practices` if you touch any component; `find-docs` for TanStack Query / Orval questions.

## Scope

**In scope**: `apps/web/src/lib/orpc.ts` (rename to **apps/web/src/lib/api-types.ts**),
`apps/web/src/lib/orpc.test.ts` (rename to **api-types.test.ts**),
`apps/web/src/api/rest-dates.ts`, the 12 test files listed above, every file whose
only change is the import path `@/lib/orpc` → **@/lib/api-types**,
`apps/web/package.json`, `pnpm-lock.yaml` (via `pnpm install`), `apps/web/vite.config.ts`,
`apps/web/CONTEXT.md` (lines ~15, 27, 373 name `apps/web/src/lib/orpc.ts`; ~218, 267 say oRPC),
root `CONTEXT.md:61` (names `apps/web/src/lib/orpc.ts`; `pnpm docs:check` fails on a
missing path), and comment-only edits in `apps/web/src/api/rest-client.ts` (lines ~12, 80
name `installTestClient`/`apps/web/src/lib/orpc.ts`) and `apps/web/vite.config.ts:~177`.
Comments naming `apps/web/src/lib/orpc.ts` in `e2e/tests/api/*.spec.ts` and
`packages/api/src/constants.ts:~681` may stay (plan 005 rewrites them).

**Out of scope**: `packages/api`, `apps/server`, `e2e`, the generated client
(`apps/web/src/api/generated` — never edit), any component behaviour, the REST contract.

## Git workflow

- Branch: `advisor/004-web-drop-orpc`; commits per step, e.g.
  `refactor(web): derive post types from the REST models`.

## Steps

### Steps 1 and 2 are ONE commit (the hydrators' return type and the 73 consumers' import must switch together; typecheck may fail between them)

### Step 1: Define the four post types in `rest-dates.ts` from REST models

In `apps/web/src/api/rest-dates.ts`, remove `Post, PostListPage, Thread` from the
`@/lib/orpc` import and add (import the generated types it needs):

```ts
type RepostedBy = NonNullable<PostItem["repostedBy"]>;
/** A post as the web caches it: the REST feed row with its dates revived. */
export type Post = Omit<PostItem, "createdAt" | "editedAt" | "repostedBy"> & {
  createdAt: Date;
  editedAt: Date | null;
  repostedBy: (Omit<RepostedBy, "repostedAt"> & { repostedAt: Date }) | null;
};
/** One page of any post list (feed, ranked snapshot, profile, replies, bookmarks). */
export type PostListPage = Omit<PostReplyPage, "items" | "continuations" | "ranking"> & {
  items: Post[];
  ranking: RankedPostPage["ranking"] | null;
  continuations?: (Omit<NonNullable<PostReplyPage["continuations"]>[number], "items"> & {
    items: Post[];
  })[];
};
export type Thread = Omit<GetPostThread200, "post" | "ancestors"> & {
  post: Post;
  ancestors: Post[];
};
export type LinkCard = GetLinkCard200Card;
```

The generated shapes (from `apps/web/src/api/generated/model/index.ts` at 03e9f63):
`RankedPostPage { items: PostItem[]; nextCursor: string | null; gameMentions; ranking: RankedPostPageRanking }`,
`PostReplyPage { items; nextCursor; gameMentions; ranking: unknown; continuations?: PostReplyPageContinuationsItem[] }`.
Video attachments carry `duration: number | null` in the generated models, but the
old router-derived `Post` had `number` and components may read it as a number. If a
component fails to compile on `duration`, override it in the `Post` type
(`Omit<..., "attachments"> & { attachments: ... }` with `duration: number`) and keep the
existing SAFETY cast in the hydrators that documents why; do NOT add a runtime default.
Keep the existing SAFETY casts where the generated input still differs (search's
`repostedBy: unknown`, `ranking: unknown`); remove only casts typecheck proves unneeded.

**Verify**: none yet — continue straight to Step 2 in the same commit.

### Step 2: Rewrite `apps/web/src/lib/orpc.ts` as **lib/api-types.ts** with no oRPC

`git mv apps/web/src/lib/orpc.ts apps/web/src/lib/api-types.ts`. In it: delete lines
1–6's oRPC imports, the `link`, `client`, `orpc`, `installTestClient`,
`installTestOrpc`, and the four `client.post.*`-derived types; re-export
`Post, PostListPage, Thread, LinkCard` from `@/api/rest-dates` alongside the existing
re-exports. In `retryUnlessClientError`, drop `error instanceof ORPCError ||` and
reword the doc comment to REST only.

Then rewrite imports: `grep -rl 'from "@/lib/orpc"' apps/web/src | xargs sed -i 's#from "@/lib/orpc"#from "@/lib/api-types"#'`.

`git mv apps/web/src/lib/orpc.test.ts apps/web/src/lib/api-types.test.ts`; remove its
`ORPCError` cases (keep equivalent `RestApiError` cases: 4xx not retried, 5xx and
network errors retried up to 2 attempts).

**Verify**: `grep -rn "@/lib/orpc\|@orpc/" apps/web/src --include=*.ts --include=*.tsx | grep -v "/generated/"`
→ only the 12 test files from Step 3 remain; `pnpm --filter @my-tuums/web typecheck` → errors only in those 12 files.

### Step 3: Strip the fake oRPC clients from the 12 test files

In each listed test file, delete the fake client object built for oRPC, the
`createTanstackQueryUtils` import, and the `installTestOrpc(...)`/`installTestClient(...)`
call. If a test asserts on a call to that fake, STOP (it would mean a code path
still uses oRPC). If the file's REST behaviour needs a seam it does not already
install, use `installTestRestFetch` or `apps/web/src/test/post-rest.ts` as the neighbouring
tests do.

Also remove the two comment mentions of `installTestClient`/`apps/web/src/lib/orpc.ts` in `apps/web/src/api/rest-client.ts`.
Before editing, confirm no `vi.mock("@/lib/orpc"...)` exists: `grep -rn 'vi.mock("@/lib/orpc' apps/web/src` → empty.

**Verify**: `grep -rln "createTanstackQueryUtils\|installTestOrpc\|installTestClient" apps/web/src` → empty;
`pnpm --filter @my-tuums/web typecheck` → exit 0; `pnpm --filter @my-tuums/web test:unit` → all pass.

### Step 4: Remove the dependencies and the dev proxy

Remove `@orpc/client`, `@orpc/tanstack-query`, `@orpc/server` from
`apps/web/package.json`; run `pnpm install --offline`. Remove the `"/rpc"` entry from
the `proxy` block in `apps/web/vite.config.ts` (keep `"/api/auth"` and the others).
Update `apps/web/CONTEXT.md` mentions of `apps/web/src/lib/orpc.ts` / "the oRPC client" to
**lib/api-types.ts** / the REST client. Run `pnpm format`.

**Verify**: `grep -n "@orpc" apps/web/package.json` → empty;
`pnpm --filter @my-tuums/web build` → exit 0;
`grep -l "x-csrf-token" apps/web/dist/assets/*.js` → empty (the oRPC CSRF link header was the client's only fingerprint);
keep `rpcTarget` / `RPC_TARGET` in `vite.config.ts` — `e2e/playwright.config.ts` sets it and other proxy entries use it;
`pnpm lint`, `pnpm format:check`, `pnpm docs:check` → pass.

## Test plan

No new tests beyond the REST cases moved into **api-types.test.ts**. The existing
143 web test files are the regression net; they must pass unchanged in behaviour.
Optionally run `pnpm test:e2e` (needs Docker and Chromium; see `e2e/CONTEXT.md`).

## Done criteria

- [ ] `apps/web/src/lib/orpc.ts` and `orpc.test.ts` no longer exist
- [ ] `grep -rn "@orpc\|lib/orpc" apps/web --include=*.ts --include=*.tsx --include=*.json | grep -v node_modules | grep -v "/generated/"` → empty
- [ ] `AppRouter` is not referenced in `apps/web` (`grep -rn AppRouter apps/web/src` → empty)
- [ ] Web typecheck, unit tests, build; root lint, format:check, docs:check pass
- [ ] `advisor-plans/README.md` row for 004 updated

## STOP conditions

- Any non-test file in `apps/web/src` reads `orpc.` or `client.` values (the
  migration is not as finished as assumed).
- A test in Step 3 asserts on the fake oRPC client being called.
- The generated types lack a field a component reads on `Post` (typecheck errors in
  components, not in tests) — report which field; do not hand-edit generated files.
- After `pnpm install --offline`, `git diff pnpm-lock.yaml` removes `@orpc/*` from any
  importer other than `apps/web` (the server and api still need `@orpc/server` until plan 005).

## Maintenance notes

- After this plan the web has no oRPC dependency; plan 005 can delete the server
  routers without touching `apps/web`.
- Follow-up (separate, small): the REST contract declares `repostedBy`, `ranking`,
  `editedAt` as `z.null()` on some shapes (`packages/api/src/rest/posts/contract.ts:68,114,145`),
  which Orval generates as `unknown`, and `video.duration` as nullable though the
  server always sends a number. Tidying those removes the remaining SAFETY casts in
  `rest-dates.ts`.
- Reviewer: the diff is mostly import-path churn; check `rest-dates.ts` types and
  that `retryUnlessClientError` semantics are unchanged for `RestApiError`.
