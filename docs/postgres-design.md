# Postgres table design

The table design for plan 002 (archived; `git show ad05285:plans/002-postgres-code.md`), now built and live
since 2026-12-06 (plan 003). This page stays as the design record — the measured
connection numbers in [Connections](#connections) are why Hyperdrive is not used.
The current how-to lives in `packages/db/CONTEXT.md`.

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

## Connections

Workers connect directly to PlanetScale's PgBouncer (port 6432, TLS) with one
`pg.Client` per request or Workflow step. Hyperdrive was removed: it answered a
connect in about 5 ms but 18-20 ms per query, while the direct pool takes
40-55 ms for connect plus the first query and about 3 ms after that, for about
15 ms more CPU per request (TLS). Requests run 3-17 queries, so the ranked
feed's database time fell from about 330 ms to about 100 ms.

Keep the pooler in transaction mode: never rely on session state. No `SET`
outside a transaction, no session advisory locks (`pg_advisory_xact_lock`
only) and no `LISTEN`. PlanetScale's PgBouncer `query_timeout` and
`idle_transaction_timeout` (30 s, branch parameters) are the server-side
backstop; the client keeps its own query timer (10 s app, 30 s jobs).

A transaction's `BEGIN` waits in the client and leaves in one write with its first
statement, so opening a transaction costs no trip of its own.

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

The last three are gone, so whatever deletes such a row queues its files itself.
Only the 90-day link-card sweep does (`deleteStaleLinkCards`): one statement
deletes the cards and writes the cleanup intents for their images.

## Writes at the same time

1. Lock the deciding row in its own statement. Then check, then write.
2. Check once. Reuse that answer in the rest of the transaction.
3. Lock in this order: users by ID, post, conversation, video, appeal, reports.
4. Use `FOR NO KEY UPDATE` for these locks. Retry the whole transaction on `40P01` and `40001`.
5. Use `clock_timestamp()` after a lock. `now()` is the time the transaction began.
6. If something must happen once, let one `INSERT` or `UPDATE ... RETURNING` decide it.
7. Never send email, or call storage, video or AI, inside a transaction.
8. Use only `pg_advisory_xact_lock` and `SET LOCAL`. PlanetScale's PgBouncer transaction pool has no session state to hold a session lock.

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
| Finish a gaming sign-in                | User, then the attempt                     | A link past the limit; one after a ban  |

**Ban vs a write in flight.** D1 runs writes one at a time, so its only orders
are "ban first" and "write first"; Postgres lets them overlap. Every write that
can land after a ban (post, reply, quote, like, repost, follow and request,
message, report, favorite, profile image, video begin) must therefore reach one
of D1's answers: refused, or committed and then governed by the ban (hidden by
the visibility filter, or with the ban still in force). The writes that touch an
account row lock it `FOR NO KEY UPDATE` — the acting user for every write, plus
a reply or quote's target author — and the ban (`lockUserState`) takes the same
lock on the target, so the two serialize: if the ban commits first the write
sees it, and if the write holds the lock the ban waits and applies afterwards.
The favorite write and the profile-image write take no account lock, but they
either write one own row or update only the image columns, so a ban that
commits beside them is never undone; the banned owner's rail still reads
`NOT_FOUND`, matching D1. A `messages.send` whose sender is banned is
`FORBIDDEN` and writes nothing. `ban-writes.int.test.ts` holds the ban open on a
second connection, starts each write, commits the ban and checks the result and
the ban row. **Tested.**

## Search

Use `casefold(unaccent(...))`. `pg_trgm` indexes post text (migration 0023) and people's names and handles (migration 0026).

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

A lease is stamped from that clock too, never from the caller's `syncedAt`, or a run that starts late is born expired:

```sql
set running_id = $1, lease_until = clock_timestamp() + interval '30 minutes'
```

**JSON.** `jsonb` for real documents (`feed_rank_snapshot.items`); `text[]` for a list read as a whole (`game.genres`). Do not parse a JSON string: the driver already returns an object.

**Counts.** `count(*)` is bigint and arrives as text. One parser in `packages/db/src/index.ts` turns every int8 into a number, so no caller writes `Number(...)`.

**Conditional writes.** Let one statement decide. Favourites insert with `onConflictDoNothing()`; the catalog skips an unchanged row with a `setWhere`:

```ts
.onConflictDoUpdate({
  target: game.igdbId,
  set: { name: sql`excluded.name`, /* ... */ },
  setWhere: sql`(game.slug, game.name, /* ... */)
    is distinct from (excluded.slug, excluded.name, /* ... */)`,
})
```

The lease fence is a random `running_id`, not a timestamp: two Workflow retries can share a `syncedAt`. `beginGameCatalog` returns the UUID it wrote, and `publishGameCatalog` starts with

```sql
select (running_id = $1 and lease_until > clock_timestamp()) as owned
from game_catalog_lease where id = 1 for no key update
```

