import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { createPgTestDatabase, type PgTestDatabase } from "./testing/index.js";

/**
 * The audit trail for the Postgres schema. Every table and column of the final
 * D1 schema is listed here as kept, renamed/dropped with a reason, or the table
 * itself is gone with a reason. The test compares this against the real
 * database, so a table or column cannot disappear (or appear) by accident.

 */
interface TableAudit {
  /** The Postgres table that holds it, or null when the table is gone. */
  table: string | null;
  /** Why the table is gone (and what replaced it). */
  reason?: string;
  /** D1 columns deliberately not carried over, each with a reason. */
  dropped?: Record<string, string>;
  /** Columns that exist only in Postgres, each with a reason. */
  added?: Record<string, string>;
}

const D1_TABLES = {
  account: {
    columns:
      "id, account_id, provider_id, user_id, access_token, refresh_token, id_token, access_token_expires_at, refresh_token_expires_at, scope, password, created_at, updated_at",
    // The design adds unique (provider_id, account_id); no column changes.
    audit: { table: "account" },
  },
  passkey: {
    columns:
      "id, name, public_key, user_id, credential_id, counter, device_type, backed_up, transports, created_at, aaguid",
    audit: { table: "passkey" },
  },
  rate_limit: {
    columns: "id, key, count, last_request",
    audit: {
      table: null,
      reason:
        "dropped by the design: Durable Objects own rate limiting, and Better Auth must be given custom storage",
    },
  },
  session: {
    columns:
      "id, expires_at, token, created_at, updated_at, ip_address, user_agent, user_id, impersonated_by",
    audit: {
      table: "session",
      added: {
        client_platform:
          "which native app (ios, android or desktop) a login belongs to; null for a browser session",
        device_name: "the device name the app sent when it signed in; null for a browser session",
      },
    },
  },
  two_factor: {
    columns: "id, secret, backup_codes, user_id, verified, failed_verification_count, locked_until",
    audit: { table: "two_factor" },
  },
  user: {
    columns:
      "id, name, email, email_verified, image, created_at, updated_at, username, display_username, role, banned, ban_reason, ban_expires, two_factor_enabled, last_login_method, date_of_birth, bio, banner_image, image_original, banner_image_original, theme_preference, locale_preference, legal_accepted_at, legal_version, is_private",
    audit: {
      table: "user",
      added: {
        deletion_requested_at:
          "when the owner asked for deletion; set means the account is deactivated until the purge",
        deletion_scheduled_for: "the promised purge date, stored so a later change never moves it",
        deletion_reminded_at: "when the reminder email was queued, so it goes out once",
      },
    },
  },
  verification: {
    columns: "id, identifier, value, expires_at, created_at, updated_at",
    audit: { table: "verification" },
  },
  appeal: {
    columns:
      "id, action_id, appellant_id, token_nonce, reason, status, reviewed_by, review_note, created_at, reviewed_at",
    // Only the partial unique index changes (one appeal per action, always).
    audit: { table: "appeal" },
  },
  conversation: {
    columns: "id, user_a_id, user_b_id, kind, name, created_at, last_message_at",
    audit: { table: "conversation" },
  },
  conversation_participant: {
    columns:
      "conversation_id, user_id, status, last_read_at, created_at, membership, invited_by, invited_at, departed_at",
    audit: { table: "conversation_participant" },
  },
  feed_rank_snapshot: {
    columns:
      "id, viewer_id, scope, q, game_slug, game_hashtag_key, items, has_interests, created_at, expires_at",
    audit: { table: "feed_rank_snapshot" },
  },
  follow: {
    columns: "follower_id, following_id, created_at",
    audit: { table: "follow" },
  },
  follow_request: {
    columns: "requester_id, target_id, created_at",
    audit: { table: "follow_request" },
  },
  game: {
    columns:
      "igdb_id, slug, hashtag_key, name, summary, cover_media_path, cover_image_id, first_release_year, genres, platforms, popularity_rank, favorite_count, hype_count, first_release_date, last_synced_at, created_at",
    audit: {
      table: "game",
      dropped: {
        last_synced_at:
          "the design moves the sync stamp to the one game_catalog_lease row; the sync owns it, not each game",
      },
    },
  },
  game_catalog_row: {
    columns: "version_id, igdb_id, payload",
    audit: {
      table: null,
      reason:
        "staging rows are written and published in one transaction now; the design replaces all three game_catalog_* tables with game_catalog_lease",
    },
  },
  game_catalog_state: {
    columns: "id, active_version, running_version, lease_until",
    audit: {
      table: null,
      reason:
        "replaced by the single game_catalog_lease row (active/running versions are a transaction now)",
    },
  },
  game_catalog_version: {
    columns: "id, synced_at, published_at",
    audit: {
      table: null,
      reason:
        "replaced by game_catalog_lease; synced_at becomes its last_synced_at, published_at has no reader once publishing is transactional",
    },
  },
  game_favorite: {
    columns: "game_id, user_id, created_at",
    audit: { table: "game_favorite" },
  },
  game_summary_translation: {
    columns: "game_id, locale, source_summary, summary",
    audit: { table: "game_summary_translation" },
  },
  job_intent: {
    columns: "id, kind, entity_id, attempts, next_attempt_at, dispatched_at, created_at",
    audit: { table: "job_intent" },
  },
  link_card: {
    columns:
      "id, url, domain, title, description, image_media_path, fetched_at, purged_at, purged_by, purged_reason",
    audit: { table: "link_card" },
  },
  media_intent: {
    columns: "id, scope, kind, paths, ready_at",
    // Receives post_media_upload rows: scope `post:<id>`, kind upload, keys in
    // paths, expires_at in ready_at. The partial unique index keeps one row per
    // pending post upload.
    audit: { table: "media_intent" },
  },
  message: {
    columns: "id, conversation_id, sender_id, body, created_at, deleted_at",
    audit: { table: "message" },
  },
  message_attachment: {
    columns:
      "id, message_id, position, kind, media_path, content_type, video_id, byte_size, width, height, duration_ms, created_at",
    // New unique (message_id, position) only; no column changes.
    audit: { table: "message_attachment" },
  },
  moderation_action: {
    columns:
      "id, action, actor_id, target_type, target_post_id, target_user_id, reason, note, details, created_at",
    audit: {
      table: "moderation_action",
      dropped: {
        target_post_id:
          "the design collapses the two target columns into target_id; target_type names the table",
        target_user_id:
          "the design collapses the two target columns into target_id; target_type names the table",
      },
      added: {
        target_id:
          "the one target column the design asks for; replaces target_post_id/target_user_id",
      },
    },
  },
  moderation_email: {
    columns:
      "sequence, id, source_id, user_id, locale, content, attempts, next_attempt_at, lease_id, lease_until, failed_at, created_at, expires_at",
    audit: { table: "moderation_email" },
  },
  notification: {
    columns: "id, recipient_id, actor_id, type, post_id, action_id, video_id, created_at",
    // Index-only changes for account deletion (actor_id, post_id, action_id).
    audit: { table: "notification" },
  },
  notification_last_seen: {
    columns: "recipient_id, seen_at",
    audit: { table: "notification_last_seen" },
  },
  post: {
    columns:
      "id, author_id, content, parent_id, quoted_post_id, removed_at, removed_by, removed_reason, deleted_at, edited_at, is_private, created_at",
    // parent_id's foreign key becomes ON DELETE CASCADE; no column changes.
    audit: { table: "post" },
  },
  post_attachment: {
    columns:
      "id, post_id, position, media_path, content_type, video_id, byte_size, width, height, created_at",
    // New unique media_path only; no column changes.
    audit: { table: "post_attachment" },
  },
  post_bookmark: {
    columns: "post_id, user_id, created_at",
    audit: { table: "post_bookmark" },
  },
  post_edit: {
    columns: "id, post_id, content, created_at",
    audit: { table: "post_edit" },
  },
  post_like: {
    columns: "post_id, user_id, created_at",
    audit: { table: "post_like" },
  },
  post_media_upload: {
    columns: "post_id, keys, expires_at",
    audit: {
      table: null,
      reason:
        "merged into media_intent: post_id -> scope 'post:<id>', keys -> paths, expires_at -> ready_at",
    },
  },
  post_repost: {
    columns: "post_id, user_id, created_at",
    audit: { table: "post_repost" },
  },
  push_delivery: {
    columns: "subscription_id, notification_id, attempts, next_attempt_at, lease",
    audit: { table: "push_delivery" },
  },
  push_subscription: {
    columns: "id, user_id, session_id, endpoint, application_server_key",
    audit: { table: "push_subscription" },
  },
  report: {
    columns:
      "reporter_id, target_type, target_id, reason, snapshot_content, created_at, resolved_at, resolved_by, resolved_outcome, resolution_note",
    audit: {
      table: "report",
      dropped: {
        snapshot_content: "the design splits the snapshot: post text vs the message evidence JSON",
      },
      added: {
        snapshot_text: "post reports' captured text",
        snapshot_json: "message reports' evidence window, now real jsonb",
      },
    },
  },
  user_badge: {
    columns: "user_id, badge, earned_at",
    audit: { table: "user_badge" },
  },
  user_block: {
    columns: "blocker_id, blocked_id, created_at",
    // New blocked_id index for account deletion; no column changes.
    audit: { table: "user_block" },
  },
  video: {
    columns:
      "id, author_id, post_id, state, byte_size, stream_creator_id, stream_uid, upload_url, playback, expires_at, created_at",
    audit: {
      table: "video",
      dropped: { playback: "the design turns the playback JSON object into columns" },
      added: {
        playback_width: "replaces playback.width",
        playback_height: "replaces playback.height",
        playback_duration_seconds: "replaces playback.duration",
        playback_caption_language: "replaces playback.captionLanguage",
      },
    },
  },
  video_cleanup: {
    columns: "id, video_id, prefix, attempts, next_attempt_at, created_at, stream_uid",
    audit: {
      table: "video_cleanup",
      dropped: {
        id: "the design makes video_id the key, so the surrogate id is gone",
        prefix:
          "the prefix was always 'stream-upload/<video_id>'; the trigger derives it from video_id now",
      },
    },
  },
  video_submission: {
    columns:
      "video_id, author_id, post_id, content, parent_id, quoted_post_id, is_private, caption, caption_language, created_at",
    audit: { table: "video_submission" },
  },
} satisfies Record<string, { columns: string; audit: TableAudit }>;

