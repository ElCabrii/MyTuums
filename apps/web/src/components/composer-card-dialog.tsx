import { lazy, Suspense, useState } from "react";
import { useAtomValue, type Atom } from "jotai";
import { Castle, Crosshair, Gamepad2, Swords } from "lucide-react";
import {
  createCs2MatchCardAtom,
  createDota2MatchCardAtom,
  createMatchCardAtom,
  createSteamGameCardAtom,
  myGamingAccountsAtom,
  type GamingAccount,
} from "@/atoms/gaming";
import type { PostCardDraft, PostCardKind } from "@/atoms/post-card-draft";
import { LazyErrorBoundary } from "@/components/lazy-error-boundary";
import { MatchesSkeleton } from "@/components/matches-skeleton";
import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { m } from "@/paraglide/messages.js";

const OwnMatches = lazy(() =>
  import("@/components/riot-matches").then((module) => ({ default: module.OwnMatches })),
);
const OwnCs2Matches = lazy(() =>
  import("@/components/cs2-matches").then((module) => ({ default: module.OwnCs2Matches })),
);
const OwnDota2Matches = lazy(() =>
  import("@/components/dota2-matches").then((module) => ({ default: module.OwnDota2Matches })),
);
const ComposerSteamGames = lazy(() =>
  import("@/components/composer-steam-games").then((module) => ({
    default: module.ComposerSteamGames,
  })),
);

const matchToken: Atom<TokenRequest> = createMatchCardAtom;
const cs2MatchToken: Atom<TokenRequest> = createCs2MatchCardAtom;
const dota2MatchToken: Atom<TokenRequest> = createDota2MatchCardAtom;
const gameToken: Atom<TokenRequest> = createSteamGameCardAtom;
interface TokenRequest {
  isPending: boolean;
  isPaused: boolean;
  reset: () => void;
}

/** What an account can put in a post. A Steam one has two kinds. */
const CARDS = {
  matchCard: {
    isFrom: ({ provider }: GamingAccount) => provider === "riot",
    Icon: Swords,
    add: () => m.composer_match_add(),
    description: () => m.composer_match_description(),
    noVideo: () => m.composer_match_no_video(),
    request: matchToken,
    List: OwnMatches,
  },
  cs2MatchCard: {
    isFrom: ({ provider }: GamingAccount) => provider === "faceit",
    Icon: Crosshair,
    add: () => m.composer_cs2_add(),
    description: () => m.composer_cs2_description(),
    noVideo: () => m.composer_match_no_video(),
    request: cs2MatchToken,
    List: OwnCs2Matches,
  },
  dota2MatchCard: {
    isFrom: ({ syncDota2 }: GamingAccount) => syncDota2,
    Icon: Castle,
    add: () => m.composer_dota2_add(),
    description: () => m.composer_dota2_description(),
    noVideo: () => m.composer_match_no_video(),
    request: dota2MatchToken,
    List: OwnDota2Matches,
  },
  steamGameCard: {
    isFrom: ({ provider }: GamingAccount) => provider === "steam",
    Icon: Gamepad2,
    add: () => m.composer_steam_add(),
    description: () => m.composer_steam_description(),
    noVideo: () => m.composer_steam_no_video(),
    request: gameToken,
    List: ComposerSteamGames,
  },
};

/** The composer's match or game button, for whoever linked such an account, and the list it opens. */
export function ComposerCardDialog({
  kind,
  disabled,
  hasVideo,
  onSelect,
}: {
  kind: PostCardKind;
  disabled: boolean;
  /** The API refuses a card beside a video. */
  hasVideo: boolean;
  onSelect: (card: PostCardDraft) => void;
}) {
  const { isFrom, Icon, add, description, noVideo, request, List } = CARDS[kind];
  const accounts = useAtomValue(myGamingAccountsAtom);
  const create = useAtomValue(request);
  const [open, setOpen] = useState(false);
  if (!accounts.data?.items.some(isFrom)) return null;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        // A card on its way would land in a composer that no longer expects it.
        if (!create.isPending || create.isPaused) setOpen(next);
      }}
    >
      <Button
        type="button"
        variant="outline"
        size="sm"
        className="rounded-full aria-disabled:opacity-50"
        aria-label={add()}
        title={hasVideo ? noVideo() : undefined}
        disabled={disabled || hasVideo}
        // Still focusable and hoverable, so that the reason can be read.
        focusableWhenDisabled={hasVideo}
        onClick={() => {
          create.reset();
          setOpen(true);
        }}
      >
        <Icon aria-hidden="true" />
        <span className="hidden sm:inline">{add()}</span>
      </Button>
      {/* A set height: other matches or games must not resize the dialog under the reader. */}
      <ResponsiveDialogContent className="h-[min(40rem,calc(100dvh-2rem))] *:grow sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{add()}</DialogTitle>
          <DialogDescription>{description()}</DialogDescription>
        </DialogHeader>
        <LazyErrorBoundary>
          <Suspense fallback={<MatchesSkeleton />}>
            <List
              onCreated={(card) => {
                onSelect(card);
                setOpen(false);
              }}
            />
          </Suspense>
        </LazyErrorBoundary>
      </ResponsiveDialogContent>
    </Dialog>
  );
}
