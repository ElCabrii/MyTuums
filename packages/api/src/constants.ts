// Deliberately dependency-free and exposed under its own package subpath
// (`@my-tuums/api/constants`). The web app needs these values at runtime for
// the composer's character counter, and importing them from the package root
// would drag ./router.js -> @my-tuums/db into the browser bundle — where the
// `DATABASE_URL` check in that module throws on import.
//
// Account rules — the bio limit, the handle bounds, the date-of-birth and
// preference rules — are deliberately NOT here. They belong to
// `@my-tuums/auth/rules`, which is browser-safe on the same terms and is the
// package that actually enforces them.

/**
 * Stable, machine-readable error reasons (the native client program).
 *
 * An error a client must branch on carries one of these as `data.code`. The
 * error's own oRPC `code` (FORBIDDEN, BAD_REQUEST, ...) stays its class; this
 * names the reason, so no client compares human-readable messages. The list
 * only grows: never rename or remove a value.
 */
export const API_ERROR_CODES = [
  "LEGAL_CONSENT_REQUIRED",
  "ONBOARDING_REQUIRED",
  "RANK_SNAPSHOT_INVALID",
  "RATE_LIMITED",
  "CLIENT_UPGRADE_REQUIRED",
  "INVALID_CLIENT_HEADER",
  "INVALID_AUTHORIZATION_REQUEST",
  "INVALID_GRANT",
  "ACCOUNT_BANNED",
  "LEGAL_VERSION_OUTDATED",
  "USERNAME_TAKEN",
  "USERNAME_INVALID_LENGTH",
  "USERNAME_INVALID_CHARACTERS",
  "DATE_OF_BIRTH_INVALID",
  "UNDER_MINIMUM_AGE",
  "VALIDATION_FAILED",
  "INVALID_DELETION_TOKEN",
  "REAUTHENTICATION_REQUIRED",
  "PUSH_CHANNEL_UNAVAILABLE",
  "IMAGE_LOCATION_METADATA",
] as const;

export type ApiErrorCode = (typeof API_ERROR_CODES)[number];

/** The app-client platforms that identify themselves on `/api/v1`. */
export const APP_PLATFORMS = ["android", "ios", "desktop"] as const;
export type AppPlatform = (typeof APP_PLATFORMS)[number];

/** Maximum length of a post, in characters, after trimming. */
export const POST_MAX_LENGTH = 500;

/**
 * Initial post-media scope. The same limits apply to top-level posts and
 * replies because both are rows in `post` and share one composer contract.
 * Attachments are stored as the validated bytes the web app re-encoded for
 * us — bounded by these caps, and carrying no container metadata because a
 * canvas encode emits pixels only (issue #207); no client-supplied URL or
 * data URI is ever persisted.
 */
export const POST_ATTACHMENT_MAX_COUNT = 4;
export const POST_ATTACHMENT_MAX_BYTES = 5 * 1024 * 1024;
export const POST_ATTACHMENT_MAX_TOTAL_BYTES = 12 * 1024 * 1024;
export const POST_ATTACHMENT_MAX_WIDTH = 4096;
export const POST_ATTACHMENT_MAX_HEIGHT = 4096;
export const POST_ATTACHMENT_MAX_MEGAPIXELS = 50;

/** Default and maximum page sizes for `post.list`. */
export const POST_PAGE_SIZE = 20;
export const POST_PAGE_SIZE_MAX = 50;

/** Default and maximum page sizes for `user.followers` / `user.following`. */
export const FOLLOW_PAGE_SIZE = 20;
export const FOLLOW_PAGE_SIZE_MAX = 50;

/** Maximum length of a search query, in characters, after trimming. */
export const SEARCH_QUERY_MAX_LENGTH = 100;

/** Default and maximum page sizes for `search.users` / `search.posts`. */
export const SEARCH_PAGE_SIZE = 20;
export const SEARCH_PAGE_SIZE_MAX = 50;

/** Default and maximum page sizes for `moderation.queue` / `moderation.auditLog`. */
export const MODERATION_PAGE_SIZE = 20;
export const MODERATION_PAGE_SIZE_MAX = 50;

/**
 * Default and maximum page sizes for `game.list` and `search.games`
 * (issue Q23: 20 games per page on the public index).
 */
export const GAMES_PAGE_SIZE = 20;
export const GAMES_PAGE_SIZE_MAX = 50;

/** Ceiling on a `/games/{slug}` lookup's slug input, in characters. */
export const GAME_SLUG_MAX_LENGTH = 120;

/**
 * Maximum favorites per response. The profile previews six; its popover
 * requests subsequent pages to reach the complete list.
 */
export const GAME_FAVORITES_PAGE_SIZE = 12;

/** Default and maximum page sizes for `notification.list`. */
export const NOTIFICATION_PAGE_SIZE = 20;
export const NOTIFICATION_PAGE_SIZE_MAX = 50;

/**
 * Maximum length of a private message body, in characters, after trimming
 * (issue #408). Mirrors the `message_body_length` check in
 * packages/db/src/schema/app.ts — a JS length can only be longer than
 * SQLite's count for the same string, so zod's bound is the binding one.
 */
export const MESSAGE_BODY_MAX_LENGTH = 2000;

/**
 * Message attachments share the post images' caps exactly (issue #408): a DM
 * carries up to four images under the same per-file and batch budgets, or one
 * voice note, or one Stream video. One message holds at most one media GROUP
 * — images, or a voice note, or a video — so the largest legitimate RPC body
 * stays inside `RPC_MAX_BODY_BYTES`'s derivation below.
 */
