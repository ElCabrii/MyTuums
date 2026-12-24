import { lazy, Suspense } from "react";
import { getRouteApi } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Gamepad2, Loader2, Lock, MessageSquare } from "lucide-react";
import { viewerIdAtom } from "@/atoms/session";
import { profileAtomFamily } from "@/atoms/profile";
import { steamAccountsOf, userGamingAtomFamily } from "@/atoms/gaming";
import { postFeedAtom, type PostFeedParams } from "@/atoms/post-feed";
import { handleOf } from "@/lib/user";
import { LazyErrorBoundary } from "@/components/lazy-error-boundary";
import { PostComposer } from "@/components/post-composer";
import { PostFeed } from "@/components/post-feed";
import { SegmentedControl, SegmentedControlItem } from "@/components/segmented-control";
import { m } from "@/paraglide/messages.js";

const routeApi = getRouteApi("/@{$username}/");

const SteamLibrary = lazy(() =>
  import("@/components/steam-library").then((module) => ({ default: module.SteamLibrary })),
);

type ProfilePostsFilter = "all" | "posts" | "reply" | "shares" | "steam";

/**
 * The default profile tab. The surrounding header lives in the layout route
 * (./@{$username}.tsx), so this is only the body.
 */
export function ProfilePosts() {
  const { username } = routeApi.useParams();
  const { filter = "all" } = routeApi.useSearch();
  const navigate = routeApi.useNavigate();
  const viewerId = useAtomValue(viewerIdAtom);

  // The layout route reads `profileAtomFamily(username)` too. Dedup is no
  // longer an incidental side effect of two components building the same
  // query key — both read the exact same atom, so there is structurally one
  // observer for this handle, not two that happen to agree. Fetching it here
  // keeps the component self-contained and matches the codebase's "fetch in
  // the component" convention.
  const profileQuery = useAtomValue(profileAtomFamily(username));

  const profile = profileQuery.data;
  if (!profile) return null;

  const isOwnProfile = viewerId === profile.id;
  const handle = handleOf(profile) ?? username;
  // Private accounts (issue #328) show a locked notice to non-followers
  // instead of the feed — the API already returns empty (security), this is
  // the UX that says why. The author and approved followers walk the normal
  // tabs below.
  const isLocked = (profile.isPrivate ?? false) && !isOwnProfile && !profile.viewerIsFollowing;
  if (isLocked) {
    return (
      <div className="space-y-4">
        <div className="border-border flex items-center gap-2 border-b pb-2">
          <MessageSquare className="text-foreground h-4 w-4" />
          <h2 className="text-foreground text-sm font-bold">{m.profile_posts_heading()}</h2>
        </div>
        <div className="border-border bg-card flex flex-col items-center gap-2 rounded-xl border p-8 text-center shadow-sm">
          <Lock className="text-muted-foreground h-8 w-8" aria-hidden="true" />
          <p className="text-foreground text-sm font-bold">{m.profile_locked_title()}</p>
          <p className="text-muted-foreground text-sm">{m.profile_locked_body()}</p>
        </div>
      </div>
    );
  }
  // Reposts interleave on the All and Posts tabs (issue #277) — the profile
  // carries the events its owner caused, so the reposter's own amplifications
  // render like X's profile does. Shares narrows that stream to quotes and
  // reposts; Replies stays replies-only. No tab shows other people's reposts
  // of this author's posts.
  const feedParams: PostFeedParams =
    filter === "shares"
      ? { authorId: profile.id, feed: "global", kind: "shares" }
      : filter === "posts"
        ? { authorId: profile.id, feed: "global", kind: "posts", includeReposts: true }
        : filter === "reply"
          ? { authorId: profile.id, feed: "global", kind: "replies" }
          : { authorId: profile.id, feed: "global", includeReplies: true, includeReposts: true };
  const emptyMessage =
    filter === "shares"
      ? isOwnProfile
        ? m.profile_own_shares_empty()
        : m.profile_shares_empty({ handle })
      : filter === "reply"
        ? isOwnProfile
          ? m.profile_own_replies_empty()
          : m.profile_replies_empty({ handle })
        : isOwnProfile
          ? m.profile_own_empty()
          : m.profile_empty({ handle });

  const selectFilter = (next: ProfilePostsFilter) => {
    void navigate({
      search: { filter: next },
      replace: true,
    });
  };

  const HeadingIcon = filter === "steam" ? Gamepad2 : MessageSquare;

  return (
    <div className="space-y-4">
      <div className="border-border flex items-center gap-2 border-b pb-2">
        <HeadingIcon className="text-foreground h-4 w-4" />
        <h2 className="text-foreground text-sm font-bold">
          {filter === "steam" ? m.steam_heading() : m.profile_posts_heading()}
        </h2>
        <SteamSwitch
          username={username}
          active={filter === "steam"}
          onSelect={(steam) => selectFilter(steam ? "steam" : "all")}
        />
      </div>

      {filter !== "steam" && (
        <SegmentedControl
          label={m.profile_posts_filter_label()}
          className="max-w-full overflow-x-auto overscroll-x-contain"
        >
          <SegmentedControlItem active={filter === "all"} onClick={() => selectFilter("all")}>
            {m.profile_posts_filter_all()}
          </SegmentedControlItem>
          <SegmentedControlItem active={filter === "posts"} onClick={() => selectFilter("posts")}>
            {m.profile_posts_filter_posts()}
          </SegmentedControlItem>
          <SegmentedControlItem active={filter === "reply"} onClick={() => selectFilter("reply")}>
            {m.profile_posts_filter_reply()}
          </SegmentedControlItem>
          <SegmentedControlItem active={filter === "shares"} onClick={() => selectFilter("shares")}>
            {m.profile_posts_filter_shares()}
          </SegmentedControlItem>
        </SegmentedControl>
      )}

      {isOwnProfile && (filter === "all" || filter === "posts") && <PostComposer />}

      {/*
        The selected profile view maps to the corresponding `post.list` mode;
        the home timelines remain top-level-only. See the input's doc comment
        in packages/api/src/posts.ts.
      */}
      {filter === "steam" ? (
        <LazyErrorBoundary>
          <Suspense
            fallback={
              <Loader2 className="text-primary dark:text-link mx-auto my-12 h-6 w-6 animate-spin motion-reduce:animate-none" />
            }
          >
            <SteamLibrary username={username} isOwnProfile={isOwnProfile} />
          </Suspense>
        </LazyErrorBoundary>
      ) : (
        <PostFeed
          feedAtom={postFeedAtom(feedParams)}
          emptyMessage={emptyMessage}
          showParentContext
        />
      )}
    </div>
  );
}

/**
 * Switches between the posts and the Steam library, once the profile is known
 * to show a Steam account. It reads the query itself, so the posts neither wait
 * for it nor render again; the negative margin keeps its arrival from moving them.
 */
function SteamSwitch({
  username,
  active,
  onSelect,
}: {
  username: string;
  active: boolean;
  onSelect: (steam: boolean) => void;
}) {
  const gaming = useAtomValue(userGamingAtomFamily(username));
  // A shared link to an account hidden since still needs the way back.
  if (!active && steamAccountsOf(gaming.data).length === 0) return null;
  return (
    <SegmentedControl label={m.steam_switch_label()} className="-my-2 ml-auto">
      <SegmentedControlItem active={!active} onClick={() => onSelect(false)}>
        {m.profile_posts_heading()}
      </SegmentedControlItem>
      <SegmentedControlItem active={active} onClick={() => onSelect(true)}>
        {m.steam_tab()}
      </SegmentedControlItem>
    </SegmentedControl>
  );
}
