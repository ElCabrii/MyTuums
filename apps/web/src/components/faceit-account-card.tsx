import { lazy } from "react";
import { MatchesAccountCard } from "@/components/matches-account-card";
import type { ProviderCardProps } from "@/components/profile-gaming-rail";
import { StatsPageLink } from "@/components/stats-page-link";
import { CS2, formatDecimal, formatPercent } from "@/lib/cs2-match";
import { faceitLevel } from "@/lib/faceit-level";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

const Cs2Matches = lazy(() =>
  import("@/components/cs2-matches").then((module) => ({ default: module.Cs2Matches })),
);

type Account = ProviderCardProps["account"];

/** One FACEIT account beside the profile: its level and numbers, and its CS2 matches behind them. */
export function FaceitAccountCard({
  username,
  isOwnProfile,
  isOutage,
  account,
  isDialogRequested,
  onDialogOpenChange,
}: ProviderCardProps) {
  const { linkId, displayName, faceit, showsMatches, sync, publicPath } = account;
  const hasMatches = showsMatches && isSynced(sync);

  return (
    <MatchesAccountCard
      account={account}
      hasMatches={hasMatches}
      summary={faceit && <Numbers faceit={faceit} />}
      links={publicPath && <StatsPageLink name={CS2} publicPath={publicPath} />}
      note={isOutage ? null : accountNote(account)}
      description={m.faceit_matches_description()}
      isDialogRequested={isDialogRequested}
      onDialogOpenChange={onDialogOpenChange}
    >
      <Cs2Matches
        username={username}
        linkId={linkId}
        nickname={displayName}
        isOwnProfile={isOwnProfile}
      />
    </MatchesAccountCard>
  );
}

const isSynced = (sync: Account["sync"]) =>
  sync !== null && (sync.status === "ok" || sync.lastSyncedAt !== null);

function Numbers({ faceit }: { faceit: NonNullable<Account["faceit"]> }) {
  const { lifetime } = faceit;
  const level = faceitLevel(faceit);
  return (
    <>
      {level.length > 0 && (
        <p className="flex flex-wrap gap-x-3 text-sm tabular-nums">
          {level.map((part) => (
            <span key={part}>{part}</span>
          ))}
          {faceit.region && <span className="text-muted-foreground">{faceit.region}</span>}
        </p>
      )}
      {lifetime && (
        <dl className="grid grid-cols-2 gap-x-4 gap-y-0.5 text-xs">
          {[
            [m.faceit_stat_matches(), lifetime.matches.toLocaleString(getLocale())],
            [m.faceit_stat_kd(), formatDecimal(lifetime.kdRatio, 2)],
            [m.faceit_stat_win_rate(), formatPercent(lifetime.winRatePercent)],
            [m.faceit_stat_headshots(), formatPercent(lifetime.headshotPercent)],
          ].map(([label, value]) => (
            <div key={label} className="flex justify-between gap-2">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="shrink-0 font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <p className="text-muted-foreground text-xs">{m.faceit_attribution()}</p>
    </>
  );
}

/** Why something the owner shows is not there. The rail itself explains an outage. */
function accountNote({ showsLevel, showsMatches, faceit, sync }: Account): string | null {
  // Nothing is shown but the name.
  if (!showsLevel && !showsMatches) return null;
  if (!isSynced(sync))
    return sync?.status === "failed" ? m.faceit_sync_failed() : m.faceit_syncing();
  return showsLevel && !faceit ? m.faceit_no_stats() : null;
}
