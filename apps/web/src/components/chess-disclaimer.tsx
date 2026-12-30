import { m } from "@/paraglide/messages.js";

/**
 * Shown in Settings, its Chess.com linking dialog and the ratings dialog, not on each profile
 * card. The legal notice has a longer text of its own.
 */
export function ChessDisclaimer({ className }: { className?: string }) {
  return <p className={className}>{m.chess_disclaimer()}</p>;
}
