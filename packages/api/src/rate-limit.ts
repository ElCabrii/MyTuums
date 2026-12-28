/**
 * Shared fixed-window policies and the asynchronous admission contract.
 * Production uses Durable Objects; tests use the in-memory limiter in
 * `testing/rate-limiter.ts`.
 * Callers must await admission before executing protected work.
 */

import { AppError } from "./errors.js";
import type { Context } from "./context.js";

/** A per-caller budget for one named operation. */
export interface RateLimitPolicy {
  /** Namespaces the counter, so a caller's writes and reads don't share one. */
  name: string;
  /** Requests allowed per window, per caller. */
  limit: number;
  windowMs: number;
}

/** The verdict of one `consume` call. */
export interface RateLimitResult {
  allowed: boolean;
  /** Requests left in the current window; 0 once the limit is hit. */
  remaining: number;
  /** Seconds until the window rolls over, for a Retry-After style hint. */
  retryAfterSeconds: number;
}

/** The counter routes consume budget from and tests substitute. */
export interface RateLimiter {
  consume(key: string, policy: RateLimitPolicy): Promise<RateLimitResult>;
}

const MINUTE = 60_000;

/**
 * Per-caller budgets, tiered by what the call costs us rather than one
 * blanket number. Reads are cheap and a busy feed legitimately makes a lot of
 * them; an insert is the thing actually worth protecting.
 */
