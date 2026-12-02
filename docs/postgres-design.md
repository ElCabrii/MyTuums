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
