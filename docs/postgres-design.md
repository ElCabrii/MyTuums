# Postgres table design

The table design for [plan 002](../plans/002-postgres-code.md). Nothing here is built yet.
When it is built, move what is still useful to `packages/db/CONTEXT.md` and delete this page.

**Tested** means tried on a local Postgres 18.7. Everything else comes from reading the code.

## Rules for every table

| Rule                                                      | Why                                                                         |
| --------------------------------------------------------- | --------------------------------------------------------------------------- |
| Create the database with `C.UTF-8` sorting                | Chats rely on JavaScript's letter order. Another order broke it. **Tested** |
| Use ascending list indexes                                | Drizzle's descending index was not used for our lists. **Tested**           |
| Store times as `timestamptz(3)`                           | Page cursors keep milliseconds, so no row is skipped                        |
| Turn counts into numbers in one place                     | The `pg` driver returns them as text                                        |
| Refuse the NUL character in all text                      | Postgres cannot store it. **Tested**                                        |
| Keep text IDs                                             | User IDs are text and appear in stored file paths                           |
| Use `jsonb` for real JSON, and `text[]` for lists of text | Simpler checks and queries                                                  |
| Keep `CHECK` rules instead of enums                       | Easier to change                                                            |
| Name the columns in every insert                          | Values can land in the wrong column when a table changes                    |

## Tables that change

| Table                                    | Change                                                                           |
| ---------------------------------------- | -------------------------------------------------------------------------------- |
| `rate_limit`                             | Drop. Durable Objects do this. Make custom storage required in the auth setup.   |
| `post_media_upload`                      | Merge into `media_intent`                                                        |
| `game_catalog_version`, `_state`, `_row` | Replace with one lease row                                                       |
| `game`                                   | Drop `last_synced_at`; lists become `text[]`                                     |
| `post`                                   | Deleting a parent deletes its replies (5,000 in a chain took 19 ms. **Tested**)  |
| `post_attachment`                        | Unique `media_path`. Image checks search by it and have no index today.          |
| `message_attachment`                     | Unique position within a message                                                 |
| `video`                                  | Playback details become columns. Check for `processing` rows before removing it. |
| `video_cleanup`                          | `video_id` becomes the key; drop `id` and `prefix`                               |
| `appeal`                                 | One appeal per action, always                                                    |
| `moderation_action`                      | One `target_id` column                                                           |
| `report`                                 | Split the snapshot into text and JSON                                            |
| `account`                                | Unique pair of provider and account ID                                           |
| Notifications, messages, blocks          | Add indexes on links used when an account is deleted                             |

All other tables stay. Result: 43 tables become 39.

## Triggers

| Keep (13)                                                                                                                                                                                | Drop                                                                       |
| ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------- |
| Handle rule (two become one), favourite counts (2), user media (2), link-card replaced, post media, message media, cover replaced, message video, video cleanup, message text lock, push | Post tree, favourite move, link-card deleted, cover deleted, video deleted |

Before dropping the last three, check again that nothing deletes those rows.

## Writes at the same time

1. Lock the deciding row in its own statement. Then check, then write.
2. Check once. Reuse that answer in the rest of the transaction.
3. Lock in this order: users by ID, post, conversation, video, appeal, reports.
4. Use `FOR NO KEY UPDATE` for these locks. Retry the whole transaction on `40P01` and `40001`.
5. Use `clock_timestamp()` after a lock. `now()` is the time the transaction began.
6. If something must happen once, let one `INSERT` or `UPDATE ... RETURNING` decide it.
7. Never send email, or call storage, video or AI, inside a transaction.
8. Use only `pg_advisory_xact_lock` and `SET LOCAL`. Session locks do not work with Hyperdrive.

Each item below needs a test with two connections:

| Action                                 | Lock first                                 | Must never happen                       |
| -------------------------------------- | ------------------------------------------ | --------------------------------------- |
| Block, follow, accept, unfollow        | Both users                                 | A follow survives a block               |
| Join, leave, invite, remove            | Inviter if any, then conversation          | An 11th member; too many invites        |
| Send a message                         | Conversation                               | Two messages with the same time         |
| Ban, suspend, unban, change role       | Target user                                | Two records for one action              |
| Remove, restore, edit or delete a post | Post, and author if needed                 | A lost old version; two outcomes        |
| Open or review an appeal               | Target, then appeal                        | Two outcomes; an appeal on undone work  |
| Resolve reports                        | The reports                                | Two emails; a report closed in silence  |
| Submit, cancel or expire a video       | Video                                      | A cancelled video is published          |
| Like or repost                         | The insert decides; lock author for badges | Two notices for one like                |
| Publish or clean up uploads            | Claim the upload row                       | A published post whose file was deleted |
| First admin, founder badge             | Transaction advisory lock                  | A second first admin; a fourth founder  |

