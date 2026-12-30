import { m } from "@/paraglide/messages.js";

/**
 * Shown in the legal notice, Settings and its Chess.com linking dialog, and the ratings
 * dialog, not on each profile card.
 */
export function ChessDisclaimer({ className }: { className?: string }) {
  return <p className={className}>{m.chess_disclaimer()}</p>;
}
