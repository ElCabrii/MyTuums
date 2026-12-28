import { lazy, Suspense, useEffect, useRef, useState } from "react";
import { GamesSkeleton } from "@/components/games-skeleton";
import { LazyErrorBoundary } from "@/components/lazy-error-boundary";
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
import { formatCount, formatPlaytime } from "@/lib/format";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

const SteamLibrary = lazy(() =>
  import("@/components/steam-library").then((module) => ({ default: module.SteamLibrary })),
);

const CARD = "border-border bg-card block w-full space-y-1.5 rounded-2xl border p-3 text-start";

/**
 * One Steam account beside the profile. The card opens its library when there is one
 * to browse. A refresh that finds Steam private or out of reach changes the card, not
 * an open library: closing it would lose the reader's search and place.
 */
export function SteamAccountCard({
  username,
  isOwnProfile,
  account,
  isDialogRequested,
  onDialogOpenChange,
}: ProviderCardProps) {
  const { linkId, displayName, steam, showsLibrary } = account;
  const note = libraryNote(account, isOwnProfile);
  const summary = note === null && steam ? librarySummary(steam) : null;
  // The last summary there was, for the title of a library that is still open.
  const [lastSummary, setLastSummary] = useState(summary);
  if (summary !== null && summary !== lastSummary) setLastSummary(summary);

  // An outage has no counts to read (`steam` is null): an open library keeps its sort and its pages.
  const [hasAchievements, setHasAchievements] = useState(Boolean(steam?.achievementsUnlocked));
  if (steam && Boolean(steam.achievementsUnlocked) !== hasAchievements)
    setHasAchievements(!hasAchievements);

  const isOpen = isDialogRequested && showsLibrary && lastSummary !== null;
  // An address that asks for a library this card cannot show must not open it later on.
  const isRefused = isDialogRequested && !isOpen;
  useEffect(() => {
    if (isRefused) onDialogOpenChange(false);
  });

  const cardRef = useRef<HTMLElement | null>(null);
  const popupRef = useRef<HTMLDivElement>(null);
  const setCard = (element: HTMLElement | null) => {
    cardRef.current = element;
  };
  const name = (
    <span className="flex items-center gap-2">
      <bdi className="min-w-0 truncate text-sm font-medium">{displayName}</bdi>
      <Badge variant="secondary">Steam</Badge>
    </span>
  );

  return (
    <Dialog open={isOpen} onOpenChange={onDialogOpenChange}>
      {summary === null ? (
        // Focusable by script only: where the focus lands when an open library closes.
        <div ref={setCard} tabIndex={-1} className={`${CARD} outline-none`}>
          {name}
          {note && <p className="text-muted-foreground text-xs">{note}</p>}
        </div>
      ) : (
        // The border answers the pointer: on `bg-muted`, dark `text-link` falls under 4.5:1.
        <DialogTrigger
          ref={setCard}
          className={`${CARD} hover:border-muted-foreground focus-visible:ring-ring cursor-pointer transition-colors outline-none focus-visible:ring-2`}
        >
          {name}
          <span className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs">
            <span className="text-muted-foreground">{summary}</span>
            <span className="text-link font-medium">{m.steam_view_library()}</span>
          </span>
        </DialogTrigger>
      )}
      {/* A set height: filtering the games must not resize the dialog under the reader. */}
      <ResponsiveDialogContent
        ref={popupRef}
        // The panel itself: the first control differs with whether the games are loaded yet.
        initialFocus={popupRef}
        finalFocus={cardRef}
        className="h-[min(48rem,calc(100dvh-2rem))] sm:max-w-3xl"
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">
            <bdi>{displayName}</bdi>
          </DialogTitle>
          <DialogDescription className="flex flex-wrap gap-x-3">
            <span>{m.steam_heading()}</span>
            <span>{lastSummary}</span>
          </DialogDescription>
        </DialogHeader>
        <LazyErrorBoundary>
          <Suspense fallback={<GamesSkeleton />}>
            <SteamLibrary username={username} linkId={linkId} hasAchievements={hasAchievements} />
          </Suspense>
        </LazyErrorBoundary>
      </ResponsiveDialogContent>
    </Dialog>
  );
}

/** "142 games, 1,204.5 hr played, 812 achievements". Steam answers 0 for a play time it hides, so 0 is left out. */
function librarySummary({
  gameCount,
  totalPlaytimeMinutes,
  achievementsUnlocked,
}: NonNullable<ProviderCardProps["account"]["steam"]>): string {
  const games =
    gameCount === 1
      ? m.steam_summary_games_one({ count: 1 })
      : m.steam_summary_games_other({ count: formatCount(gameCount, getLocale()) });
  const time = formatPlaytime(totalPlaytimeMinutes, getLocale());
  const summary =
    totalPlaytimeMinutes > 0 ? `${games}, ${m.steam_summary_playtime({ time })}` : games;
  if (!achievementsUnlocked) return summary;
  const achievements =
    achievementsUnlocked === 1
      ? m.steam_summary_achievements_one({ count: 1 })
      : m.steam_summary_achievements_other({
          count: formatCount(achievementsUnlocked, getLocale()),
        });
  return `${summary}, ${achievements}`;
}

/** Why there are no games to browse, or null. The rail itself explains an outage. */
function libraryNote(
  { showsLibrary, steam, sync }: ProviderCardProps["account"],
  isOwnProfile: boolean,
): string | null {
  if (!showsLibrary) return m.steam_not_shared();
  if (sync?.status === "provider_private")
    return isOwnProfile ? m.steam_private_own() : m.steam_private_other();
  // A copy from an earlier sync stays open to browse while the next one runs or fails.
  if (!sync || steam?.gameCount) return null;
  if (sync.status === "ok") return m.steam_empty();
  return sync.status === "failed" ? m.steam_sync_failed() : m.steam_syncing();
}