export const MESSAGE_IMAGE_MAX_COUNT = POST_ATTACHMENT_MAX_COUNT;
export const MESSAGE_IMAGE_MAX_BYTES = POST_ATTACHMENT_MAX_BYTES;
export const MESSAGE_IMAGE_MAX_TOTAL_BYTES = POST_ATTACHMENT_MAX_TOTAL_BYTES;

/**
 * What a voice note may weigh and run for. MediaRecorder produces low-bitrate
 * Opus/AAC, so a 10 MiB cap bounds an honest recording far above any real
 * note while bounding a hostile one; the duration cap is what the composer
 * enforces while recording, and the byte cap is the server's real boundary
 * (audio duration is not cheaply verifiable server-side, so it is stored as
 * the client's declared measurement — like a video's accepted byte size).
 */
export const MESSAGE_VOICE_MAX_BYTES = 10_000_000;
export const MESSAGE_VOICE_MAX_DURATION_MS = 5 * 60 * 1000;

/**
 * The containers a voice note may arrive in — what `MediaRecorder` produces
 * across the browser matrix (Chrome/Edge webm-opus, Safari mp4/AAC, Firefox
 * ogg-opus) plus the two legacy containers the declared type may still name.
 * The server sniffs actual bytes and never trusts this list alone; it bounds
 * what a client may DECLARE so a hostile type cannot even reach the sniffer.
 */
export const MESSAGE_VOICE_INPUT_TYPES = [
  "audio/webm",
  "audio/mp4",
  "audio/ogg",
  "audio/mpeg",
  "audio/aac",
  "audio/wav",
] as const;

export type MessageVoiceInputType = (typeof MESSAGE_VOICE_INPUT_TYPES)[number];

/**
 * The audio content types `/media/` may serve back. Voice notes are the only
 * non-image bytes this route delivers; the list is closed on purpose — a new
 * stored format extends it here and in the storage validator together.
 */
export const SERVED_AUDIO_TYPES = [
  "audio/webm",
  "audio/mp4",
  "audio/ogg",
  "audio/mpeg",
  "audio/aac",
  "audio/wav",
] as const;

/** Default and maximum page sizes for the message lists and thread walks. */
export const MESSAGE_PAGE_SIZE = 20;
export const MESSAGE_PAGE_SIZE_MAX = 50;

/**
 * The `post.list` ranked feeds' snapshot horizon (issue #305): a frozen
 * ordering stays servable this long, then resumes are refused and the client
 * builds a fresh one. Short enough that a feed never reads stale for long,
 * long enough that paging through it never restarts mid-scroll.
 */
export const FEED_RANK_SNAPSHOT_TTL_MS = 30 * 60 * 1000;

/** Shared with the web's explicit-refresh recovery for refused snapshot resumes. */
export const RANK_SNAPSHOT_INVALID_MESSAGE =
  "This ranking is no longer valid. Refresh the feed to build a new one.";

/**
 * How many live ranked snapshots one viewer may hold. Each snapshot build
 * deletes expired rows and trims past this cap (oldest first), so the
 * table stays bounded per viewer without a background job.
 */
export const FEED_RANK_MAX_SNAPSHOTS_PER_VIEWER = 10;

/**
 * The ranked candidate window (issue #305): candidates are top-level posts
 * from the last 7 days, widened to 30 days only when the 7-day pool is
 * sparse. Recency is a ranking signal, not just a filter — the window is
 * what keeps the initial recommendations recent. Older eligible posts stay
 * reachable through the chronological continuation after that selection.
 */
export const FEED_RANK_WINDOW_DAYS = 7;
export const FEED_RANK_WINDOW_MAX_DAYS = 30;

/** Below this many 7-day candidates, the build widens to the 30-day window. */
export const FEED_RANK_SPARSE_THRESHOLD = 50;

/** Hard ceiling on candidates scored per snapshot build. */
export const FEED_RANK_POOL_LIMIT = 500;

/**
 * How much of the viewer's recent history one snapshot build reads per
 * signal (likes, reposts, replies, favorites). Bounded so a
 * decade-old account costs the same as a new one.
 */
export const FEED_RANK_HISTORY_LIMIT = 200;

/** How far up a reply chain the topic walk follows `parent_id` per reply. */
export const FEED_RANK_THREAD_WALK_MAX_DEPTH = 25;

/**
 * The ranked scorer's weights (issue #305) — interest first, then
 * outside-network discovery, then raw popularity. Each signal category is
 * capped before weighting, so the maxima keep this order: one favorite-game
 * match outranks the whole like category, which outranks the follow edge,
 * which outranks the repost category, the reply-topic interest, and the
 * popularity total. Popularity is log-scaled AND capped, so a viral post
 * cannot outrun genuine interest; freshness decays exponentially off a
 * time-bucketed clock so scores stay identical across pages within a snapshot.
 */
export const FEED_RANK_WEIGHT_FAVORITE_GAME = 12;
export const FEED_RANK_WEIGHT_LIKE_AFFINITY = 7;
export const FEED_RANK_WEIGHT_FOLLOW = 5;
export const FEED_RANK_WEIGHT_REPOST_AFFINITY = 3;
export const FEED_RANK_WEIGHT_REPLY_TOPIC = 3;
export const FEED_RANK_WEIGHT_POPULARITY_LIKE = 1;
export const FEED_RANK_WEIGHT_POPULARITY_REPOST = 0.8;
export const FEED_RANK_WEIGHT_POPULARITY_REPLY = 0.6;
export const FEED_RANK_WEIGHT_FRESHNESS = 6;
/** Freshness half-life, in hours, of the exponential recency decay. */
export const FEED_RANK_FRESHNESS_HALF_LIFE_HOURS = 48;
/** The recency clock's bucket, in ms — scores bucketed here never shift mid-scroll. */
export const FEED_RANK_FRESHNESS_BUCKET_MS = 60 * 60 * 1000;

