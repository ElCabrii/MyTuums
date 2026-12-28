/**
 * Every fixed word in the web, API and Worker routes. A list of what may be
 * shown, not of what to hide: a route missing here logs as `*`, never as a value.
 */
const ROUTE_WORDS = new Set(
  `accept account actions admin api appeal appeals approval auth authorizations authorize banned bans blocks
  bookmarks callback cases check checks confirmation continuation conversation conversations deletion discord discover email email-change
  events
  favorite-games feeds finish follow follow-request follow-requests followers following
  forgot-password games gaming gaming-accounts get-session google groups health images invitations likes link-card-purges
  link-attempts link-cards link-completions live login me media members mentions-legales message-requests messages moderation
  monitoring native new notifications passkey pending-videos post posts previews privacy push read
  read-cursor refreshes register removals replies reports reposts request-password-reset requests reset-password resolutions
  restorations reviews role-changes search send-verification-email sessions settings social sign-in sign-out sign-up
  snapshots steam steam-library subscription suspensions team-members terms two-factor twitch typeahead unbans unread-count
  users v1 verify-email videos welcome`.split(/\s+/),
);

/** Nothing below these is logged: capabilities and storage keys. */
const PRIVATE_BELOW = new Set(["appeal", "media", "reset-password", "verify-email"]);

/** People choose the next segment (a handle, a game), so it can equal a route word. */
const NAMED_BELOW = new Set(["favorite-games", "games", "users"]);

const MAX_SEGMENTS = 10;

/** A URL or path as a route template: no origin, query, hash, ID, token or handle. */
export function sanitizeRoutePath(rawUrlOrPath: string): string {
  let pathname: string;
  try {
    ({ pathname } = new URL(rawUrlOrPath, "https://route.invalid"));
  } catch {
    return "/*";
  }
  const safe: string[] = [];
  let previous = "";
  for (const segment of pathname.split("/").filter(Boolean).slice(0, MAX_SEGMENTS)) {
    if (PRIVATE_BELOW.has(previous)) {
      safe.push("*");
      break;
    }
    if (segment.startsWith("@")) safe.push("@*");
    else if (ROUTE_WORDS.has(segment) && !NAMED_BELOW.has(previous)) safe.push(segment);
    else if (safe.at(-1) !== "*") safe.push("*");
    previous = safe.at(-1) ?? "";
  }
  return `/${safe.join("/")}`;
}
