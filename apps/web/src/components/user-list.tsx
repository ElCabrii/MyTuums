import { useId } from "react";
import { useAtomValue } from "jotai";
import { Users } from "lucide-react";
import { UserAvatar } from "@/components/user-avatar";
import { ProfileLink } from "@/components/profile-link";
import { FollowButton } from "@/components/follow-button";
import { PaginatedState } from "@/components/paginated-state";
import { Skeleton } from "@/components/ui/skeleton";
import { userListAtom, type FollowDirection } from "@/atoms/user-list";
import type { SearchUser, UserSummary } from "@/lib/api-types";
import type { RankingSuggestion } from "@/lib/ranking";
import { handleOf } from "@/lib/user";
import { m } from "@/paraglide/messages.js";

/**
 * One row in a people list — avatar, profile link and follow button. Shared
 * by the follower/following dialogs, the search results page, and the
 * ranked-feed Who-to-Follow module (issue #305); `SearchUser`,
 * `UserSummary` and `RankingSuggestion` differ only in fields the row never
 * touches.
 */
export function UserRow({ user }: { user: UserSummary | SearchUser | RankingSuggestion }) {
  const handle = handleOf(user);
  const displayName = user.name || handle || m.user_unknown();
  const nameId = useId();

  return (
    <div className="border-border bg-card hover:border-primary/30 flex items-center gap-3 rounded-xl border p-4 shadow-sm transition-colors">
      {handle ? (
        <ProfileLink username={handle} className="shrink-0 rounded-full">
          <UserAvatar
            user={user}
            alt={displayName}
            className="bg-background h-11 w-11"
            fallbackClassName="bg-primary text-primary-foreground font-bold text-xs"
          />
        </ProfileLink>
      ) : (
        <UserAvatar
          user={user}
          alt={displayName}
          className="bg-background h-11 w-11 shrink-0"
          fallbackClassName="bg-primary text-primary-foreground font-bold text-xs"
        />
      )}

      <div className="min-w-0 flex-1">
        {handle ? (
          <ProfileLink username={handle} className="block min-w-0 hover:underline">
            <span
              id={nameId}
              dir="auto"
              className="text-foreground block truncate text-left text-sm font-bold"
            >
              {displayName}
            </span>
            <span className="text-muted-foreground block truncate text-xs">@{handle}</span>
          </ProfileLink>
        ) : (
          <span
            id={nameId}
            dir="auto"
            className="text-foreground block truncate text-left text-sm font-bold"
          >
            {displayName}
          </span>
        )}
      </div>

      <FollowButton
        userId={user.id}
        isFollowing={user.viewerIsFollowing}
        hasRequested={user.hasRequested}
        nameId={nameId}
      />
    </div>
  );
}

/**
 * A paginated list of people — the body of the follower and following dialogs
 * opened from a profile's counts (./follow-list-dialog.tsx).
 *
 * Structurally a mirror of ./post-feed.tsx: the same conditional-spread input,
 * the same "Load more" button rather than an intersection observer, and the
 * same spinner / dashed empty state / role="alert" retry treatment — shared
 * through `./paginated-state.tsx` — so the two lists behave identically.
 */
export function UserList({
  username,
  direction,
  emptyMessage,
}: {
  username: string;
  /** "followers" = people following them; "following" = people they follow. */
  direction: FollowDirection;
  emptyMessage: string;
}) {
  const list = useAtomValue(userListAtom(username, direction));
  const people = list.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    <PaginatedState
      query={list}
      errorMessage={m.follow_list_load_error()}
      emptyIcon={Users}
      emptyMessage={emptyMessage}
      isEmpty={people.length === 0}
      listClassName="space-y-3"
      loadingFallback={<UserListSkeleton />}
    >
      {people.map((person) => (
        <UserRow key={person.id} user={person} />
      ))}
    </PaginatedState>
  );
}

/**
 * Three placeholder rows that mirror `UserRow` (avatar + name/handle +
 * follow button) while the list loads. Exported for the other people-shaped
 * surfaces (search users, follow requests) so every list of people holds the
 * same shape.
 *
 * `aria-hidden`: it paints structure, not information.
 */
export function UserListSkeleton() {
  return (
    <div className="space-y-3" aria-hidden>
      {[0, 1, 2].map((row) => (
        <div
          key={row}
          className="border-border bg-card flex items-center gap-3 rounded-xl border p-4"
        >
          <Skeleton className="h-11 w-11 shrink-0 rounded-full motion-reduce:animate-none" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-3.5 w-32 motion-reduce:animate-none" />
            <Skeleton className="h-3 w-24 motion-reduce:animate-none" />
          </div>
          <Skeleton className="h-9 w-20 shrink-0 rounded-full motion-reduce:animate-none" />
        </div>
      ))}
    </div>
  );
}
