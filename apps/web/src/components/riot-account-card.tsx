import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { LazyErrorBoundary } from "@/components/lazy-error-boundary";
import { MatchesSkeleton } from "@/components/matches-skeleton";
import type { ProviderCardProps } from "@/components/profile-gaming-rail";
import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import { RIOT_GAMES, STATS_ORIGIN, statsPageUrl } from "@/lib/riot-match";
import { m } from "@/paraglide/messages.js";

const RiotMatches = lazy(() =>
  import("@/components/riot-matches").then((module) => ({ default: module.RiotMatches })),
);

/**
 * One Riot account beside the profile. The whole card opens its matches when there are
 * some to read, except the links to its public stats pages. As with a Steam library, a
 * refresh that finds Gaming out of reach changes the card, never an open dialog.
 */
export function RiotAccountCard({
  username,
  isOwnProfile,
  isOutage,
  account,
  isDialogRequested,
  onDialogOpenChange,
}: ProviderCardProps) {
  const { displayName, games, showsMatches } = account;
  const hasMatches =
    showsMatches && games.some(({ sync }) => sync.status === "ok" || sync.lastSyncedAt !== null);
  // Whether there ever were matches, for a dialog that is still open when they are lost.
  const [hadMatches, setHadMatches] = useState(hasMatches);
  if (hasMatches && !hadMatches) setHadMatches(true);

  const isOpen = isDialogRequested && showsMatches && hadMatches;
  // An address that asks for matches this card cannot show must not open them later on.
  const isRefused = isDialogRequested && !isOpen;
  useEffect(() => {
    if (isRefused) onDialogOpenChange(false);
  });

  const cardRef = useRef<HTMLDivElement>(null);
  const triggerRef = useRef<HTMLButtonElement>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const note = hasMatches || isOutage ? null : matchesNote(account);

  return (
    <Dialog open={isOpen} onOpenChange={onDialogOpenChange}>
      {/* Focusable by script only: where the focus lands when the trigger is gone. */}
      <div
        ref={cardRef}
        tabIndex={-1}
        className="border-border bg-card has-data-[slot=dialog-trigger]:hover:border-muted-foreground relative space-y-1.5 rounded-2xl border p-3 transition-colors outline-none"
      >
        <div className="flex items-center gap-2">
          <bdi className="min-w-0 truncate text-sm font-medium">{displayName}</bdi>
          <Badge variant="secondary">Riot Games</Badge>
        </div>
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs">
          <RiotGames games={games} />
          {hasMatches && (
            <DialogTrigger
              ref={triggerRef}
              // Its hit area and its focus ring are the card's.
              className="text-link focus-visible:after:ring-ring cursor-pointer font-medium outline-none after:absolute after:inset-0 after:rounded-2xl focus-visible:after:ring-2"
            >
              {m.riot_view_matches()}
            </DialogTrigger>
          )}
        </div>
        {note && <p className="text-muted-foreground text-xs">{note}</p>}
      </div>
      {/* A set height: another tab or game must not resize the dialog under the reader. */}
      <ResponsiveDialogContent
        ref={popupRef}
        // The panel itself: the first control differs with whether the matches are loaded yet.
        initialFocus={popupRef}
        finalFocus={() => triggerRef.current ?? cardRef.current}
        className="h-[min(48rem,calc(100dvh-2rem))] sm:max-w-2xl"
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">
            <bdi>{displayName}</bdi>
          </DialogTitle>
          <DialogDescription>{m.riot_matches_description()}</DialogDescription>
        </DialogHeader>
        <LazyErrorBoundary>
          <Suspense fallback={<MatchesSkeleton />}>
            <RiotMatches username={username} linkId={account.linkId} isOwnProfile={isOwnProfile} />
          </Suspense>
        </LazyErrorBoundary>
      </ResponsiveDialogContent>
    </Dialog>
  );
}

/** "LoL EUW", as a link to its public stats page when the owner has one. */
export function RiotGames({ games }: Pick<ProviderCardProps["account"], "games">) {
  if (games.length === 0) return null;
  return (
    <ul className="text-muted-foreground flex flex-wrap gap-x-3 text-xs">
      {games.map(({ game, region, publicPath }) => {
        const name = [RIOT_GAMES[game], region?.toUpperCase()].filter(Boolean).join(" ");
        const label = m.riot_stats_link({ game: name, site: new URL(STATS_ORIGIN).host });
        return (
          <li key={game}>
            {publicPath ? (
              <a
                href={statsPageUrl(publicPath)}
                target="_blank"
                rel="noopener noreferrer"
                aria-label={label}
                title={label}
                // Above the trigger that covers the profile's card.
                className="text-link focus-visible:ring-ring relative z-10 inline-flex items-center gap-1 rounded-sm outline-none hover:underline focus-visible:ring-2"
              >
                {name}
                <ExternalLink className="size-3" aria-hidden="true" />
              </a>
            ) : (
              name
            )}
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
