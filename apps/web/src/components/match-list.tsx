import type { ReactNode } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Swords } from "lucide-react";
import { myGamingAccountsAtom, type GamingAccount } from "@/atoms/gaming";
import { MatchesSkeleton } from "@/components/matches-skeleton";
import { PaginatedState, type PaginatedStateQuery } from "@/components/paginated-state";
import { Tabs, TabsContent, TabsList, TabsTrigger } from "@/components/ui/tabs";
import { localizeGamingError } from "@/lib/gaming-error";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/** What the lists of Riot, CS2 and Dota 2 matches share: a profile's, two people's, and the composer's. */

type MatchProvider = "riot" | "faceit" | "steam";

/** Whether the viewer's own account can have matches of this provider. A Steam one needs Dota 2 on. */
const holdsMatches = (account: GamingAccount, provider: MatchProvider) =>
  account.provider === provider && (provider !== "steam" || account.syncDota2);

const routeApi = getRouteApi("/@{$username}");

/**
 * The matches of one account of a profile and, for a viewer with such an account of the same
 * provider too, those the two people played together on any of their accounts. The address
 * holds the tab, so Back finds it.
 */
export function MatchTabs({
  provider,
  isOwnProfile,
  filter,
  recent,
  shared,
}: {
  provider: MatchProvider;
  isOwnProfile: boolean;
  filter?: ReactNode;
  recent: ReactNode;
  shared: ReactNode;
}) {
  const { matchesTab } = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  const mine = useAtomValue(myGamingAccountsAtom);
  // The tabs must not appear above matches somebody already reads.
  if (!isOwnProfile && mine.isPending) return <MatchesSkeleton />;
  const canCompare =
    !isOwnProfile && mine.data?.items.some((account) => holdsMatches(account, provider)) === true;
  if (!canCompare) {
    return (
      <div className="space-y-4">
        {filter}
        {recent}
      </div>
    );
  }

  return (
    <Tabs
      value={matchesTab ?? "recent"}
      onValueChange={(next: "recent" | "shared") =>
        void navigate({
          search: (search) => ({
            ...search,
            matchesTab: next === "shared" ? next : undefined,
          }),
          replace: true,
          resetScroll: false,
        })
      }
      className="gap-4"
    >
      <div className="flex flex-wrap items-center justify-between gap-3">
        <TabsList aria-label={m.riot_view_matches()}>
          <TabsTrigger value="recent">{m.riot_tab_recent()}</TabsTrigger>
          <TabsTrigger value="shared">{m.riot_tab_shared()}</TabsTrigger>
        </TabsList>
        {filter}
      </div>
      <TabsContent value="recent">{recent}</TabsContent>
      <TabsContent value="shared">{shared}</TabsContent>
    </Tabs>
  );
}

/** One paginated list of matches. An outage keeps what it holds. */
export function MatchList({
  query,
  isEmpty,
  empty,
  children,
}: {
  query: PaginatedStateQuery;
  isEmpty: boolean;
  empty: string;
  children: ReactNode;
}) {
  return (
    <PaginatedState
      query={query}
      errorMessage={m.riot_matches_error()}
      emptyIcon={Swords}
      emptyMessage={empty}
      isEmpty={isEmpty}
      loadingFallback={<MatchesSkeleton />}
      listClassName="space-y-2"
    >
      <ul className="space-y-2">{children}</ul>
    </PaginatedState>
  );
}

/** How many matches two people played together. */
export function SharedTotal({ total, totalIsCapped }: { total: number; totalIsCapped: boolean }) {
  const count = new Intl.NumberFormat(getLocale()).format(total);
  return (
    <p className="text-muted-foreground mb-2 text-sm">
      {total === 1
        ? m.riot_shared_total_one({ count })
        : m.riot_shared_total_other({ count: totalIsCapped ? `${count}+` : count })}
    </p>
  );
}

/** Two people's sides of one match, with what they have in common below. */
export function SharedMatch({
  username,
  viewer,
  target,
  facts,
}: {
  username: string;
  viewer: ReactNode;
  target: ReactNode;
  facts: ReactNode;
}) {
  return (
    <li className="bg-muted space-y-2 rounded-lg p-3">
      <div className="grid gap-x-6 gap-y-2 sm:grid-cols-2">
        <div>
          <p className="text-muted-foreground text-xs">{m.messages_you()}</p>
          {viewer}
        </div>
        <div className="min-w-0">
          <p className="text-muted-foreground truncate text-xs">@{username}</p>
          {target}
        </div>
      </div>
      {facts}
    </li>
  );
}

/** One of the viewer's own matches in the composer, as a button that chooses it. */
export function MatchChoice({
  provider,
  accountName,
  request,
  isChosen,
  onChoose,
  children,
}: {
  provider: MatchProvider;
  /** Whose match it is, when several accounts share the list. */
  accountName: string | undefined;
  request: { isPending: boolean; error: Error | null };
  /** Whether the request is for this match. */
  isChosen: boolean;
  onChoose: () => void;
  children: ReactNode;
}) {
  return (
    <li>
      <button
        type="button"
        disabled={request.isPending}
        aria-busy={request.isPending && isChosen}
        onClick={onChoose}
        // The border answers the pointer, as on the profile's gaming cards.
        className="border-border hover:border-muted-foreground focus-visible:ring-ring block w-full cursor-pointer rounded-lg border p-3 text-start transition-colors outline-none focus-visible:ring-2 disabled:cursor-default disabled:opacity-50 aria-busy:opacity-100"
      >
        {accountName && (
          <span className="text-muted-foreground block truncate text-xs">
            <bdi>{accountName}</bdi>
          </span>
        )}
        {children}
      </button>
      {request.error && isChosen && (
        <p role="alert" className="text-destructive mt-1 text-xs">
          {localizeGamingError(request.error, provider, m.composer_match_error())}
        </p>
      )}
    </li>
  );
}

/** Whose match it is, by link: only worth saying when several accounts of the provider share a list. */
export function accountNames(
  accounts: GamingAccount[] = [],
  provider: MatchProvider,
): Map<string, string> {
  const own = accounts.filter((account) => holdsMatches(account, provider));
  return new Map(own.length > 1 ? own.map(({ linkId, displayName }) => [linkId, displayName]) : []);
}
