# Product

The application behavior and the words the code uses for it. Preview has an
outer owner-only Cloudflare Access gate; application authentication and content
authorization apply underneath it in every environment. For the mechanics behind
the behavior, see [architecture.md](architecture.md).

MyTuums is a Twitter-style social app: short posts, replies, likes, a follow
graph, profiles, search, private messages, and a moderation system with appeals.
**The site is private with three public surfaces** — everything except the
auth/legal pages, the `/post/<id>` permalinks and the game directory (`/games`)
requires a session, enforced both by the server's page gate and by the client. A
signed-out visitor on a permalink reads the thread (post, ancestors, replies)
with interaction controls replaced by a sign-in link.

## Accounts and authentication

- Email and password sign-up, with a lowercase handle (username), a date of
  birth, and an explicit acceptance of the Terms of Service and Privacy Policy.
  Accounts must be at least 15 years old; the rule is enforced identically on
  the client and in a database hook. Consent is recorded on the account as a
  timestamp plus the accepted legal version; accounts created before this
  recording existed remain without a recorded acceptance. Signed-in accounts
  that have never recorded legal consent, or whose recorded legal version is
  stale, are held on any page by a global consent dialog until they accept the
  current Terms of Service and Privacy Policy — and the API refuses them
  independently of the dialog, so the hold is not something a browser can be
  talked out of.
- **Two-factor** authentication (TOTP, plus email codes) and **passkeys**
  (WebAuthn).
- **OAuth sign-in with Google, Discord and Twitch.** _Configuration-dependent_:
  a provider appears only when both halves of its credential pair are set
  server-side **and** it is listed in `VITE_SOCIAL_PROVIDERS` at build time.
  A first sign-up through any of them is refused while the provider
  reports the email address as unverified; the person is told to verify it with
  the provider and sign in again.
- **Google One Tap.** _Configuration-dependent_ on `VITE_GOOGLE_CLIENT_ID`;
  it is offered only to visitors who have had a session before. Closing the prompt
  shows nothing; once an account is picked, a refused sign-in says why in the
  sign-in form, and a banned account goes to `/banned`.