`releaseGameCatalog` clears the row only for the same id, and a takeover writes a different id, so the old run cannot publish or release. The lease also keeps a bounded `published_running_ids` history: a Workflow retry of a run that already committed returns `{written: 0, unchanged: n}` without writing, even after release or after a newer run published. It never overwrites the newer run.

**Locks.** Lock the deciding row first, in its own statement, with `FOR NO KEY UPDATE`; then check, then write. Keep the transaction short and put network calls before it. The catalog publisher locks the lease, then re-checks D1's four rules before writing: an exact row count, no known game dropped, no existing hashtag key changed, and every new or changed cover claimed by a live upload intent. The claim is a `DELETE ... RETURNING`, so cleanup cannot take a file the transaction is publishing:

```sql
delete from media_intent
where scope = $1 and kind = 'upload' and ready_at > clock_timestamp()
  and exists (select 1 from unnest(paths) as path
    join staged on staged.cover_media_path = path ...)
returning paths
```

Favourite/unfavourite is two trips, not a transaction: the trigger updates `game.favorite_count` after the mutation statement, so a CTE could only return the old count. Run the mutation, then read the count.

Cleanup claims due intents in one `UPDATE ... RETURNING`, not a delete: it sets `kind = 'cleanup'` and `ready_at = clock_timestamp() + interval '5 minutes'`, taking up to 50 with `FOR UPDATE SKIP LOCKED`. Files are removed outside any transaction; the row is deleted only after every file went and only while it still has the claimed `ready_at`. A storage failure leaves the row for the retry after five minutes, and a bad row moves behind the others. Publishing only claims `kind = 'upload'`, so a cleanup-owned row can never be published.

**Paging.** Row-value comparison over the same tuple the index orders, `limit(n + 1)` for the look-ahead, anchor on the last returned row. Indexes are ascending; Postgres reads them backwards for DESC walks. `game.name` sorts under the database's C.UTF-8 collation; the equivalence fixture covers accented Latin, Greek, Japanese and emoji names and matched SQLite exactly.

**Errors.** A NUL cannot be bound anywhere in Postgres (SQLSTATE `22021`). Clean provider text at the write boundary (`stripNul`), and turn a NUL in a visitor's slug or query into the same answer as a miss — `NOT_FOUND` or an empty page, never a 500. A failed connect throws `DatabaseConnectionError` with the driver code only; the connection string never reaches a log.

Every caller-chosen id, slug, cursor and username is answered like D1, never
with a raw driver error: a random UUID, a deleted post/user, a removed message,
another account's private object, a malformed id and an id of the wrong kind
all reach the same domain code D1 reaches (`NOT_FOUND`, `BAD_REQUEST`, or an
idempotent success), and none is a 500 or a leaked SQLSTATE. `id-sweep.int.test.ts`
checks the list for raw database errors. **Tested.**

**Search.** One SQL function owns the fold. It is an `IMMUTABLE` `plpgsql` function with qualified names (migrations 0013 and 0023), not an inlinable SQL one, so the planner keeps its cost and folds after the cheap joins:

```sql
select pg_catalog.translate(pg_catalog.casefold(public.unaccent('public.unaccent'::pg_catalog.regdictionary, value)), 'ς', 'σ')
```

Fold the bound query through the same function too — never in JavaScript against a different dictionary. `position((select public.mytuums_search_fold($1)) in public.mytuums_search_fold(column)) > 0` is the search predicate for games. `user.username` is the one column compared without its fold: handles are ASCII and a trigger lowercases them, so folding every row changed nothing and cost a third of a user search.