/**
 * Affinity caps: the per-signal ceilings inside each category. Author and
 * topic affinity share ONE category cap each (likes, reposts), so a post
 * that matches both halves of a category earns no more than a post that
 * saturates one. The favorite-game overlap caps at a single match — one
 * favorited game named is the whole signal.
 */
export const FEED_RANK_CAP_FAVORITE_GAME = 1;
export const FEED_RANK_CAP_REPLY_TOPIC = 3;
export const FEED_RANK_CAP_AUTHOR_LIKES = 5;
export const FEED_RANK_CAP_LIKE_TOPIC = 3;
export const FEED_RANK_CAP_AUTHOR_REPOSTS = 3;
export const FEED_RANK_CAP_REPOST_TOPIC = 3;
/** Ceiling on the whole popularity component — tertiary, never decisive. */
export const FEED_RANK_CAP_POPULARITY = 3;

/**
 * The repeated-author penalty (issue #305): after the pure score orders the
 * pool, each further post by an already-placed author keeps
 * `1 / (1 + n * PENALTY)` of its score, where n is how many of that author's
 * posts already precede it. Mild and post-hoc — the pure score never knows
 * about it — and never a hard cap: no author is excluded, however many posts
 * they placed.
 */
export const FEED_RANK_AUTHOR_PENALTY = 0.12;

/** How many follow suggestions a Discover ranked page carries. */
export const FEED_RANK_SUGGESTION_LIMIT = 3;
/** How far down the frozen order suggestions are sought. */
export const FEED_RANK_SUGGESTION_SCAN_LIMIT = 100;

/**
 * How many days of notifications exist for a recipient. The list and the
 * unread badge stop at this horizon, and `scripts/prune-notifications.ts`
 * deletes past it — one shared boundary, so the badge and the page can never
 * disagree about what still exists.
 */
export const NOTIFICATION_RETENTION_DAYS = 90;

/** Maximum encoded length accepted for every opaque keyset cursor. */
export const CURSOR_MAX_ENCODED_LENGTH = 512;

/** Maximum length of a textual id carried inside a decoded cursor payload. */
export const CURSOR_ID_MAX_LENGTH = 128;

/** Maximum length of a moderator's stated reason or note, in characters, after trimming. */
export const MODERATION_NOTE_MAX_LENGTH = 1000;

/**
 * How many superseded versions of a post's text `moderation.case` returns,
 * newest first. The cap keeps one author's edit spree from turning the case
 * dialog into an unbounded list; the report snapshots (`report.snapshot_content`)
 * carry the evidence beyond it, so cutting there loses no load-bearing fact.
 *
 * Lives here, in the dependency-free constants module, because the case view's
 * truncation copy states this number — parameterized from this constant, so
 * the sentence can never fall out of step with the cap it describes.
 */
export const EDIT_HISTORY_CASE_LIMIT = 50;

/**
 * The nine stable moderation action codes — the `moderation_action.action`
 * check constraint's list (packages/db/src/schema/app.ts).
 *
 * These live here, in the dependency-free constants module, so unit tests can
 * pin them without importing `moderation-actions.ts` — which pulls in
 * `@my-tuums/auth` → `@my-tuums/db`, and the latter throws at module scope
 * when `DATABASE_URL` is unset. `moderation-actions.ts` re-exports them, so
 * every runtime importer keeps working unchanged.
 */
export const MODERATION_ACTION_CODES = [
  "post_removed",
  "post_restored",
  "user_suspended",
  "user_unsuspended",
  "user_banned",
  "user_unbanned",
  "role_changed",
  "case_resolved",
  "appeal_resolved",
] as const;

/** One of the nine action codes. */
export type ModerationActionCode = (typeof MODERATION_ACTION_CODES)[number];

/**
 * The four appealable actions and the inverse code the overturn logs.
 * `role_changed` maps to itself: the restore is another role change, and its
 * logged row records the full swing (old → the granted role → back).
 */
export const INVERSE_ACTION = {
  post_removed: "post_restored",
  user_suspended: "user_unsuspended",
  user_banned: "user_unbanned",
  role_changed: "role_changed",
} as const;

/**
 * The actions `appealOpen` accepts, derived from the inverse map so the two
 * lists can never drift — anything with an inverse is appealable.
 */
export const APPEALABLE_ACTIONS =
  // SAFETY: Object.keys returns exactly INVERSE_ACTION's checked own keys.
  Object.keys(INVERSE_ACTION) as ModerationActionCode[];

/**
 * The stable report-reason codes (issue #38), one set per target type.
 *
 * The codes ARE the contract: they are checked into the `report` table's
 * check constraint (packages/db/src/schema/app.ts), accepted verbatim by
 * `moderation.report`'s discriminated union, and translated at render time
 * by the web app's message catalogue — renaming one lands in all three
 * places or the check constraint and the union stop agreeing.
 */
export const POST_REPORT_REASONS = [
  "spam",
  "harassment",
  "hate_speech",
  "misinformation",
  "self_harm",
  "illegal_content",
  "nsfw",
] as const;

