import type { searchUsers } from "../../search.js";

/** The search row shapes the handlers project; derived, never redeclared. */
type SearchUser = Awaited<ReturnType<typeof searchUsers>>["items"][number];

/** The account card: every `publicUserColumns` field plus the viewer's state. */
export function wireSearchUser(item: SearchUser) {
  return {
    id: item.id,
    name: item.name,
    username: item.username,
    displayUsername: item.displayUsername,
    image: item.image,
    bio: item.bio,
    bannerImage: item.bannerImage,
    createdAt: item.createdAt.toISOString(),
    isPrivate: item.isPrivate,
    viewerIsFollowing: item.viewerIsFollowing,
    hasRequested: item.hasRequested,
  };
}