export const RATE_LIMITS = {
  /** Feed and profile reads. Generous: scrolling paginates. */
  read: { name: "read", limit: 300, windowMs: MINUTE },
  /**
   * Building a ranked feed. It scores up to 500 posts and stores a snapshot,
   * by far the heaviest read, so it can't share the `read` budget. A visit
   * builds one and then pages through it, so 30 leaves room for quick filter
   * changes; reading a snapshot that exists stays a `read`.
   */
  feedSnapshot: { name: "feedSnapshot", limit: 30, windowMs: MINUTE },
  /** Likes. A human can't out-click this; a script can. */
  like: { name: "like", limit: 120, windowMs: MINUTE },
  /**
   * Bookmarks. The same single indexed insert a like costs, and no more of a
   * spam vector — the list is private — but `name` namespaces the counter and
   * the two are different habits: someone curating a long saved list in one
   * sitting must not burn through the budget their likes depend on. Own
   * namespace, like `follow`, for that isolation alone.
   */
  bookmark: { name: "bookmark", limit: 120, windowMs: MINUTE },
  /**
   * Game favorites (issue #314, Q17). Bookmark parity: the same single
   * indexed insert plus one count update, own namespace so curating a
   * favorites showcase in one sitting can't burn through any other budget —
   * and no other budget can lock out favoriting.
   */
  favoriteGame: { name: "favoriteGame", limit: 120, windowMs: MINUTE },
  /**
   * Follows and unfollows. The same single indexed insert a like costs, so by
   * cost alone it would share the `like` budget — but `name` is what
   * namespaces the counter, and mass-following is a spam vector in a way
   * mass-liking isn't. A separate bucket means someone burning this one
   * can't also lock themselves out of liking. 60 is high enough that
   * following a full screen of suggestions never trips it.
   */
  follow: { name: "follow", limit: 60, windowMs: MINUTE },
  /**
   * Reposts and unreposts. The same single indexed insert a like costs, so by
   * cost alone it would share the `like` budget — but mass-reposting is an
   * amplification vector in a way mass-liking isn't (every repost lands in a
   * follower feed), so it gets its own namespace: someone burning it can't
   * also lock themselves out of liking. The same 60 as `follow`, the other
   * mass-action spam vector with the same per-call cost.
   */
  repost: { name: "repost", limit: 60, windowMs: MINUTE },
  /** Publishing. Deliberately tight — this is the one that writes rows. */
  write: { name: "write", limit: 15, windowMs: MINUTE },
  /**
   * Avatar and banner uploads. The tightest budget here, because it is the
   * only call that costs megabytes of request body and a round trip to object
   * storage rather than a single indexed insert — and because nobody legitimately
   * changes their avatar ten times a minute.
   *
   * Its own namespace, like `follow`, so someone burning it cannot also lock
   * themselves out of posting: an upload is a `write` by cost, but exhausting a
   * shared budget with one large retry loop would take the composer down with it.
   */
  upload: { name: "upload", limit: 10, windowMs: MINUTE },
  /**
   * Search. An ILIKE scan costs more than the indexed reads the `read` tier
   * serves, and a debounced typeahead legitimately fires several times a
   * second — so search gets its own namespace: a search abuser must not be
   * able to exhaust the `read` budget the feeds depend on. 120 covers the
   * typeahead's bursts with room to spare.
   */
  search: { name: "search", limit: 120, windowMs: MINUTE },
  /**
   * Reporting. One indexed upsert per report, so by cost it could share the
   * `write` tier — but a flood of reports is a moderation nuisance (a queue
   * full of junk), not a data hazard, so it gets its own namespace: someone
   * burning this one must not also lock themselves out of posting.
   */
  report: { name: "report", limit: 20, windowMs: MINUTE },
  /**
   * Blocking. The same shape as `follow` (one indexed insert, a mass-action
   * spam vector), so it gets the same budget by the same reasoning.
   */
  block: { name: "block", limit: 30, windowMs: MINUTE },
  /**
   * Moderation actions — removals, suspensions, bans, resolutions. The most
   * generous of the moderation namespaces on purpose: one moderator working
   * a queue legitimately clears many cases in a minute, and every action
   * also writes an audit row and sends mail, so this one has real per-call
   * cost.
   */
  moderate: { name: "moderate", limit: 60, windowMs: MINUTE },
  /**
   * Marking notifications read. One bounded, idempotent stamp per
   * notifications-page visit — its own namespace (rather than the `write`
   * tier it resembles by direction) so repeatedly opening the page can never
   * spend the publishing budget the composer depends on, the same separation
   * `follow`, `report` and `block` keep.
   */
  markRead: { name: "notification", limit: 60, windowMs: MINUTE },
  /**
   * Link preview views (issue #260). Its own namespace so burning it cannot
   * lock a caller out of reading feeds.
   *
   * 300, the same budget as `read`, because this middleware charges a unit on
   * EVERY call — a cache hit consumes the budget exactly like a first fetch,
   * and the feed asks for a card per post: at 20 posts a page, a tier of 60
   * was three pages of card-bearing posts inside one window, silently
   * dropping every card after them. The tier is sized for the views; the
   * outbound fetches behind a few of them are `linkCardFetch`'s.
   */
  linkCard: { name: "linkCard", limit: 300, windowMs: MINUTE },
  /**
   * Fetching the page behind a link preview: an *outbound* request to an
   * author-chosen URL, bounded in size and time (see LINK_CARD_* in constants).
   * Charged inside `resolveLinkCard`, only when no fresh card is stored, so a
   * stored card is free. Past it the link shows without a preview instead of
   * failing. 30 covers a whole page of 20 posts whose links nobody has opened
   * yet, and stops one account from keeping the fetcher busy with made-up URLs.
   */
  linkCardFetch: { name: "linkCardFetch", limit: 30, windowMs: MINUTE },
  /**
   * Sending private messages (issue #408). A conversation is a burst-y,
   * chat-shaped habit — a live exchange legitimately sends far more per minute
   * than posting — but it is also the one write whose audience is a single
   * unwilling recipient, so it needs its own namespace: an unsolicited-DM
   * sender burning it must not lock themselves (or anyone) out of any other
   * budget, and no other budget's exhaustion may silence a reply. 60 fits a
   * brisk two-way exchange while bounding the message-request abuse vector.
   */
  messageSend: { name: "messageSend", limit: 60, windowMs: MINUTE },
  /**
   * Issuing a native-app authorization code from a signed-in browser. A person
   * signs an app in a handful of times in their life; ten a minute leaves room
   * for retries and bounds the unexpired rows one account can create.
   */
  nativeAuthorize: { name: "nativeAuthorize", limit: 10, windowMs: MINUTE },
  /**
   * Redeeming a code with no session, so it is keyed on the client address
   * (`publicRateLimit`). The code is 256 random bits and works once, so this
   * only bounds database work and a client stuck in a retry loop.
   */
  nativeExchange: { name: "nativeExchange", limit: 20, windowMs: MINUTE },
  /**
   * Requesting an account deletion. Each success is one
   * confirmation email at most (a repeat sends none), and a person does this
   * once, so a handful a minute only bounds a client stuck in a loop.
   */
  accountDeletion: { name: "accountDeletion", limit: 5, windowMs: MINUTE },
  /**
   * Asking to change the email address. Each one mails somebody, and a person
   * retries it only after a typo or a lost message.
   */
  emailChange: { name: "emailChange", limit: 5, windowMs: 15 * MINUTE },
  /**
   * Links one account sends to one new address. Spent before the pending change is
   * touched, so running out is a plain refusal and the last link keeps working.
   */
  emailChangeTarget: { name: "emailChangeTarget", limit: 3, windowMs: 60 * MINUTE },
  /**
   * Mail to one new address, from all accounts, so several cannot flood an inbox.
   * Spent after the answer, which never says that it ran out: that would tell the
   * caller about other accounts. Above `emailChangeTarget`, or one account could
   * use up another's.
   */
  emailChangeRecipient: { name: "emailChangeRecipient", limit: 10, windowMs: 60 * MINUTE },
  /**
   * Reading, approving and confirming a change. The token is 256 random bits, so this
   * only bounds a client stuck in a loop.
   */
  emailChangeConfirm: { name: "emailChangeConfirm", limit: 10, windowMs: MINUTE },
  /**
   * Linking, changing and unlinking a gaming account. Each can call the Gaming
   * service, and a completed link makes it call the provider.
   */
  gamingLink: { name: "gamingLink", limit: 10, windowMs: MINUTE },
  /** Asking for a sync now. Gaming has its own 15-minute cooldown per link. */
  gamingRefresh: { name: "gamingRefresh", limit: 10, windowMs: MINUTE },
} as const satisfies Record<string, RateLimitPolicy>;

/**
 * Spends one request of `policy`'s budget for `key`, or refuses. The REST
 * middleware keys it on the account or, signed out, on the client's IP.
 *
 * An appeal calls it from inside its handler with `appeal:<nonce>` or
 * `appeal:<actionId>`: that key exists only after the token is verified or the
 * removal is found, and it is never an IP.
 */
export async function rateLimitCapability(
  context: Pick<Context, "rateLimiter">,
  policy: RateLimitPolicy,
  key: string,
): Promise<void> {
  const result = await context.rateLimiter.consume(`${policy.name}:${key}`, policy);
  if (!result.allowed) {
    throw new AppError("TOO_MANY_REQUESTS", {
      message: "You're doing that too fast. Try again in a moment.",
      data: { retryAfterSeconds: result.retryAfterSeconds },
    });
  }
}
