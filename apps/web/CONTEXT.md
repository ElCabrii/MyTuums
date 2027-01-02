# apps/web context

## Responsibility

The React 19 + Vite SPA: every page, every piece of client state, and all
translated copy. It talks to the API through the generated REST client
(`/api/v1`) for every API area, and to better-auth through its React client. In production the server serves this
app's build from the same origin.

## Start here

| File                     | Why                                                                |
| ------------------------ | ------------------------------------------------------------------ |
| `src/lib/store.ts`       | The one Jotai store, and why it is hydrated at module scope.       |
| `src/lib/api-types.ts`   | The shared response types and the retry rule.                      |
| `src/api/rest-dates.ts`  | Where REST's ISO date text becomes `Date`, for every REST payload. |
| `src/atoms/post-feed.ts` | The house style for a server-data atom family.                     |
| `src/routes/__root.tsx`  | App chrome, the session gate, and the no-flash first paint.        |
| `src/main.tsx`           | Where the single router, store and QueryClient are wired together. |

## Change map

| Intent                                                      | Primary                                                                                                                                                                                                                                                                                       | Also touch                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| ----------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Add a page                                                  | `src/routes/<name>.tsx` (thin wrapper)                                                                                                                                                                                                                                                        | the page body in `src/components/`; the signed-out allowlist (`isSignedOutPath`) if it must work signed out; a stub in `src/test/route-tree.tsx` (checked by the canonical inventory test in `route-tree.test.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Add client state                                            | `src/atoms/<concern>.ts`                                                                                                                                                                                                                                                                      | its `.test.ts` sibling                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                            |
| Read server data                                            | a new `atomWithQuery` / `atomWithInfiniteQuery` in `src/atoms/`                                                                                                                                                                                                                               | `src/lib/query-definitions.ts`; `src/lib/api-types.ts` for response types                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Change a REST-backed surface (every API area)               | `src/lib/query-definitions.ts` + the atom                                                                                                                                                                                                                                                     | `orval.config.ts`, then `pnpm --filter @my-tuums/web api:generate` after `pnpm openapi:generate`; `src/api/rest-client.ts` owns cookies and `RestApiError`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Add a mutation with optimism                                | `src/atoms/<concern>.ts`                                                                                                                                                                                                                                                                      | use `beginFollowPatch` / `beginPostPatch` in `src/lib/follow-cache.ts` / `post-cache.ts` — they own their cache inventory, cancellation and snapshot; roll back via `restoreFollowCaches` / `restorePosts`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Add a UI component                                          | `pnpm --filter @my-tuums/web exec shadcn add <component>`                                                                                                                                                                                                                                     | never hand-write into `src/components/ui`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| Change where personal data is stored or who processes it    | `messages/*.json` `legal_privacy_sharing_*`, `legal_privacy_transfers_*`, `legal_notice_s3_*` and `legal_privacy_updated`                                                                                                                                                                     | name the processor, its DPA and the hosting entity in both locales in the same PR                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Add or change copy                                          | `messages/en.json`, `messages/fr.json`                                                                                                                                                                                                                                                        | recompile; never touch `src/paraglide`. Names and free text a person wrote go in as `\u2068{value}\u2069`, so Arabic and Hebrew keep their order inside the sentence. On an element of their own they take `dir="auto"`, plus `text-left` on one line of a list row or `w-fit` on several, or Arabic text jumps to the row's far side                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |
| Router-touching behaviour                                   | `src/hooks/`                                                                                                                                                                                                                                                                                  | never an atom — see the invariants                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| Change an auth flow page                                    | `src/routes/` + `src/atoms/auth.ts`                                                                                                                                                                                                                                                           | `src/lib/auth-validation.ts` (form policy only — the rules live in `@my-tuums/auth/rules`)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                        |
| Change the legal consent gate                               | `src/atoms/legal-consent.ts`, `src/components/legal-consent-dialog.tsx`                                                                                                                                                                                                                       | `LEGAL_VERSION` in `@my-tuums/auth/rules`; `e2e/support/users.ts` seeds consent for every fixture                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| Add release notes                                           | `changelog/`                                                                                                                                                                                                                                                                                  | `src/build/changelog.ts` compiles the current and latest announced notes; `src/components/changelog-dialog.tsx` owns display                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| Add a moderation surface                                    | `src/atoms/moderation.ts`, `src/components/moderation/`                                                                                                                                                                                                                                       | `src/hooks/use-require-role.ts`; `src/lib/query-definitions.ts` and `src/api/rest-dates.ts` for its REST reads                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Change a public route's crawler head                        | `apps/server/src/public-heads.ts` (server half), this app's `index.html` marker block                                                                                                                                                                                                         | keep the title/description copy in step with `src/lib/document-head.ts` and `messages/en.json`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Change the notifications surface                            | `src/atoms/notifications.ts`, `src/components/notifications-page.tsx`                                                                                                                                                                                                                         | the unread badge on the header bell (`src/components/header.tsx`); the per-type copy in `messages/`                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Change private messages                                     | `src/atoms/messages.ts`, `src/components/messages-page.tsx`, `src/components/message-thread.tsx`, `src/components/message-requests-page.tsx`                                                                                                                                                  | the thread families sweep in `src/atoms/session-teardown.ts`; the subscription in `src/hooks/use-message-events.ts` (invalidation-only — payloads stay in the Postgres-backed REST routes; dates revive in `src/api/rest-dates.ts`; every (re)connection refreshes all message queries, each event refreshes only its conversation's thread plus the lists it can change, and a stream closed by an HTTP error is recreated after 5 s, doubling to at most 5 minutes, with the backoff reset on a successful open); the badge on the header mail action                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Change a ranked feed (order, refresh, suggestions, prompts) | `src/components/ranked-feed.tsx`, `src/components/who-to-follow.tsx`, `src/atoms/post-feed.ts` (snapshot pinning, `refreshRankedFeedAtomFamily`)                                                                                                                                              | `src/lib/ranking.ts` (the `ranking` readers, the expiry matcher); `src/lib/query-definitions.ts` (`isRankableFeedParams`, the ranked key segment); `src/lib/follow-cache.ts` (suggestion-row sweeps)                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| Change linked gaming accounts                               | `src/atoms/gaming.ts`, `src/components/settings/gaming-accounts.tsx`, `src/components/gaming-callback-page.tsx`, `src/components/steam-library.tsx`, `src/components/match-list.tsx`, `src/components/riot-matches.tsx`, `src/components/cs2-matches.tsx`, `src/components/dota2-matches.tsx` | the profile's cards: `src/components/profile-gaming-rail.tsx`, `src/components/steam-account-card.tsx`, `src/components/matches-account-card.tsx` (what Riot, FACEIT and Dota 2 share), `src/components/riot-account-card.tsx`, `src/components/faceit-account-card.tsx`, `src/components/dota2-account-card.tsx`; a game's page: `src/components/game-personal-accounts.tsx`, `src/components/game-followed-players.tsx`; a match or a game in a post: `src/components/composer-card-dialog.tsx`, `src/components/composer-steam-games.tsx`, `src/components/post-steam-game-card.tsx`; `src/lib/gaming-error.ts` (one sentence per `details.reason`); the consent texts (`settings_gaming_consent`, `settings_gaming_consent_riot`, `settings_gaming_consent_faceit`) with `GAMING_CONSENT_VERSION`, `settings_gaming_achievements_consent` with `ACHIEVEMENTS_CONSENT_VERSION`, `settings_gaming_dota2_consent` with `DOTA2_CONSENT_VERSION`, and `settings_gaming_game_pages_consent` with `GAME_PAGES_CONSENT_VERSION`, in `packages/api/src/gaming-accounts.ts`, and `composer_steam_consent` with `STEAM_GAME_CARD_CONSENT_VERSION` in `packages/api/src/steam-game-card.ts`; `legal_privacy_*steam*`, `legal_privacy_*riot*` and `legal_privacy_*faceit*` in both locales |
| Change the badge surfaces                                   | `src/components/profile-badges.tsx`                                                                                                                                                                                                                                                           | the catalog ids/tiers come from `@my-tuums/api/badges` (never restated); the localized names in `messages/` are keyed by badge id                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                 |

## Invariants

- **`/native/authorize` is a consent page, not a login page.** The server page
  gate sends a signed-out visitor through the normal `/login` and back, so every
  method works and the app never sees a credential. The page validates with
  `@my-tuums/auth/native` (the server's own rules), shows Allow/Cancel and never
  offers a button for an invalid request; Allow posts to
  `/api/v1/native/authorizations` and follows the redirect the server builds,
  Cancel redirects with `error=access_denied`. `src/components/settings/sessions-section.tsx`
  lists every login (browsers and native apps) and ends one by token. Better Auth
  refuses `list-sessions` on an old browser login (`SESSION_NOT_FRESH`); the card
  answers with a "Sign in again" prompt (`use-sign-in-again.ts`, shared with the
  consent page), never an empty list. Unlinking a provider and adding a passkey
  can hit the same refusal: their atoms store the `SESSION_NOT_FRESH` code in
  `authErrorAtom` (`authErrorTextOf`), and the settings banner shows the same
  action. The settings tab lives in the URL (`/settings/account?tab=security`,
  Account is the plain default), so that sign-in returns to the tab it left. A
  tab mounts on its first visit and then stays, so a half-typed form survives a
  switch. Closing the browser's passkey prompt is not an error: the client passes
  on WebAuthn's own codes, which `isPasskeyPromptDismissed` reads.

- **An emailed address-change link does nothing until the person clicks.**
  `/settings/email` (`src/components/email-confirm-page.tsx`) reads `token` and
  `step=approve` once from `window.location`, removes them from the address bar, names
  the signed-in `@handle` and waits for Approve or Confirm. Approve appears only once
  `approvalLinkCheckAtom` has read the new address, which the page shows. Signed out, the server page
  gate sends the person through `/login` and back with the query kept, so the path is
  not in `isSignedOutPath`. The confirmation skips the auth client, so its atom calls
  `refreshSession()`. `src/components/settings/email-section.tsx` asks for the change and
  never shows a placeholder address (`isPlaceholderEmail`).

- **Account deletion lives in Settings → Account.** `delete-account-section.tsx`
  is the danger-zone card and its dialog (typed handle, or the email before a
  handle exists); `src/atoms/account-deletion.ts` holds the state, the one write and
  the "deletion was cancelled" notice (a toast read from the one-use cookie the
  cancelling sign-in sets). A login over ten minutes old sends the person through
  `/login` and back, like the native consent page; after success the dialog ends
  in a full page load because the account has no session left. A moderator,
  staff member or admin sees "Hand back your moderation role first" instead of
  the form (known from the role, or from the server's refusal). The wording is in
  `messages/` (`settings_delete_*`, `account_deletion_cancelled`).

- **Settings has one Linked accounts card with two groups that never mix.**
  `linked-accounts-section.tsx` draws it: Sign-in accounts (Google, Discord, Twitch), whose
  unlink warns about signing in, then Gaming accounts (`gaming-accounts.tsx`), whose unlink
  warns about the profile and the deleted data. Both use the rows and the unlink dialog of
  `account-row.tsx`. A gaming link asks for its consent in a dialog, unticked at every opening;
  that dialog cannot be closed while the browser is about to leave for the provider.
  A linked gaming account keeps its settings behind Manage. Closing that keeps a draft, and the
  row then says the changes are not saved, or that saving failed, in place of who sees it.
  Saving Achievements, Dota 2 matches or "Show on game pages" is a consent, so its text is in view under the switch before Save and describes it
  (`aria-describedby`), never in the hint; turning Achievements or Dota 2 off says there what gets deleted. The Dota 2 switches
  (`Dota2Switches`) show when the profile's answer offers it (`offersDota2`) or it is on, and "Show matches" is locked while it is off. "Show on game
  pages" cannot be turned on while the library is hidden, but can always be turned off.
  An unlink dialog closes when the account leaves the list, so the focus lands on Link.
- **A Steam, Riot or FACEIT sign-in links nothing until the person confirms their handle.**
  `/settings/gaming/callback/steam`, `/riot` and `/faceit` read the query from `window.location`, not
  from the router (whose codec drops a repeated key), and remove it from the
  address bar at once. The page then names the signed-in `@handle` and waits for
  Confirm, because a session planted by a sibling subdomain could otherwise
  receive the account. The proof lives only in that component: a reload starts
  over from Settings. Consent is per link and never touches `LEGAL_VERSION`.
- **Gaming accounts sit beside the profile, never among its tabs, and never hold it up.**
  `src/components/profile-gaming-rail.tsx` reads `userGamingAtomFamily` on its own and
  renders nothing while it loads, fails or has no card to show. A new provider adds its card to
  `PROVIDER_CARDS` there, and a Steam account can have two, its library and Dota 2; an account without one is left out (`chesscom` today, which `LinkableProvider`
  in `src/lib/gaming-providers.ts` leaves out too). `steam-account-card.tsx` opens the library, a lazy chunk, in a
  dialog that `?library=<linkId>` on the profile route controls, and `riot-account-card.tsx`,
  `faceit-account-card.tsx` and `dota2-account-card.tsx` open the matches the same way with `?matches=`, `matchesTab` and, for Riot, `matchesGame`
  (`matches-account-card.tsx` holds their dialog); a refetch
  that loses the data must not close either one. Achievements show as plain text: the total on the card, and
  their sort, only when some are unlocked; a tile, whenever Gaming sends its count, "0 of 50" for a played game
  included. A library that loses them goes back to play time, but an outage (`steam: null`) keeps the chosen sort. The match lists answer 200 with
  `status: "unavailable"` during an outage: `query-definitions.ts` turns that into an error, so
  that the pages already read stay and the reader can try again. Below `lg` the rail sits above the posts, so cards that arrive late move
  the posts down once: accepted, because reserving the space would leave a gap on every
  profile without accounts. A game's picture is `coverMediaPath` or the local placeholder, never a Steam URL.
- **Turning achievements on is the only thing that makes gaming data poll.** `awaitedAchievementsAtom` (`src/atoms/gaming.ts`) has the card, the library and a game's page ask every 15 s, never from a hidden tab, until the first counts, at most 3 minutes, or until they are turned off, an unlink or a sign-out.

- **The reader's own numbers on a game's page arrive late and move nothing.** `game-page.tsx` loads
  `game-personal-accounts.tsx` with `signedInChunk`, so a first-time visitor who is signed out downloads none of it. A
  device that has had a session (`mytuums_returning`) may fetch the chunk early, but nothing personal is ever requested
  while signed out; keep `steam-library.tsx` out of it too (`src/lib/achievement-count.ts` is what they share).
  From 640 px the section fills the second grid row beside the cover, one line per account, and below that it
  comes last. It renders nothing while it loads, fails or is empty: no skeleton and no empty state.
  Its key matches `isUserGamingKey`, so a change to a link refetches it. A saved setting or an unlink
  also resets it first (`dropOwnGameData`): numbers already loaded must not outlive a refetch that fails.
- **The followed people on a game's page come last, after the reader's own numbers have settled.**
  `game-followed-players.tsx` is a `signedInChunk` too and renders under the same rules. Below 640 px the
  reader's own section is right above it, so it waits for that query and that chunk: only the footer moves. Its key is
  `[...followedGamePlayersKeyPrefix, slug]` and not the generated one, whose single string no prefix matches. An unfollow
  and a block take the person out of the cache first (`dropFollowedGamePlayer`), because the refetch may fail.

- **Composers share one media picker.** `src/components/composer-media-dialog.tsx`
  opens from Add media; `src/components/composer-form.tsx` accepts either images
  or one video and owns validation. Separate subtitle uploads are unavailable.
  Selected media and video progress remain visible in the composer after the
  dialog closes.

- **A post's match or Steam game travels as a signed token.** `src/atoms/post-card-draft.ts` keeps the chosen
  one per composer, like the video, and `publishPost` sends its token. When the server
  refuses it (`MATCH_CARD_INVALID`, `STEAM_GAME_CARD_INVALID`), a new token is asked for once, then the card is dropped
  and the text stays. A card changed or removed in the meantime is never renewed or overwritten. Each button shows only to someone with an account that has such matches or games (`CARDS` in `composer-card-dialog.tsx`); a video,
  a match and a game exclude each other. `PostMatchCard` draws `matchCard`, `PostCs2MatchCard` draws `cs2MatchCard`, `PostDota2MatchCard` draws `dota2MatchCard` and `PostSteamGameCard` draws `steamGameCard`, on
  posts and quoted posts. Choosing a game is the consent to show it, so `composer_steam_consent` stays in
  view above the list, which scrolls by itself, and describes every row. Achievements or Dota 2 turned off, like an unlink,
  resets every feed, thread and post search (`dropPosts`): erased counts and matches must not outlive a refetch that fails.
- **`RIOT_DISCLAIMER` stands in five places** (`src/components/riot-disclaimer.tsx`), word for
  word and never translated: Settings, its Riot linking dialog, the matches dialog, the composer's picker and the legal
  notice. Post cards and the profile's cards do not repeat it.
- **FACEIT is words only.** "Data from FACEIT." (`faceit_attribution`) stands with its data, post cards and the profile's
  cards included (the line on a game's page starts with the name FACEIT instead), and the level is text (`src/lib/faceit-level.ts`): never FACEIT's logo or level icons. A link to FACEIT goes through `faceit-link.tsx`.
- **Dota 2 is words only too**, with "Data from Steam." (`dota2_attribution`) beside its data. `src/lib/dota2-match.ts` names the modes; one it
  does not know is left out, because Valve adds some.

- **Video upload state outlives its composer component, not the tab.**
  `src/atoms/video-upload.ts` owns scoped File/progress/cancellation state;
  `src/lib/video-upload.ts` sends sequential 8 MiB tus PATCH chunks with XHR,
  using Stream's HEAD-confirmed byte offset on each retry. A lost PATCH response
  must not cause already-accepted bytes to be resent. Upload session IDs survive
  cancellation during begin so the caller can cancel the durable obligation.
  Selection/completion never submits a post. Successful submission clears the
  draft; explicit removal cancels the upload. The deployed Worker binds the
  native Stream adapter for this protocol.
- **A video selection is preflighted locally before it becomes state (issue
  #404).** `src/lib/video-preflight.ts` checks the shared decimal byte cap,
  duration, orientation-aware dimensions and the encoded frame rate before
  `selectVideoAtomFamily` writes any draft or invokes the upload transport —
  a refusal creates no server record, contacts no provider, and surfaces one
  specific localized reason (`videoRejectionMessage`, beside the checks). The
  frame rate comes from `src/lib/video-frame-rate.ts`, a bounded MP4/MOV/WebM
  container parser lazy-imported so page startup pays neither its bundle nor
  its parsing cost; `HTMLVideoElement.loadedmetadata` supplies duration and
  dimensions only. An unreadable file is refused, never uploaded blind. The
  server's byte cap and Stream's `maxDurationSeconds` remain the enforcement
  boundary — the provider does not report source fps, which is why the local
  read is the only 60 fps gate.
- **Composer video previews use the original local file.**
  `src/components/local-video-preview.tsx` owns the native player and its blob
  URL, released on replacement or unmount. Previewing never uploads, encodes,
  submits, or validates the video. Unsupported local playback does not block
  submission. Previews require explicit play and share viewport/tab visibility
  and playback ownership with feed players through `src/hooks/use-video-visibility.ts`.
- **Pending videos are server state.** `src/atoms/pending-videos.ts` polls
  author-only submissions. When a pending item disappears, ranked feeds need a
  new snapshot (`resetQueries`), not a refetch of the old pinned snapshot. It
  polls every five seconds only while the last result is non-empty; submit and
  cancel paths invalidate the key, which starts the poll again.
- **Playback has one visible owner.** `src/atoms/video-playback.ts` coordinates
  all full players and the persisted autoplay preference. Autoplay is muted;
  sound requires explicit interaction. `src/components/video-player.tsx` loads
  HLS.js on demand. Stream's manifest supplies the available quality levels;
  the UI never constructs encoder-specific rendition filenames. Timeline VTT
  references authorized time-based thumbnails rather than an FFmpeg sprite set.
  Playback ownership and source ownership are separate: an
  explicitly paused, visible player retains its source/buffers until another
  player takes ownership or it leaves view. Pause/resume must not reload the
  stream; the control reflects playback intent even while loading.
  Clicking the video surface or pressing Space while it has focus toggles the same
  playback intent; keyboard events on other controls retain their own behavior.
  Compact attachment previews render the cover; full surfaces use the same custom player. In
  fullscreen, the video fills the remaining height above the controls; the
  feed height cap applies only outside fullscreen. Quality and speed portals
  render inside the fullscreen element so their menus remain visible and interactive.

- **Displayed media cannot start native browser drags.** `src/routes/__root.tsx`
  cancels media drag starts at the app shell, including React portals such as
  full-size image viewers. Pointer-based cropping and incoming file drops are
  separate interactions.

- **Dialogs use `src/components/dialog-content.tsx`**, not the generated
  `DialogContent`, whose close button is named "Close" in every language. Lint
  refuses the generated one. `ResponsiveDialogContent` adds the scrolling: a
  `DialogHeader` that is its direct child stays put with the close button, and
  the rest scrolls. Widen one with `sm:max-w-*`: the generated `sm:max-w-md`
  outranks a plain `max-w-*`.
- **A dialog waits for its request before it closes, unless the request is
  paused** (`isPending && !isPaused`). Offline the answer may never come, and the
  dialog would trap its reader. The request is still sent on reconnection.
- **Global action dialogs load on first request.** `src/components/global-dialogs.tsx`
  hosts the single Report/Block/Delete post/Delete message/Edit/Quote/Share
  instances. It observes lightweight identities in `src/atoms/dialog-targets.ts`
  and `src/atoms/share-dialog.ts`
  without importing mutations or dialog implementations. Each lazy wrapper stays
  mounted after its first request so the dialog retains ownership of closing,
  focus restoration, and body/mutation cleanup. Consent, changelog, and analytics
  controllers remain unconditional; service-worker precaching is independent of
  this React loading policy.

- **The first download is five scripts, and the signed-in shell is not one of
  them.** `src/components/signed-in-shell.tsx` is one lazy chunk: the header, the
  phone navigation, the toasts, the message event stream and the "deletion was
  cancelled" notice. `__root.tsx` keeps the header's height free while it loads
  (`--header-height` in `src/index.css`: change it with the header). The chunk
  groups are in `vite.config.ts`. Browser code imports `zod/mini`; lint refuses
  `zod`. After a change to imports or groups, build and run
  `grep -o modulepreload apps/web/dist/index.html | wc -l`: it should say 4.
- **Signed-out pages never download the signed-in shell.** One import from its
  chunk brings all of it, so what the two have in common is in the `shared`
  group (icons and the dropdown menu have their own). When something is missing
  there, `signed-out-chunks-plugin.ts` fails the build and names the pages and
  the modules: add them to `shared`, or load the code on demand. Code that only
  signed-in people use on such a page goes through `signedInChunk`
  (`src/hooks/use-signed-in-chunk.ts`), as the shell and the thread's reply box
  do: a device that has had a session fetches it beside `/get-session`. The
  reply box's placeholder is as tall as an empty `ReplyComposer`: change them
  together.
- **Home asks for its feed early.** `src/routes/index.tsx` holds `homeFeedAtom`
  while the page's code downloads, and the page shares its request. Do not
  preload `/api/auth/get-session` in `index.html` as well: Safari never hands
  the answer to `fetch` (WebKit bug 236009), so each load would look the session
  up twice. Nor make the two match with `no-cors`: Safari then also hands it to
  the next page, which would show an old session.
- **A link fetches its page's code when it is pointed at, focused or touched**
  (`defaultPreload` in `src/main.tsx`). Most of those pages are never opened, so
  a route's `loader` must not ask for data when it is given `preload`.
- **Video players load with the first video.** Render `LazyVideoPlayer`
  (`src/components/lazy-video-player.tsx`), whose placeholder is as tall as the
  player. Change its control-bar heights when the player's control bar changes.
- **Never change a date that came from the API.** `src/api/rest-dates.ts` gives
  equal timestamps one shared `Date`, so a refetch that repeats a row returns the
  same row and the memoised post cards and message rows skip it. Make a copy
  before calling a setter. Those rows no longer re-render with every refetch, so
  a relative time ("3 minutes ago") goes through `RelativeTime` or
  `PostTimestamps`, which follow `minuteAtom`; formatted in a row it would freeze.
- **One Jotai store, one QueryClient, one router.** `src/lib/store.ts` is
  hydrated with `queryClientAtom` at module scope, never through
  `useHydrateAtoms` — that only applies on a component's first render, so any
  earlier read locks in the package's default client. Two QueryClients means
  two `MutationCache`s, and mutations sharing a `scope.id` silently stop
  serialising against each other.
- **Never wrap a page in its own Jotai `<Provider>`.** That creates a second
  store and breaks every session read.
- **Never import the router from an atom.** It cycles through `main.tsx`.
  Gates and redirects live in `src/hooks/`.
- **Atom families key on primitive strings only**, and never use
  `setShouldRemove`. Object params force a linear-scan `areEqual`; lazy removal
  can split a shared observer mid-scroll. Cleanup happens in
  `src/atoms/session-teardown.ts`, where nothing is mounted.
- **The conditional spreads in `src/lib/query-definitions.ts` are
  load-bearing.** The post-list key embeds the whole input
  object (`[postListQueryKeyPrefix, input]`); those spreads keep the global feed's key bare, and
  the optimistic sweeps match on exactly those prefixes. "Cleaning them up"
  forks every cache entry silently.
- **Sign-out clears the QueryClient and sweeps every family.** Cached rows
  carry viewer-relative fields (`viewerHasLiked`, `viewerHasBookmarked`,
  `viewerIsFollowing`) under viewer-less keys. `src/atoms/session-teardown.ts`
  owns that whole inventory behind one call; a new viewer-owned family is
  added there, not in `signOutAtom`. Its lightweight coordinator clears the QueryClient
  synchronously, then dynamically imports each family for an independent,
  best-effort sweep so chunk loading cannot block sign-out.
  The sign-in gate runs the same teardown when a session ends any other way
  (expiry, revocation, another tab), after redirecting to `/login`.
  Notifications, the moderation queue and the audit log use single query
  atoms: their data is cleared by the QueryClient, with no family to sweep.
- **A different account reloads the document.** Public pages have no gate, so
  one account's session can give way to another's with the first one's caches
  still on screen. `sessionAtom` remembers the last viewer and, when another id
  arrives, reloads instead of publishing it. The same viewer returning, and any
  sign-in after an explicit sign-out (`forgetViewerAtom`), do not reload. Tests
  that switch viewers in one store call `forgetViewerAtom` between them.
- **The saved post draft has an owner.** `composerDraftAtom` stores the
  author's id beside the text in `localStorage` and reads as empty for anyone
  else, and nobody erases another person's. Only choosing to leave erases it
  (`useSignOut`); an expired session, a password reset and "Sign in again" keep
  it, because that person is coming back.
- **Message mutation callbacks belong to their initiating viewer.** QueryClient
  teardown cannot cancel an already-issued mutation. Each delete, request,
  read and hide mutation records its viewer in the invocation context; late
  rollback and success callbacks must not restore private snapshots or patch
  another viewer's inbox after logout (issue #408). Sends apply the same
  viewer check before reconciling plaintext, and a failed send puts its text
  back above whatever that chat's draft holds and shows the error from the
  mutation itself, so leaving the chat does not lose the message.
- **A publish is locked by the mutation cache, not by its component.** The post,
  reply and quote composers read `usePublishState` on their mutation's key. A
  mutation atom resets when it unmounts, so its own `isPending` would unlock the
  button for someone who left and came back, and publish twice. The same hook
  shows them a publish that failed meanwhile, while the composer still holds it.
- **A failed refresh keeps what was loaded.** `lostToError`
  (`src/lib/load-error.ts`) decides: only nothing loaded, or a 401, 403 or 404,
  replaces the content. Otherwise the content stays with `LoadErrorAlert`
  beside it. The alert takes the query: its retry repeats the request that
  failed, and a retry that succeeds moves keyboard focus to the new content.
- **A button repeated in every row says which row.** Spread `rowAction`
  (`src/lib/row-action.ts`) on it, or a screen reader hears "Unblock" ten times.
  A `role="status"` region must be in the page before its text arrives.
- **A failed API call never shows the server's English.** `localizeApiError`
  (`src/lib/api-error-message.ts`) picks the sentence: a translation of a known
  refusal, else what the error code says, else the page's own fallback. Better
  Auth's messages go through `localizeAuthError` instead.
- **The five toggles share `src/atoms/optimistic-toggle.ts`**: like, repost,
  bookmark, follow and favorite game. Clicks on one entity share a `scope`, so
  they are sent one at a time, in order. Nothing is reconciled or undone while a
  newer click waits; refused clicks are then undone, newest first, to the last
  state the server confirmed. That happens in a mutation-level `onSettled`:
  per-call callbacks never fire for write-only atoms read with `useSetAtom`. A
  repost (`src/atoms/repost.ts`) also invalidates the post-list queries, in
  either direction, because it is a feed _event_ whose position is
  server-ordered — a new one lands at the top of the home feeds, and an unrepost
  removes one from them.
- **A confirmed bookmark refreshes the saved list.** Cancel any older bookmarks
  read before invalidating that feed, including an unfinished first load:
  navigation can reach the saved page while the write is still pending.
  Confirmed unbookmarks remove the row from cached saved pages directly.
- **Marking notifications read cancels older list and badge requests before
  patching their caches.** An unfinished initial list restarts after marking
  read; loaded lists keep their pages without a redundant refetch. Otherwise
  a late response can restore unread rows after the bell has cleared.
- **Persisted atoms read `localStorage` as `unknown`, sanitise on read, and
  set `getOnInit: true`** — without it the first render flashes the default.
- **Analytics has one root-mounted controller.** `AnalyticsConsent` alone
  decides whether the same-origin Zaraz client may emit sanitised SPA page views;
  `analyticsConsentAtom` owns the six-month per-device choice. When
  `VITE_GOOGLE_ANALYTICS` is not `enabled` there is no banner, storage write,
  or page view. The open banner publishes the room it takes
  (`--analytics-banner-space`), which `src/index.css` adds to the page's scroll
  padding and end, so no focused control stays behind it. The production zone
  injects the runtime, but its GA4 action has no automatic trigger; only the
  controller's `MyTuumsPageview` event can run it after app consent. The GA4
  measurement ID lives only in the zone's Zaraz tool configuration.
- **Unexpected failures go through `src/lib/monitoring.ts`, not `console.error`.**
  It posts fixed names, a status, an error's class and a route template to the
  same-origin `/monitoring`; no SDK and no third party.
  `action`, `stage` and `detailCode` are constants, never a message, an ID, a URL
  or typed text. It drops expected failures itself: cancelled, offline, any 4xx,
  a refused file and planned maintenance. It also drops repeats within 30 seconds
  and anything past 20 reports per page. `QueryCache` and `MutationCache`
  (`src/lib/query-client.ts`) already report every failed request, so a query or
  mutation needs no report of its own. An error thrown for a Better Auth refusal
  must carry its `status`, or a 4xx counts as a failure; one for a write also carries the
  answer as `details`, or maintenance does. A chunk that would not load reports as `warn`. Under Vitest nothing is
  sent; use `setMonitoringAdapterForTesting`.
- **A lazy component sits inside `LazyErrorBoundary`**
  (`src/components/lazy-error-boundary.tsx`), so a chunk a newer deploy removed
  costs one control and not the page. Lazy routes have the router's own boundary.
- **Release notes travel with their release.** Vite compiles
  `changelog/<version>.<locale>.md` into `__APP_CHANGELOG__`: `current`, the
  notes matching `package.json`, and `latestAnnounced`, the newest release up to
  it whose files start with `announce: true` frontmatter (off by default; the
  build fails when EN and FR disagree). The browser ships rendered HTML, not
  Marked or other historical notes. Each release adds its notes; CI refuses a
  `release/<version>` PR into `main` without them. Announce only a release worth
  interrupting people for.
- **The release dialog interrupts rarely.** `ChangelogDialog` opens
  `latestAnnounced` by itself only for a signed-in viewer whose device has seen an
  older version, after the mandatory legal-consent dialog. A signed-in device with
  nothing stored records the running version silently; signed-out visits store
  nothing. The footer's version opens `current` through `changelogOpenAtom` for
  everyone; closing it records `current` when signed in, and a route change closes
  it without recording. `seenChangelogVersionAtom` reads storage again
  before it writes, so an older tab never overwrites a newer seen version.
- **Exactly one effect owns each redirect.** Auth pages call
  `useRedirectWhenSignedIn` and never navigate on success themselves;
  double-navigation races were real bugs.
- **Search params reach routes as text.** `src/lib/search-params.ts` is the
  router's search codec; `main.tsx` and the test router both pass it. Every
  query value is read as the text the URL carried, and a repeated key keeps
  its first value (the one `postSignInDestination` reads). The one decoding
  step unwraps a JSON string literal, so links quoted by TanStack's default
  serializer (`?game=%221942%22`) still read; the writer quotes only text that
  is itself one, so app-written values read back unchanged. TanStack's default
  JSON parsing must not come back: it rounds a long all-digit token before any
  `validateSearch` runs, and turns `?error=true` into a boolean the route
  rejects with the router's error panel. Route schemas therefore narrow text
  only. `src/routes/search-params.test.tsx` loads raw hrefs through the codec
  and each route's real `validateSearch`.
- **Product queries wait for account readiness without unmounting pages.**
  `src/atoms/query-readiness.ts` combines the existing session, legal-consent,
  and onboarding atoms for query `enabled` conditions. Public thread, reply,
  link-card, and game reads also allow a settled, error-free anonymous session;
  signed-in viewers still need consent and onboarding. Session confirmation
  resumes queries, so accepting consent does not reset the whole QueryClient.
  Query definitions use `retryUnlessClientError` to stop deterministic 4xx
  retries while retaining bounded transient recovery. These client gates do
  not replace server authorization or legal-version recovery.
- **The legal consent gate decides everything itself.** `LegalConsentDialog`
  is mounted unconditionally in `__root.tsx`; it reads whether the viewer is
  signed in, whether their recorded `legalVersion` is current, and whether the
  current path is one of the legal documents. Re-stating any of that at the
  mount point lets the two halves drift, and the path check is what keeps an
  undismissable modal off the very pages it links to.
- **Callback URLs given to better-auth must be absolute**
  (`window.location.origin`). A relative one resolves against the API origin
  and dead-ends in dev.
- **`updateUser` goes through the auth client, never an `/api/v1` route.**
  `packages/auth`'s database hooks are the single enforcement point for
  user-field rules.
- **Never edit `src/components/ui`.** Those are upstream shadcn primitives;
  add new ones with the CLI so regenerations stay clean.
- **`data-testid` is banned** across the app — the E2E suite locates
  structurally or by role.
- **`src/lib/document-head.ts` owns every SPA-rendered head tag; `index.html`
  owns only pre-JS fallbacks.** The static `[data-app-fallback]` tags restate
  `SITE_ORIGIN` and the brand copy by hand because that file cannot import
  TypeScript; `__root.tsx` removes them on mount so nothing is left with two
  owners. Open Graph URLs always point at the production origin
  (`SITE_ORIGIN`), never at the current host — change it together with
  `index.html`. Canonicals are per-URL, so `index.html` ships none: the server
  serves that file verbatim for every path and a static one would point every
  crawlable URL at the homepage. Each route's `head()` emits its own canonical
  via `pageHead`, and `fallbackHead()` deliberately emits no `links`.
  Data-dependent titles/descriptions go through
  `setDocumentHead`/`useDocumentHead`, which also update the Open Graph and
  Twitter mirrors.
- **`isSignedOutPath` decides whether any of this is externally visible.**
  The route heads are client-rendered, so only a JS-rendering browser sees
  them live; every main content route except `/post/$postId`, `/games` and
  `/games/$slug` (`/`, `/discover`, `/search`, `/@{username}`, `/moderation`,
  `/settings/account`) is outside the signed-out allowlist, so the server 302s
  every signed-out fetcher — search engines and non-JS unfurlers included — to
  `/login` before any of it could be served. Post permalinks (0.4.0) and the game
  directory are the public exceptions: the shell reaches an anonymous fetcher
  with a server-injected head (`packages/api/src/public-head-transform.ts`
  replaces the `[data-app-fallback]` tags between the `app-head-fallback-start`
  and `app-head-fallback-end` markers). The thread then renders through the
  anonymous thread, reply and continuation routes with the action bar replaced by
  a sign-in link, and the game pages through the public `/api/v1/games` reads.
- **`src/index.css` owns scrollbars globally.** Its Firefox properties and
  WebKit pseudo-elements style the viewport and every nested overflow surface
  from the existing theme variables, so components should not introduce their
  own scrollbar colors or dimensions.
- **Feed and list parameterisation lives in atoms.** `PostFeed` takes a
  `feedAtom` prop and never knows its own scope or author.
- **Game descriptions follow the active UI locale.** `gameQueryOptions` includes
  Paraglide's locale in the request and cache key, including preloads and favorite
  updates. The API returns a current French translation or the English source.
  Locale changes use the existing document reload behavior.
- **Games, posts, feeds and private messages are REST (plan 004 step 7, plan 005
  areas 4 and 6).** The game calls, every post call (feeds, ranked snapshots,
  profile posts, threads, replies and continuations, bookmarks, link cards,
  create, edit, delete, and the like/repost/bookmark pairs) and all 17 message
  calls go through the generated client in `src/api/generated` and its one
  mutator `src/api/rest-client.ts`: same-origin cookies, and every failure as
  the typed `RestApiError` that `retryUnlessClientError` reads. Never edit the
  generated tree; run `pnpm --filter @my-tuums/web api:generate` after
  `pnpm openapi:generate`. `src/api/rest-dates.ts` is the one place the post
  and message payloads' ISO dates become `Date`s, so caches and components
  keep the `Date` shapes the components read.
- **Generated query keys go through `untagged`** (`src/lib/query-definitions.ts`)
  when the query caches something other than the raw answer: Orval types a key by
  the raw REST body, while these caches hold pages with revived dates.
- **Message query keys are the generated REST keys.** The inbox is
  `/api/v1/conversations`, requests `/api/v1/message-requests`, the badge
  `/api/v1/messages/unread-count`, a thread `/api/v1/conversations/<id>/messages`.
  A thread's path embeds its id, so "every thread" and "every message query"
  are predicates (`isMessageThreadKey`, `isMessageQueryKey` in
  `src/lib/query-definitions.ts`), and one thread is the
  `messageThreadKeyPrefix(id)` prefix. A send is one multipart `POST
/api/v1/messages` (repeated `images`, `voice` + `voiceDurationMs`, or
  `videoId`); the confirm-blocked join answers 200 with `requiresConfirmation`,
  not an error. Never match a bare `/api/v1/conversations/` prefix expecting
  threads: the path segment makes it a different first key element.
- **Moderation, blocks, reports and appeals are REST (plan 005 area 7).** The
  queue, case, audit log, team roster, user lookup, the blocked list and every
  action (report, block/unblock, remove/restore, resolve, suspend, ban, unban,
  set role, appeal check/open/preview/review) go through the generated client. Their
  query options live in `src/lib/query-definitions.ts`, and the cache prefixes
  the action sweeps invalidate (`moderationQueueKeyPrefix`, `moderationCaseKeyPrefix`,
  `moderationAuditLogKeyPrefix`, `moderationTeamKeyPrefix`,
  `moderationUserSearchKeyPrefix`, `blockedUsersKeyPrefix`) sit beside them — the
  single-case key is structured (`["/api/v1/moderation/case", type, id]`) because
  the generated one folds the target into a path string no prefix can match.
  A case opens with one page of reports; `caseReportsAtom` holds the pages loaded after
  it, under a key made of the case's own counts and cursor, so a refresh that finds the
  reports changed starts again from the new first page.
  `src/api/rest-dates.ts` revives every date once (queue, case detail, audit
  log, blocked list, appeal preview); the contract types the queue row's
  nullable `preview` union as `unknown`, so `hydrateCasePreview` is the one
  cast. The mutation atoms in `src/atoms/moderation.ts` keep their old variable
  shapes (`{ postId, reason }`) and map them to path and body in `mutationFn`.
  Failures are `RestApiError`s: the appeal page reads `status`/`code` from one
  (`BAD_REQUEST` → invalid link, `UNAUTHORIZED` → sign-in prompt); from the check
  that runs before the form, only `BAD_REQUEST` counts. Component
  tests stub the surface with `src/test/moderation-rest.ts` (one `vi.fn` per
  route, called with the pathname, query and parsed body). The audit log's
  `details` names five typed fields; the log shows all but `reporterCount`.
- **A link preview card belongs to its URL, not to the viewer (issue #260).**
  `PostCard` asks `firstLinkUrl` (exported by `linked-text.tsx`, the same
  scanner that renders the inline links) for the first URL only, and
  `linkCardAtom` (`src/atoms/link-card.ts`) asks per URL — a public cached `GET
/link-cards`, then, for a signed-in viewer only, `POST /link-cards` to have the
  page fetched: on a miss, or behind a card over a week old (`fetchedAt`), which
  stays if that fails (the viewer state rides in the key) — is
  deliberately absent from the sign-out sweep, because no field in a card is
  viewer-relative. `PostLinkCard` renders nothing for a pending, failed or
  card-less URL: the plain inline link is the whole fallback. A redacted post
  never asks: the card is derived from `content`, and a tombstoned or
  unavailable post reads null content.
- **The quote composer is one root-mounted dialog, not a page.** Any card's
  quote action (a repost-menu item on a top-level post, a standalone button
  on a reply) sets `quoteDialogAtom` (the full post row — the dialog previews
  the embedded card from it), and `QuoteDialog` in `__root.tsx` is the only
  mounted instance, the same identity-atom shape as the delete confirmation.
  Its draft is in-memory: one dialog, bounded lifetime, nothing to evict from
  `localStorage`.
- **Permalink reply grouping reads the continuation embedded in each direct
  reply page (`GET /posts/{id}/replies`).** `ThreadReplyFeed` renders the flat
  direct page and its connected branch without recursive indentation;
  `replyContinuationAtom` resumes capped branches through
  `GET /posts/{id}/replies/continuation`, under the same post-list cache prefix.
- **Ranked feeds pin their snapshot in the cache, not in the key (issue
  #305).** `postFeedAtom` forces `feed: "discover"` to ranked and drops the
  flag beside any author/reply/repost/activity scoping, so a ranked global
  feed never shares a cache entry with its chronological twin while unrankable
  params never fork one. The family key carries a `|k` segment for ranked
  params only — unranked seven-segment keys are byte-identical to before. The
  query function reads the cached first page's `snapshotId` at fetch time
  (never subscribed): no snapshot means `POST /feeds/{feed}/snapshots` mints
  one, a pinned one is resumed with `GET .../snapshots` on the first page and
  every cursor page alike, while the query key stays snapshot-free so the
  optimistic sweeps keep matching. While writes are paused the snapshot POST
  answers 503 `writes-blocked`; every ranked feed then falls back to its
  chronological feed (Discover to the global one) and its cursor pages stay
  chronological, since a page with no snapshot has none to resume. Refresh (`refreshRankedFeedAtomFamily`) resets exactly that feed's query so
  the next fetch mints a new snapshot. `RankedFeed` owns the Refresh control,
  the expiry auto-recovery (an expired snapshot with retained rows resets
  itself once — the same reset Refresh performs; the recovery card is the
  fallback for a snapshot that refuses with no rows retained, where an
  automatic reset could loop, and expiry never renders the ordinary retry —
  retry would resend the same id), the optional Who-to-Follow module above
  Discover's posts (top
  three live-filtered candidates, no refill until Refresh; follow clicks patch
  suggestion rows in place through `src/lib/follow-cache.ts`) and the
  cold-start games prompt (For you and Discover only — Following keeps its
  catch-up empty state). The Home sidebar (`home-page.tsx`) mounts the same
  `WhoToFollow` from the For-you feed's own atom — never on Following, which
  would subscribe an unwatched global feed — beside the static legal-links
  block. The rail is 2xl-and-up only, centered in a grid gutter track beside
  the centered feed column: below 2xl the gutter is narrower than the rail,
  and seating it anyway makes it compete with the feed for width — the
  feed's content can then push it off-screen (an 8px overflow CI caught at
  1024px). Home deliberately shows no suggestions module below 2xl
  (Discover's inline one serves every width), and the legal links stay
  footer-only there.
  Home and Discover opt into `PostFeed`/`PaginatedState` automatic pagination:
  the Load more control is observed within 400px of the viewport and fetches
  only while the query is idle, including background refetches. The button
  remains available for keyboard/manual use and without IntersectionObserver.
  A next page that failed stops this until its Try again is pressed.
  `PostCard` is memoised, so a like re-renders one card: keep its props
  referentially stable (`gameMentionsByPost` hands each post its page's map).
  Other paginated surfaces retain manual loading. The server cursor continues
  past the recommendation selection into older eligible posts; the client
  keeps the same snapshot pinning and expiry recovery throughout.

## Dependencies and boundaries

- Import exactly nine runtime workspace modules and no others:
  `@my-tuums/api/constants`, `@my-tuums/api/badges`,
  `@my-tuums/api/dimensions`, `@my-tuums/api/post-image`,
  `@my-tuums/api/roles`, `@my-tuums/api/rest/codes` (the error codes the REST
  client accepts), `@my-tuums/auth/rules`, `@my-tuums/auth/native` (the native
  sign-in page's request check) and `@my-tuums/observability`.
  All nine must stay free of
  `@my-tuums/db`, which
  throws at module load in a browser. The production bundle contains nothing
  else from the packages, and not `api/badges` either while only its types are
  used. Production builds have no source
  maps; to confirm it after a change, build with `--sourcemap` and check the
  maps' `sources`.
- **`src/lib/auth-validation.ts` is a form adapter, not a rule book.** The
  handle bounds and charset, the date-of-birth parse and age comparison, the
  bio limit and every English rejection string come from
  `@my-tuums/auth/rules`, which is the same module `packages/auth`'s database
  hooks enforce from. What this file owns is what only a form knows: which
  fields are required, what gets trimmed, which violation surfaces first, and
  the rules with no server half at all (password length and confirmation, the
  two-factor box, the login fields). Restating a bound or a message here puts
  the client back out of step with the server it cannot see.
- The client mirrors pinned server settings: no session cookie cache,
  `requireEmailVerification: true`. Because verification is required, a
  password sign-up returns no session — `/register` navigates to
  `/verify-email` itself rather than waiting on `useRedirectWhenSignedIn`, and
  `/login` does the same on the `EMAIL_NOT_VERIFIED` outcome.
- In dev, Vite proxies `/api/auth`, `/api/v1`, `/media`, `/monitoring` and
  `/events` (the message stream) to the local Worker on `:3001`.
- Six `VITE_*` variables are read: `VITE_SOCIAL_PROVIDERS`,
  `VITE_GOOGLE_CLIENT_ID`, `VITE_GOOGLE_ANALYTICS`, `VITE_WEB_ORIGIN`,
  `VITE_APP_RELEASE` (names the release in an error report) and
  `VITE_MONITORING_ENABLED` (`false` stops error reports; `true` posts them from
  the dev server, which otherwise logs them to the console). All are inlined at build time — see
  [docs/operations.md](../../docs/operations.md).

## Generated files

| Path                   | Generator                                                                            | If it is missing                           |
| ---------------------- | ------------------------------------------------------------------------------------ | ------------------------------------------ |
| `src/routeTree.gen.ts` | the TanStack Router Vite plugin                                                      | `tsc` cannot resolve a route               |
| `src/paraglide`        | the Paraglide Vite plugin, or `pnpm --filter @my-tuums/web paraglide`                | `tsc` cannot resolve a message function    |
| `src/api/generated`    | `pnpm --filter @my-tuums/web api:generate` (Orval, from `packages/api/openapi.json`) | `tsc` cannot resolve the games REST client |

The first two are git-ignored, and both are why `lint` and `typecheck` depend on
`build` in `turbo.json`. The tests need neither: they compile their
own copy of the messages, and their router is a stub tree. `src/api/generated` is committed (CI typechecks it without running
Orval) and is excluded from ESLint, Oxlint and Prettier as generator-owned.

The committed install icons are rendered assets too, produced from
`public/mytuums.svg` by hand-run commands (no build hook): the `maskable`
pair and `apple-touch-icon.png` are the mark at 60% centered on a full-bleed
`#09090b` tile (the dark `--background` token — 60% keeps the hexagon's
corners inside every launcher's mask circle), and the `monochrome` pair is
the mark colorized to a white glyph on transparency for Android 13+ themed
icons. Regenerate with `rsvg-convert` + ImageMagick when the logo changes;
the `any` pair (`mytuums-192.png` and `mytuums-512.png` — also the unfurl
image) stays the bare transparent mark.

## Verification

| Command                                                              | Covers                |
| -------------------------------------------------------------------- | --------------------- |
| `pnpm --filter @my-tuums/web test`                                   | the unit suites       |
| `pnpm --filter @my-tuums/web test:node` / `test:dom`                 | one Vitest project    |
| `pnpm --filter @my-tuums/web exec vitest run src/atoms/like.test.ts` | one file              |
| `pnpm --filter @my-tuums/web lint` / `typecheck`                     | this package alone    |
| `pnpm --filter @my-tuums/web build`                                  | the production bundle |

`src/test/render.tsx` provides `renderWithProviders`: a fresh store, a memory
router and a mocked auth client. The test harness is split across four modules
in `src/test/`:

- `render.tsx` — `renderWithProviders` only: it composes providers and renders,
  and is deliberately not a barrel. Factories, query fixtures and auth helpers
  are imported from their owning modules so dependency ownership stays greppable.
- `auth-fixture.ts` — the BetterAuth fake and the session-driving calls
  (`setTestSession`, `setTestSignedOut`, `patchTestSessionUser`,
  `setTestSocialProviders`). The fake is installed by `installTestAuthFixture()`,
  which both Vitest setups call during the setup phase — before any test module
  is evaluated. That is what removes the import-order convention:
  `src/atoms/session.ts` seeds `sessionAtom` from `sessionStore.get()` at its own
  import time, and the setup phase runs first, so a test can import a component
  that reaches `src/atoms/session.ts` before `@/test/render` without binding to
  the real BetterAuth session store.
- `route-tree.tsx` — the stub route tree. Its agreement with `src/routes/*.tsx`
  is one invariant with one canonical owner: the "test route inventory" test in
  `route-tree.test.ts`, which fails with the missing or stale route named in
  both directions. `buildTestRouter` only builds a router and asserts nothing.
- `factories.ts` — the `make*` domain builders and `createTestQueryClient`,
  with no side effects, importable from node-project tests.

Both Vitest projects run with `isolate: false`: a worker runs many files, which
is most of the suite's speed. `src/test/reset-between-files.ts`, called first by
both setups, gives each file fresh app modules and restores stubbed globals and
env, fake timers and the objects it is given; `setup-dom.ts` also empties the
jsdom document, cookies and storage, and warms React, jsdom and user-event up once
per worker, so the first test does not pay for loading them. `user.type` re-renders
the page for every key: paste when a test is not about typing. Listeners on `window` or `document` and
pending real timers are not reset, so a test removes its own. Neither is an
externalized dependency: one that keeps state at module level belongs in
`server.deps.inline` in `vitest.config.ts`. A test that only passes or fails beside another file is a
missing reset: reproduce it with `vitest run --sequence.shuffle
--sequence.seed=<n>`. `src/test/compile-messages.ts` compiles the tests' own
locale-per-module copy of the messages; the app build keeps one module per
message, which is what tree-shakes.

`src/test/query-fixtures.ts` owns query-cache seeding through
`queryFixtures(queryClient)`; every key comes from the production
`*QueryOptions` helpers, and its error operations must be awaited.

The environment is decided by the two Vitest projects in `vitest.config.ts`,
not per-file docblocks: `*.test.ts` runs under Node (`test:node`) with a
setup that provides no browser global at all — no `window`, no `document`,
no `matchMedia`, no `localStorage`; only the BetterAuth fixture, since
persisted atoms degrade to in-memory storage without one. Tests that assert
persistence install their own in-memory `localStorage` via
`installInMemoryStorage()` from `src/test/memory-storage.ts`. `*.test.tsx`
and the
rare `*.dom.test.ts` exception (canvas, `document.head`, `window.location`)
run under jsdom (`test:dom`). A `.test.ts` that touches the document
fails loudly. When a rendered behaviour is owned by the atom or helper
underneath, the component test proves only its wiring — the four-state list
skeleton, for example, is owned by `paginated-state.test.tsx`, not restated
per consumer.

## Further reading

- [docs/architecture.md](../../docs/architecture.md) — state ownership, dev proxies.
- [docs/product.md](../../docs/product.md) — what each screen is supposed to do.
- [docs/security.md](../../docs/security.md) — the redirect guard and the gates.

## Cloudflare build

Static metadata, document heads and copied post links use `VITE_WEB_ORIGIN`.
The ordered deployment command derives this public input from the target Worker
configuration. Production uses `https://mytuums.com`; preview remains within its
isolated environment. The non-routable default build uses the preview origin for
private metadata. Preview requires Access and refuses indexing; production is
public and emits the production crawler documents below.

Vite pins Google/Discord/Twitch buttons to the three credential pairs required by
the native entrypoint. Supply the matching public Google client ID at build time
for One Tap; runtime secrets cannot change a built frontend. Root Turbo builds
the SPA before the application Worker that packages it.

## Environment-specific crawler documents

`crawler-documents/` retains main's public robots, sitemap and llms documents.
`crawler-documents-plugin.ts` emits them only when Vite builds for
`https://mytuums.com`; preview and local build artifacts get disallow/empty
documents instead.
The production origin is an explicit public build input and part of Turbo's
build cache key. The branding build shares this plugin.

## Message attachments

The app shell and messages pane both use the dynamic viewport height. Mixing
`100vh` on the shell with `100dvh` on the pane creates document scroll when
mobile browser chrome is visible and detaches the composer from the fixed
navigation. The navigation reservation includes its border and safe-area inset;
message lists contain overscroll, while thread headers and composers do not
shrink. The composer centers a single text line and grows up to its height cap.
The list is `relative`, or each bubble's visually hidden button would be placed
against the page and stretch it.

`MessageScroll` stays at the newest message while the reader is there or has
just sent one, also when a video or the composer changes height, and keeps the
message being read in place when older ones load. A message pulls it down once,
as it is sent: it can stay pending long after its sender has scrolled up.

A first message moves from `/messages/new/…` to its new thread, which has a
composer of its own. `composerFocusAtom` hands it the focus in the commit that
removes the old one, so nothing typed meanwhile is lost.

At any width, a half-second touch hold on a message opens its actions dialog;
deletion still requires a separate tap, then a confirmation. Movement, scrolling,
cancellation and early release cancel the hold. Media controls and links keep
their normal interactions. The action column with hover/focus controls exists only from the
`md` breakpoint up and with a pointer that can hover; a phone or tablet has no
invisible one. `message-hold-actions.tsx` owns the gesture and an accessible
button alternative. The native-touch browser regression lives in
`e2e/tests/specs/message-hold.spec.ts`.

`delete-message-dialog.tsx` confirms a deletion. The row turns into "Message
deleted" as soon as the request leaves, and its button goes with it, so once a
deletion was attempted the dialog returns focus to the row. A refusal shows in the
dialog, or as a toast when the dialog was closed while the request waited offline.

`src/components/message-thread.tsx` owns the recipient-scoped composer: up to
four images, one voice message, or one video, optionally with text. Image
acceptance/re-encoding, the media picker and Stream upload atoms are shared
with posts. A selected video blocks sending until upload completes. Leaving a
conversation aborts the images still being prepared; the post composers abort them
only once their draft is discarded, because navigation keeps it.
`src/lib/voice-recorder.ts` owns microphone capture, cancellation (including a
late permission grant), the five-minute limit and track release. Stop during
pending microphone permission cancels capture and releases any late grant. Preview
components own and revoke their object URLs.

`src/components/message-attachments.tsx` renders both thread attachments and
report evidence. Processing videos poll while their thread is open; published
videos use the existing player. `src/lib/message-preview.ts` supplies consistent
media-only previews to the inbox and request list. The desktop messages pane
uses the full viewport width. Verify with the message atom/thread DOM suites,
voice-recorder tests, moderation case tests, and local browser inspection.

Message history loads directly from the authenticated API on every browser;
no local identity, initialization gate or email recovery is involved. Message
text and media-only previews share the ordinary inbox/thread projections.

## Group conversations

`src/components/message-group-dialog.tsx` owns group creation and equal-member
management; `message-group-invitation.tsx` owns server-requested blocked-member
confirmation. Commands use `src/atoms/message-groups.ts`. Group text/video
drafts use `group:<conversationId>` destinations; direct drafts retain recipient
keys through their first-send navigation. Thread responses carry sender names
and current members. The SSE `revoked` event resets the affected cache and
draft, invalidates pre-revocation mutation rollback snapshots, and reconciles
the inbox. Sign-out still sweeps all viewer-owned state.
