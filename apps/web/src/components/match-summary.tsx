import type { MatchCard } from "@/api/generated/model";
import { formatDate, formatMinutes } from "@/lib/format";
import { activeTraits, matchResult, queueName, RIOT_GAMES, riotName } from "@/lib/riot-match";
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
          <span aria-hidden="true">{`${stats.kills} / ${stats.deaths} / ${stats.assists}`}</span>
          <span className="sr-only">
            {m.match_kda({ kills: stats.kills, deaths: stats.deaths, assists: stats.assists })}
          </span>
          <span title={m.match_cs_label()}>{stats.cs} CS</span>
        </span>
      )}
      {unit && traitNames}
    </span>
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
