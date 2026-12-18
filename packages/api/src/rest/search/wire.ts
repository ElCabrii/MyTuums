import type { searchUsers } from "../../search.js";
import { wirePublicUser } from "../user-card.js";

/** The search row shapes the handlers project; derived, never redeclared. */
type SearchUser = Awaited<ReturnType<typeof searchUsers>>["items"][number];

/** The account card: every `publicUserColumns` field plus the viewer's state. */
export function wireSearchUser(item: SearchUser) {
  return {
    ...wirePublicUser(item),
    viewerIsFollowing: item.viewerIsFollowing,
    hasRequested: item.hasRequested,
  };
}
