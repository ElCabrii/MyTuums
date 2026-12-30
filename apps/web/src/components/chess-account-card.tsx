import { useEffect, useRef, useState } from "react";
import { ExternalLink } from "lucide-react";
import { ChessDisclaimer } from "@/components/chess-disclaimer";
import type { ProviderCardProps } from "@/components/profile-gaming-rail";
import { RelativeTime } from "@/components/relative-time";
import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { Badge } from "@/components/ui/badge";
import {
  Dialog,
  DialogDescription,
  DialogHeader,
  DialogTitle,
  DialogTrigger,
} from "@/components/ui/dialog";
import {
  Table,
  TableBody,
  TableCell,
  TableHead,
  TableHeader,
  TableRow,
} from "@/components/ui/table";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

type Account = ProviderCardProps["account"];
type Chess = NonNullable<Account["chess"]>;

const CARD = "border-border bg-card block w-full space-y-1.5 rounded-2xl border p-3 text-start";

const MODES = [
  ["rapid", () => m.chess_mode_rapid()],
  ["blitz", () => m.chess_mode_blitz()],
  ["bullet", () => m.chess_mode_bullet()],
  ["daily", () => m.chess_mode_daily()],
] as const;

/** The modes the player has a rating in. */
const ratingsOf = (chess: Chess) =>
  MODES.flatMap(([mode, label]) => {
    const rating = chess[mode];
    return rating ? [{ mode, label: label(), rating }] : [];
  });

/**
 * One Chess.com account beside the profile. The card opens its ratings when there are some to
 * read. Text only: Chess.com's logo, pieces, board colours and move symbols are not ours to use.
 */
export function ChessAccountCard({
  isOwnProfile,
  isOutage,
  account,
  isDialogRequested,
  onDialogOpenChange,
}: ProviderCardProps) {
  const { displayName, showsRatings, chess, sync } = account;
  const note = ratingsNote(account, isOwnProfile);
  // The last answer with its data, for a dialog that is still open when an outage takes it away.
  const [known, setKnown] = useState(account);
  if (!isOutage && account !== known) setKnown(account);

  const isOpen = isDialogRequested && showsRatings && known.chess !== null;
  // An address that asks for ratings this card cannot show must not open them later on.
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
    <span className="flex items-center gap-2 text-sm font-medium">
      {chess?.title && <span>{chess.title}</span>}
      <bdi className="min-w-0 truncate">{displayName}</bdi>
      <Badge variant="secondary">Chess.com</Badge>
    </span>
  );

  return (
    <Dialog open={isOpen} onOpenChange={onDialogOpenChange}>
      {chess === null ? (
        // Focusable by script only: where the focus lands when open ratings close.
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
          <CardRatings chess={chess} />
          <span className="flex flex-wrap justify-between gap-x-3 gap-y-1 text-xs">
            <LastSync sync={sync} />
            <span className="text-link font-medium">{m.chess_view_ratings()}</span>
          </span>
        </DialogTrigger>
      )}
      <ResponsiveDialogContent
        ref={popupRef}
        initialFocus={popupRef}
        finalFocus={cardRef}
        className="sm:max-w-lg"
      >
        <DialogHeader>
          <DialogTitle className="[overflow-wrap:anywhere]">
            {known.chess?.title} <bdi>{displayName}</bdi>
          </DialogTitle>
          <DialogDescription>{m.chess_ratings_description()}</DialogDescription>
        </DialogHeader>
        {known.chess && <Ratings account={known} chess={known.chess} />}
      </ResponsiveDialogContent>
    </Dialog>
  );
}

function CardRatings({ chess }: { chess: Chess }) {
  const ratings = ratingsOf(chess);
  if (ratings.length === 0)
    return <span className="text-muted-foreground block text-xs">{m.chess_no_ratings()}</span>;
  return (
    <span className="grid grid-cols-2 gap-x-3 text-xs">
      {ratings.map(({ mode, label, rating }) => (
        <span key={mode}>
          <span className="text-muted-foreground">{label}</span>{" "}
          <span className="font-medium tabular-nums">{rating.current}</span>
        </span>
      ))}
    </span>
  );
}