## Search

Use `casefold(unaccent(...))`. A small test worked, but the full search tests must pass before the
5,100 generated lines are deleted. Do not add `pg_trgm` now.

## Patterns

The shapes the ported Games code uses. Copy these, not a second variant.

**Time.** Every instant is `timestamptz(3)`; a `Date` crosses the driver unchanged, so page cursors keep milliseconds. Compare keyset halves as a row:

```ts
sql`(${gameFavorite.createdAt}, ${gameFavorite.gameId}) <
  (${sql.param(cursor.createdAt, gameFavorite.createdAt)}, ${Number(cursor.id)})`;
```

Relative cut-offs use the database clock, and a clock read after a lock uses `clock_timestamp()` (`now()` is transaction start):

```ts
sql`(${game.firstReleaseDate} is null or ${game.firstReleaseDate} >
  floor(extract(epoch from clock_timestamp())))`;
```

**JSON.** `jsonb` for real documents (`feed_rank_snapshot.items`); `text[]` for a list read as a whole (`game.genres`). Do not parse a JSON string: the driver already returns an object.

**Counts.** `count(*)` is bigint and arrives as text. One parser in `packages/db/src/pg/client.ts` turns every int8 into a number, so no caller writes `Number(...)`.

**Conditional writes.** Let one statement decide. Favourites insert with `onConflictDoNothing()`; the catalog skips an unchanged row with a `setWhere`:

```ts
.onConflictDoUpdate({
  target: game.igdbId,
  set: { name: sql`excluded.name`, /* ... */ },
  setWhere: sql`(game.slug, game.name, /* ... */)
    is distinct from (excluded.slug, excluded.name, /* ... */)`,
})
```

The lease fence is the same idea: `beginGameCatalog` returns the exact `lease_until` it wrote, and `publishGameCatalog` starts with

```sql
select (lease_until = $1 and lease_until > clock_timestamp()) as owned
from game_catalog_lease where id = 1 for no key update
```

A takeover writes a different value, so the old transaction writes nothing.

**Locks.** Lock the deciding row first, in its own statement, with `FOR NO KEY UPDATE`; then check, then write. Keep the transaction short and put network calls before it:

```ts
return db.transaction(async (tx) => {
  const [target] = await tx
    .select({ igdbId: game.igdbId })
    .from(game)
    .where(eq(game.slug, slug))
    .limit(1);
  // insert/delete + read the trigger-maintained count
});
```

**Paging.** Row-value comparison over the same tuple the index orders, `limit(n + 1)` for the look-ahead, anchor on the last returned row. Indexes are ascending; Postgres reads them backwards for DESC walks.

**Errors.** A NUL cannot be bound anywhere in Postgres (SQLSTATE `22021`). Clean provider text at the write boundary (`stripNul`), and turn a NUL in a visitor's slug or query into the same answer as a miss — `NOT_FOUND` or an empty page, never a 500. A failed connect throws `DatabaseConnectionError` with the driver code only; the connection string never reaches a log.

**Search.** One immutable SQL function owns the fold:

```sql
select translate(casefold(public.unaccent('public.unaccent'::regdictionary, value)), 'ς', 'σ')
```

The bound query is folded with the same generated dictionary. Never build a `LIKE` pattern from visitor text.

**Tests.** `createPgTestDatabase()` copies one migrated template per test file and refuses a non-`_test` name or non-local host. Use two real connections for every "two at once" case. Count trips by wrapping the execution method, not by counting statements: a D1 `batch` is one trip, while a Postgres transaction is `BEGIN` + each statement + `COMMIT`. `games.equivalence.test.ts` runs one fixture through both implementations and compares whole pages.

## Copying the data

1. Check for duplicates, NUL characters, broken JSON and old cleanup rows. Report them before copying.
2. Turn off our triggers while loading, or favourites double and old notifications are sent again.
3. Load parents before replies. Do not copy `rate_limit` or unfinished catalog data.
4. Compare every table, using the changed shape where a table changed.

## Looked at and rejected

- **UUID IDs:** user IDs must stay text, so joins would need conversions.
- **One table for all jobs:** their retry rules differ.
- **Stored like counts:** one busy row would slow writes, and no slow count was found.
- **Feed ranking in SQL:** more risk, little gain.
- **Hashtag column and new badge key:** useful, but easy to add later.

## Still to check

- PlanetScale accepts `C.UTF-8` and `unaccent`.
- The `pg` driver can send several queries in one trip through Hyperdrive.
- Speed on real data.