export const USER_REPORT_REASONS = ["spam", "harassment", "impersonation", "underage"] as const;

/** Length bounds for an appeal's own words, in characters, after trimming. */
export const APPEAL_REASON_MIN_LENGTH = 10;
export const APPEAL_REASON_MAX_LENGTH = 2000;

/**
 * Bounds for `moderation.suspendUser`'s duration, in seconds: one hour to one
 * year. Permanence is what `moderation.banUser` is for — a suspension always
 * ends, by clock or by moderator.
 */
export const SUSPENSION_MIN_SECONDS = 60 * 60;
export const SUSPENSION_MAX_SECONDS = 365 * 24 * 60 * 60;

/**
 * How far up a reply chain `post.thread` will walk to build the ancestor
 * context above the focused post.
 *
 * It is a recursion depth limit first and a UI decision second: the CTE that
 * collects ancestors follows `parent_id` upward, and while the schema makes a
 * cycle impossible (a post's parent must already exist when it is inserted),
 * an unbounded recursive CTE is not something to leave pointed at
 * user-controlled data. The web app uses the same number to decide when to
 * tell the reader the conversation continues above what they can see.
 */
export const THREAD_ANCESTOR_MAX = 20;

/**
 * How many posts from an original-author continuation are embedded beneath a
 * direct reply before the permalink offers to expand that branch in place.
 */
export const THREAD_REPLY_BRANCH_INITIAL_SIZE = 3;

/**
 * Maximum descendant depth inspected while selecting an inline reply branch.
 * The post schema prevents cycles by requiring a parent to exist before its
 * child is inserted, but user-shaped trees still need a recursion bound.
 */
export const THREAD_REPLY_BRANCH_MAX_DEPTH = 100;

/**
 * Maximum number of children the descendant scan expands at any one post.
 * The branch rule follows the oldest child and looks for the focused author's
 * earliest reply, so the scan keeps the oldest children at each fork — the
 * candidates the rule actually walks. Capping the fanout is what stops a broad
 * tree (a reply with tens of thousands of direct replies) from turning every
 * permalink request into a full-sibling scan; only the oldest children per
 * fork are ever materialized.
 */
export const THREAD_REPLY_BRANCH_CHILD_FANOUT = 50;

/**
 * Hard ceiling on the total descendants the scan materializes for one page of
 * direct replies, across every reply root. It bounds both the recursive CTE's
 * output and the parameter list of the metadata lookup that follows, so a
 * user-shaped tree can never exhaust database resources or push the bound
 * parameter count past PostgreSQL's limit. The branch rule runs over this
 * bounded set; a branch buried beneath more descendants than the budget
 * simply stays collapsed rather than pulling the whole subtree into memory.
 */
export const THREAD_REPLY_BRANCH_DESCENDANT_BUDGET = 1000;

/**
 * What the avatar and banner uploads accept.
 *
 * SVG is absent and must stay absent: it is a document format that can carry
 * script, and these bytes are served back from our own origin. The three raster
 * types a browser canvas produces (WebP, PNG, JPEG) are what
 * `apps/web/src/lib/media.ts` re-encodes every selected still image into before
 * it is ever uploaded. GIF is the one exception to canvas re-encoding:
 * `canvas.toBlob()` flattens an animation to its first frame, so the web app
 * runs a frame-aware codec pipeline instead (issue #201) and uploads the
 * re-encoded animated GIF as the display object. The server sniffs and
 * structurally validates GIF the same way it does the canvas types — the
 * declared MIME is never trusted.
 */
export const ALLOWED_IMAGE_TYPES = ["image/webp", "image/png", "image/jpeg", "image/gif"] as const;

export type AllowedImageType = (typeof ALLOWED_IMAGE_TYPES)[number];

/** The two image slots a profile has. Both are optional and independently set. */
export const IMAGE_KINDS = ["avatar", "banner"] as const;

export type ImageKind = (typeof IMAGE_KINDS)[number];

/** The canonical aspect of every encoded profile banner. */
export const BANNER_ASPECT_RATIO = 3;

/**
 * Per-slot upload limits.
 *
 * Every slot stores TWO objects (see `packages/api/src/users.ts`):
 *
 * - the **original** — the user's file, untouched. The byte cap is what
 *   bounds a hostile upload; a generous cap is fine because the megapixel
 *   rule below bounds the real cost (pixels, not bytes).
 * - the **display** object — the browser-made WebP (or PNG fallback) the feeds
 *   render, so megabytes of original never travel down a timeline. Its byte
 *   cap and its `maxWidth`/`maxHeight` are checked against the actual payload,
 *   never a declared length: with the client re-encode gone from the mandatory
 *   path, these are what stop a hostile "display" object being an unbounded
 *   image.
 */
export const IMAGE_LIMITS = {
  avatar: {
    maxOriginalBytes: 5 * 1024 * 1024,
    // The profile page's full-size viewer renders this same object up to
    // ~900 CSS px (~896px dialog), so the ceiling is where that view is at or
    // near 1:1 rather than a stretched blur; 2 MiB keeps a photographic PNG
    // fallback (browsers without a WebP encoder) from being downscaled by the
    // client's byte-cap retry loop.
    maxDisplayBytes: 2 * 1024 * 1024,
    maxWidth: 1024,
    maxHeight: 1024,
  },
  banner: {
    maxOriginalBytes: 8 * 1024 * 1024,
    // Every display variant is encoded at the canonical 3:1 banner aspect.
    // The profile renders that composition without a second crop. 3840px
    // provides a 2x sample on a 1920px-wide display; 1280px is the matching
    // height.
    maxDisplayBytes: 8 * 1024 * 1024,
    maxWidth: 3840,
    maxHeight: 1280,
  },
} as const satisfies Record<
  ImageKind,
  { maxOriginalBytes: number; maxDisplayBytes: number; maxWidth: number; maxHeight: number }