function LastSync({ sync }: Pick<Account, "sync">) {
  if (!sync?.lastSyncedAt) return null;
  return (
    <span className="text-muted-foreground">
      <RelativeTime
        date={new Date(sync.lastSyncedAt)}
        sentence={(time) => m.chess_synced({ time })}
      />
    </span>
  );
}

function Ratings({ account, chess }: { account: Account; chess: Chess }) {
  const { displayName, sync } = account;
  const ratings = ratingsOf(chess);
  const count = (value: number) => value.toLocaleString(getLocale());
  const details = [
    { label: m.chess_league(), value: chess.league },
    { label: m.chess_puzzle_highest(), value: chess.puzzleHighest },
    { label: m.chess_puzzle_timed_best(), value: chess.puzzleRushBest },
  ].filter(({ value }) => value !== null);

  return (
    <div className="space-y-4 text-sm">
      {ratings.length === 0 ? (
        <p className="text-muted-foreground">{m.chess_no_ratings()}</p>
      ) : (
        // At 320 px the French headings only fit in small text, with the results on several lines.
        <Table className="text-xs tabular-nums sm:text-sm [&_td]:px-1.5 [&_td]:whitespace-normal [&_th]:px-1.5 [&_th]:py-2 [&_th]:whitespace-normal [&_tr>*]:first:pl-0 [&_tr>*]:last:pr-0">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{m.chess_col_mode()}</TableHead>
              <TableHead scope="col">{m.chess_col_current()}</TableHead>
              <TableHead scope="col">{m.chess_col_best()}</TableHead>
              <TableHead scope="col">{m.chess_col_results()}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {ratings.map(({ mode, label, rating }) => (
              <TableRow key={mode}>
                <TableHead scope="row">{label}</TableHead>
                <TableCell>{rating.current}</TableCell>
                <TableCell>{rating.best ?? "—"}</TableCell>
                <TableCell>
                  {[rating.wins, rating.losses, rating.draws].map(count).join(" / ")}
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      )}
      {details.length > 0 && (
        <dl className="space-y-1">
          {details.map(({ label, value }) => (
            <div key={label} className="flex justify-between gap-3">
              <dt className="text-muted-foreground">{label}</dt>
              <dd className="font-medium tabular-nums">{value}</dd>
            </div>
          ))}
        </dl>
      )}
      <a
        href={`https://www.chess.com/member/${encodeURIComponent(displayName)}`}
        target="_blank"
        rel="noopener noreferrer"
        className="text-link focus-visible:ring-ring inline-flex items-center gap-1 rounded-sm font-medium outline-none hover:underline focus-visible:ring-2"
      >
        {m.chess_view_profile()}
        <ExternalLink className="size-3.5" aria-hidden="true" />
      </a>
      <div className="text-muted-foreground space-y-1 text-xs">
        {sync?.lastSyncedAt && (
          <p>
            <LastSync sync={sync} />
          </p>
        )}
        <p>{m.chess_refresh_note()}</p>
        <ChessDisclaimer />
      </div>
    </div>
  );
}

/** Why there are no ratings to read, or null. The rail itself explains an outage. */
function ratingsNote({ chess, sync }: Account, isOwnProfile: boolean): string | null {
  // Hidden ratings have no sync state either, and the card then only names the account.
  if (chess || !sync) return null;
  switch (sync.status) {
    case "queued":
    case "running":
      return m.chess_syncing();
    case "failed":
      return m.chess_sync_failed();
    default:
      // The sync went well and brought nothing: Chess.com has no such player any more.
      return isOwnProfile ? m.chess_not_found_own() : m.chess_not_found();
  }
}
