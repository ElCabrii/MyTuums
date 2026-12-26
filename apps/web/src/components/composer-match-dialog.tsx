import { lazy, Suspense, useState } from "react";
import { useAtomValue } from "jotai";
import { Swords } from "lucide-react";
import { createMatchCardAtom, myGamingAccountsAtom } from "@/atoms/gaming";
import type { MatchDraft } from "@/atoms/match-draft";
import { LazyErrorBoundary } from "@/components/lazy-error-boundary";
import { MatchesSkeleton } from "@/components/matches-skeleton";
import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { m } from "@/paraglide/messages.js";

const OwnMatches = lazy(() =>
  import("@/components/riot-matches").then((module) => ({ default: module.OwnMatches })),
);

/** The composer's match button, for whoever linked a Riot account, and the list it opens. */
export function ComposerMatchDialog({
  disabled,
  hasVideo,
  onSelect,
}: {
  disabled: boolean;
  /** The API refuses a match beside a video. */
  hasVideo: boolean;
  onSelect: (match: MatchDraft) => void;
}) {
  const accounts = useAtomValue(myGamingAccountsAtom);
  const create = useAtomValue(createMatchCardAtom);
  const [open, setOpen] = useState(false);
  if (!accounts.data?.items.some(({ provider }) => provider === "riot")) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // A match on its way would land in a composer that no longer expects it.
        if (!create.isPending || create.isPaused) setOpen(next);
      }}
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="rounded-full aria-disabled:opacity-50"
        aria-label={m.composer_match_add()}
        title={hasVideo ? m.composer_match_no_video() : undefined}
        disabled={disabled || hasVideo}
        // Still focusable and hoverable, so that the reason can be read.
        focusableWhenDisabled={hasVideo}
        onClick={() => {
          create.reset();
          setOpen(true);
        }}
      >
        <Swords aria-hidden="true" />
        <span className="hidden sm:inline">{m.composer_match_add()}</span>
      </Button>
      {/* A set height: another game's matches must not resize the dialog under the reader. */}
      <ResponsiveDialogContent className="h-[min(40rem,calc(100dvh-2rem))] sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{m.composer_match_add()}</DialogTitle>
          <DialogDescription>{m.composer_match_description()}</DialogDescription>
        </DialogHeader>
        <LazyErrorBoundary>
          <Suspense fallback={<MatchesSkeleton />}>
            <OwnMatches
              onCreated={(match) => {
                onSelect(match);
                setOpen(false);
              }}
            />
          </Suspense>
        </LazyErrorBoundary>
      </ResponsiveDialogContent>
    </Dialog>
  );
}
