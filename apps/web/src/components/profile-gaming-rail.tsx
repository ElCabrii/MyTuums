import type { ComponentType } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { userGamingAtomFamily, type ProfileGamingAccount } from "@/atoms/gaming";
import { ChessAccountCard } from "@/components/chess-account-card";
import { RiotAccountCard } from "@/components/riot-account-card";
import { SteamAccountCard } from "@/components/steam-account-card";
import { lostToError } from "@/lib/load-error";
import { m } from "@/paraglide/messages.js";

const routeApi = getRouteApi("/@{$username}");

export interface ProviderCardProps {
  username: string;
  isOwnProfile: boolean;
  account: ProfileGamingAccount;
  /** Gaming did not answer: the account has no data, and the rail says why. */
  isOutage: boolean;
  /** Whether the URL asks for this account's dialog. The card refuses when it has nothing to show. */
  isDialogRequested: boolean;
  onDialogOpenChange: (open: boolean) => void;
}

interface ProviderCard {
  Card: ComponentType<ProviderCardProps>;
  field: "library" | "matches" | "ratings";
}

/**
 * One card per provider, and the search field that names the account whose dialog is
 * open. A new integration joins the profile here, never as a profile tab. An account of
 * a provider without a card, such as one a newer server knows, is left out.
 */
const PROVIDER_CARDS = new Map<ProfileGamingAccount["provider"], ProviderCard>([
  ["steam", { Card: SteamAccountCard, field: "library" }],
  ["riot", { Card: RiotAccountCard, field: "matches" }],
  ["chesscom", { Card: ChessAccountCard, field: "ratings" }],
]);

/**
 * The gaming accounts beside a profile's posts. It reads its own query and stays
 * away while that loads, fails or has nothing to show, so the profile never waits for it.
 */
export function ProfileGamingRail({
  username,
  isOwnProfile,
}: {
  username: string;
  isOwnProfile: boolean;
}) {
  const gaming = useAtomValue(userGamingAtomFamily(username));
  const search = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  if (!gaming.data || (gaming.isError && lostToError(gaming))) return null;

  const { accounts, status } = gaming.data;
  const cards = accounts.flatMap((account) => {
    const providerCard = PROVIDER_CARDS.get(account.provider);
    return providerCard ? [{ account, ...providerCard }] : [];
  });
  if (cards.length === 0) return null;

  return (
    <section aria-label={m.profile_gaming_title()} className="space-y-3">
      <h2 className="text-foreground text-sm font-bold">{m.profile_gaming_title()}</h2>
      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1">
        {cards.map(({ account, Card, field }) => (
          <li key={account.linkId} className="min-w-0">
            <Card
              username={username}
              isOwnProfile={isOwnProfile}
              isOutage={status === "unavailable"}
              account={account}
              isDialogRequested={search[field] === account.linkId}
              onDialogOpenChange={(open) =>
                void navigate({
                  // Whatever was open leaves nothing of its own in the address.
                  search: (current) => ({
                    ...current,
                    library: undefined,
                    matches: undefined,
                    ratings: undefined,
                    matchesTab: undefined,
                    matchesGame: undefined,
                    [field]: open ? account.linkId : undefined,
                  }),
                  replace: true,
                  resetScroll: false,
                })
              }
            />
          </li>
        ))}
      </ul>
      {status === "unavailable" && (
        <p className="text-muted-foreground text-xs">{m.profile_gaming_unavailable()}</p>
      )}
    </section>
  );
}
