import { lazy } from "react";
import { MatchesAccountCard } from "@/components/matches-account-card";
import type { ProviderCardProps } from "@/components/profile-gaming-rail";
import { StatsPageLink } from "@/components/stats-page-link";
import { RIOT_GAMES } from "@/lib/riot-match";
import { m } from "@/paraglide/messages.js";

const RiotMatches = lazy(() =>
  import("@/components/riot-matches").then((module) => ({ default: module.RiotMatches })),
);

/** One Riot account beside the profile. */
export function RiotAccountCard({
  username,
  isOwnProfile,
  isOutage,
  account,
  isDialogRequested,
  onDialogOpenChange,
}: ProviderCardProps) {
  const { games, showsMatches } = account;
  const hasMatches =
    showsMatches && games.some(({ sync }) => sync.status === "ok" || sync.lastSyncedAt !== null);

  return (
    <MatchesAccountCard
      account={account}
      hasMatches={hasMatches}
      links={<RiotGames games={games} />}
      note={hasMatches || isOutage ? null : matchesNote(account)}
      description={m.riot_matches_description()}
      isDialogRequested={isDialogRequested}
      onDialogOpenChange={onDialogOpenChange}
    >
      <RiotMatches username={username} linkId={account.linkId} isOwnProfile={isOwnProfile} />
    </MatchesAccountCard>
  );
}

/** "LoL EUW", as a link to its public stats page when the owner has one. */
export function RiotGames({ games }: Pick<ProviderCardProps["account"], "games">) {
  if (games.length === 0) return null;
  return (
    <ul className="text-muted-foreground flex flex-wrap gap-x-3 text-xs">
      {games.map(({ game, region, publicPath }) => {
        const name = [RIOT_GAMES[game], region?.toUpperCase()].filter(Boolean).join(" ");
        return (
          <li key={game}>
            {publicPath ? <StatsPageLink name={name} publicPath={publicPath} /> : name}
          </li>
        );
      })}
    </ul>
  );
}

/** Why there are no matches to read. The rail itself explains an outage. */
function matchesNote({ showsMatches, games }: ProviderCardProps["account"]): string {
  if (!showsMatches) return m.riot_not_shared();
  return games.some(({ sync }) => sync.status === "failed")
    ? m.riot_sync_failed()
    : m.riot_syncing();
}
