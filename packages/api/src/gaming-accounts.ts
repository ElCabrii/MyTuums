import { and, asc, count, desc, eq, inArray, isNotNull, ne, not, sql } from "drizzle-orm";
import { normalizeUsername } from "@my-tuums/auth/rules";
import type { PgDatabase } from "@my-tuums/db";
import { follow, game, gamingLinkAttempt, user, userGamingAccount } from "@my-tuums/db/schema";
import {
  FOLLOWED_GAME_LINKS_MAX,
  FOLLOWED_GAME_PLAYERS_SHOWN,
  GAMING_LINKS_PER_PROVIDER,
} from "./constants.js";
import { AppError } from "./errors.js";
import type { GamingClient } from "./gaming-client.js";
import { activeGamingLink } from "./match-card.js";
import { base64Url, codeChallengeOf, sha256 } from "./native-auth.js";
import { stripNul } from "./sql.js";
import type { SteamGameCardTokenSigner } from "./steam-game-card.js";
import { lockUserState, withTransactionRetry } from "./transactions.js";
import { userCardColumns, viewerIsFollowing } from "./users.js";
import { deactivated, privateUserHidden, visibleUser } from "./visibility.js";

/**
 * Linked gaming accounts. Core keeps the consent and who may see what; the
 * private MyTuums-Gaming service keeps the provider identity and the synced
 * data. Database triggers (0017, 0020, 0028) queue everything Gaming must learn, so nothing
 * here writes `gaming_sync_intent`, and no Gaming call runs in a transaction.
 */

export type GamingAccountRow = typeof userGamingAccount.$inferSelect;
/** What a person can link. A linked account can already be from another provider: `chesscom`. */
type Provider = (typeof gamingLinkAttempt.$inferSelect)["provider"];

/** The consent text each provider's linking shows. Change it when the text changes meaning. */
const GAMING_CONSENT_VERSION = {
  steam: "2026-12-28.1",
  riot: "2026-12-26.1",
  faceit: "2026-12-30.1",
} satisfies Record<Provider, string>;

/** The texts beside the Achievements, "Show on game pages" and Dota 2 switches, under the same rule. */
const ACHIEVEMENTS_CONSENT_VERSION = "2026-12-28.1";
const GAME_PAGES_CONSENT_VERSION = "2026-12-27.1";
const DOTA2_CONSENT_VERSION = "2027-01-01.1";

/** Every field Steam's positive assertion carries; Gaming then checks each value. */
const STEAM_PROOF_FIELDS = [
  "ns",
  "mode",
  "op_endpoint",
  "claimed_id",
  "identity",
  "return_to",
  "response_nonce",
  "assoc_handle",
  "signed",
  "sig",
].map((name) => `openid.${name}`);

/** The contract's bound on each of them; a longer one is refused before Gaming hears of it. */
const STEAM_PROOF_VALUE_MAX_LENGTH = 2048;

/** A 16-character link ID, the only form Gaming accepts (`opaqueIdSchema`); a UUID is refused. */
const newLinkId = () => base64Url(crypto.getRandomValues(new Uint8Array(12)));
const newSecret = () => base64Url(crypto.getRandomValues(new Uint8Array(32)));