/** Tables with no D1 ancestor. */
const NEW_TABLES = {
  game_catalog_lease: {
    columns: "id, running_id, lease_until, last_synced_at, published_running_ids",
    reason:
      "the design's one lease row: replaces game_catalog_version/_state/_row and game.last_synced_at; running_id is the per-run fence; published_running_ids makes a published run idempotent after release",
  },
  environment_identity: {
    columns: "id, environment",
    reason:
      "plan 003 item 8: one row names the environment so a Worker cannot start against another environment's database; the deploy/grant tool writes it and the app only reads it",
  },
  native_authorization_code: {
    columns:
      "code_hash, user_id, code_challenge, redirect_uri, platform, device_name, created_at, expires_at",
    reason:
      "native app sign-in: a one-minute, single-use authorization code stored as a hash and bound to the PKCE challenge and redirect (docs/native-auth.md)",
  },
  user_gaming_account: {
    columns:
      "link_id, user_id, provider, display_name, visibility, show_ranks, show_library, show_matches, public_stats_profile, revision, consented_at, consent_version, achievements_consented_at, achievements_consent_version, game_pages_consented_at, game_pages_consent_version, dota2_consented_at, dota2_consent_version, created_at",
    reason: "a linked gaming account: the owner's consent and who may see what",
  },
  post_match_card: {
    columns: "post_id, link_id, version, game, match_id, match_started_at, card, created_at",
    reason: "the match a post shows, copied once; deleted with its link and after 13 months",
  },
  post_steam_game_card: {
    columns:
      "post_id, link_id, app_id, name, igdb_id, playtime_minutes, achievements_unlocked, achievements_total, captured_at, consent_version, created_at",
    reason: "the Steam game a post shows, copied once with its consent; deleted with its link",
  },
  gaming_link_attempt: {
    columns:
      "link_id, user_id, session_id, provider, state_hash, provider_code_verifier, status, expires_at, commit_before",
    reason: "a gaming provider sign-in that has not finished, bound to the login that began it",
  },
  gaming_sync_intent: {
    columns:
      "link_id, desired_state, revision, payload, attempts, next_attempt_at, lease_until, created_at",
    reason:
      "the state MyTuums-Gaming must reach for a link; no foreign key, so an unlink outlives its account",
  },
  // `__drizzle_migrations` lives in the `drizzle` schema, not public.
} satisfies Record<string, { columns: string; reason: string }>;

