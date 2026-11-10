# Plan 005: Make anonymous `post.linkCard` calls read the cache only

> **Executor instructions**: Follow this plan step by step. Run every verification command and
> confirm the expected result before moving to the next step. If anything in the "STOP
> conditions" section occurs, stop and report — do not improvise. When done, update the status row
> for this plan in `plans/README.md` — unless a reviewer dispatched you and told you they maintain
> the index.
>
> **Drift check (run first)**:
> `git diff --stat 0c17edd..HEAD -- packages/api/src/link-card.ts packages/api/src/posts.ts packages/api/src/link-card.int.test.ts docs/security.md`
> If any of these changed since this plan was written, compare the "Current state" excerpts
> against the live code before proceeding; on a mismatch, treat it as a STOP condition.

## Status

- **Priority**: P1
- **Effort**: S–M
- **Risk**: MED
- **Depends on**: none
- **Category**: security
- **Planned at**: commit `0c17edd`, 2026-11-10

## Why this matters

`post.linkCard` is session-optional so that a public post permalink can render link previews.
For a URL without a fresh cached row it dials out through the link fetcher and then **persists**
the result: one `link_card` row per distinct URL (URL up to 2 KiB plus title and description),
negative answers included, and the target's lead image (up to 5 MiB) in the private bucket. Rows
are never deleted except by a moderator purge. The only budget is the IP-keyed `linkCard` tier,
300 calls a minute. So a client with no account can add hundreds of rows a minute to the primary
D1 database — permanently — and make the server fetch and store images of its choosing; a few
addresses can push the database toward its size ceiling, after which writes fail for the whole
app. The handler's docstring says the fetch "can only ever be spent on a URL the caller already
read off a post they can see", but nothing checks that. After this plan an anonymous caller is
served what the cache already holds (a fresh card, a stale card, or nothing) and never triggers a
fetch or a write; signed-in members keep today's behaviour under their per-user budget. Members
unfurl a post's card the moment it renders in a feed (the author's own feed included), so public
permalinks keep showing cards in practice.

## Current state

- `packages/api/src/posts.ts:2438-2464` — the procedure (in the docstring, the bracketed words
  stand for a code-formatted relative path to `packages/api/src/link-card-http.ts`):

```ts
  /**
   * Resolves the link preview card for one absolute http(s) URL — the first
   * URL of a post, as recognized by the client's own linkifier (issue #260).
   * Session-optional since 0.4.0: a public post permalink renders the same
   * cards a feed does, so an anonymous caller may resolve one. The outbound
   * fetch behind a cache miss stays bounded by the SSRF guard, the size and
   * time caps in [the link-card HTTP module], and the IP-keyed rate limit — and it
   * can only ever be spent on a URL the caller already read off a post they
   * can see.
   *
   * Every failure mode — refused address, dead target, timeout, no Open
   * Graph payload — answers `{ card: null }` so the post degrades to the
   * plain link it always rendered.
   */
  linkCard: publicReadProcedure
    .use(publicRateLimit(RATE_LIMITS.linkCard))
    .input(
      z.object({
        url: z.url({ protocol: /^https?$/ }).max(LINK_CARD_URL_MAX_LENGTH),
      }),
    )
    .handler(async ({ input, context }) => {
      return { card: await resolveLinkCard(context, input.url) };
    }),
```

`publicReadProcedure` (`packages/api/src/procedures.ts:209-220`) passes
`context.user` as the signed-in user or `undefined` for an anonymous caller.

- `packages/api/src/link-card.ts:147-166` — the start of `resolveLinkCard`:

```ts
export async function resolveLinkCard(
  context: Context,
  rawUrl: string,
  options: { timeoutMs?: number } = {},
): Promise<LinkCardView | null> {
  const url = normalizeCardUrl(rawUrl);
  if (url === null) return null;

  const [cached] = await context.db.select().from(linkCard).where(eq(linkCard.url, url)).limit(1);
  // A purged URL never unfurls again — the row is a moderation decision, and
  // no revalidation window re-opens it (see `purgeLinkCard`).
  if (cached?.purgedAt) return null;
  if (cached && Date.now() - cached.fetchedAt.getTime() < LINK_CARD_REFRESH_MS) {
    return cardView(cached);
  }

  const fetched = await fetchCardMetadata(url, context.linkTransport, options.timeoutMs);
```