>;

/**
 * The largest original, in pixels, this app will store.
 *
 * The byte cap does not bound this: a 20000x20000 flat-colour PNG is ~200 KB
 * and 400 megapixels, and originals are served back from a public `/media/`
 * path — unbounded, one is a decompression bomb aimed at whoever visits the
 * profile. Checked against header bytes, so it costs nothing to enforce.
 */
export const MAX_IMAGE_MEGAPIXELS = 50;

/**
 * Animation-specific limits for GIF, applied in addition to the byte and
 * dimension caps above (issue #201).
 *
 * A GIF's byte size does not bound its decode cost the way a still image's
 * does: LZW-compressed flat colour compresses many large frames into few bytes,
 * so a tiny upload can explode into gigabytes of decoded pixels. These three
 * centrally-defined limits bound that work, and are enforced server-side from
 * the file's own block structure (never a declared field). The web app reads
 * them too, for early client feedback before the upload.
 *
 * - `GIF_MAX_FRAMES` — the number of image descriptors. Bounds the encode pass
 *   the web app runs and the storage/read cost of a multi-frame object.
 * - `GIF_MAX_TOTAL_DURATION_MS` — the sum of every frame's delay. Bounds how
 *   long one stored animation runs.
 * - `GIF_MAX_CUMULATIVE_PIXELS` — the sum of every frame's `width × height`.
 *   This is the decompression-bomb defence: it is what stops a small-byte upload
 *   from decoding to an unbounded RGBA buffer, the way the megapixel ceiling
 *   does for a single still frame.
 */
export const GIF_MAX_FRAMES = 500;
export const GIF_MAX_TOTAL_DURATION_MS = 200_000;
export const GIF_MAX_CUMULATIVE_PIXELS = 50_000_000;

/**
 * Link preview cards (issue #260): bounds for unfurling the first URL of a
 * post server-side. Every one of these is a defence line on an outbound fetch
 * an author's text triggered, so they live beside the other caps rather than
 * inside the fetch module — the client reads them too, for its URL input
 * bound.
 */
/** Longest absolute URL accepted as a card target, in characters. */
export const LINK_CARD_URL_MAX_LENGTH = 2048;
/** Most HTML bytes read from a target before it is declared oversized. */
export const LINK_CARD_HTML_MAX_BYTES = 512 * 1024;
/** Most image bytes read from a target's lead image. */
export const LINK_CARD_IMAGE_MAX_BYTES = 5 * 1024 * 1024;
/** Wall-clock ceiling on one outbound request, redirects included. */
export const LINK_CARD_FETCH_TIMEOUT_MS = 5000;
/** Most redirects followed, each hop re-checked against the address guard. */
export const LINK_CARD_MAX_REDIRECTS = 4;
/**
 * How long a stored card (positive or negative) is served before the next
 * request refetches it. A fetched-once-per-window budget: shorter refreshes
 * cost outbound fetches, longer ones serve stale titles.
 */
export const LINK_CARD_REFRESH_MS = 7 * 24 * 60 * 60 * 1000;
/** Longest card title stored, in characters; longer ones are truncated. */
export const LINK_CARD_TITLE_MAX_LENGTH = 300;
/** Longest card description stored, in characters; longer ones are truncated. */
export const LINK_CARD_DESCRIPTION_MAX_LENGTH = 500;
/**
 * Longest card domain stored, in characters; longer ones are truncated. The
 * value is the target's `og:site_name` or, absent that, its hostname — both
 * are page-controlled text shipped to every viewer of every post carrying
 * the URL, so the cap bounds them like the title and description.
 */
export const LINK_CARD_SITE_NAME_MAX_LENGTH = 300;

/**
 * The IGDB half of the game catalog (issue #314). IGDB's API is Twitch's:
 * a client-credentials token from the Twitch developer portal, then Apicalypse
 * POST bodies against `api.igdb.com`. The same token authenticates the Twitch
 * Helix ranking source below — one credential pair, two hosts. The budget
 * IGDB documents is roughly four requests a second, so the client paces
 * itself under that by construction (see `igdb.ts`) rather than reacting to
 * 429s it could have avoided.
 *
 * `IGDB_CLIENT_ID`/`IGDB_CLIENT_SECRET` are a SEPARATE pair from the
 * `TWITCH_*` sign-in credentials — same portal, different purpose — and are
 * only ever read by the sync entrypoint, never by the serving app.
 */
/** Origin of the IGDB API (Apicalypse POST endpoints under `/v4/`). */
export const IGDB_API_ORIGIN = "https://api.igdb.com";
/** Twitch's client-credentials token endpoint. */
export const IGDB_TOKEN_URL = "https://id.twitch.tv/oauth2/token";
/** Base of IGDB's CDN image URLs; `<size>/<imageId>.jpg` completes it. */
export const IGDB_IMAGE_BASE_URL = "https://images.igdb.com/igdb/image/upload";
/**
 * The ranking source for the game catalog: Twitch Helix `GET /helix/games/top`
 * (see `igdb.ts`), ordered by current viewer count — a current Twitch
 * popularity snapshot, not a rolling window. Authenticated with the same
 * `IGDB_CLIENT_ID`/`IGDB_CLIENT_SECRET` token as the IGDB half above: those
 * are Twitch developer-app credentials, so no second pair exists. Only the
 * `igdb_id` of each entry is ever stored or hydrated — never Twitch's
 * category `id`, never the box art (IGDB covers remain the only artwork).
 */