Post text, names and handles have a second form of the same predicate, `containsIndexed`, because their `pg_trgm` GIN indexes answer `LIKE` and not `position()`. It is the only place that builds a `LIKE` pattern from visitor text, and it escapes `\`, `%` and `_` after the fold, which turns `％` into `%`. A query without three letters or digits in a row (combining marks aside) keeps `position()`: the index would hand over every row. For posts (`containsPostText`, `post_search_idx`, migration 0023) the planner needs `post_search_stats` to tell a common word, which it finds by walking the posts newest first, from a rare one, which it looks up. First page with 100,000 posts, 54,746 of them live and top-level, before and after, in milliseconds:

| Search                       | Posts        | Chronological feed | Ranked feed, slowest statement |
| ---------------------------- | ------------ | ------------------ | ------------------------------ |
| No match                     | 132 → 0.2    | 200 → 0.1          | 149 → 15                       |
| Rare word (9 results)        | 145 → 0.7    | 195 → 3            | 151 → 16                       |
| Common word (15,521 matches) | 3 → 3        | 2.5 → 2.4          | 11 → 12                        |
| Phrase of two common words   | 7–13 → 19–28 | 29–48 → 37–44      | 15–20 → 15–20                  |
| Two letters, no match        | 138 → 147    | 207 → 200          | 143 → 143                      |

A phrase of two common words is the one search that gets slower, up to about 5 times: the index finds every post with both words, and each is folded again to look for the phrase. The table shows six phrases; on another set of posts, "game tonight" went from 8.7 to 40.6 ms in search and from 19.8 to 78.5 ms in the chronological feed.

A search of people asks three questions at once: a handle that starts with the query, a handle that contains it, a name that contains it. Each arm has an index (`user_username_unique`, `user_username_search_idx`, `user_name_search_idx`; migration 0026) and Postgres joins the answers; one arm without an index makes it read every account. No index gives the newest accounts first, so a common name is looked up too, and is still faster than reading everyone. With 20,000 accounts, in milliseconds:

| Search                              | Results page | Header suggestions |
| ----------------------------------- | ------------ | ------------------ |
| No match                            | 13 → 0.04    | 19 → 6             |
| Rare name (1–5 accounts)            | 11–12 → 0.2  | 19 → 6.5           |
| Common name ("marie", "martin")     | 15 → 3–4     | 19 → 10            |
| Three letters in 4,846 accounts     | 15 → 6.5     | 22 → 14            |
| Phrase of two common names          | 12 → 1.8     | 20 → 8             |
| One or two letters, still unindexed | 13–19 → same | 18–25 → same       |

What is left of the suggestions is the search of 5,000 games, which has no such index.

**Hashtags.** `public.mytuums_hashtags(content)` (migration 0018) lists a post's distinct `#[a-z0-9]+` tags in lowercase, and the partial GIN index `post_hashtags_idx` finds the posts that hold one; a post without a tag is not in it. The list is wider than the filter: it may hold a tag that `containsHashtag` refuses (`x#doom`, `#doom-way`) and never misses one it accepts, so the index only narrows and the filter still decides. An index needs an `IMMUTABLE` function, and `collate "C"` makes this one so: only ASCII letters change case, whatever the locale or Unicode version. A migration that changes what the function returns must also `reindex` the index, which otherwise keeps the old answers. With 120,000 posts, 28,333 of them tagged, the index takes 208 kB and adds 14 µs to the insert of a post without a tag and 31 µs to one with tags.

**Short ID lists first.** Given `post.id = any($ids)`, Postgres looks the rows up. Given the same IDs as an `exists` or a subquery, it walks the posts newest first and tests each one, so a page that cannot fill reads the whole history. A feed therefore reads the IDs first, inside a statement it sends anyway where there is one, and asks for one more than a cap (`FewIds` in `feed-rank.ts`): 500 posts that may carry a game's tag; 85 followed accounts for a ranked feed, 50 for a chronological one. Past the cap the list is dropped and the feed keeps its walk, which fills a page early when matches are common. A list never decides what may be seen: visibility is still checked on every row. First page of 20 with 120,000 posts, before and after, in milliseconds:

| Feed                            | Ranked   | Chronological |
| ------------------------------- | -------- | ------------- |
| Following, nobody followed      | 159 → 10 | 110 → 2       |
| Following, 1 account            | 51 → 14  | 19 → 7        |
| Following, 20 accounts          | 21 → 13  | 8 → 12        |
| Following, 85 accounts          | 22 → 17  | past the cap  |
| A game with 40 tagged posts     | 500 → 19 | 167 → 6       |
| A game with 8,333, past the cap | 52 → 53  | 7 → 8         |

**JIT.** Keep the compiler off (`pgconf.jit=off`, [operations](operations.md#cloudflare-deployment)). It starts at an estimated cost of 100,000, and our estimates pass that on queries that run for milliseconds: with 50,000 accounts, compiling took 211 of the 241 ms of a user search and 258 of the 288 ms of the `@` suggestions, and 13 of the 14 ms of a short page of replies. The feeds took the same time with it on or off. **Tested.**

**Tests.** `createPgTestDatabase()` copies one migrated template per test file and refuses a non-`_test` name or non-local host. Names carry a mark made from the checkout's path, because worktrees share one local server; `pnpm db:test:setup` drops only its own checkout's. Use two real connections for every "two at once" case. Count trips by wrapping the execution method, not by counting statements: a D1 `batch` is one trip, while a Postgres transaction is `BEGIN` + each statement + `COMMIT`. The API suites use a plain pool, so they count `BEGIN` as a trip that the Workers' request database saves. That pool goes through a local PgBouncer in transaction mode, so code that relies on session state fails there first.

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
- **A hashtag column or table:** `post_hashtags_idx` answers the same question with nothing to keep in step.
- **New badge key:** useful, but easy to add later.

## Checked since

- PlanetScale accepts `C.UTF-8` and `unaccent` (migrations `0000`–`0002` apply on both branches).
- The `pg` driver can send several queries in one trip to PgBouncer; in Workers that trip needed the cork that `packages/db/src/socket-cork.ts` adds (measured 2026-12-06).
- Speed on real data: the ranked feed's database time fell from about 330 ms to about 100 ms per request.