const list = (columns: string) => columns.split(",").map((column) => column.trim());

// SAFETY: `satisfies` above checked every entry against these shapes. Inference
// keeps each entry's literal type, so the loops read them through the checked
// shape instead of a union of literals.
const d1Entries = Object.entries(D1_TABLES) as [string, { columns: string; audit: TableAudit }][];
// SAFETY: the `satisfies` above checked every new-table entry against this
// shape; the assertion only restores what inference widened away.
const newTables = Object.entries(NEW_TABLES) as [string, { columns: string; reason: string }][];

let db: PgTestDatabase;
before(async () => {
  db = await createPgTestDatabase();
});
after(async () => {
  await db.drop();
});

const actualColumns = async (): Promise<Map<string, Set<string>>> => {
  const { rows } = await db.pool.query<{ table_name: string; column_name: string }>(
    "select table_name, column_name from information_schema.columns where table_schema = 'public'",
  );
  const columns = new Map<string, Set<string>>();
  for (const row of rows) {
    const set = columns.get(row.table_name) ?? new Set<string>();
    set.add(row.column_name);
    columns.set(row.table_name, set);
  }
  return columns;
};

void test("every D1 table and column is kept, changed or dropped on purpose", async () => {
  const actual = await actualColumns();
  assert.equal(Object.keys(D1_TABLES).length, 43);
  assert.equal(actual.size, 46);

  for (const [d1Table, { columns, audit }] of d1Entries) {
    const d1Columns = list(columns);

    if (audit.table === null) {
      assert.ok(audit.reason, `${d1Table} is gone without a reason`);
      assert.equal(actual.has(d1Table), false, `${d1Table} still exists in Postgres`);
      continue;
    }

    const pgColumns = actual.get(audit.table);
    assert.ok(pgColumns, `${d1Table} has no Postgres table ${audit.table}`);

    const dropped = audit.dropped ?? {};
    const added = audit.added ?? {};
    for (const column of Object.keys(dropped)) {
      assert.ok(d1Columns.includes(column), `${d1Table}.${column} dropped but was not a D1 column`);
      assert.ok(dropped[column].length > 0, `${d1Table}.${column} dropped without a reason`);
    }
    for (const column of Object.keys(added)) {
      assert.ok(!d1Columns.includes(column), `${d1Table}.${column} added but it was a D1 column`);
      assert.ok(added[column].length > 0, `${d1Table}.${column} added without a reason`);
    }

    const expected = new Set(d1Columns.filter((column) => !(column in dropped)));
    for (const column of Object.keys(added)) expected.add(column);

    assert.deepEqual(
      [...pgColumns].sort(),
      [...expected].sort(),
      `${d1Table} columns drifted from the audit`,
    );
  }
});

