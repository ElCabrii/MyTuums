import type { Cs2MatchCard, Dota2MatchCard, MatchCard } from "@/api/generated/model";
import { FaceitLink } from "@/components/faceit-link";
import {
  CS2,
  cs2Result,
  faceitRoomUrl,
  formatDecimal,
  formatPercent,
  mapName,
} from "@/lib/cs2-match";
import { DOTA2, DOTA2_SIDES, gameModeName } from "@/lib/dota2-match";
import { formatDate, formatMinutes } from "@/lib/format";
import {
  activeTraits,
  kdaInWords,
  matchResult,
  queueName,
  RIOT_GAMES,
  riotName,
} from "@/lib/riot-match";
import { cn } from "cn";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/**
 * One player's side of a Riot match. Spans only, because the composer's picker
 * puts it in a button. `iconKey` names a picture nothing serves yet, so none is shown.
 */
export function MatchSide({ card }: { card: MatchCard }) {
  const { unit, stats } = card;
  const traits = activeTraits(card);
  const traitNames = traits.length > 0 && (
    <span className="flex flex-wrap gap-x-3">
      {traits.map((trait) => (
        <bdi key={trait.id}>{`${riotName(trait)} ${trait.tier}`}</bdi>
      ))}
    </span>
  );
  return (
    <span className="text-foreground block text-sm">
      <span className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">
          {unit ? <bdi>{riotName(unit)}</bdi> : traitNames}
        </span>
        <span className="shrink-0 font-medium tabular-nums">{matchResult(card)}</span>
      </span>
      {stats && (
        <span className="flex flex-wrap gap-x-3 tabular-nums">
          <Kda stats={stats} />
          <span title={m.match_cs_label()}>{stats.cs} CS</span>
        </span>
      )}
      {unit && traitNames}
    </span>
  );
}

function Kda({ stats }: { stats: Parameters<typeof kdaInWords>[0] }) {
  return (
    <>
      <span aria-hidden="true">{`${stats.kills} / ${stats.deaths} / ${stats.assists}`}</span>
      <span className="sr-only">{kdaInWords(stats)}</span>
    </>
  );
}

/** What both sides of a match have in common. */
export function MatchFacts({
  card: { game, queue, durationSeconds, patch, startedAt },
  teams,
}: {
  card: MatchCard;
  /** Whether two people played it on the same side. */
  teams?: string;
}) {
  return (
    <span className="text-muted-foreground flex flex-wrap gap-x-3 text-xs tabular-nums">
      {teams && <span>{teams}</span>}
      <span>
        {RIOT_GAMES[game]} {queueName(queue)}
      </span>
      <span>{formatMinutes(durationSeconds, getLocale())}</span>
      <span>{m.match_patch({ patch })}</span>
      <time dateTime={startedAt}>{formatDate(new Date(startedAt), getLocale())}</time>
    </span>
  );
}

/** One side with its facts: a row of the match lists. */
export function MatchSummary({ card }: { card: MatchCard }) {
  return (
    <span className="block space-y-1">
      <MatchSide card={card} />
      <MatchFacts card={card} />
    </span>
  );
}

/** The match a post shows. A fill and no border: it sits inside bordered cards. */
export function PostMatchCard({ card, className }: { card: MatchCard; className?: string }) {
  return (
    <div className={cn("bg-muted rounded-lg p-3", className)}>
      <MatchSummary card={card} />
    </div>
  );
}

/** One player's side of a CS2 match on FACEIT, in spans for the same reason. */
export function Cs2MatchSide({ card }: { card: Cs2MatchCard }) {
  return (
    <span className="text-foreground block text-sm">
      <span className="flex items-baseline justify-between gap-3">
        <span className="min-w-0 font-medium [overflow-wrap:anywhere]">{mapName(card.map)}</span>
        <span className="shrink-0 font-medium tabular-nums">{cs2Result(card)}</span>
      </span>
      <span className="flex flex-wrap gap-x-3 tabular-nums">
        <Kda stats={card} />
        <Stat
          label={m.match_headshots_label()}
          value={formatPercent(card.headshotPercent)}
          unit="HS"
        />
        {card.adr !== null && (
          <Stat label={m.match_adr_label()} value={formatDecimal(card.adr, 1)} unit="ADR" />
        )}
        <Stat label={m.match_mvps_label()} value={String(card.mvps)} unit="MVP" />
      </span>
    </span>
  );
}

/** "47% HS" for whoever knows the letters, and "Headshots 47%" for a screen reader. */
function Stat({ label, value, unit }: { label: string; value: string; unit: string }) {
  return (
    <span>
      <span aria-hidden="true" title={label}>{`${value} ${unit}`}</span>
      <span className="sr-only">{`${label} ${value}`}</span>
    </span>
  );
}

