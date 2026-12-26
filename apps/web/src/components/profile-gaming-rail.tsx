import type { ComponentType } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { userGamingAtomFamily, type ProfileGamingAccount } from "@/atoms/gaming";
import { SteamAccountCard } from "@/components/steam-account-card";
import { lostToError } from "@/lib/load-error";
import { m } from "@/paraglide/messages.js";

const routeApi = getRouteApi("/@{$username}");

export interface ProviderCardProps {
  username: string;
  isOwnProfile: boolean;
  account: ProfileGamingAccount;
  /** Whether the URL asks for this account's library. The card refuses when it has none to show. */
  isLibraryRequested: boolean;
  onLibraryOpenChange: (open: boolean) => void;
}

/**
 * One card per provider; null keeps an account off the profile. A new integration
 * joins the profile here, never as a profile tab.
 */
const PROVIDER_CARDS = {
  steam: SteamAccountCard,
  riot: null,
} satisfies Record<ProfileGamingAccount["provider"], ComponentType<ProviderCardProps> | null>;

/**
 * The gaming accounts beside a profile's posts. It reads its own query and stays
 * away while that loads, fails or is empty, so the profile never waits for it.
 */
export function ProfileGamingRail({
  username,
  isOwnProfile,
}: {
  username: string;
  isOwnProfile: boolean;
}) {
  const gaming = useAtomValue(userGamingAtomFamily(username));
  const library = routeApi.useSearch({ select: (search) => search.library });
  const navigate = routeApi.useNavigate();
  if (!gaming.data || (gaming.isError && lostToError(gaming))) return null;

  const cards = gaming.data.accounts.flatMap((account) => {
    const Card = PROVIDER_CARDS[account.provider];
    return Card ? [{ Card, account }] : [];
  });
  if (cards.length === 0) return null;

  return (
    <section aria-label={m.profile_gaming_title()} className="space-y-3">
      <h2 className="text-foreground text-sm font-bold">{m.profile_gaming_title()}</h2>
      <ul className="grid gap-2 sm:grid-cols-2 lg:grid-cols-1">
        {cards.map(({ Card, account }) => (
          <li key={account.linkId} className="min-w-0">
            <Card
              username={username}
              isOwnProfile={isOwnProfile}
              account={account}
              isLibraryRequested={library === account.linkId}
              onLibraryOpenChange={(open) =>
                void navigate({
                  search: (search) => ({ ...search, library: open ? account.linkId : undefined }),
                  replace: true,
                  resetScroll: false,
                })
              }
            />
          </li>
        ))}
      </ul>
      {gaming.data.status === "unavailable" && (
        <p className="text-muted-foreground text-xs">{m.profile_gaming_unavailable()}</p>
      )}
    </section>
  );
}