void test("tables added by the design exist with exactly the audited columns", async () => {
  const actual = await actualColumns();
  for (const [table, { columns, reason }] of newTables) {
    assert.ok(reason.length > 0, `${table} added without a reason`);
    assert.deepEqual([...(actual.get(table) ?? [])].sort(), list(columns).sort());
  }
  const audited = new Set<string>(Object.keys(NEW_TABLES));
  for (const [, { audit }] of d1Entries) {
    if (audit.table) audited.add(audit.table);
  }
  for (const table of actual.keys()) {
    assert.ok(audited.has(table), `Postgres table ${table} is not accounted for by the audit`);
  }
});

void test("the changed foreign-key actions and unique keys are real", async () => {
  const postParent = await db.pool.query<{ confdeltype: string }>(
    `select confdeltype from pg_constraint
     where conrelid = 'post'::regclass and conname = 'post_parent_id_post_id_fk'`,
  );
  assert.equal(postParent.rows[0].confdeltype, "c");

  const uniqueIndexes = await db.pool.query<{ indexname: string; indexdef: string }>(
    `select indexname, indexdef from pg_indexes
     where schemaname = 'public' and indexdef like 'CREATE UNIQUE INDEX%'`,
  );
  const byName = new Map(uniqueIndexes.rows.map((row) => [row.indexname, row.indexdef]));
  for (const name of [
    "account_provider_account_unique",
    "post_attachment_media_path_idx",
    "message_attachment_position_idx",
    "appeal_action_idx",
    "media_intent_post_upload_key",
  ]) {
    assert.ok(byName.has(name), `missing unique index ${name}`);
  }
  assert.doesNotMatch(byName.get("appeal_action_idx") ?? "", /WHERE/);
  assert.match(byName.get("media_intent_post_upload_key") ?? "", /where/i);
});

void test("a gaming sign-in and a linked account allow the same providers, and a match card its games", async () => {
  const { rows } = await db.pool.query<{ conname: string; definition: string }>(
    `select conname, pg_get_constraintdef(oid) as definition from pg_constraint
     where conname in ('gaming_link_attempt_provider', 'post_match_card_game', 'user_gaming_account_provider')
     order by conname`,
  );
  const providers = ["steam", "riot", "chesscom", "faceit"];
  assert.deepEqual(
    rows.map(({ conname, definition }) => [
      conname,
      [...definition.matchAll(/'(\w+)'/g)].map(([, value]) => value),
    ]),
    [
      ["gaming_link_attempt_provider", providers],
      ["post_match_card_game", ["lol", "tft", "cs2", "dota2"]],
      ["user_gaming_account_provider", providers],
    ],
  );
});
