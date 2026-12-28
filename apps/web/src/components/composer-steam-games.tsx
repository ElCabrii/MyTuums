import { useId, useState } from "react";
import { useAtomValue } from "jotai";
import { Gamepad2 } from "lucide-react";
import {
  createSteamGameCardAtom,
  myGamingAccountsAtom,
  userSteamLibraryAtomFamily,
} from "@/atoms/gaming";
import type { PostCardDraft } from "@/atoms/post-card-draft";
import { viewerHandleAtom } from "@/atoms/session";
import { MatchesSkeleton } from "@/components/matches-skeleton";
import { PaginatedState } from "@/components/paginated-state";
import { SteamGameSummary } from "@/components/post-steam-game-card";
import { PrivacyPolicyLink } from "@/components/privacy-policy-link";
import { libraryEmptyMessage, LibrarySearch } from "@/components/steam-library";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { localizeGamingError } from "@/lib/gaming-error";
import { m } from "@/paraglide/messages.js";

/**
 * The viewer's own Steam games in the composer. Choosing one gets the token a post needs and is
 * the consent to show it, so the text stays in view above the list and describes every row.
 */
export function ComposerSteamGames({ onCreated }: { onCreated: (game: PostCardDraft) => void }) {
  const username = useAtomValue(viewerHandleAtom);
  const accounts = useAtomValue(myGamingAccountsAtom).data?.items.filter(
    ({ provider }) => provider === "steam",
  );
  const [chosen, setChosen] = useState<string | null>(null);
  const [q, setQ] = useState("");
  const consentId = useId();
  const accountId = useId();
  // The chosen account can be unlinked in another tab.
  const account = accounts?.find(({ linkId }) => linkId === chosen) ?? accounts?.[0];
  if (!username || !accounts || !account) return null;

  return (
    <div className="flex grow flex-col gap-4">
      <p id={consentId} className="text-muted-foreground text-xs">
        {m.composer_steam_consent()} <PrivacyPolicyLink />
      </p>
      {accounts.length > 1 && (
        <div className="flex items-center justify-between gap-3">
          <label htmlFor={accountId} className="shrink-0 text-sm">
            {m.composer_steam_account()}
          </label>
          <Select
            value={account.linkId}
            items={accounts.map(({ linkId, displayName }) => ({
              value: linkId,
              label: displayName,
            }))}
            onValueChange={setChosen}
          >
            <SelectTrigger id={accountId} size="sm" className="min-w-0">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {accounts.map(({ linkId, displayName }) => (
                <SelectItem key={linkId} value={linkId}>
                  <bdi>{displayName}</bdi>
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </div>
      )}
      <LibrarySearch onSearch={setQ} />
      {/* It scrolls by itself, under the consent. The padding keeps the focus rings whole. */}
      <div className="-m-1 min-h-48 grow basis-48 overflow-y-auto overscroll-contain p-1">
        <Games
          username={username}
          linkId={account.linkId}
          q={q}
          consentId={consentId}
          onCreated={onCreated}
        />
      </div>
    </div>
  );
}

function Games({
  username,
  linkId,
  q,
  consentId,
  onCreated,
}: {
  username: string;
  linkId: string;
  q: string;
  consentId: string;
  onCreated: (game: PostCardDraft) => void;
}) {
  const library = useAtomValue(
    userSteamLibraryAtomFamily({ username, linkId, sort: "recent", matchedOnly: false, q }),
  );
  const create = useAtomValue(createSteamGameCardAtom);
  const games = library.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <PaginatedState
      query={library}
      errorMessage={m.steam_load_error()}
      emptyIcon={Gamepad2}
      emptyMessage={libraryEmptyMessage(library.data?.pages[0]?.sync.status, {
        isFiltered: q !== "",
        isOwn: true,
      })}
      isEmpty={games.length === 0}
      loadingFallback={<MatchesSkeleton />}
      listClassName="space-y-4"
    >
      <ul className="space-y-2">
        {games.map(({ appId, name, playtimeMinutes, achievements, game }) => {
          const isChosen = create.variables?.linkId === linkId && create.variables.appId === appId;
          return (
            <li key={appId}>
              <button
                type="button"
                aria-describedby={consentId}
                disabled={create.isPending}
                aria-busy={create.isPending && isChosen}
                onClick={() =>
                  create.mutate(
                    { linkId, appId },
                    {
                      onSuccess: ({ token, steamGameCard }) =>
                        onCreated({ linkId, token, steamGameCard }),
                    },
                  )
                }
                // As a match in its picker.
                className="border-border hover:border-muted-foreground focus-visible:ring-ring block w-full cursor-pointer rounded-lg border p-3 text-start transition-colors outline-none focus-visible:ring-2 disabled:cursor-default disabled:opacity-50 aria-busy:opacity-100"
              >
                <SteamGameSummary card={{ appId, name, playtimeMinutes, achievements, game }} />
              </button>
              {create.isError && isChosen && (
                <p role="alert" className="text-destructive mt-1 text-xs">
                  {localizeGamingError(create.error, "steam", m.composer_steam_error())}
                </p>
              )}
            </li>
          );
        })}
      </ul>
    </PaginatedState>
  );
}