/** Origin of the Twitch Helix API (the `games/top` ranking source). */
export const TWITCH_HELIX_ORIGIN = "https://api.twitch.tv";
/** Entries requested per `games/top` page — the endpoint's documented maximum. */
export const TWITCH_TOP_GAMES_PAGE_SIZE = 100;
/** Live Twitch ranks retained in each catalog refresh. */
export const GAMES_TWITCH_SIZE = 1000;
/** Twitch games plus IGDB popular games selected per refresh; existing rows are never deleted. */
export const GAMES_CATALOG_SIZE = 5000;
/** IGDB's maximum page size for the page-visit popularity scan. */
export const GAMES_POPULARITY_PAGE_SIZE = 500;
/** Bound replacement scanning when popularity entries refer to unavailable games. */
export const GAMES_POPULARITY_SCAN_LIMIT = GAMES_CATALOG_SIZE * 2;
/**
 * How many unreleased games the sync pulls by IGDB hypes (the pre-release
 * "want" count) for the `/games` upcoming sort. A second scan beside the
 * Twitch popularity snapshot: Twitch ranks what people watch now, hypes rank
 * what they want next. Unioned with the snapshot and every known id — the
 * never-delete rule (Q29) covers upcoming rows the same way.
 */
export const GAMES_UPCOMING_SIZE = 100;
/** Wall-clock ceiling on one API query, token request included. */
export const IGDB_QUERY_TIMEOUT_MS = 15_000;
/** Wall-clock ceiling on one cover download, body included. */
export const IGDB_COVER_TIMEOUT_MS = 30_000;
/** Most cover bytes read before the image is declared oversized. */
export const IGDB_MAX_COVER_BYTES = 2 * 1024 * 1024;
/** Minimum spacing between two outbound IGDB requests (under 4 req/s). */
export const IGDB_MIN_REQUEST_INTERVAL_MS = 250;
/** Backoff before the one retry a transient failure earns. */
export const IGDB_RETRY_BACKOFF_MS = 1_000;
/** Ceiling on a 429's `Retry-After` — beyond this the run fails instead. */
export const IGDB_RETRY_BACKOFF_MAX_MS = 30_000;
/**
 * How much sooner than `expires_in` a token is considered expired, so a
 * cached token is never used in the seconds it is about to die.
 */
export const IGDB_TOKEN_EXPIRY_MARGIN_MS = 5 * 60 * 1000;
/** Ids per `/games` hydration query — IGDB's documented page limit. */
export const GAMES_HYDRATION_BATCH = 500;
/** Longest game summary stored; IGDB's can run to thousands of characters. */
export const GAME_SUMMARY_MAX_LENGTH = 1000;
/** Longest single genre/platform label stored. */
export const GAME_LABEL_MAX_LENGTH = 40;
/** Most genre labels kept per game, then most platform labels. */
export const GAME_GENRES_MAX = 6;
export const GAME_PLATFORMS_MAX = 10;

/**
 * The largest request body the RPC endpoint will accept.
 *
 * Derived from the image caps rather than written as a literal, so raising a
 * slot's limit can never silently leave the ceiling behind. An upload carries
 * BOTH objects of a slot in one request — the original and the display copy —
 * so the ceiling must clear the slot's total, not just its bigger cap. The
 * headroom above the largest slot total covers the multipart framing oRPC's
 * file encoding adds around the payload (boundaries and part headers).
 *
 * Enforced in `apps/server/src/request-handler.ts`, which is the one chokepoint
 * that runs before oRPC buffers a body in memory. Chunked (`Transfer-Encoding`)
 * bodies carry no Content-Length and are bounded at this ceiling by oRPC's
 * BodyLimitPlugin (wired in `apps/server/src/index.ts`).
 */
export const RPC_MAX_BODY_BYTES =
  Math.max(
    POST_ATTACHMENT_MAX_TOTAL_BYTES,
    // One message carries at most one media group: the image batch, or one
    // voice note. Either alone must clear the ceiling.
    MESSAGE_IMAGE_MAX_TOTAL_BYTES,
    MESSAGE_VOICE_MAX_BYTES,
    ...Object.values(IMAGE_LIMITS).map((slot) => slot.maxOriginalBytes + slot.maxDisplayBytes),
  ) +
  1024 * 1024;

/**
 * The largest body any non-upload RPC call legitimately carries — the line
 * the pre-auth gate draws (finding `resource-exhaustion.rpc-preauth-buffering`).
 *
 * Every `/rpc` procedure takes either a small JSON object (a post is 500
 * characters, an appeal reason 2000, the appeal token 4 KiB — nothing above a
 * few kilobytes) or a file upload, which is the one thing that crosses this
 * line. So a declared body above this bound is an upload by definition — and
 * every upload procedure is session-gated, so an anonymous caller has no
 * legitimate use for it. `apps/server/src/request-handler.ts` therefore:
 *
 * - refuses an appeal body above this bound — the public appeal surface's low
 *   limit, where the biggest legitimate body is the token plus the reason;
 * - demands a valid session before letting any OTHER `/rpc` body above it be
 *   buffered, so an anonymous upload-sized body is refused before oRPC parses
 *   it instead of being buffered and then rejected as UNAUTHORIZED.
 *
 * Chunked (`Transfer-Encoding`) bodies carry no Content-Length to compare, so
 * they are treated as over this bound by definition: the session demand
 * applies to them exactly as to an oversized upload, and a chunked body on the
 * appeal path itself is refused with 411 — every client that legitimately
 * reaches that link sends plain JSON with a declared length. What an
 * AUTHENTICATED chunked body can still do (buffer up to `RPC_MAX_BODY_BYTES`
 * under oRPC's BodyLimitPlugin) is bounded in number by the RPC concurrency
 * admission cap in `request-handler.ts`.
 */