async function sha256Hex(value: string): Promise<string> {
  return Array.from(await sha256(value), (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * Where the provider sends the browser back. Steam OpenID has no `state` of its own,
 * so ours travels in the address it signs. Riot and FACEIT return `state` themselves and
 * only accept the exact address registered with them.
 */
function returnToOf(provider: Provider, webOrigin: string, state: string): string {
  const callback = `${webOrigin}/settings/gaming/callback/${provider}`;
  return provider === "steam" ? `${callback}?state=${encodeURIComponent(state)}` : callback;
}

/** Made from the state, so the attempt has nothing more to store. */
const nonceOf = (state: string) => sha256Hex(`gaming-nonce:${state}`);

export function gamingUnavailable(reason = "GAMING_UNAVAILABLE") {
  return new AppError("SERVICE_UNAVAILABLE", {
    message: "Gaming accounts are unavailable right now. Try again later.",
    data: { reason },
  });
}

function linkRefused(reason: "LINK_ATTEMPT_INVALID" | "PROOF_INVALID") {
  return new AppError("BAD_REQUEST", {
    message: "This account could not be linked. Start again.",
    data: { reason },
  });
}

export function noSuchLink() {
  return new AppError("NOT_FOUND", { message: "No such linked account." });
}

function accountClosing() {
  return new AppError("FORBIDDEN", { message: "This account cannot be changed right now." });
}

/** A request already past the session check when its account asked for deletion. */
export async function refuseDeactivated(db: PgDatabase, userId: string): Promise<void> {
  const [owner] = await db.select({ deactivated }).from(user).where(eq(user.id, userId));
  if (!owner || owner.deactivated) throw accountClosing();
}

export function listGamingAccounts(db: PgDatabase, userId: string): Promise<GamingAccountRow[]> {
  return db
    .select()
    .from(userGamingAccount)
    .where(eq(userGamingAccount.userId, userId))
    .orderBy(asc(userGamingAccount.createdAt), asc(userGamingAccount.linkId));
}

export async function startGamingLink(
  db: PgDatabase,
  gaming: GamingClient,
  args: { userId: string; sessionId: string; webOrigin: string; provider: Provider },
) {
  const state = newSecret();
  const verifier = newSecret();
  // Before the insert: Gaming only builds an address here, so a failure leaves nothing to clean.
  const begun = await gaming.call("beginLink", {
    provider: args.provider,
    state,
    nonce: await nonceOf(state),
    codeChallenge: await codeChallengeOf(verifier),
    returnTo: returnToOf(args.provider, args.webOrigin, state),
  });
  if (!begun.ok) {
    if (begun.error.code !== "PROVIDER_DISABLED") throw gamingUnavailable();
    throw new AppError("BAD_REQUEST", {
      message: "This provider cannot be linked yet.",
      data: { reason: "PROVIDER_DISABLED" },
    });
  }
  const [attempt] = await db
    .insert(gamingLinkAttempt)
    .values({
      linkId: newLinkId(),
      userId: args.userId,
      sessionId: args.sessionId,
      provider: args.provider,
      stateHash: await sha256Hex(state),
      providerCodeVerifier: verifier,
      expiresAt: sql`clock_timestamp() + interval '10 minutes'`,
    })
    .returning({ linkId: gamingLinkAttempt.linkId, expiresAt: gamingLinkAttempt.expiresAt });
  return {
    attemptId: attempt.linkId,
    authorizeUrl: begun.data.authorizeUrl,
    expiresAt: attempt.expiresAt,
  };
}

/** The `openid.*` fields by name, or null when one is repeated or missing. */
function steamProof(entries: readonly string[][]): Record<string, string> | null {
  const proof = new Map<string, string>();
  for (const [name = "", value = ""] of entries) {
    if (!name.startsWith("openid.")) continue;
    if (proof.has(name) || value.length > STEAM_PROOF_VALUE_MAX_LENGTH) return null;
    proof.set(name, value);
  }
  return STEAM_PROOF_FIELDS.every((name) => proof.get(name)) ? Object.fromEntries(proof) : null;
}

/** The provider's one-use code, or null when it refused the sign-in or the code is repeated. */
function oauthCode(entries: readonly string[][]): string | null {
  const codes = entries.filter(([name]) => name === "code");
  return (codes.length === 1 && codes[0]?.[1]) || null;
}

/** The contract's bound on `iss`; a longer one is refused before Gaming hears of it. */
const ISSUER_MAX_LENGTH = 256;

/** What Gaming checks the sign-in with, or null when the return address does not hold it. */
async function linkProof(
  {
    provider,
    providerCodeVerifier,
  }: { provider: GamingAccountRow["provider"]; providerCodeVerifier: string },
  { webOrigin, state, entries }: { webOrigin: string; state: string; entries: string[][] },
) {
  // Left by a newer release that was rolled back. Its code must not be sent as another provider's.
  if (provider === "chesscom") return null;
  const returnTo = returnToOf(provider, webOrigin, state);
  if (provider === "steam") {
    const params = steamProof(entries);
    return (
      params && {
        provider,
        proof: { kind: "steam_openid" as const, params, expectedReturnTo: returnTo },
      }
    );
  }
  const code = oauthCode(entries);
  if (!code) return null;
  const proof = {
    code,
    codeVerifier: providerCodeVerifier,
    nonce: await nonceOf(state),
    redirectUri: returnTo,
  };
  if (provider === "riot") return { provider, proof: { kind: "riot_rso" as const, ...proof } };
  // Who FACEIT says it is (RFC 9207). Gaming checks the value.
  const issuers = entries.filter(([name]) => name === "iss").map(([, value = ""]) => value);
  const [issuer] = issuers;
  if (issuers.length > 1 || (issuer && issuer.length > ISSUER_MAX_LENGTH)) return null;
  return {
    provider,
    proof: { kind: "faceit_oauth" as const, ...proof, ...(issuer !== undefined && { issuer }) },
  };
}

/**
 * Gives up a `verifying` attempt. The trigger on this delete tells Gaming to
 * undo the link, so the row must not be moved to `abandoned` first.
 */
async function endAttempt(db: PgDatabase, linkId: string): Promise<void> {
  await db.delete(gamingLinkAttempt).where(eq(gamingLinkAttempt.linkId, linkId));
}

export async function completeGamingLink(
  db: PgDatabase,
  gaming: GamingClient,
  args: {
    userId: string;
    sessionId: string;
    webOrigin: string;
    state: string;
    entries: string[][];
  },
): Promise<GamingAccountRow> {
  const { userId } = args;
  // One statement, so a state works once, and only for the person and login that started it.
  const [attempt] = await db
    .update(gamingLinkAttempt)
    .set({ status: "verifying", commitBefore: sql`clock_timestamp() + interval '15 seconds'` })
    .where(
      and(
        eq(gamingLinkAttempt.stateHash, await sha256Hex(args.state)),
        eq(gamingLinkAttempt.userId, userId),
        eq(gamingLinkAttempt.sessionId, args.sessionId),
        eq(gamingLinkAttempt.status, "pending"),
        sql`${gamingLinkAttempt.expiresAt} > clock_timestamp()`,
      ),
    )
    .returning();
  if (!attempt?.commitBefore) throw linkRefused("LINK_ATTEMPT_INVALID");
  const { linkId, provider } = attempt;

  const proof = await linkProof(attempt, args);
  if (!proof) {
    await endAttempt(db, linkId);
    throw linkRefused("PROOF_INVALID");
  }

  const existing = await listGamingAccounts(db, userId);
  const linked = await gaming.call(
    "linkAccount",
    {
      linkId,
      existingUserLinkIds: existing.map((account) => account.linkId),
      ...proof,
    },
    attempt.commitBefore,
  );
  if (!linked.ok) {
    switch (linked.error.code) {
      case "ALREADY_LINKED": {
        // An attempt of theirs whose answer was lost may be what holds the account in
        // Gaming. The `deliver-gaming-intents` duty has it undone within minutes.
        const [unsettled] = await db
          .select({ linkId: gamingLinkAttempt.linkId })
          .from(gamingLinkAttempt)
          .where(
            and(
              eq(gamingLinkAttempt.userId, userId),
              eq(gamingLinkAttempt.provider, provider),
              eq(gamingLinkAttempt.status, "verifying"),
              ne(gamingLinkAttempt.linkId, linkId),
            ),
          )
          .limit(1);
        await endAttempt(db, linkId);
        if (unsettled) throw gamingUnavailable();
        throw new AppError("CONFLICT", {
          message: "This account is already linked to someone else.",
          data: { reason: "ALREADY_LINKED" },
        });
      }
      case "PROOF_INVALID":
      case "LINK_ENDED":
        await endAttempt(db, linkId);
        throw linkRefused("PROOF_INVALID");
      default:
        // Gaming may have committed. The attempt stays `verifying` until the
        // `deliver-gaming-intents` duty settles it and has the link undone.
        throw gamingUnavailable(
          linked.error.code === "PROVIDER_UNAVAILABLE" ? linked.error.code : undefined,
        );
    }
  }

  const { reusedLinkId, displayName } = linked.data;
  if (reusedLinkId !== null) {
    await endAttempt(db, linkId);
    const [reused] = await db
      .select()
      .from(userGamingAccount)
      .where(and(eq(userGamingAccount.linkId, reusedLinkId), eq(userGamingAccount.userId, userId)));
    // Unlinked while the provider was answering, so Gaming is about to end that link.
    if (!reused) throw linkRefused("PROOF_INVALID");
    return reused;
  }
  return publishGamingLink(db, { linkId, userId, provider, displayName: stripNul(displayName) });
}

/**
 * Makes a link Gaming holds visible in Core. The link is inserted before its
 * attempt is deleted: the other way round, the delete would have it undone.
 */
async function publishGamingLink(
  db: PgDatabase,
  link: { linkId: string; userId: string; provider: Provider; displayName: string },
): Promise<GamingAccountRow> {
  const ofAttempt = eq(gamingLinkAttempt.linkId, link.linkId);
  const outcome = await withTransactionRetry(() =>
    db.transaction(async (tx) => {
      // Users before everything else, as a ban and a deletion lock them: both reach the
      // attempt afterwards, through the session or the account they delete.
      const [owner] = (await lockUserState(tx, [link.userId])).rows;
      const [held] = await tx
        .select({ linkId: gamingLinkAttempt.linkId })
        .from(gamingLinkAttempt)
        .where(and(ofAttempt, eq(gamingLinkAttempt.status, "verifying")))
        .for("no key update");
      // The login ended, or the jobs Worker gave the attempt up: Gaming undoes the link.
      if (!held) return "gone";
      const isBanned =
        owner?.banned && (owner.banExpires === null || owner.banExpires.getTime() > Date.now());
      const [{ links }] = await tx
        .select({ links: count() })
        .from(userGamingAccount)
        .where(
          and(
            eq(userGamingAccount.userId, link.userId),
            eq(userGamingAccount.provider, link.provider),
          ),
        );
      const refusal =
        !owner || owner.deactivated || isBanned
          ? "closed"
          : links >= GAMING_LINKS_PER_PROVIDER
            ? "limit"
            : null;
      if (refusal) {
        await tx.delete(gamingLinkAttempt).where(ofAttempt);
        return refusal;
      }
      const [account] = await tx
        .insert(userGamingAccount)
        .values({
          ...link,
          consentedAt: sql`now()`,
          consentVersion: GAMING_CONSENT_VERSION[link.provider],
        })
        .returning();
      await tx.delete(gamingLinkAttempt).where(ofAttempt);
      return account;
    }),
  );
  if (outcome === "limit") {
    throw new AppError("CONFLICT", {
      message: `You can link at most ${GAMING_LINKS_PER_PROVIDER} accounts per provider.`,
      data: { reason: "LINK_LIMIT" },
    });
  }
  if (outcome === "closed") throw accountClosing();
  if (outcome === "gone") throw linkRefused("LINK_ATTEMPT_INVALID");
  return outcome;
}

const ownLink = (userId: string, linkId: string) =>
  and(eq(userGamingAccount.linkId, linkId), eq(userGamingAccount.userId, userId));

export type GamingAccountSettings = Partial<
  Pick<
    GamingAccountRow,
    "visibility" | "showRanks" | "showLibrary" | "showMatches" | "publicStatsProfile"
  >
> & {
  syncAchievements?: boolean | undefined;
  syncDota2?: boolean | undefined;
  showOnGamePages?: boolean | undefined;
};

/** Turning achievements on is the consent. Asked again while they are on, the first one stands. */
const achievementsConsent = (isOn: boolean) => ({
  achievementsConsentedAt: isOn
    ? sql`coalesce(${userGamingAccount.achievementsConsentedAt}, now())`
    : null,
  achievementsConsentVersion: isOn
    ? sql`coalesce(${userGamingAccount.achievementsConsentVersion}, ${ACHIEVEMENTS_CONSENT_VERSION})`
    : null,
});

/** The same for being shown to followers on game pages. */
const gamePagesConsent = (isOn: boolean) => ({
  gamePagesConsentedAt: isOn
    ? sql`coalesce(${userGamingAccount.gamePagesConsentedAt}, now())`
    : null,
  gamePagesConsentVersion: isOn
    ? sql`coalesce(${userGamingAccount.gamePagesConsentVersion}, ${GAME_PAGES_CONSENT_VERSION})`
    : null,
});

/**
 * The same for reading Dota 2 matches. They start hidden every time: off also turns "Show matches"
 * off, and on does so unless the same save turns it on.
 */
const dota2Consent = (isOn: boolean, { showMatches }: GamingAccountSettings) => ({
  dota2ConsentedAt: isOn ? sql`coalesce(${userGamingAccount.dota2ConsentedAt}, now())` : null,
  dota2ConsentVersion: isOn
    ? sql`coalesce(${userGamingAccount.dota2ConsentVersion}, ${DOTA2_CONSENT_VERSION})`
    : null,
  showMatches: isOn
    ? (showMatches ??
      sql`${userGamingAccount.showMatches} and ${userGamingAccount.dota2ConsentedAt} is not null`)
    : false,
});

/** `revision` is left alone: a trigger raises it when Gaming must hear about the change. */
export async function updateGamingAccount(
  db: PgDatabase,
  args: { userId: string; linkId: string; settings: GamingAccountSettings },
): Promise<GamingAccountRow> {
  const { syncAchievements, syncDota2, showOnGamePages, ...settings } = args.settings;
  const ofLink = ownLink(args.userId, args.linkId);
  if ([syncAchievements, syncDota2, showOnGamePages].some((value) => value !== undefined)) {
    const [link] = await db
      .select({ provider: userGamingAccount.provider })
      .from(userGamingAccount)
      .where(ofLink);
    if (link && link.provider !== "steam") {
      throw new AppError("BAD_REQUEST", { message: "Only a Steam account has this setting." });
    }
  }
  const [account] = await db
    .update(userGamingAccount)
    .set({
      ...settings,
      ...(syncAchievements !== undefined && achievementsConsent(syncAchievements)),
      ...(syncDota2 !== undefined && dota2Consent(syncDota2, settings)),
      ...(showOnGamePages !== undefined && gamePagesConsent(showOnGamePages)),
    })
    .where(ofLink)
    .returning();
  if (!account) throw noSuchLink();
  return account;
}

export async function removeGamingAccount(
  db: PgDatabase,
  gaming: GamingClient,
  args: { userId: string; linkId: string },
): Promise<{ removed: boolean }> {
  const removed = await db
    .delete(userGamingAccount)
    .where(ownLink(args.userId, args.linkId))
    .returning({ linkId: userGamingAccount.linkId });
  if (removed.length === 0) return { removed: false };
  // Only faster: the queued intent has Gaming delete the data whatever this answers.
  await gaming.call("unlinkAccount", { linkId: args.linkId });
  return { removed: true };
}

export async function refreshGamingAccount(
  db: PgDatabase,
  gaming: GamingClient,
  args: { userId: string; linkId: string },
) {
  const [account] = await db
    .select({ linkId: userGamingAccount.linkId })
    .from(userGamingAccount)
    .where(ownLink(args.userId, args.linkId));
  if (!account) throw noSuchLink();
  const result = await gaming.call("requestRefresh", { linkId: account.linkId });
  if (result.ok) return result.data;
  switch (result.error.code) {
    case "COOLDOWN":
      throw new AppError("TOO_MANY_REQUESTS", {
        message: "This account was refreshed recently. Try again later.",
        data: {
          reason: "REFRESH_COOLDOWN",
          retryAfterSeconds: result.error.retryAfterSeconds ?? 60,
        },
      });
    case "NOT_FOUND":
      throw noSuchLink();
    default:
      throw gamingUnavailable();
  }
}

/**
 * The links of a profile this viewer may see, oldest first. A profile the viewer
 * may not open is a 404, private accounts included, before Gaming hears anything.
 */
export async function visibleGamingAccounts(
  db: PgDatabase,
  args: { username: string; viewerId: string },
): Promise<{ isOwner: boolean; accounts: GamingAccountRow[] }> {
  const rows = await db
    .select({
      ownerId: user.id,
      isFollowed: viewerIsFollowing(args.viewerId),
      account: userGamingAccount,
    })
    .from(user)
    .leftJoin(userGamingAccount, eq(userGamingAccount.userId, user.id))
    .where(
      and(
        eq(user.username, normalizeUsername(args.username)),
        visibleUser(args.viewerId),
        not(privateUserHidden(args.viewerId)),
      ),
    )
    .orderBy(asc(userGamingAccount.createdAt), asc(userGamingAccount.linkId));
  const [target] = rows;
  if (!target) throw new AppError("NOT_FOUND", { message: "No such user." });
  const isOwner = target.ownerId === args.viewerId;
  const accounts = rows.flatMap(({ account }) =>
    account &&
    (isOwner ||
      account.visibility === "everyone" ||
      (account.visibility === "followers" && target.isFollowed))
      ? [account]
      : [],
  );
  return { isOwner, accounts };
}

/**
 * Keeps the names Core shows without Gaming (Settings, an outage) current. Best
 * effort: the next read tries again. No trigger queues an intent for a name.
 */
async function saveDisplayNames(
  db: PgDatabase,
  accounts: GamingAccountRow[],
  live: ReadonlyMap<string, { displayName: string }>,
): Promise<void> {
  const names = accounts
    .map(({ linkId, displayName }) => ({
      linkId,
      displayName,
      name: stripNul(live.get(linkId)?.displayName ?? ""),
    }))
    .filter(({ name, displayName }) => name && name !== displayName);
  if (names.length === 0) return;
  try {
    await db.execute(sql`
      update user_gaming_account a set display_name = v.name
      from unnest(${sql.param(names.map(({ linkId }) => linkId))}::text[],
        ${sql.param(names.map(({ name }) => name))}::text[]) as v(link_id, name)
      where a.link_id = v.link_id`);
  } catch {
    console.error({ event: "gaming_display_name_update_deferred" });
  }
}

/**
 * Whether anyone may see this account's achievement counts. Gaming deletes them only once the
 * queued withdrawal reaches it, so until then Core is what hides them, from the owner too.
 */
const hasAchievements = (account: Pick<GamingAccountRow, "achievementsConsentedAt">) =>
  account.achievementsConsentedAt !== null;

/** The same for an account's Dota 2 matches. Only a Steam account can have the consent. */
export const hasDota2 = (account: Pick<GamingAccountRow, "dota2ConsentedAt">) =>
  account.dota2ConsentedAt !== null;

/** A profile's gaming cards. A Gaming outage still shows which accounts are linked. */
export async function readUserGaming(
  db: PgDatabase,
  gaming: GamingClient,
  args: { username: string; viewerId: string; writesBlocked: boolean },
) {
  const { isOwner, accounts } = await visibleGamingAccounts(db, args);
  if (accounts.length === 0) return { status: "ok" as const, accounts: [] };
  const summary = await gaming.call("getUserGamingSummary", {
    linkIds: accounts.map((account) => account.linkId),
  });
  const live = new Map(
    summary.ok ? summary.data.accounts.map((account) => [account.linkId, account]) : [],
  );
  if (!args.writesBlocked) await saveDisplayNames(db, accounts, live);
  return {
    status: summary.ok ? ("ok" as const) : ("unavailable" as const),
    accounts: accounts.map((account) => {
      const { linkId, provider, displayName, publicStatsProfile } = account;
      const data = live.get(linkId);
      const isSteam = provider === "steam";
      const isRiot = provider === "riot";
      // The sync state says whether the Steam library is private, so it hides with the counts.
      const showsLibrary = isSteam && (isOwner || account.showLibrary);
      const isFaceit = provider === "faceit";
      const showsLevel = isFaceit && (isOwner || account.showRanks);
      const showsMatches =
        (isRiot || isFaceit || hasDota2(account)) && (isOwner || account.showMatches);
      const dota2 = isSteam && showsMatches ? data?.dota2 : null;
      return {
        linkId,
        provider,
        displayName: data?.displayName ?? displayName,
        showsLibrary,
        showsMatches,
        showsLevel,
        steam:
          showsLibrary && data?.steam
            ? {
                ...data.steam,
                achievementsUnlocked: hasAchievements(account)
                  ? (data.steam.achievementsUnlocked ?? null)
                  : null,
              }
            : null,
        faceit: (showsLevel && data?.faceit) || null,
        // Its sync state says whether Steam keeps the matches private, so only the owner gets it.
        dota2: dota2 ? { recent: dota2.recent, sync: isOwner ? dota2.sync : null } : null,
        // Gaming leaves `dota2` out while it has Dota 2 closed, or is too old to know it.
        offersDota2: isOwner && isSteam && data?.dota2 !== undefined,
        sync: ((showsLibrary || showsLevel || (isFaceit && showsMatches)) && data?.sync) || null,
        // Gaming may not have heard yet that the public profile was turned off.
        publicPath: (isFaceit && publicStatsProfile && data?.publicPath) || null,
        games: (isRiot && data?.games ? data.games : []).map((played) => ({
          ...played,
          publicPath: publicStatsProfile ? played.publicPath : null,
        })),
      };
    }),
  };
}

async function igdbIdOf(db: PgDatabase, slug: string): Promise<number> {
  const [page] = await db.select({ igdbId: game.igdbId }).from(game).where(eq(game.slug, slug));
  if (!page) throw new AppError("NOT_FOUND", { message: "No such game." });
  return page.igdbId;
}

/** Counter-Strike 2 at IGDB: the one game that a FACEIT account holds something of. */
const CS2_IGDB_ID = 242_408;

/**
 * What the caller's own accounts hold of one game, whatever they show to others: nobody else
 * can ask. An outage is an empty answer that says so, because the game's page does not need it.
 */
export async function readOwnGameData(
  db: PgDatabase,
  gaming: GamingClient,
  { userId, slug }: { userId: string; slug: string },
) {
  const igdbId = await igdbIdOf(db, slug);
  // Not Riot until it approves our production access; the contract and the answer are ready for it.
  const accounts = (await listGamingAccounts(db, userId)).filter(
    ({ provider }) => provider === "steam" || (provider === "faceit" && igdbId === CS2_IGDB_ID),
  );
  if (accounts.length === 0) return { status: "ok" as const, items: [] };
  const answer = await gaming.call("getGameData", {
    linkIds: accounts.map(({ linkId }) => linkId),
    igdbId,
  });
  if (!answer.ok) return { status: "unavailable" as const, items: [] };
  const held = new Map(answer.data.items.map((item) => [item.linkId, item]));
  return {
    status: "ok" as const,
    // From Core's own accounts, so their order holds and a link that is not theirs never shows.
    items: accounts.flatMap((account) => {
      const data = held.get(account.linkId);
      if (!data) return [];
      return {
        linkId: account.linkId,
        provider: account.provider,
        displayName: account.displayName,
        playtimeMinutes: data.playtimeMinutes,
        achievements: hasAchievements(account) ? data.achievements : null,
        ranks: data.ranks,
        faceit: (account.provider === "faceit" && data.faceit) || null,
      };
    }),
  };
}

/** The accepted follows whose Steam account the viewer may see on game pages, latest follow first. */
function followedSteamLinks(db: PgDatabase, viewerId: string) {
  return db
    .select({
      linkId: userGamingAccount.linkId,
      achievementsConsentedAt: userGamingAccount.achievementsConsentedAt,
      user: userCardColumns(),
    })
    .from(follow)
    .innerJoin(user, eq(user.id, follow.followingId))
    .innerJoin(userGamingAccount, eq(userGamingAccount.userId, user.id))
    .where(
      and(
        // An accepted follow, so a private account needs no check of its own.
        eq(follow.followerId, viewerId),
        visibleUser(viewerId),
        isNotNull(user.username),
        eq(userGamingAccount.provider, "steam"),
        eq(userGamingAccount.showLibrary, true),
        inArray(userGamingAccount.visibility, ["everyone", "followers"]),
        isNotNull(userGamingAccount.gamePagesConsentedAt),
      ),
    )
    .orderBy(
      desc(follow.createdAt),
      desc(follow.followingId),
      asc(userGamingAccount.createdAt),
      asc(userGamingAccount.linkId),
    )
    .limit(FOLLOWED_GAME_LINKS_MAX + 1);
}

/**
 * The people the viewer follows who have this game and agreed to appear on game pages, most
 * played first. Core settles who they are before Gaming hears a link ID, and Gaming never learns
 * who asks. Never add the viewer's own links to the call.
 */
export async function readFollowedGamePlayers(
  db: PgDatabase,
  gaming: GamingClient,
  { viewerId, slug }: { viewerId: string; slug: string },
) {
  const igdbId = await igdbIdOf(db, slug);
  const found = await followedSteamLinks(db, viewerId);
  const totalIsCapped = found.length > FOLLOWED_GAME_LINKS_MAX;
  const links = found.slice(0, FOLLOWED_GAME_LINKS_MAX);
  if (links.length === 0) return { status: "ok" as const, items: [], total: 0, totalIsCapped };
  const answer = await gaming.call("getGameData", {
    linkIds: links.map(({ linkId }) => linkId),
    igdbId,
  });
  if (!answer.ok) {
    return { status: "unavailable" as const, items: [], total: 0, totalIsCapped: false };
  }
  const held = new Map(answer.data.items.map((item) => [item.linkId, item]));
  // From Core's own rows, so a link that only Gaming names never shows.
  const owned = links.flatMap((link) => {
    const data = held.get(link.linkId);
    if (!data) return [];
    return {
      user: link.user,
      playtimeMinutes: data.playtimeMinutes ?? 0,
      achievements: hasAchievements(link) ? data.achievements : null,
    };
  });
  // The sort is stable, so equal play times keep the latest follow first, and a person's accounts
  // keep the one linked first ahead. Each person's first row is then the account they played most.
  owned.sort((a, b) => b.playtimeMinutes - a.playtimeMinutes);
  const seen = new Set<string>();
  const players = owned.filter(({ user: { id } }) => !seen.has(id) && seen.add(id));
  return {
    status: "ok" as const,
    items: players.slice(0, FOLLOWED_GAME_PLAYERS_SHOWN),
    total: players.length,
    totalIsCapped,
  };
}

/** The catalog's page and cover of these games, by IGDB ID. A game it does not have is missing. */
export async function catalogGames(db: PgDatabase, igdbIds: number[]) {
  if (igdbIds.length === 0)
    return new Map<number, { slug: string; coverMediaPath: string | null }>();
  const pages = await db
    .select({ igdbId: game.igdbId, slug: game.slug, coverMediaPath: game.coverMediaPath })
    .from(game)
    .where(sql`${game.igdbId} = any(${sql.param(igdbIds)}::int[])`);
  return new Map(pages.map(({ igdbId, ...page }) => [igdbId, page]));
}

export async function readSteamLibrary(
  db: PgDatabase,
  gaming: GamingClient,
  args: {
    username: string;
    viewerId: string;
    linkId?: string;
    sort: "playtime" | "recent" | "name" | "achievements";
    q?: string;
    matchedOnly?: boolean;
    minPlaytimeMinutes?: number;
    cursor?: string;
    limit: number;
  },
) {
  const { username, viewerId, linkId, sort, ...query } = args;
  const { isOwner, accounts } = await visibleGamingAccounts(db, { username, viewerId });
  const account = accounts.find(
    (link) =>
      link.provider === "steam" &&
      (isOwner || link.showLibrary) &&
      (linkId === undefined || link.linkId === linkId),
  );
  if (!account) throw new AppError("NOT_FOUND", { message: "No such library." });
  const showsAchievements = hasAchievements(account);
  const library = await gaming.call("getSteamLibrary", {
    linkId: account.linkId,
    // The order alone would tell which games have the most unlocked.
    sort: sort === "achievements" && !showsAchievements ? "playtime" : sort,
    ...query,
  });
  if (!library.ok) {
    switch (library.error.code) {
      case "BAD_CURSOR":
        throw new AppError("BAD_REQUEST", { message: "Malformed pagination cursor." });
      case "NOT_FOUND":
        throw new AppError("NOT_FOUND", { message: "No such library." });
      default:
        throw gamingUnavailable();
    }
  }
  const { items, nextCursor, sync } = library.data;
  const pages = await catalogGames(
    db,
    items.flatMap(({ igdbId }) => igdbId ?? []),
  );
  return {
    items: items.map((item) => ({
      ...item,
      achievements: (showsAchievements && item.achievements) || null,
      game: (item.igdbId !== null && pages.get(item.igdbId)) || null,
    })),
    nextCursor,
    sync,
  };
}

/**
 * One game of the caller's own Steam account, with the token that lets `createPost` show it. Whom
 * the account is shown to does not matter: its owner chooses to post the game.
 */
export async function createSteamGameCardToken(
  db: PgDatabase,
  gaming: GamingClient,
  signer: SteamGameCardTokenSigner,
  { userId, linkId, appId }: { userId: string; linkId: string; appId: number },
) {
  const [link] = await activeGamingLink(db, "steam", { userId, linkId });
  if (!link) throw noSuchLink();
  const library = await gaming.call("getSteamLibrary", { linkId, appId, sort: "name", limit: 1 });
  if (!library.ok && library.error.code !== "NOT_FOUND") throw gamingUnavailable();
  // A Gaming older than contract 1.5.0 ignores `appId` and answers the library's first game.
  const item = library.ok && library.data.items.find((found) => found.appId === appId);
  const capturedAt = library.ok && library.data.sync.lastSyncedAt;
  if (!item || !capturedAt) throw new AppError("NOT_FOUND", { message: "No such game." });
  const { igdbId, playtimeMinutes } = item;
  const card = {
    appId,
    name: stripNul(item.name),
    playtimeMinutes,
    achievements: (hasAchievements(link) && item.achievements) || null,
    capturedAt,
  };
  const pages = await catalogGames(db, igdbId === null ? [] : [igdbId]);
  return {
    steamGameCard: { ...card, game: (igdbId !== null && pages.get(igdbId)) || null },
    ...(await signer.sign({ userId, linkId, steamGameCard: { ...card, igdbId } })),
  };
}
