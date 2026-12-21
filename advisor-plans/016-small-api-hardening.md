# Plan 016: The outbound address guard refuses every embedded-IPv4 form, and post moderation types a missing author honestly

> **Executor instructions**: Follow the steps in order and run every
> verification. If a STOP condition occurs, stop and report.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- packages/api/src/link-card-http.ts packages/api/src/moderation-post.ts`

## Status

- **Priority**: P3 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: security
- **Planned at**: commit `132fd0b`, 2026-12-20

## Why this matters

Two small gaps between what the code says and what it does, both on sensitive
paths.

**A. Link-preview address guard.** Link previews are fetched server-side, and
`isGlobalUnicastAddress` is the whole protection against a URL that points at
an internal address. Its header promises "non-global ⇒ no". Its IPv6 table
refuses `::` and `::1` and IPv4-mapped addresses, but not the rest of the
deprecated IPv4-compatible block `::/96` (for example `::127.0.0.1`), not 6to4
(`2002::/16`, which embeds an IPv4 address) and not deprecated site-local
(`fec0::/10`). No reachable target was found, so this is hardening, not an
incident.

**B. Post moderation.** `post.author_id` became nullable (an "account
tombstone", migration `0011`), but `moderatePostTx` still types it as `string`.
It is safe today only because a tombstone always has `deleted_at` set and that
check happens to come first.

## Current state

A. `packages/api/src/link-card-http.ts`:

```ts
// line 160
function cidrRange(firstAddress: bigint, bits: number): readonly [bigint, bigint] {
  const hostBits = BigInt(128 - bits);
  return [firstAddress, firstAddress | ((1n << hostBits) - 1n)];
}
…
// lines 175-189
const REFUSED_IPV6_RANGES: ReadonlyArray<readonly [bigint, bigint]> = [
  [0n, 1n], // :: (unspecified) and ::1 (loopback)
  // Each literal is the CIDR's first address, written out: `::ffff:0:0/96`,
  // `64:ff9b:1::/48`, … — the shift is the count of trailing zero groups,
  // not a derived constant, so a wrong table entry is visible as one.
  cidrRange(0xffff00000000n, 96), // IPv4-mapped, both spellings — …
  cidrRange(0x64ff9bn << 96n, 96), // NAT64 well-known — …
  …
  cidrRange(0xfc00n << 112n, 7), // unique local
  cidrRange(0xfe80n << 112n, 10), // link-local
  cidrRange(0xff00n << 112n, 8), // multicast
];
```

Tests: `packages/api/src/link-card-http.test.ts`, `describe("isGlobalUnicastAddress")`,
with a table of refused addresses (lines ~45-75, entries such as
`["::ffff:7f00:1", "IPv4-mapped loopback, hex spelling (the canonicalized form)"]`).
The same table is reused at connect time by `packages/api/src/link-card-node.ts`.

B. `packages/api/src/moderation-post.ts:95-123`:

```ts
  const lockedTarget = await tx.execute<{
    author_id: string;
    …
  const target = {
    authorId: lockedRow.author_id,
    …
  if (target.deletedAt) {
    throw new AppError("BAD_REQUEST", { message: POST_AUTHOR_DELETED_MESSAGE });
  }
  if (target.authorId === args.actorId) {
    throw new AppError("FORBIDDEN", { message: "You can't moderate your own post." });
  }
  const author = lockedUsers.get(target.authorId);
```

## Scope

**In scope**: `packages/api/src/link-card-http.ts`,
`packages/api/src/link-card-http.test.ts`, `packages/api/src/moderation-post.ts`,
and one line in `docs/security.md` only if it lists the refused ranges.

**Out of scope**: the IPv4 table, `link-card-node.ts`, `apps/link-fetcher`,
the redirect and size rules, any other moderation function, new tests for B
(the existing "deleted post" tests already cover the path; the change is a
type and an explicit guard).

## Steps

1. **A, failing tests first.** Add to the refused-address table in
   `link-card-http.test.ts`: `::127.0.0.1` (IPv4-compatible loopback),
   `::7f00:1` (the same, canonical hex spelling), `::a9fe:a9fe`
   (IPv4-compatible 169.254.169.254), `2002:7f00:1::1` (6to4 of 127.0.0.1),
   `2002:a9fe:a9fe::1` (6to4 of 169.254.169.254), `fec0::1` (site-local).
   **Verify**: `pnpm --filter @my-tuums/api exec vitest run --project unit src/link-card-http.test.ts` → the new rows FAIL.
2. **A, fix.** Replace the first entry `[0n, 1n]` with `cidrRange(0n, 96)`
   (`::/96` contains `::` and `::1`; say so in the comment) and add
   `cidrRange(0x2002n << 112n, 16)` (6to4) and `cidrRange(0xfec0n << 112n, 10)`
   (site-local), each with a comment in the table's existing style.
   **Verify**: the test file passes entirely; the "global unicast is allowed"
   rows above the refused table still pass.
3. **B.** Type `author_id` as `string | null`. After the existing
   `if (target.deletedAt)` check, add an explicit refusal when
   `target.authorId === null`, with the same `POST_AUTHOR_DELETED_MESSAGE`
   error, so the type narrows and the safety no longer depends on check order.
   Fix what TypeScript then flags in this function and its callers in the same
   file. **Verify**: `pnpm --filter @my-tuums/api typecheck` exit 0;
   `pnpm --filter @my-tuums/api exec vitest run --project integration src/moderation-post.int.test.ts src/moderation.int.test.ts` → all pass.
4. `pnpm format`, then the repo gate your operator specified.

## Done criteria

- [ ] the six new refused addresses are in the test table and pass
- [ ] `grep -c "author_id: string;" packages/api/src/moderation-post.ts` → 0
- [ ] api lint and typecheck exit 0
- [ ] only in-scope files changed

## STOP conditions

- A currently allowed address in the tests becomes refused.
- B needs a change outside `moderation-post.ts`.

## Maintenance notes

- Needs a security review before merge (outbound fetch boundary).
- 6to4 and IPv4-compatible addresses are deprecated on the public internet, so
  refusing them costs no real link preview.
