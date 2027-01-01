import type { ComponentType } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { userGamingAtomFamily, type ProfileGamingAccount } from "@/atoms/gaming";
import { Dota2AccountCard } from "@/components/dota2-account-card";
import { FaceitAccountCard } from "@/components/faceit-account-card";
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
  /** The search field that names the account whose dialog is open. */
  field: "library" | "matches";
  shows: (account: ProfileGamingAccount, isOutage: boolean) => boolean;
}

const isOf = (provider: ProfileGamingAccount["provider"]) => (account: ProfileGamingAccount) =>
  account.provider === provider;

/**
 * Every card an account can have. A new integration joins the profile here, never as a profile
 * tab. An account without a card, such as one of a provider that a newer server knows, is left out.
 */
const PROVIDER_CARDS: ProviderCard[] = [
  { Card: SteamAccountCard, field: "library", shows: isOf("steam") },
  {
    Card: Dota2AccountCard,
    field: "matches",
    // Its owner also reads why there are no matches. An outage takes them from everyone, and must
    // not take the card from under an open dialog.
    shows: ({ provider, showsMatches, dota2, offersDota2 }, isOutage) =>
      provider === "steam" && showsMatches && (isOutage || offersDota2 || !!dota2?.recent),
  },
  { Card: RiotAccountCard, field: "matches", shows: isOf("riot") },
  { Card: FaceitAccountCard, field: "matches", shows: isOf("faceit") },
];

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
  const isOutage = status === "unavailable";
  const cards = accounts.flatMap((account) =>
    PROVIDER_CARDS.filter(({ shows }) => shows(account, isOutage)).map((card) => ({
      account,
      ...card,
    })),
  );
  if (cards.length === 0) return null;

  return (
    <section aria-label={m.profile_gaming_title()} className="space-y-3">
      <h2 className="text-foreground text-sm font-bold">{m.profile_gaming_title()}</h2>
      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1">
        {cards.map(({ account, Card, field }) => (
          <li key={`${account.linkId} ${field}`} className="min-w-0">
            <Card
              username={username}
              isOwnProfile={isOwnProfile}
              isOutage={isOutage}
              account={account}
              isDialogRequested={search[field] === account.linkId}
              onDialogOpenChange={(open) =>
                void navigate({
                  // Whatever was open leaves nothing of its own in the address.
                  search: (current) => ({
                    ...current,
                    library: undefined,
                    matches: undefined,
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
      {isOutage && (
        <p className="text-muted-foreground text-xs">{m.profile_gaming_unavailable()}</p>
      )}
    </section>
  );
}