export const RPC_SMALL_BODY_BYTES = 16 * 1024;

/**
 * The URL prefix under which uploaded images are served, and the marker that
 * distinguishes our own objects from a provider's absolute avatar URL.
 *
 * A relative path rather than an absolute URL on purpose: it survives the
 * origin changing between dev, E2E and production without rewriting stored
 * rows, and the web app is same-origin with the API in every one of those (see
 * `apps/web/src/lib/orpc.ts`, which resolves `/rpc` against
 * `window.location.origin` for the same reason).
 */
export const MEDIA_URL_PREFIX = "/media/";

/**
 * Where a signed-out visitor is allowed to be. Everything else redirects to
 * `/login` — the site is private, like a social media app where almost
 * nothing renders until you're signed in.
 *
 * The auth pages speak for themselves. `/welcome` is here because it is the
 * completion page for a *signed-in* session that lacks a handle or a date of
 * birth; a signed-out visitor landing on it is sent to `/login` by the page's
 * own guard. The legal pages are exempt because a sign-in gate that will not
 * let someone read the terms and privacy policy they are being asked to
 * accept is its own problem — the same reason `use-require-handle.ts`
 * exempts them.
 *
 * Shared, deliberately, between the client gate (`apps/web/src/hooks/
 * use-require-signed-in.ts`) and the server gate (`apps/server/src/
 * request-handler.ts`): if the two ever drifted, a path gated on one side but
 * not the other could send a signed-out visitor into a redirect loop between
 * the server and `/login`. One list is what makes that impossible rather than
 * merely unlikely.
 */
export const SIGNED_OUT_PATHS = new Set<string>([
  "/login",
  "/register",
  // The check-your-email screen a password sign-up lands on before its email
  // is verified, and the target a verification link redirects back to (issue
  // #172). Signed-out by construction: a successful verification creates a
  // session and `useRedirectWhenSignedIn` immediately moves the person on, so
  // the only visitors who stay here are the pending and the bad-link states,
  // both of which are signed out.
  "/verify-email",
  "/two-factor",
  // `/forgot-password` is an auth page like the ones above; `/reset-password`
  // is exempt on purpose even though it is NOT — resetting your own password
  // from an email link is legitimate while signed in, and the reset revokes
  // every session anyway.
  "/forgot-password",
  "/reset-password",
  "/welcome",
  "/privacy",
  "/terms",
  "/mentions-legales",
  // The moderation appeal form (issue #38): the signed-out path a suspended or
  // banned user's email link lands on. It must stay exempt from the gates —
  // the whole point is that the person cannot sign in — and the page itself
  // still requires the `?token=` capability (or a session for a post-stub
  // appeal) before it will submit.
  "/appeal",
  // The banned-account screen (issue #74): a banned sign-in attempt never
  // produces a session, so whoever lands here is signed out by definition —
  // exempt for the same reason /appeal is.
  "/banned",
  // The game directory's hub (issue #314, Q6): public like the game pages
  // under the `/games/` prefix below, while `/discover` itself stays
  // session-gated — the games URL space is public, the feeds are not.
  "/games",
]);

/**
 * The prefix-shaped half of the signed-out allowlist: paths a signed-out
 * visitor may occupy that a `Set` of exact strings cannot express.
 *
 * `/post/` is here because post permalinks are the app's public surface
 * (0.4.0): a thread page renders for a signed-out visitor — the focused post,
 * its ancestors and its replies through the anonymous read modes of
 * `post.thread`/`post.list` — with interaction controls hidden until they
 * sign in. Post-level privacy beyond the existing visibility rules is
 * deliberately out of scope until 0.5.0; the same visibility that hides a
 * post from a signed-in viewer (tombstones, bans, blocks) hides it from an
 * anonymous one.
 *
 * `/games/` is the game pages' half of the public game directory (issue
 * #314, Q6): a game page renders for a signed-out visitor — strictly game
 * data through the public `game.bySlug`/`game.list` reads — with the
 * favorite button hidden until they sign in.
 *
 * Reads through the same `isSignedOutPath` predicate as `SIGNED_OUT_PATHS`
 * so the two gates (server and client) still share ONE definition — the
 * redirect-loop guarantee below depends on it, and a prefix rule that only
 * one gate knew about would be exactly that bug.
 */
const SIGNED_OUT_PATH_PREFIXES = ["/post/", "/games/"];

/** Whether a pathname (not percent-decoded — see the gates) is open to a signed-out visitor. */
export function isSignedOutPath(pathname: string): boolean {
  return (
    SIGNED_OUT_PATHS.has(pathname) ||
    SIGNED_OUT_PATH_PREFIXES.some((prefix) => pathname.startsWith(prefix))
  );
}