Everything after that line fetches, stores the image and upserts the row. `cardView(row)`
(lines 255–264) returns `null` for a purged row or a negative entry (no title or domain).
`resolveLinkCard` has exactly one production caller, the procedure above.

- `packages/api/src/link-card.int.test.ts` — the suite. Helpers: `scriptedTransport({ html, image })`
  counts `htmlRequests` and `imageRequests` (lines 62–91); `url(path)` makes a unique URL;
  `anonContext` is the signed-out context. The test at lines 207–230, "serves an unauthenticated
  caller the card a public permalink renders (0.4.0)", currently **asserts that an anonymous miss
  fetches** (`htmlRequests` 1) — this plan inverts it on purpose.
- `docs/security.md:273-276` (Outbound fetches) records: "The procedure is session-optional (the
  public permalink renders the same cards a signed-in feed does), so the `linkCard` tier that rates
  it is IP-keyed and must bound anonymous dial-outs, not just members'."
- The web client asks once per URL (`apps/web/src/lib/query-definitions.ts:301-307`,
  `staleTime` 5 minutes) and renders nothing for `{ card: null }`; no web change is needed.

## Commands you will need

| Purpose         | Command                                                                                       | Expected on success |
| --------------- | --------------------------------------------------------------------------------------------- | ------------------- |
| Install         | `pnpm install`                                                                                | exit 0              |
| Test database   | `pnpm db:test:setup`                                                                          | exit 0              |
| Link-card suite | `pnpm --filter @my-tuums/api exec vitest run --project integration src/link-card.int.test.ts` | all pass            |
| Lint / types    | `pnpm lint` then `pnpm typecheck`                                                             | exit 0              |
| Docs            | `pnpm docs:check`                                                                             | no new problem      |
| Format / gate   | `pnpm format` then `pnpm verify`                                                              | exit 0              |

## Scope

**In scope** (the only files you should modify):

- `packages/api/src/link-card.ts`
- `packages/api/src/posts.ts` (the `linkCard` procedure and its docstring only)
- `packages/api/src/link-card.int.test.ts`
- `docs/security.md` (the one Outbound-fetches bullet quoted above)

**Out of scope** (do NOT touch, even though they look related):

- The SSRF guard, size and time caps (`packages/api/src/link-card-http.ts`,
  `packages/api/src/link-card-node.ts`).
- The `linkCard` rate tier value in `packages/api/src/rate-limit.ts`.
- Purge semantics and the public `/media/link-cards/*` class (`canViewLinkCardMedia`) — see plan
  context in `plans/README.md` (finding F27) for the separate cache issue.
- Web client code.

## Git workflow

- Branch: `advisor/005-anonymous-link-cards-read-only`
- Commit style: conventional, e.g. `fix(api): serve anonymous link cards from the cache only`.
- Do NOT push or open a PR unless the operator instructed it.

## Steps

### Step 1: Rewrite the anonymous test to the new contract (failing first)

In `packages/api/src/link-card.int.test.ts`, replace the test at lines 207–230 with three tests:

1. "an anonymous caller never fetches or stores a card for an uncached URL": call
   `appRouter.post.linkCard` with a fresh `url("/anon-miss")` and
   `{ context: { ...anonContext, linkTransport: transport } }`; expect `{ card: null }`,
   `transport.htmlRequests === 0`, `transport.imageRequests === 0`, no `link_card` row for that URL
   (`db.select().from(linkCard).where(eq(linkCard.url, ...))` returns `[]` — use the normalized
   URL; for these plain https URLs it equals the input), and no new key in `testStorageObjects`.
2. "an anonymous caller is served the card a member already unfurled": a signed-in
   `createTestUser()` resolves `url("/anon-hit")` first (one fetch), then the anonymous caller gets
   the same card and `htmlRequests` stays 1.
3. "an anonymous caller is served a stale card without revalidating it": after a member unfurls
   `url("/anon-stale")`, age the row (`db.update(linkCard).set({ fetchedAt: new Date(0) })` for
   that URL), then the anonymous call returns the stored card and `htmlRequests` stays 1.