- OAuth sign-ups arrive without a handle or date of birth, so `/welcome`
  claims both before the account can be used, then goes on to the page the
  person was opening (a native app's consent page included), or to their new
  profile when there was none. Two-factor is offered only in
  Settings.
- Email verification and password reset use the configured Cloudflare Email
  Service sender. Delivery failures are logged without recipients or capabilities;
  documented temporary failures receive bounded retries. Password accounts need
  verification before sign-in. Local development and tests capture mail instead
  of delivering it.
- Sessions are revoked on password reset, and a revoked session stops
  authenticating immediately — there is no session cookie cache.
- Browser sessions last 7 days, extended on each visit. Native app logins last 30
  days, extended on use, and the owner gets an email each time an app signs in
  (platform, device and time, with a link to Settings, Security, Logins).

### Profile customization and account settings

The pencil on your own profile opens a modal for the banner, avatar, display
name, and bio. Image changes save immediately; name and bio use Save. Closing
with unsaved text asks whether to discard it. The handle stays in account settings.

Settings groups existing controls into Account (email address, handle, linked
accounts for signing in and for games, sign-out, account deletion), Security (password, two-factor authentication, passkeys),
Privacy (private account, follow requests, blocked users, analytics consent),
and Preferences (default theme and language). Switching categories preserves
form drafts until leaving settings. The device theme selector is in the account
menu; the navigation bar has no standalone theme button.

### Email address change

Settings → Account shows the address and what can be done with it:

- **Confirmed:** Change. The current address approves first, then the new one confirms.
- **Not confirmed:** Confirm this address, or Change. One link, to the address asked for.
- **No address** (the provider shared none): the page says so, never shows the
  placeholder, explains what is missing (password reset, account notices) and offers
  to add one, with one link.

Asking needs a sign-in from the last ten minutes, as account deletion does. Each link
works once, for one hour, and leads to a page that names the account and waits for a
click, signed in to that account. The approval page also shows the new address. Nothing changes before the last click. A new request
replaces the one before it. The old confirmed address then gets a notice. Other logins
and linked accounts keep working. Someone who can no longer open their current inbox
writes to contact@mytuums.com. The native apps do not offer the change.
Rules: [security.md](security.md#email-address-change).

### Account deletion

Owner decision (2026-12-19): **delete after a 30-day grace period.** Settings →
Account has a "Delete account" card; the native apps call the same REST route
(`POST /api/v1/me/deletion`, cookie or bearer), because the app stores require
deletion inside the app.

**Request.** It needs a sign-in from the last ten minutes (the dialog sends the
person through sign-in again, as the native consent page does), the typed handle
in the dialog (the email address for an account with no handle yet) and an
explicit `confirm: true` in the API. It works for any signed-in account, even
one that never finished onboarding, **except one that holds a moderator, staff
or admin role**: that role goes back first (`FORBIDDEN`, "Hand back your
moderation role first."; the dialog says so). Someone above a moderator or staff
member removes the role in the moderation desk; an administrator has nobody above
them, so an operator changes the role in the database. The account is then
**deactivated** at once:

- every login ends, browser and native, along with unredeemed native sign-in
  codes and browser-push subscriptions; an open message stream ends at its next
  reauthorization, at most ten minutes later;
- the profile answers "no such user" (not the suspended stub a ban shows), and
  its posts, replies and reposts, avatar and banner disappear from feeds,
  threads, search, suggestions, follower lists and game pages;
- it cannot be followed or messaged, invited to a group, or found by the
  composer's @ completion; a direct conversation with it leaves the other person's inbox and
  requests, and no new notification is created for it or from it (a moderation
  notice still reaches it). In a **group** conversation it leaves the member
  list and its earlier messages show a sender named "Deleted account", with no
  name or avatar;
- a confirmation email says when the purge happens and that signing in cancels
  it. Repeating the request changes nothing and sends nothing more.

Moderation keeps working on a deactivated account: a ban, an appeal and a report
behave as they do today, and moderators' ban views do not show a deactivated
account as banned.

**Cancel.** The owner signing in during the grace period cancels the deletion:
the dates clear, the profile and content are visible again, any unsent
confirmation or reminder email is withdrawn, and the app shows "Your account
deletion was cancelled" once. Every sign-in method counts (password, social,
passkey, two-factor), but a password alone does not cancel for an account that
still owes a second factor. There is no separate cancel call: every login ended
with the request, so signing in is the only way back. A **password reset does
not cancel**: it proves control of the inbox but is not a sign-in, and it ends
every login; the sign-in that follows cancels. A native app cannot cancel by
itself, because its login ended; the person signs in through the browser first.

**Reminder.** From three days before the purge, the minute duty queues one more
email that repeats the date; each account gets it once. The confirmation and the
reminder expire at the purge date instead of after a day, and delivery is retried
with growing delays for about 34 hours (twelve attempts), so an email outage
delays them instead of dropping them; an outage longer than that still drops the
email, and an address that is refused for good fails at once.

**Purge.** The maintenance Workflow's `purge-deleted-accounts` duty hard-deletes
accounts whose `deletion_scheduled_for` has passed, ten per minute, drawn at
random from the due ones so that accounts whose deletion keeps failing cannot
hold back the rest. Each deletion re-checks the deadline, so a sign-in racing it wins, and a
replay finds nothing to do. Deleting the `user` row is the whole job: foreign
keys and database triggers do the rest exactly as for any account deletion, and
the media and Stream cleanup duties then remove the objects. A **ban placed
during the grace period goes with the account**, exactly as an administrator's
deletion of the account does today; nothing carries it to a later sign-up.

| Deleted with the account                                                                                                                                                                                                                                                                                                                                                                                        | Kept                                                                                                                                                                                                                                                                                                           |
| --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The profile (name, handle, email, bio, date of birth, preferences), avatar and banner objects, logins, linked and OAuth accounts, passkeys and two-factor secrets, badges, favourite games (counts move back), push subscriptions, queued emails and rank snapshots.                                                                                                                                            | **Moderation records** for 12 months after each decision, then deleted automatically (see [Moderation records](#moderation-records)): the audit log of moderation actions (the actor link is cleared) and the reports other people filed about its posts, account and messages, with their evidence snapshots. |
| Posts, replies and reposts it wrote, their image attachments and Stream videos, likes, bookmarks, follows and follow requests in both directions, blocks, reports and appeals it filed, notifications it received, and the notifications others got from its actions (the actor link clears, so they stop listing). A post that **nobody else replied to** goes whole, with the account's own replies under it. | A post that **other people replied to** stays as an empty "Deleted post" tombstone ([below](#replies-by-other-people)). Posts by others that **quote** its posts (the quote shows as unavailable), group conversations and their other members' messages, and link cards (shared web content).                 |
| Its messages (a tombstone is a row delete here), and every **direct** conversation it was in, **for both people**: the other person loses that conversation and everything in it, because a direct thread cannot exist with one participant. This is deliberate (owner decision, 2026-12-20). In a **group** only its membership and messages go.                                                               | Cleanup debt (ids only, no text) until the objects are removed; empty Stream video tombstones for 24 hours; technical backups for up to 90 days, per the privacy policy.                                                                                                                                       |

#### Replies by other people

Owner decision (2026-12-20): **other people's replies survive.** When an account
is purged, a post of its that someone else replied to, at any depth, is kept as a
**tombstone** instead of being deleted with its replies. The tombstone has no
author (`post.author_id` is null), no text, no images or video (the cleanup
records still fire), no likes, reposts, bookmarks, edit history or
notifications, and shows no removal state: it reads "Deleted post" (EN) and
"Publication supprimée" (FR). Posts of the account that nobody else answered, and
the account's own replies beneath them, are deleted as before; a reply of the
account that other people answered is a tombstone too, so the thread stays
connected. A tombstone with no reply left is deleted, so none outlives its
thread.

Replies that were hidden because the author soft-deleted the post (the author's
own delete hides the whole branch) become visible again once the post is a
tombstone, under the "Deleted post" placeholder. That follows the owner's rule
that other people's replies survive.

Where it shows: as the ancestor of a reply, as the focused post at its own URL
with its replies listed beneath, and among the replies of its parent, counted in
that parent's reply count. It never appears in a feed, search, profile,
bookmark list or notification, cannot be liked, replied to, quoted, reported or
moderated, and counts as a deleted post for every reader. The database does this
in a `BEFORE DELETE` trigger on `user` (migration `0012`), so an
administrator's deletion of an account behaves the same as the purge. The wire
carries the additive post field `accountDeleted`, with a blank author card.

#### Moderation records

Owner decision (2026-12-20): **kept for 12 months after the decision, then
deleted automatically.** The purposes are documenting moderation decisions,
handling appeals, and protecting other users. The daily pruning Workflow
(04:00 UTC) deletes, in batches of 250:

- **resolved reports**, with their evidence snapshots, 12 months after
  `resolved_at`;
- **moderation actions**, 12 months after `created_at`, together with the appeal
  against them (an appeal reviewed later pushes its action's date out).

Never deleted: an unresolved report; an open appeal and the action it contests;
the record of a ban or suspension still in force, the resolved reports about a
still-banned account, and the resolved reports about a target while an appeal
against an action on that same target is open or was reviewed within the 12
months. Enforcement itself reads only the `user` row (`banned`,
`ban_expires`) and `post.removed_at`, not these records; they are kept because
the person appeals through the action. An unresolved report about a purged account or
a tombstoned post stays in the moderation queue until a moderator resolves it,
which starts its 12-month clock. Its case opens with a notice that the target no
longer exists, shows the reports, and can only be dismissed. Deleting an account does not change this
clock, and the retention applies to every account, deleted or not.

#### Content people deleted

Deleting hides content at once and erases it for good later. The daily pruning
Workflow does the erasing, so each limit below is reached at most a day late,
and nothing can bring erased content back.

- **A post its author deleted**: 30 days later its text and edit history are
  erased (its images and video went when it was deleted). The empty tombstone
  stays, with its replies, quotes and likes. A post a moderator removed is not
  concerned unless its author had deleted it too.
- **A message its sender deleted**: 30 days later its text and files are erased.
  "Message deleted" stays in the conversation.
- **A group nobody is in**: deleted 30 days after its last member left or was
  removed, with every message and file in it. Joining and inviting both need a
  current member, so an empty group cannot come back, not even through a pending
  invitation, and declining one does not start the 30 days again. When the last
  member's account is deleted, its 30 days of [grace](#account-deletion) are the
  wait, and the group goes with the next run if nobody else left it, was invited or
  wrote in the last 30 days.
- **A Riot, CS2 or Dota 2 match shown in a post**: deleted 13 months after the match, however new the
  post is; the post stays. It goes at once when the post is deleted or the account it
  came from is unlinked, and a Dota 2 match also when its owner turns Dota 2 off. That is why a match needs a text or an image beside it.
- **A Steam game shown in a post**: kept as long as the post and the link, even if the library
  becomes private on Steam. Turning Achievements off deletes its achievement counts at once
  and leaves the game and its play time.
- **An expired login** (with its IP address and browser): deleted 12 months after
  it expired. Logging out deletes a login at once.

While a report or an appeal is open, the post or message it is about is not erased,
nor is a post that one quotes. Once every case about it is closed, the content is
erased like any other, edit history included, and a moderator who opens the closed
case sees only what the report copied: the words, and the files that copy names (the
reported message and up to ten before it). Those stay until the report itself is
deleted ([Moderation records](#moderation-records)). In an empty group, those messages
and the reported one stay as long as the report does, and the group with them.

## Posts, replies, likes, follows

- Posts are plain text, up to 500 characters, trimmed. A post or reply carries
  text, up to four images or one video, or text with that media — an empty submission is refused, and
  an image-only post stores an empty body rather than placeholder whitespace.
  Rendering recognizes
  three link shapes in that text and nothing else. Syntactically valid `@handles`
  become links to lowercase canonical profile routes; malformed handles stay as
  plain text, and an unknown handle lands on the profile route's existing
  not-found state. Absolute `http` and `https` URLs become external links that
  open in a new tab, keeping the address as it was typed and leaving the
  sentence punctuation around it outside the link. Every other scheme —
  `javascript:`, `data:`, `ftp:` — stays inert text. A `#tag` — a hash followed by one or
  more ASCII letters, digits or underscores — becomes a link to post search
  filtered to that tag, canonicalized to lowercase exactly like a handle.
  One character is a complete tag: unlike a handle, there is no minimum
  length. The query keeps the `#` so it matches hash-marked occurrences
  rather than the bare word — but post search is a case-insensitive
  substring scan, so a longer tag (`#tag_expo`), a glued word (`word#tag`)
  or a URL fragment (`https://example.com/#tag`) matches it all the same.
  Accented letters are not tag characters
  even though the app is bilingual, so `#café` and `#été` stay plain text —
  as does any hash that is not followed by a complete tag (a lone `#`,
  `##tag`, `word#tag`, `#tag-way`), exactly like a malformed handle. A tag
  link is nothing more than an entry into chronological post search: there is
  no trending, no tag ranking, no recommended tags and no tag follow (the
  composer's suggestion of a game's full key for a partial tag is separate;
  see Games).
- The first URL in a post or reply may render a link preview card beneath the
  text: domain, title, description and — when the target provides one — a lead
  image (issue #260). The second and later URLs stay plain links. Fetching is
  server-side only, against the same http(s) rule the linkifier applies, with
  private/loopback/link-local addresses refused, redirects re-checked at every
  hop, only the scheme's own port dialled, and size and time caps on the
  fetch. A URL is fetched at most once per revalidation window and cached by
  URL, so every post carrying it shares one card; a URL with no Open Graph
  payload is cached as "no card" the same way (a week). A signed-in view of a card
  older than that shows it and has the page fetched again behind it. When MyTuums's own link
  service is busy or unavailable nothing is learned about the link: a saved card
  is kept as it is and the URL is tried again after about a minute. One account
  can have 30 pages a minute fetched; past that a link shows its saved card or
  none. The post's stored text is never
  modified. A fetched lead image is stored in the media bucket and served
  from `/media/` like any other object, never hot-linked from the target.
  Every failure mode — a dead or refused target, a timeout, a missing payload
  — leaves the post with the plain link it always had. A moderator can purge
  a URL's card (`POST /api/v1/moderation/link-card-purges`), which removes the
  preview from every post carrying the URL and stops the URL from ever unfurling
  again. Any other card, with its image, is deleted 90 days after its last fetch;
  the next signed-in view of the link fetches it again.
- A reply is a post with a parent. Threads show the focused post, up to 20
  ancestors of context, and keyset-paginated direct replies. Beneath each
  direct reply, the thread groups the deterministic descendant branch first
  joined by the focused post's author: the path to that author's earliest
  reply is shown, then the oldest child at each later fork. Unrelated branches
  remain collapsed. Long grouped branches start with a bounded slice and
  expand in place through **Show more replies**.
- An author can delete their own post. Deletion is a tombstone, not a row
  delete: fresh feeds and profiles omit it, while its own URL and thread
  context render a stub saying its author deleted it. Its replies, its likes
  and the conversation above it are untouched. It is not a
  moderation action — no audit row, no email, nothing to appeal — and a post a
  moderator already removed cannot be deleted on top, so the author keeps the
  stated reason and the appeal link. Deleted posts are not search results, for
  the same reason removed ones aren't. Its text is erased
  [after 30 days](#content-people-deleted).
- An author can edit the text of their own post or reply. The same
  500-character trim rule as creation applies, and images are not editable —
  an edit rewrites the body and nothing else. An edited post carries a visible
  "Edited" marker with the last edit time wherever it renders. Editing never
  changes the post's timestamp, so chronological feeds and search reflect the
  new text without re-ranking or bumping the post; a ranked snapshot keeps the
  frozen order it was built with, but its pages re-check filter membership
  live, so an edit that removes the searched text or hashtag drops the item. A removed or deleted post cannot be
  edited — a removal keeps the story the author would appeal about immutable.
  A post under review stays editable: every edit records the text it replaced,
  and the moderation case view shows that history (the 50 most recent
  versions) beside the current text, so a moderator judges everything the
  author wrote rather than only what currently stands. A report also
  snapshots the post's text at the moment it was filed, and the case view
  quotes that snapshot on the report — so a rewrite cannot hide the wording a
  report was raised against, and the moderator sees exactly what the
  reporter saw without reconstructing it from timestamps. The same holds when
  the judged post is a quote: the case view shows the quoted original's edit
  history beside its current text too, so the original's author rewriting it
  after being quoted cannot hide the wording the quote amplified (the report
  snapshots cover the quoting post's text, not the original's). Editing is
  idempotent: re-sending the same text is a no-op that does not restamp the
  marker.
- Likes are two idempotent operations, `like` and `unlike`, never a toggle —
  so a retry is safe and ordering cannot invert the result. Like and reply
  counts are derived on read, not denormalised.
- Reposts (re-sharing an existing post, no added text) are the same shape:
  `repost` / `unrepost`, idempotent, with the repost count derived on read. A
  repost is an event, not a post: it has no text or images of its own, and the
  home feeds render the original post attributed to the reposter at the
  repost's timestamp. Reposting your own post is allowed and shows on your
  profile, but does not lift the post in the ranked home feeds; "reposting a repost"
  has no target — every repost action names an original post. A profile feed
  carries the author's own reposts interleaved with their posts at the
  repost's timestamp (the profile's All and Posts tabs; the Replies tab does
  not, and neither does the original author's profile — a profile shows the
  events its owner caused, never other people's amplifications of the owner's
  posts). Only top-level posts are offered the repost control: no surface the
  app ships creates a repost of a reply, so the action would never render
  anywhere (the row remains legal — the API accepts it — it is the surfaces
  that have nowhere to put it). On a card, the control is one pill that opens
  a menu offering repost or quote; on a reply — where the repost arm is not
  offered — the quote action renders as its own button instead.
- A quote is a normal post — every text and image rule applies — plus a
  reference to the quoted post, which renders embedded inside it in every
  context: feed, permalink, thread, search results and the moderation case
  view. A reply cannot also be a quote. Quotes render one level deep: a quote
  may itself be quoted, but the embedded preview carries no quote reference of
  its own, so a quote-of-quote shows the middle post's words and drops the
  card embedded in them. Quoting a reply is allowed, and its embedded card
  shows the reply without the "Replying to…" line a reply in a feed carries —
  a known gap in the embedded preview, not a rule.
- Both degrade the same way when the original goes away, decided with the
  issue: an author-deleted original renders the deletion stub in place of the
  embedded post (a repost event stays in the feed, and the quote's own text
  survives); a moderator-removed original renders the removal stub; an
  original whose author is banned or blocked reads like the author is gone —
  a quote keeps its own words with an unavailable embedded post, while a repost
  keeps the reposter's event but redacts the original author, content, media,
  counts and interactions to the unavailable treatment. A private original
  (followers-only post or private account) degrades the same way but says so:
  the quote's embedded post, the reply's parent line, and the repost's event
  all render "This post is private" instead of the generic unavailable copy.
- Bookmarks are the same idempotent pair — `bookmark` / `unbookmark` — holding
  a post for later. They are private by construction: no counts, no visibility
  to other users or to the post's author, nothing on the public profile, and
  no surface reads them but the saver's own bookmarks page. That page lists
  saved posts strictly by when they were saved, newest first, keyset-paginated;
  there are no notes, folders or orderings. Saving your own posts is allowed.
  A post deleted by its author drops off the page, a moderator-removed one
  stays as its stub, and unbookmarking a deleted post is not an error. Neither
  is unbookmarking a post whose author has since blocked the saver or been
  banned: the row is the saver's own, so a saved post can always be removed
  even once it no longer renders.
- Sharing takes a post out of the app: the share control on a post card opens
  a dialog that previews the post and offers its canonical permalink — the
  public `/post/<id>` URL — as a one-click copy (the URL row itself is also
  fully selectable for hand-copying). Copied is confirmed by a toast; a
  clipboard that refuses says so instead of posing as success, and the dialog
  stays open either way. Client-side only: no procedure, no stored state.
  Signed-out permalink viewers keep the sign-in-link treatment — the control
  is signed-in only.
- Follows are the same shape: `follow` / `unfollow`, with follower and
  following lists. A private account (issue #328, toggled in settings) does
  not gain followers directly — `follow` creates a pending `follow_request`
  instead, the owner is notified, and accepting the request converts it into
  the edge (rejecting or cancelling deletes it). The profile button reads
  Follow / Requested / Following from `viewerIsFollowing` + `hasRequested`.
- The home feeds start with ranked recommendations. **For you** (everyone),
  **Following** (you and the people you follow), and **Discover** (other people,
  including those you follow) each serve the same scorer over their own candidate
  set, frozen into a per-viewer snapshot that stays stable for 30 minutes and
  changes only through an explicit **Refresh** or expiry recovery. After that
  selection, the feed continues through the remaining eligible posts, newest
  event first. The recommendation window and 500-post scoring budget never
  limit how far back a reader can browse. New posts and reposts after the
  snapshot was created wait for Refresh. Home and Discover load more near the
  bottom of the viewport, with a Load more button for manual and keyboard use.
  There is no chronological toggle on these three surfaces. Interest outranks
  outside-network discovery, which outranks raw popularity: favorite games
  first, then likes, then the follow edge, then reposts and reply-thread
  topics, with popularity last and freshness decaying throughout. No machine
  learning — a transparent weighted score over data the app already holds
  (favorites outrank likes, which outrank follows, which outrank reposts;
  replying anywhere in a thread counts as topic interest in that thread).
  Bookmarks never feed the score. Nor does what people do on their own posts:
  liking, reposting or answering your own post changes no score and never makes
  an old post fresh again. Only a post's first five different hashtags count, so
  adding more reaches nobody else; search and the game filter still read them
  all. A repeated author is gently pushed down,
  never capped out. A viewer with no history gets a freshness/popularity
  ordering plus an optional nudge to favorite games for sharper suggestions.
  Removed or author-deleted posts never rank; if one disappears after the
  snapshot was built, the page drops it rather than stubbing it (the stub
  rules still apply on chronological surfaces, profiles, threads and repost
  events). Follows and privacy are re-checked live on every page, so an
  unfollow, a new follow, or a lock since the build changes what renders
  without moving the frozen order. An unknown, foreign, differently-scoped or
  expired snapshot is an explicit error, and an expired one recovers itself:
  the feed drops the pinned id and builds a fresh snapshot, once, without
  asking the viewer to Refresh (a snapshot that refuses while fresh renders
  the recovery card instead, so a bad state can never loop silent rebuilds).
  The chronological API list still exists underneath for the
  surfaces that never ranked — profiles, bookmarks, post search, replies —
  but the web offers no chronological switch on the home or Discover feeds.
  At 2xl and up the Home page carries a right sidebar, seated halfway
  between the centered feed column and the screen edge: For you feeds it a
  **Who to follow** module with the same snapshot-derived, live-filtered
  selection Discover serves (see below) — Following carries none, since its
  candidates are accounts already followed — and beneath it the legal links
  (the same three documents the site footer carries). Below 2xl neither
  renders: the gutter cannot seat the sidebar without stealing from the
  feed, Discover's inline module serves suggestions at every width, and the
  footer carries the legal links.
- Authors choose Public or Followers only from the visibility popover beside
  Add images in the home and own-profile composers. The trigger identifies the
  effective audience; private accounts always show Followers only, with Public
  unavailable and an explanatory note. The draft choice survives publication
  errors and resets to the account default on success. Private posts stay
  hidden from non-viewers in Discover, post search, hashtag matches and anonymous
  permalinks — direct reads return NOT_FOUND for non-viewers — and their `/media/` attachments 404
  the same way except for the author, approved followers and moderators
  inspecting a report. Private accounts themselves stay discoverable in user
  search and the typeahead — only their posts are hidden.
- Discover (`/discover`) is the ranked community reading surface — no
  composer, no scope tabs — with post search and a Filters button on top.
  Filters opens a popover containing the game picker; the selected game appears
  as a removable chip. It
  shows original posts by other authors, including people the viewer follows, with the
  **Who to follow** module above the posts (the Home sidebar shows the same
  module beside For you): the first three distinct authors
  in the frozen order, filtered live against follows and follow requests, with
  no refill until the next Refresh. Both filters narrow the same ranked
  snapshot and compose as AND: free text
  matches post text, the game filter matches `#hashtagKey` in post text
  (resolved server-side from the game's slug), and the view is URL-persisted
  (`?q=`, `?game=`) so it is shareable and the back button restores it. A
  game hashtag click lands here filtered on that game. Private posts never
  appear here for non-viewers.

## Private messages

Direct messages have one conversation per pair of users, ever — whoever writes first, the thread is
the same. Anyone signed in can message anyone except themselves and users
across a block (either direction); private accounts are messageable like
anyone else. Signing in on a new browser or device immediately restores access
to message history. Message text is stored by the service and transported over
HTTPS; there are no browser keys or message-recovery steps.

The `/messages` surface is an app pane, not a document page: it spans the
full window width on desktop, with the conversation list beside the open
thread, and it sits out the site footer.

**Message requests** are the anti-spam gate, and deliberately not a per-user
setting: a first message from someone the recipient does not follow lands as a
request — listed under Messages → Message requests, ticking no badge — until
the recipient accepts it, declines it, or simply replies (an implicit accept).
Accepting moves the conversation to the inbox; declining hides it silently and
permanently: the sender is never told, their own thread keeps working, and
messages they keep sending stay invisible to the decliner. The decliner's real
defense against that is blocking, which refuses sends in both directions.

A message carries text up to 2,000 characters — rendered with the same safe
linkification as posts — plus at most one media GROUP: up to four images
(the post images' formats and limits, prepared the same way), one
voice note (up to five recorded minutes; the composer records it through the
browser's own recorder and the server sniffs the actual container), or one
video (the same Stream upload the post composer drives, with the same local
preflight). A media-only message — a photo with no caption — is legal; a
message with neither text nor media is not. A video message lands
immediately and renders as processing until Stream finishes; a failed
processing renders as unavailable in the thread. Reporting a media message
snapshots the attachment beside the words, and the moderator's view of it is
gated on that report — media of unreported messages is reachable by the
conversation's participants only. The sender can delete their own message, after
a confirmation — a tombstone reads "message deleted", and the conversation's order
and any report evidence survive; the tombstone hides the attachments with the words,
and both are erased [after 30 days](#content-people-deleted).
Each side can hide a conversation from their own list. Hidden is not
sealed: the profile's Message action re-opens the shared history under a
banner saying the conversation is hidden, and sending a message is what
returns it to the inbox.

Unread state is per side: the header mail badge counts unread incoming
messages in inbox conversations only (requests carry their own count on the
requests entry), and opening a thread marks it read through the newest
displayed message. Live delivery rides a server-sent event stream —
`/events/messages` — that pushes thin refresh notices; a missed push loses
nothing, and the badge and open thread refetch on reconnect and focus.

Reporting a message works from the thread (tombstones included): the report
snapshots the message plus up to ten before it, moderators see that snapshot
with both parties' handles, and every sanction lands on the sender. There is
deliberately no moderator browse surface for conversations.

### Group conversations

Groups contain up to ten joined members, including the creator. Every member
can invite people, rename the group, or remove another member; there is no
owner role. Creation joins the creator and sends explicit invitations to the
others. Invitations live under Message requests without message previews or
unread-message badges. A pending invitation grants no text or media access.

Joining exposes the entire retained history. A block in either direction with
an existing member requires confirmation when joining. Group messages remain
visible across blocks after joining; direct-message blocks are unchanged.
Leaving or removal closes thread/media access and removes the conversation
from the inbox. A fresh invitation and acceptance restore the whole history,
including messages sent during the absence. Hiding is only inbox curation,
not leaving. A group its last member left is deleted
[after 30 days](#content-people-deleted). Account deletion removes that account's messages under existing
cleanup rules once the grace period ends (see
[Account deletion](#account-deletion)), but does not delete the group's other
members or history. While an account waits for its deletion it leaves the member
list and its messages read "Deleted account".

Invitations do not reserve seats; joins atomically enforce ten members. A
repeated pending invitation does not create another request or notification.
After decline, departure or removal, all inviters share a 24-hour cooldown for
that group/person. Invitation budgets count recipients across groups: ten per
hour and thirty per day per inviter. Existing invitations and memberships are
idempotent and do not consume another recipient slot. A group with no joined
members cannot accept further joins. Invitations from an
account blocked in either direction are not shown, and a group with no joined
members drops out of Message requests.

## Notifications

A like on your post, a reply to your post, a repost of your post, a quote of
your post, a new follower, a follow request against your private account
(issue #328), a moderation action on your content or account, and a video of
yours that failed processing each leave one in-app notification (eight types),
written in the same transaction as the event that caused it, and exactly once
per event: a retried like, repost or
follow mints no second notice, while like → unlike → like again is honestly
three events, not one collapsed one.

- The notifications page (`/notifications`, reached from the header bell)
  lists them newest first, keyset-paginated like the feeds, with no grouping
  or ranking. The bell carries an unread count; opening the page is what
  marks everything read. Each row can be deleted, and the header clears the
  whole inbox behind a confirmation — inbox management only, removing no
  other user's rows and no audit trail.
- A row about a post previews it (issue #281): the liked post's text — with
  thumbnails of its images — or the reply itself for a reply, as one
  truncated line under the sentence. A moderator-removed post previews
  nothing, the same tombstone rule every post surface follows; an
  author-deleted post takes its whole row away.
- A rapid burst of one kind of event from one person — like → unlike → like
  cycling — moves the badge at most once a minute: every event still appears
  on the page, still unread, but the badge counts the burst as one tick.
  Different kinds of event each tick — a like, a reply and a follow are three
  signals, not one — and moderation and follow-request notices are never
  damped: each request is actionable, so each ticks.
- Self-caused events never notify — liking, replying to, reposting or
  quoting your own post creates nothing.
- Blocks hold on both sides: a user blocked by the recipient cannot generate
  notifications for them (a block hides the author before the like, reply,
  repost or quote can happen), and a notification from someone later blocked
  stops surfacing, coming back if the block is lifted.
- Deleting a post tombstones the notifications about it — the reply that is
  gone from the feed takes its notice with it, the way the reply count
  already drops deleted replies — without deleting the rows.
- Moderation notifications appear in-app alongside the email the action
  already sends; the email flow is unchanged. They speak as MyTuums rather
  than naming the moderator who acted, and carry the action code and the
  moderator's stated reason. Reporters are told the outcome by email only.
- A repost notification points at the reposted post; a quote notification at
  the quote itself — the thing the recipient will click through to is what
  the quoter said, not their own post back. An unrepost removes nothing:
  notification rows are historical, the same deal like notifications get.
- Other actions stay silent, and the silence is decided, not
  open. Edits never notify — an edit is not an event about the recipient.
  Bookmarks never notify — they are private by design, and no emission point
  exists. Link-card fetches and purges never notify — neither is an action
  on a person, and the purge audit trail lives on the link card itself, by
  design.
- Browser push is an explicit per-browser opt-in on the notifications page:
  generic alerts with no content that open the inbox, revoked when that login
  signs out. Private messages and per-type preferences are not part of it. See
  [browser notifications](browser-notifications.md) for requirements and delivery
  limits.

## Mobile navigation

Signed-in mobile pages use a fixed bottom navigation bar for Home, Discover,
Games, and Profile. The header shows the logo image, notifications, and a compact
moderation icon for authorized roles. Global search sits between the logo and
notification bell on the same mobile header row. The Profile tab uses the signed-in user’s
avatar. The own-profile account menu provides settings, bookmarks, theme selection, and
sign-out; profiles provide a pencil button for customization. Private messages live behind the
header's mail action, not a bottom-navigation slot: the four tabs stay as they are. Page content and
consent notices clear the bottom navigation and
safe-area inset.

## Profiles and search

- The profile activity filters are All, Posts, Reply, and Quotes & reposts.
  The last selects only quotes authored by the profile owner and their own
  repost events, newest event first, with the same visibility rules and
  pagination as the other profile views. It is shareable as `?filter=shares`
  and reads `GET /api/v1/users/{userId}/posts?kind=shares`; this mode
  includes reposts without a separate `includeReposts` flag.
- A profile carries a display name, lowercase handle, bio (160 characters),
  avatar, banner, join date, follower/following counts, and earned badges. Bios
  use the same safe linkification as posts and replies. A display name, like a
  group's name, must show something and can hold no control characters or marks
  that reorder the text around it. A name that comes from a sign-in provider is
  cleaned instead of refused.
- Profiles are addressed by handle. A profile hidden by a block reads as "no
  such user"; a banned profile resolves to a suspended stub instead, without
  its authored profile fields, relationship counts or badges. A private
  profile (issue #328) still resolves for everyone — the page shows the
  header and a locked notice instead of the feed when the viewer is neither
  the owner nor an approved follower, and the follower/following lists read
  as empty for the same viewer.
- Search has three surfaces: a profile-only header typeahead (up to five
  users, plus up to three games), a full user search, and a full post search.
  User results rank handle-prefix matches ahead of substring matches; game
  results match on name or hashtag key in the catalog's popularity order.
  Text matching folds case and accents. It keeps punctuation literal and
  expands mapped letters where needed: `ecole` matches `école`, and `STRASSE`
  matches `straße`.
  Private accounts appear in user search and the typeahead like any other
  account — only their posts are hidden from non-followers.

### Badges

A profile displays a small, fixed catalog of automatically-earned badges plus
one manually-granted Founder badge, at most one tier per family, in a canonical
order (follower tier, like tier, founder, super-early, early). Badges are
public profile data, like follower counts; display names come from the
locale's message catalogue, never the API. Every badge is a permanent
achievement — a stamped `user_badge` row written the moment it is earned and
never withdrawn, so a count receding below its threshold takes no badge with
it. Tiered badges upgrade rather than combine: an account holds one row per
tiered family, and crossing the next threshold raises it — "noticed" becomes
"trendy", it does not stack beside it. The catalog and its thresholds live in
one dependency-free module shared by server and browser
(`@my-tuums/api/badges`).

- **Follower tiers** (`popular` >1k, `rising_star` >10k, `star` >100k,
  `superstar` >1M, `supernova` >10M followers): stamped inside the follow write's
  transaction by the follow that first passes the threshold, raised to the
  next tier by whichever follow passes it, and kept even if followers unfollow
  and the count recedes.
- **Post-like tiers** (`noticed` >10k, `trendy` >100k, `big` >1M, `exploding`
  > 10M, `giant` >100M likes on one post), measured by the author's most-liked
  > post: stamped inside the like's own transaction the first time a post passes
  > a threshold, raised by whichever post first passes the next one, and kept
  > even if likes recede.
- **Join badges**: `super_early_access` for the first 50 accounts,
  `early_access` for the 51st through 999th, by creation order — tiers of one
  family, so an account carries the higher of what its rank earned and never
  both. Stamped at account creation (the rank is fixed the moment the account
  exists, and the count is capped so the check costs the same forever after),
  with the join badges of earlier accounts already stamped in the data.
- **Founder** (`founder`): granted out of band to the three founder accounts
  by the committed one-off script (`pnpm db:grant:founder <username>
--environment=development`, or `preview|production` for a hosted database); no
  API, no UI, and the mechanism refuses a re-grant and refuses once three
  accounts hold it.

Not implemented: badges on post cards, staff-granted badges, and any
notification when a badge is earned.

## Linked gaming accounts

A person links Steam, Riot Games and FACEIT accounts in Settings → Account → Linked accounts, at
most three per provider. They have their own group there, apart from the accounts used to sign
in. Each link asks for consent in a dialog with an unticked box, separate
from the terms and privacy policy accepted at sign-up, so nobody who does not link
is ever asked. They sign in at the provider, and on the way back confirm the `@handle`
that gets the account; nothing is linked before that. An account somebody else linked is refused, never moved. Linking one's
own account again returns the existing link.

A new link is visible to its owner only and shares no library and no matches. For each link the owner chooses
who sees it (everyone, followers, only me). A Steam link also has a choice for its library,
one for achievements and one for game pages; a
Riot link has one for its matches and one for a public page on stats.mytuums.com, which anyone
can open. All of them start off. A FACEIT link has those two and one more for its level, Elo and numbers, which
starts on: the link itself is visible to nobody else until its owner changes that. Others see the number of games, play time
and sync state only when the library is shown. A private profile shows its
accounts to followers only.

Achievements are the number each game has and the number the owner unlocked, never which ones.
Their switch says before Save what saving agrees to, because it is a consent of its own.
Whoever may browse the library then sees the counts. They start to arrive after a
couple of minutes, as the message after Save says, and a large library takes longer. For three minutes after Save, the
owner's open pages show the first counts without a reload. Turning them off hides them at once and
deletes them within minutes, and at once from the games in the owner's posts.

A Steam link also has a switch for Dota 2 matches, off like the others and a consent of its own, which says before Save
what saving agrees to. Ranked and unranked matches are then read from Steam, and only the owner sees them until "Show matches", which cannot be
turned on without it, is on too. Turning Dota 2 off turns that off as well, hides the matches at once, deletes them within minutes, and at once from the
owner's posts. The switch is missing while Dota 2 is closed in MyTuums-Gaming, except for someone who has it on.

The owner can ask for a sync, which Gaming allows every 15 minutes, and can unlink at any
time: the synced data is then deleted, and an account linked again starts with its settings off, "Show on game pages" included. A library that stays private on Steam is deleted after
7 days, or 8 if Steam cannot be read; the link and the Steam name stay until the unlink. Unlinking also removes the
account's matches or games from the owner's posts. A ban or a pending account deletion pauses
syncing, and the account purge unlinks. If Gaming is down, profiles still list the
linked accounts, without their data.

Gaming accounts sit beside the profile, under the favorite games, and never among
the tabs of its posts. On a narrow screen both come between the profile header and
the posts. A profile with no account to show the viewer has no such section. Each Steam
account has a card with its name, number of games, play time when Steam shows it, and any achievements unlocked, or
the reason its games cannot be shown. The card opens the library in a dialog, sorted by play time, last
played, name or, when any is unlocked, by how complete the achievements are, searched by name, or narrowed to the games MyTuums has a page
for. Those link to their page and use its cover; any other game has a local
placeholder, never a picture from Steam. The address names the open library, so
going back from a game returns to it. Links to the former Steam tab open the posts.

On a game's page, someone whose linked Steam accounts have that game sees "Your accounts": one line
per account with its play time and, when achievements are on, how many they unlocked. The account's
name shows only when several have the game, and the heading then says "Your Steam accounts". Without either number the line says "In your library", never
"Never played", because Steam can hide the play time. Nobody else ever sees this section, and the owner sees it
whatever the account shows others. It is missing when no account has the game and while Gaming is down.

Last on a game's page, "People you follow who own this game" names up to 12 of them, most played first, and
counts the others. Each has their MyTuums name, handle and picture, the play time and, when their achievements are
on, how many they unlocked, or "In their library" without either number. Their Steam name never shows. Someone with several Steam
accounts is one line, for the account they played most. Only people who turned on "Show on game pages"
appear. That switch is off by default, says before Save what saving agrees to, and can be turned on only while the
library is shown. They must also show that account and its library to the reader, who has to follow them: a pending
request is not enough. Turning it off, a block, a ban or the end of the follow hides them at once. Only the reader sees
this list. It is missing when nobody is in it and while Gaming is down. It checks at most 200 Steam accounts that
may appear, those of the latest follows first. When there are more, the line that counts the others ends in "+",
as in "and 188+ more"; without that line there is no "+".

Each Riot account has a card with its Riot ID and its games, linked to their public page when
there is one. The card opens the recent League of Legends and Teamfight Tactics matches of that
account alone in a dialog, narrowed to one game if wanted. On somebody else's profile, a viewer
who linked a Riot account too has a second tab, "Played together": the matches the two people
were both in, on the same team or not. It counts every Riot account whose matches the owner shows and all
of the viewer's, so it is the same whichever card opened it.

Each FACEIT account has a card with its nickname, its Counter-Strike 2 level, Elo and region, how many matches it played, and its
win rate, headshots and K/D. The card links to its public page on stats.mytuums.com when there is one, and opens its recent CS2 matches in the
same dialog, "Played together" included. Each match has its map, score, kills, deaths, assists, headshots, MVPs, damage
per round when FACEIT gives it, and a link to FACEIT's page of it. After a draw nothing says whether two people played on the same team, because
FACEIT does not tell. The level is a word, "Level 8", never FACEIT's icon, and "Data from FACEIT." stands
beside the data. While FACEIT linking is closed, Settings says "Coming soon" to whoever tries.

A Steam account with Dota 2 on has a second card, named "Dota 2", beside the one of its library: wins among the last 50 matches at most, the average kills,
deaths and assists, and the three most played heroes. It opens the matches in the same dialog, "Played together" included, for a viewer
who has Dota 2 on too. Each match has the hero, result, kills, deaths, assists, last hits, denies, gold and experience per minute, side, mode,
length and date, and says "Ranked" when it was. There is no rank, because Valve gives none, and no picture. "Data from Steam." stands beside the
data. When Steam keeps the matches private, the card tells its owner alone, and which setting of Dota 2 to change; the matches already stored
are deleted at that reading, and those in posts stay.

On the page of Counter-Strike 2, "Your accounts" also has a line for the reader's own FACEIT account, with its level and Elo or, without them, how
many matches it played. It never says "0 hours" or "In your library", which only Steam knows.

Someone with a linked FACEIT account can add one of their CS2 matches to a post under the rules of a Riot match below, and someone with Dota 2 on
one of their Dota 2 matches.

Someone with a linked Riot account can add one of their own matches to a post, a reply or a
quote, beside a text or images and never beside a video. The post and its quotes show the
champion or the traits, the result and the main numbers. If the match can no longer be
posted, it leaves the composer and the text stays.

Someone with a linked Steam account can add one of its games in the same way, in place of a match.
The list says in full, above the games, what choosing one agrees to: a copy of its name, the play time and,
if Achievements is on, the number unlocked, for everyone who can see the post, even when the account
or its library is hidden. The Steam name never shows. The card links to the game's page when MyTuums
has one, uses its cover or a local placeholder, and says when the numbers were read. Without either number it says "In library".

Settings, its Riot linking dialog, the matches dialog, the composer's match picker and the legal notice carry Riot's
disclaimer.

## Games

- The game directory is the app's public catalog of games, ranked by a
  current Twitch popularity snapshot and hydrated from IGDB by a daily job,
  and seeded from a committed fixture in dev, CI and e2e. It
  lives at `/games` (the hub, a cover grid with a filter bar and five
  sorts: popularity, upcoming, A→Z, release year, most favorited) and
  `/games/{slug}` (one game's page: cover, name, summary, release year,
  genres, platforms, and a public favorites count). Both are open to
  signed-out visitors. A signed-in reader's own Steam numbers, and the people
  they follow who own the game, can join the page ("Linked gaming accounts").
- The upcoming sort lists unreleased games only (TBA or future release),
  most-wanted first by IGDB hypes — the pre-release "want" count. The daily
  job pulls the top hypes beside the Twitch snapshot, so the shelf stays
  current without a second catalog. That count is used for ordering only;
  game cards show the name and available release year without the IGDB count.
- Every game the catalog has ever tracked stays listed — a game that drops
  out of the popularity scan keeps its row and its last-known rank, so a
  page that once resolved always resolves. When IGDB gives a slug to another
  game, that page shows the game IGDB names now, and the previous one moves to
  `/games/<slug>-<igdb id>`.
- Games surface in search alongside people and posts: the header typeahead
  offers up to three games (name or hashtag-key match, popularity order),
  and `/search` carries a Games section.
- A hashtag that matches a game's hashtag key shows the game's card on hover
  (cover, name, year, favorites count, link to the game page) and links to
  Discover filtered on that game (`/discover?game=slug`) — everywhere post
  text renders (feeds, threads, search). The link is decided by a per-batch
  map the server computes beside each page of posts; a tag the catalog does
  not answer keeps its original post-search link. While writing, the composer
  suggests the catalog's full key for a partial or abbreviated tag (`#wow` →
  accept `#worldofwarcraft`).
- A signed-in user can favorite a game from its page — a public stamp, not a
  private save: the count on the game page is public, and the user's profile
  carries six favorite covers: a compact horizontal strip above the feed on
  mobile and a three-column, two-row grid beside it on desktop. A small
  “See more” button opens a scrollable popover with game links and
  pagination through the complete list, newest first. Empty profiles offer
  a link to `/games`, with an invitation to favorite games on your own profile.
  Favorites are visible to every signed-in viewer — except on a private
  profile, where the rail hides from non-followers like the follow lists do.
  The directory's fifth sort orders games by that count. Sort options stay on
  one horizontally scrollable row.

## Media

- Posts, replies and quotes may contain one video or up to four images; mixing
  them is refused. Videos accept MP4, MOV and WebM up to 100 decimal MB and five
  minutes, at most 60 fps and oriented dimensions fitting 1920×1080 or 1080×1920.
  The composer inspects a selected file's duration, dimensions and encoded frame
  rate locally before creating any upload or contacting the provider, refusing
  with a specific localized reason; a file whose properties cannot be read is
  refused rather than uploaded blind. Actual formats/codecs and decoded frames
  are validated server- and provider-side too; scaling cannot make
  an oversized input acceptable, and the local preflight is a cooperative early
  refusal, not the enforcement boundary. The provider enforces the duration cap
  at upload creation, but Cloudflare Stream does not report a source clip's
  encoded frame rate, so the 60 fps limit is only observable through the
  composer's local container read.
- The composer's Add media button opens one dialog for images or a video. A
  selection can contain up to four images or one video, never both. Separate
  subtitle files cannot be uploaded.
- Selected videos have a local preview before posting, including while uploading.
  Native controls provide play/pause, seeking and volume; previews never autoplay.
  A browser that cannot play the original file shows a message without blocking
  upload or submission. Previewing adds no server processing or media transfer.
- Video selection uploads with progress, cancellation and recovery from brief network
  interruptions. Submission remains explicit. After submission, an author-only
  pending card survives navigation/reload; it has no public post link or counters.
  A ready video publishes automatically.
- A terminal failure removes the pending draft and produces exactly one durable,
  link-free notice: “Your video couldn’t be processed, so your post wasn’t
  published. Please create a new post to try again.” There is no failed-post archive.
- Playback provides adaptive 360p/720p/1080p where the source supports them,
  without upscaling; higher renditions preserve source rates up to 60 fps.
  The custom player includes play/pause, seek, mute/volume, quality, speed,
  fullscreen and picture-in-picture where supported, captions on existing videos
  that already have them, and timeline previews. At most one visible video autoplays, always
  muted; scrolling offscreen pauses it. Autoplay can be disabled in Preferences.

Images use the environment's private R2 bucket. Local development uses its
isolated persistent bucket; preview and production each bind their own bucket.

- Accepted types are WebP, PNG, JPEG and GIF, decided by sniffing the bytes —
  never by the declared content type — with per-slot size limits and a
  50-megapixel ceiling. GIF is the only animated format: animated PNG and WebP
  files are refused, because nothing limits how many frames they unpack to.
- Avatars and banners are stored as a pair: the browser uploads a
  display-sized variant plus the untouched original, sharing one identifier.
  The variant is a WebP, or in a browser that cannot write WebP, such as Safari,
  a JPEG from a JPEG and a PNG from anything else. An animated GIF is cropped and
  re-encoded frame by frame. The original keeps whatever metadata it arrived with, so a
  picture can be refitted or re-cropped later without lost pixels; only its
  owner can read it.
- The banner crop editor centers a fixed outline around the actual 3:1 region
  that will be stored, with the wider source context visible around it.
  Dragging moves the image beneath that frame and scrolling zooms it; zoom-out
  stops when the selected region reaches the source's full width or height, so
  the stored banner never contains letterbox bars.
- A post or reply can carry up to four images. A photo of up to 25 MB can be
  picked, HDR photos from iPhones included: the browser re-encodes it to at most
  5 MB and 4096 px per side, in the same formats as a profile picture's variant.
  A GIF of up to 5 MB is posted with its frames, timing and loop count unchanged;
  only one with a side over 4096 px is re-encoded. No original is kept, and the
  stored image carries no camera/GPS (EXIF) metadata, comment or XMP block (issue
  #207). Clicking an attachment opens it in an in-app full-size viewer — the
  same accessible dialog profile pictures use — rather than navigating to its
  storage URL.
- While images are being prepared, the post and message composers say which one
  they are at ("Preparing image 2 of 3…") and offer Cancel. Cancelling, closing a
  quote, signing out or leaving a conversation stops the work. Leaving the page
  does not stop it for a post or reply: the draft is kept, and its images join it.
- Replacing or removing a profile image is atomic at the database boundary:
  the new objects are written first, the profile's references swap in one database
  transaction, and only then is the superseded pair cleaned up. Failed cleanup is
  retained for retry.
- Images are stored as relative `/media/<key>` paths and served through the
  application Worker after a per-viewer authorization check. Public-post media
  can be viewed without a session when the post itself is visible signed out.
- A link preview's lead image lives under `link-cards/<uuid>.<ext>` and is
  public to every viewer: it is web content this app mirrored into
  its own bucket, owned by no user, and validated from its bytes before
  storage exactly like an upload. It goes when its card does, 90 days after
  the last fetch.

## Locale and theme

- English and French, compiled from `apps/web/messages` by Paraglide. The
  locale lives in a cookie that governs both client copy and server-side auth
  error messages, so one choice covers the whole app.
- Light and dark themes, persisted locally and applied before first paint.
- Legal pages (`/privacy`, `/terms`, `/mentions-legales`) are localized like
  everything else; the French text of `/mentions-legales` is the legally
  authoritative filing.
- Each release carries English and French release notes. The version in the
  footer opens the running release's notes, signed in or out. Closing them
  counts as having seen that release when signed in.
- A release marked as announced also opens its notes by itself, once per
  device, for a signed-in person whose device has seen an older version. Quiet
  releases after it do not hide it. A signed-in person's new device records the
  running version and stays quiet; a signed-out visit never shows the popup and
  stores nothing. Dismissal is local to the device, and a rollback never
  replays older notes.
- **Google Analytics 4 is configuration-dependent and opt-in.** Unless
  `VITE_GOOGLE_ANALYTICS=enabled`, no banner or analytics code runs. When
  enabled, every signed-in and signed-out surface offers equally prominent
  accept/refuse choices and remembers either choice on that device for at most
  six months. Cloudflare provides the Zaraz runtime from the same origin;
  acceptance enables only its consent-bound GA4 action, while refusal emits no
  analytics event. The browser never loads Google's analytics script. The footer
  and account settings can reopen the choice at any time; refusing changes no
  product behavior.

## Blocks

A block is a user's own tool, not a moderation action, and it is private —
the blocked person is never told.

Blocking is mutual in effect: neither party sees the other's posts, replies or
profile; follows are deleted in both directions; and the blocked user can no
longer follow, reply to, or report the blocker. Reporting a _post_ across a
block is still allowed — the block hides the author from the viewer, not the
evidence from the moderators. Blocked users are managed from the account
settings page.

## Moderation

Four roles form a strict hierarchy: `user` → `moderator` → `staff` → `admin`.
A role can only be granted or revoked by someone strictly above it.

- **Reporting.** Any signed-in user can report a post or a user with one
  reason code. Post reasons: spam, harassment, hate speech, misinformation,
  self-harm, illegal content, NSFW. User reasons: spam, harassment,
  impersonation, underage. Self-reports are refused. A post report snapshots
  the post's text as it stood when filed, so the reported wording survives
  any later edit; a repeat report refreshes the case's clock and, if the text
  changed, keeps the first text reported beside the latest, shown as `[1]` and
  `[2]` in the case. Versions in between are in the edit history only.
- **Queue.** Moderators see unresolved reports grouped by target, merged with
  every independently open appeal, newest first. Their own cases are left out:
  reports about them, their posts or their messages, and appeals they opened.
  Resolving a case marks it actioned or dismissed.
- **Moderator powers.** Remove and restore posts; suspend users for a fixed
  term between one hour and one year. A moderator may extend a live suspension
  but cannot lift or shorten it directly; an expired suspension does not count.
  Overturning an appeal does lift it, and nobody may review an appeal against
  their own action.
- **Staff powers.** Everything a moderator can do, plus lifting or shortening a
  suspension directly, permanent bans and unbans, granting and revoking
  roles, the team view and the audit log.
- **Notification.** Every moderation action on a user's content or account
  emails the affected user with the reason the moderator wrote — including
  when an action is undone — and leaves an in-app notification saying the
  same thing on their notifications page. A removal, suspension or ban email also
  says that a person decided, whether it followed a report (one open at that moment
  about the post or, for a sanction, one open about the account, its posts or its
  messages, or actioned by a post removal still in force)
  or our own initiative, that it rests on section 5 of the Terms and possibly the
  law, how long the appeal link works, where to write afterwards, and that courts
  remain open. It never says who reported, how many did or what they chose.
- **Telling the reporters.** Everyone whose open report a removal, suspension, ban
  or dismissal closes gets one email with the outcome: action was taken, or none was
  needed. The first never says which action or why; the second can carry the note the
  moderator wrote for them. A suspension or ban closes reports
  about the account only; those about its posts and messages stay open until decided.
- **Nine recorded action codes:** `post_removed`, `post_restored`,
  `user_suspended`, `user_unsuspended`, `user_banned`, `user_unbanned`,
  `role_changed`, `case_resolved`, `appeal_resolved`.

## Appeals

Four actions are appealable — post removal, suspension, ban, and role change —
because each has a defined inverse.

An appeal is opened one of two ways: from the link in the notification email,
which works **signed out** (a banned user cannot sign in) for 7 days, or from a signed-in
author's removed-post stub. Before showing the form, the page checks whether
the decision can still be appealed: a link that is expired, already used, or
about a decision since undone or replaced says so at once, before anyone writes
an appeal. If the check itself fails (no connection, maintenance, too many
requests), the form shows anyway, and submitting decides. A `?postId` link opened
signed out shows the form too, and asks to sign in only on submitting. A signed-in
appellant is shown the post being appealed — its original text, its images and
the stated reason — above the form; signed out, the form stands alone, because a
removal notice describes a post only its author may see. The removal email itself
names the post the same way: it quotes the text, counts the images, and for an
image-only post says so rather than quoting nothing. The appeal lands in the
moderation queue labelled as such, and is reviewed by any moderator **except the
one who took the original action, the appellant themselves, and anyone who does
not outrank the account concerned**. Overturning an appeal applies the inverse action, which —
like any action — emails the user. An appeal's own text is between 10 and 2000
characters; the page and the server count the minimum the same way, so 😀 is one
character, not two. If a moderator reverses the contested action directly, the appeal
closes as `reversed` and leaves the queue; the inverse action still emails the
affected user, but the appeal is not recorded as having been reviewed. If a
newer moderation action replaces the contested action, the appeal closes as
`superseded` without review fields; the newer action is the one that remains
available for appeal. A suspension and a permanent ban are one sanction family
for this purpose, while a role-change appeal remains independent. A post
appeal whose author then deletes the post closes as `withdrawn` — the author
is the appellant, so deleting the contested post ends the grievance; no review
fields are filled and nothing was undone.

## Glossary

These definitions are normative: the code cites them, so change a definition
only alongside the behaviour it describes.

**Role** — a permission tier held by an account, set by someone strictly above
it. Every account has exactly one; `user` by default. _Avoid:_ rank,
clearance.

**Moderator** — the `moderator` role. Works the queue: resolves reports,
removes and restores posts, applies timed suspensions (and may extend one, never
shorten it directly), reviews appeals it did not decide. Cannot appoint or
demote anyone, lift a suspension directly, or ban permanently; overturning an
appeal does lift it. _Avoid:_ mod, helper.

**Staff** — the `staff` role. Everything a moderator can do, plus lifting or
shortening a suspension directly, permanent bans, managing moderators, the team
view and the audit log. _Avoid:_ admin, supermod.

**Admin** — the `admin` role, the top of the hierarchy: everything staff can
do, plus managing staff. _Avoid:_ owner, superuser.

**Report** — a complaint about one post or one user, tagged with exactly one
reason. Requires a session. One row per (reporter, target): a repeat report
refreshes the timestamp and keeps the first reason and text, which reopens a resolved
case rather than creating a second one. _Avoid:_ flag, ticket, complaint.

**Block** — a user's private, silent severing of their relationship with
another user, in both directions. Not a moderation action. _Avoid:_ mute (a
different thing), shadowban.

**Message** — one row inside a conversation: text up to 2,000 characters,
rendered with the same safe linkification as a post, beside at most one media
group (up to four images, or one voice note, or one video). A sender's
deletion is a tombstone ("message deleted"), never a row delete, and it hides
the attachments with the text, which are erased
[after 30 days](#content-people-deleted). Reportable from the thread; reports carry the
message plus its bounded context (attachments included) to moderation.
_Avoid:_ DM (the whole feature), chat.

**Voice message** — a recorded audio note sent as a message's single media
group, up to five recorded minutes. Captured by the composer through the
browser's recorder; the server sniffs the container and stores the recording
length as the client's declared measurement, bounded by the byte cap.
_Avoid:_ audio (generic), memo.

**Conversation** — a direct thread or a named group of up to ten joined members.
A direct thread is created idempotently by the first message and shared
whichever of its two participants wrote first. A group has equal members and
requires explicit invitation acceptance. _Avoid:_ thread (the reading view),
channel.

**Message request** — a first message from someone the recipient does not
follow, waiting under Message requests until accepted, declined, or answered.
Never ticks the unread badge; declining is silent and permanent for the
decliner. _Avoid:_ pending chat, invite.

**Removed post** — a post whose content is hidden by a moderation action while
the row remains. It renders as a stub, its replies stay visible, and restoring
it brings the content back. Removal is never a hard delete. _Avoid:_ deleted
post (that is the author's own act — see below), purged post.

**Deleted post** — a post whose author took it down themselves. Like a removal
it is a tombstone rather than a row delete, but fresh feeds and profiles omit
it; its own URL and thread context render the stub. It is not a moderation
action: nothing is audited, nobody is emailed, there is nothing to appeal, and
it cannot be restored; its text is erased
[after 30 days](#content-people-deleted). A post of a purged account that others replied to is the
same tombstone with no author at all ("Deleted post"; see
[Replies by other people](#replies-by-other-people)). _Avoid:_ removed post,
withdrawn post.

**Edited post** — a post whose author rewrote its text after publishing. The
row carries the last edit time and every surface renders an "Edited" marker;
the creation timestamp never moves, and an edit leaves an existing ranked
snapshot's order unchanged. A subsequent Refresh can score the new text. Each
edit records the text it replaced; that history is visible to moderators in
the case view, never on public surfaces. A removed or deleted post cannot be
edited. _Avoid:_ updated post, revised post.

**Repost** — a user re-sharing an existing post to their followers, with no
added text or images. An event about the original, not a post of its own: the
feed renders the original attributed to the reposter. Idempotent as a pair
(`repost` / `unrepost`). _Avoid:_ retweet, boost, share.

**Discover** — the ranked community feed at `/discover`: top-level
posts by other authors, including people the viewer follows, ordered by the shared
ranked scorer, with the search and game filters composing as candidate
filters and a Who-to-Follow module above the posts. Ranked-only: it has no
chronological mode. _Avoid:_ global feed, explore.

**Rank snapshot** — one viewer's frozen ranked ordering for one scope and
filter set: ordered post IDs with repost attribution, never content, stable
for 30 minutes and resumable by cursor. After its ranked selection, the same
cursor continues through the remaining eligible posts chronologically,
excluding the selection's IDs and events newer than the snapshot. Follows, blocks, bans, privacy,
tombstones and filter membership are re-checked live on every page; an
unknown, foreign, mismatched or expired snapshot id is an explicit error,
and expiry on a resumed snapshot self-recovers client-side by dropping the
id and building fresh. _Avoid:_ ranking cache, feed cache.

**Game directory** — the public catalog of games at `/games`, ranked by a
current Twitch popularity snapshot, hydrated from IGDB, and never shrunk: a
game that leaves the popularity scan keeps its row
and its last-known rank. Each game has a page (`/games/{slug}`) carrying
strictly game data — no post feed. A slug can move to another game when IGDB
moves it. _Avoid:_ games list, IGDB database.

**Hashtag key** — a game's resolution key: its name lowercased with every
non-alphanumeric character stripped (`Baldur's Gate 3` → `baldursgate3`).
Assigned once and never rewritten — when two games collide, the later one
takes a release-year suffix (`doom2016`). Distinct from the slug, which is
the URL shape (`baldurs-gate-3`). A post hashtag equal to a key resolves to
that game's page; anything else stays a post-search link. _Avoid:_ tag id,
game handle.

**Game favorite** — a user's public stamp on a game: the count is public on
the game's page, and the user's profile shows their favorited games to every
signed-in viewer — except on a private profile, where the rail hides from
non-followers. Idempotent as a pair (`favorite` / `unfavorite`), newest
stamp wins the rail's order. The deliberate opposite of a bookmark's
privacy. _Avoid:_ like, save, wishlist.

**Share** — the post-card control that opens the share dialog: the post
previewed, its canonical permalink offered for copy, the copy confirmed by a
toast. Not an in-app redistribution, not an event, nothing stored
server-side. "Share" in the interface always means this; a repost is a Repost.

**Quote post** — a normal post that references another post, which renders
embedded inside it. Carries every post rule; a reply cannot also be a quote.
The embedded card renders one level deep: a quoted quote loses its own
embedded card. _Avoid:_ quote tweet, comment with quote.

**Moderation action** — any act by a moderator, staff member or admin that the
audit log records. Every one of them emails the affected user, including
undos. _Avoid:_ admin action, staff action.

**Suspension** — a moderation action that bars sign-in (sessions revoked) and
hides the user's content app-wide while active. Timed: between one hour and
one year, expiring on its own. _Avoid:_ lockout, shadowban.

**Ban** — a permanent suspension. Content stays hidden until it is lifted.
_Avoid:_ lifetime suspension, permaban.

**Audit log** — the append-only record of every moderation action: who did
what to whom, when, and why. Readable by staff and admin only. It is the
evidence behind appeals and the review of a moderator's work. An entry is
deleted 12 months after its decision unless an appeal is open or a ban or
suspension it records is still in force ([Moderation records](#moderation-records)).
_Avoid:_ action history, moderation log.

**Appeal** — a request by the affected user to reconsider a moderation action.
Opened from the notification email or a removed-post stub, reviewed by any
moderator except the one who acted. _Avoid:_ dispute, complaint.

**Notification** — one in-app notice of something that happened to you: a like
on your post, a reply to it, a repost of it, a quote of it, a new follower or
follow request, a moderation action on your content or account, or one of your videos failing
to process. Newest first on `/notifications`, unread until the page is opened.
One per event, never one per retry. Everything but moderation notices falls
out of the page and the badge together once it is older than ninety days;
moderation notices are kept. _Avoid:_ alert, ping, message (a separate private-conversation term).

## Further reading

- [architecture.md](architecture.md) — how each of these is implemented.
- [security.md](security.md) — what is public, what is gated, and why.