/** FACEIT's page of a match, named after the match: a list has one of these on each row. */
export function Cs2MatchLink({ card }: { card: Cs2MatchCard }) {
  const match = [
    mapName(card.map),
    cs2Result(card),
    formatDate(new Date(card.finishedAt), getLocale()),
  ].join(", ");
  return (
    <FaceitLink href={faceitRoomUrl(card.roomId)} label={m.faceit_view_match_label({ match })}>
      {m.faceit_view_match()}
    </FaceitLink>
  );
}

export function Cs2MatchFacts({
  card: { finishedAt },
  teams,
}: {
  card: Cs2MatchCard;
  /** Whether two people played it on the same side. */
  teams?: string | undefined;
}) {
  return (
    <span className="text-muted-foreground flex flex-wrap gap-x-3 text-xs tabular-nums">
      {teams && <span>{teams}</span>}
      <span>{CS2}</span>
      <time dateTime={finishedAt}>{formatDate(new Date(finishedAt), getLocale())}</time>
    </span>
  );
}

export function Cs2MatchSummary({ card }: { card: Cs2MatchCard }) {
  return (
    <span className="block space-y-1">
      <Cs2MatchSide card={card} />
      <Cs2MatchFacts card={card} />
    </span>
  );
}

/** The CS2 match a post shows, with where it comes from. */
export function PostCs2MatchCard({
  card,
  isLinked,
  className,
}: {
  card: Cs2MatchCard;
  /** Whether it links to FACEIT's page. Not in a dialog or the composer, which are not for reading. */
  isLinked: boolean;
  className?: string;
}) {
  return (
    <div className={cn("bg-muted space-y-1 rounded-lg p-3", className)}>
      <Cs2MatchSummary card={card} />
      <p className="text-muted-foreground flex flex-wrap justify-between gap-x-3 text-xs">
        <span>{m.faceit_attribution()}</span>
        {isLinked && <Cs2MatchLink card={card} />}
      </p>
    </div>
  );
}

/** One player's side of a Dota 2 match, in spans for the same reason. */
export function Dota2MatchSide({ card }: { card: Dota2MatchCard }) {
  const count = new Intl.NumberFormat(getLocale());
  return (
    <span className="text-foreground block text-sm">
      <span className="flex items-baseline justify-between gap-3">
        <bdi className="min-w-0 font-medium [overflow-wrap:anywhere]">{card.hero.name}</bdi>
        <span className="shrink-0 font-medium">
          {card.result === "win" ? m.match_win() : m.match_loss()}
        </span>
      </span>
      <span className="flex flex-wrap gap-x-3 tabular-nums">
        <Kda stats={card} />
        <Stat label={m.match_last_hits_label()} value={count.format(card.lastHits)} unit="LH" />
        <Stat label={m.match_denies_label()} value={count.format(card.denies)} unit="DN" />
        <Stat label={m.match_gpm_label()} value={count.format(card.goldPerMinute)} unit="GPM" />
        <Stat
          label={m.match_xpm_label()}
          value={count.format(card.experiencePerMinute)}
          unit="XPM"
        />
      </span>
    </span>
  );
}

export function Dota2MatchFacts({
  card: { gameMode, isRanked, side, durationSeconds, startedAt },
  teams,
}: {
  card: Dota2MatchCard;
  /** Whether two people played it on the same side. It replaces the side, which is one player's. */
  teams?: string;
}) {
  const mode = gameModeName(gameMode);
  return (
    <span className="text-muted-foreground flex flex-wrap gap-x-3 text-xs tabular-nums">
      {teams && <span>{teams}</span>}
      <span>{DOTA2}</span>
      {mode && <span>{mode}</span>}
      {isRanked && <span>{m.dota2_ranked()}</span>}
      {!teams && <span>{DOTA2_SIDES[side]}</span>}
      <span>{formatMinutes(durationSeconds, getLocale())}</span>
      <time dateTime={startedAt}>{formatDate(new Date(startedAt), getLocale())}</time>
    </span>
  );
}

export function Dota2MatchSummary({ card }: { card: Dota2MatchCard }) {
  return (
    <span className="block space-y-1">
      <Dota2MatchSide card={card} />
      <Dota2MatchFacts card={card} />
    </span>
  );
}

/** The Dota 2 match a post shows, with where it comes from. */
export function PostDota2MatchCard({
  card,
  className,
}: {
  card: Dota2MatchCard;
  className?: string;
}) {
  return (
    <div className={cn("bg-muted space-y-1 rounded-lg p-3", className)}>
      <Dota2MatchSummary card={card} />
      <p className="text-muted-foreground text-xs">{m.dota2_attribution()}</p>
    </div>
  );
}