**Verify**: `pnpm db:test:setup`, then
`pnpm --filter @my-tuums/api exec vitest run --project integration src/link-card.int.test.ts` →
tests 1 and 3 FAIL (the anonymous caller fetches); test 2 passes.

### Step 2: Give `resolveLinkCard` a cache-only mode

In `packages/api/src/link-card.ts`, add `fetchOnMiss?: boolean` to the `options` parameter
(default `true`), and directly after the fresh-cache `return` insert:

```ts
// Only a signed-in member may spend a fetch and a stored row on a URL. An
// anonymous reader gets what the cache already holds — fresh or stale — or
// nothing; it never dials out or writes (finding F05, plans/README.md).
if (options.fetchOnMiss === false) return cached ? cardView(cached) : null;
```

In `packages/api/src/posts.ts`, change the handler to
`return { card: await resolveLinkCard(context, input.url, { fetchOnMiss: context.user !== undefined }) };`
and rewrite the docstring's middle sentence to say: a signed-out caller is served only cached
cards and never triggers an outbound fetch or a stored row; a signed-in caller's cache miss is
bounded by the SSRF guard, the size and time caps and the per-user rate limit. Delete the claim
"it can only ever be spent on a URL the caller already read off a post they can see".

**Verify**: the command from Step 1 → all tests in the file pass, including the three new ones and
the unchanged rate-tier test ("a 301st unfurl in a minute").

### Step 3: Update the security document

In `docs/security.md`, replace the sentence "The procedure is session-optional (the public
permalink renders the same cards a signed-in feed does), so the `linkCard` tier that rates it is
IP-keyed and must bound anonymous dial-outs, not just members'." with: "The procedure is
session-optional so the public permalink can render cached cards, but only a signed-in member's
cache miss dials out or stores a row; an anonymous caller is served the cached card, fresh or
stale, or none. The `linkCard` tier still rates anonymous reads by IP."

**Verify**: `pnpm docs:check` → the only reported problem (if any) is the pre-existing
`CONTEXT.md` one about the generated branding Paraglide directory.

### Step 4: Full gate

**Verify**: `pnpm format` then `pnpm verify` → exit 0. (At planning time no file under
`e2e/tests` mentions link cards, so no browser spec depends on anonymous unfurling; re-check with
`git grep -n -i "link.card\|linkCard" -- e2e/tests` → no output.)

## Test plan

- Three integration tests replacing the old anonymous one (miss: no fetch, no row, no object;
  member-unfurled hit; stale hit without revalidation).
- Existing tests for the member path (once per window, revalidation, negative caching, purge,
  rate tier) must pass unchanged.

## Done criteria

- [ ] `pnpm --filter @my-tuums/api exec vitest run --project integration src/link-card.int.test.ts`
      exits 0 with the three new tests listed
- [ ] `grep -n "can only ever be spent on a URL" packages/api/src/posts.ts` prints nothing
- [ ] `grep -n "fetchOnMiss" packages/api/src/link-card.ts packages/api/src/posts.ts` prints at
      least two lines
- [ ] `pnpm verify` exits 0
- [ ] No files outside the in-scope list are modified (`git status`)
- [ ] `plans/README.md` status row updated

## STOP conditions

Stop and report back (do not improvise) if:

- A browser or API spec requires an anonymous visitor to see a card for a URL no member has
  unfurled (search `e2e/tests` for `linkCard` and `link-card`); the owner then has to choose
  between this plan and binding the fetch to a visible post (an input carrying the post id).
- `context.user` is not `undefined` for anonymous callers on `publicReadProcedure` in the live code
  (re-read `packages/api/src/procedures.ts:209-220`).
- A step's verification fails twice after a reasonable fix attempt.

## Maintenance notes

- Signed-in members can still create one row per distinct URL within their per-user budget; the
  rows are attributable and the account can be sanctioned. A retention pass for stale, unpurged
  rows is a reasonable follow-up, deliberately deferred.
- Plan 009 (undici patch) and finding F27 (purged-image cache) touch the same feature; this plan
  narrows who can reach the fetcher at all, so land it first.
- Reviewers: check that a stale **negative** entry still answers `null` for anonymous callers
  (`cardView` handles it) and that purged rows still answer `null` before the new branch.