/**
 * The widths (in CSS pixels) the server will derive a WebP variant of a media
 * object at, by key prefix. One shared definition so the browser's `srcset`
 * and the server's on-demand generation can never name a width the other
 * does not know (see `media-variants.ts` in this package for the server
 * half; the client half is `apps/web`'s `mediaVariantPath` usage).
 *
 * Posts: 640 covers the feed's single-image column and a 2x grid cell,
 * 1280 the fullscreen viewer and 2x feeds. Avatars: 96 covers every feed
 * chrome size at 2x, 256 the profile header at 2x. Banners render at most
 * full-width; 1280 bounds the common desktop case. Link-card lead images
 * render inside a card, never full-bleed. Game covers are portrait (2:3):
 * 320 covers the `/games` grid cell and the profile rail at 2x, 640 the
 * game page header at 2x.
 */
export const MEDIA_VARIANT_WIDTHS = {
  posts: [640, 1280],
  avatars: [96, 256],
  banners: [1280],
  "link-cards": [640],
  games: [320, 640],
} as const;

/**
 * The variant marker appended to a base key: `…/uuid.png.w640.webp`. Appended
 * after the full base key — extension included — so parsing the marker back
 * off reconstructs the base exactly, whatever extension the base carried.
 */
export function mediaVariantKey(key: string, width: number): string {
  return `${key}.w${width}.webp`;
}

/** The `/media/…` path of a variant of a stored media path (or URL-less key). */
export function mediaVariantPath(path: string, width: number): string {
  return path.startsWith(MEDIA_URL_PREFIX)
    ? `${MEDIA_URL_PREFIX}${mediaVariantKey(path.slice(MEDIA_URL_PREFIX.length), width)}`
    : mediaVariantKey(path, width);
}

/**
 * The widths derivable for a key's prefix, or `undefined` for a prefix this
 * app derives nothing for. A switch rather than an index so an unknown
 * prefix is a type error here, not a runtime `undefined` to chase.
 */
function variantWidthsFor(key: string): readonly number[] | undefined {
  switch (key.split("/", 1)[0]) {
    case "posts":
      return MEDIA_VARIANT_WIDTHS.posts;
    case "avatars":
      return MEDIA_VARIANT_WIDTHS.avatars;
    case "banners":
      return MEDIA_VARIANT_WIDTHS.banners;
    case "link-cards":
      return MEDIA_VARIANT_WIDTHS["link-cards"];
    case "games":
      return MEDIA_VARIANT_WIDTHS.games;
    default:
      return undefined;
  }
}

/**
 * Splits a key that may carry a variant marker into its base key and width.
 * `null` when the key is a plain base — or when the width is not one this
 * app derives for that prefix, so an arbitrary `.w<N>.webp` spelling never
 * becomes a generation request.
 */
export function parseMediaVariantKey(key: string): { baseKey: string; width: number } | null {
  const match = /^(.*)\.w(\d+)\.webp$/.exec(key);
  if (!match) return null;
  const width = Number(match[2]);
  if (!variantWidthsFor(key)?.includes(width)) return null;
  return { baseKey: match[1], width };
}

/**
 * Every variant key this app would derive for a base key — the pairing rule
 * the reconciler and the object-cleanup paths use so a variant is reaped
 * exactly when its base is (or, for cleanup, removed alongside it).
 */
export function mediaVariantKeys(key: string): string[] {
  const widths = variantWidthsFor(key);
  if (!widths) return [];
  return widths.map((width) => mediaVariantKey(key, width));
}

/**
 * The exact inline `onload` handler body the built `index.html`'s deferred
 * stylesheet `<link>` carries (`apps/web/build-inject-plugin.ts`), shared so
 * the server's Content-Security-Policy can allow *this one* inline event
 * handler by hash instead of weakening `script-src` with `'unsafe-inline'`.
 *
 * `apps/server/src/response-decorators.ts` hashes this constant into the
 * `'unsafe-hashes' 'sha256-…'` source it adds to `script-src` — computed at
 * module load, never hand-copied — so the two sides cannot drift: change the
 * handler here (or in the build plugin) and the header's hash updates with
 * it, instead of silently going stale and leaving the production stylesheet
 * stuck at `media="print"` (the exact failure a hard-coded hash would risk,
 * and one that would ship invisibly — there is no console to watch for it in
 * production). That guarantee relies on `build-inject-plugin.ts` HTML-escaping
 * this value before it interpolates it into the `onload="..."` attribute —
 * without that, a future value containing a `"` or `&` would change what the
 * browser parses the attribute to versus what got hashed here, reintroducing
 * the same silent `media="print"` failure through the back door.
 */
export const NONBLOCKING_STYLESHEET_ONLOAD_HANDLER = "this.media='all'";

/** Issue #368: decimal MB, shared by server validation and localized UI copy. */
export const VIDEO_MAX_BYTES = 100_000_000;
export const VIDEO_MAX_DURATION_SECONDS = 300;
export const VIDEO_MAX_LONG_EDGE = 1920;
export const VIDEO_MAX_SHORT_EDGE = 1080;
export const VIDEO_MAX_FPS = 60;
export const VIDEO_SEGMENT_SECONDS = 4;
export const VIDEO_PREVIEW_SECONDS = 2;
export const VIDEO_RENDITION_HEIGHTS = [360, 720, 1080] as const;
export const VIDEO_INPUT_TYPES = ["video/mp4", "video/quicktime", "video/webm"] as const;

/** Small private groups keep membership and live delivery bounded. */
export const GROUP_MEMBER_LIMIT = 10;
export const GROUP_NAME_MAX_LENGTH = 80;
