import { lazy } from "react";
import { MatchesAccountCard } from "@/components/matches-account-card";
import type { ProviderCardProps } from "@/components/profile-gaming-rail";
import { formatDecimal } from "@/lib/cs2-match";
import { DOTA2 } from "@/lib/dota2-match";
import { m } from "@/paraglide/messages.js";

const Dota2Matches = lazy(() =>
  import("@/components/dota2-matches").then((module) => ({ default: module.Dota2Matches })),
);

type Account = ProviderCardProps["account"];
type Recent = NonNullable<NonNullable<Account["dota2"]>["recent"]>;

/** Dota 2 on one Steam account, beside its library: the last matches in numbers, and the list behind them. */
export function Dota2AccountCard({
  username,
  isOwnProfile,
  isOutage,
  account,
  isDialogRequested,
  onDialogOpenChange,
}: ProviderCardProps) {
  const recent = account.dota2?.recent;

  return (
    <MatchesAccountCard
      account={account}
      name={DOTA2}
      hasMatches={!!recent}
      summary={recent && <Numbers recent={recent} />}
      links={null}
      note={isOutage || !isOwnProfile ? null : ownNote(account.dota2)}
      description={m.dota2_matches_description()}
      isDialogRequested={isDialogRequested}
      onDialogOpenChange={onDialogOpenChange}
    >
      <Dota2Matches username={username} linkId={account.linkId} isOwnProfile={isOwnProfile} />
    </MatchesAccountCard>
  );
}

const winsOf = ({ wins, matches }: Pick<Recent, "wins" | "matches">) =>
  m.dota2_wins_of({ wins, matches });

function Numbers({ recent }: { recent: Recent }) {
  const { matches, kills, deaths, assists, topHeroes } = recent;
  return (
    <>
      <dl className="space-y-0.5 text-xs">
        <Row label={m.dota2_recent_wins()} value={winsOf(recent)} />
        <Row
          label={
            <>
              <span aria-hidden="true">{m.dota2_average_kda()}</span>
              <span className="sr-only">{m.dota2_average_kda_label()}</span>
            </>
          }
          value={[kills, deaths, assists]
            .map((total) => formatDecimal(total / matches, 1))
            .join(" / ")}
        />
      </dl>
      {topHeroes.length > 0 && (
        <div className="text-xs">
          <p className="text-muted-foreground">{m.dota2_top_heroes()}</p>
          <dl className="space-y-0.5">
            {topHeroes.map((hero) => (
              <Row key={hero.id} label={<bdi>{hero.name}</bdi>} value={winsOf(hero)} />
            ))}
          </dl>
        </div>
      )}
      <p className="text-muted-foreground text-xs">{m.dota2_attribution()}</p>
    </>
  );
}

function Row({ label, value }: { label: React.ReactNode; value: string }) {
  return (
    <div className="flex justify-between gap-2">
      <dt className="text-muted-foreground min-w-0 [overflow-wrap:anywhere]">{label}</dt>
      <dd className="shrink-0 font-medium tabular-nums">{value}</dd>
    </div>
  );
}

/** Why the owner sees no matches, or null. The rail itself explains an outage. */
function ownNote(dota2: Account["dota2"]): string | null {
  // Just turned on: Gaming has not heard of it yet.
  if (!dota2) return m.dota2_syncing();
  const { recent, sync } = dota2;
  if (sync?.status === "provider_private") return m.dota2_private();
  if (recent) return null;
  if (sync?.status === "ok") return m.dota2_empty();
  return sync?.status === "failed" ? m.dota2_sync_failed() : m.dota2_syncing();
}
