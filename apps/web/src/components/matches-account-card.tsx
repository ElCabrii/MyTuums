import { Suspense, useEffect, useRef, useState, type ReactNode } from "react";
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
import { PROVIDER_NAMES } from "@/lib/gaming-providers";
import { m } from "@/paraglide/messages.js";

/**
 * One account with matches beside the profile. The whole card opens them when there are
 * some to read, except the links to its public stats pages. As with a Steam library, a
 * refresh that finds Gaming out of reach changes the card, never an open dialog.
 */
export function MatchesAccountCard({
  account: { provider, displayName, showsMatches },
  name = PROVIDER_NAMES[provider],
  hasMatches,
  summary,
  links,
  note,
  description,
  isDialogRequested,
  onDialogOpenChange,
  children,
}: Pick<ProviderCardProps, "account" | "isDialogRequested" | "onDialogOpenChange"> & {
  /** Beside the account's own name: the provider, unless it is one game of the account. */
  name?: string;
  /** Whether there are matches to read now. */
  hasMatches: boolean;
  summary?: ReactNode;
  links: ReactNode;
  /** Why there is nothing to read. */
  note: string | null;
  /** What the dialog's list holds. */
  description: string;
  /** The list, loaded with the dialog. */
  children: ReactNode;
}) {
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
          <Badge variant="secondary">{name}</Badge>
        </div>
        {summary}
        <div className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs">
          {links}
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
          <DialogDescription>{description}</DialogDescription>
        </DialogHeader>
        <LazyErrorBoundary>
          <Suspense fallback={<MatchesSkeleton />}>{children}</Suspense>
        </LazyErrorBoundary>
      </ResponsiveDialogContent>
    </Dialog>
  );
}
