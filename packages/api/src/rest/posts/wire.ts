import { readPostMatchCard, type PostMatchCard } from "../../match-card.js";
import type { LinkCardView } from "../../link-card.js";
import type { PostAttachment } from "../../post-media.js";
import type { createPost } from "../../post-service.js";
import type { getThread, listPosts, RankingMetadata } from "../../posts.js";
import { wirePostCs2MatchCard, wirePostDota2MatchCard, wirePostMatchCard } from "../match-card.js";
import { wirePostSteamGameCard } from "../steam-game-card.js";
import { wireUserCard } from "../user-card.js";

export function wireAttachment(attachment: PostAttachment) {
  const wire = {
    id: attachment.id,
    url: attachment.url,
    position: attachment.position,
    contentType: attachment.contentType,
    byteSize: attachment.byteSize,
    width: attachment.width,
    height: attachment.height,
  };
  const video = attachment.video;
  return video
    ? {
        ...wire,
        video: {
          duration: video.duration,
          posterUrl: video.posterUrl,
          previewUrl: video.previewUrl,
          captionUrl: video.captionUrl,
          captionLanguage: video.captionLanguage,
        },
      }
    : wire;
}

/** One stored card, under the name of its kind: a client reads only the shapes it knows. */
function wireStoredMatchCard(stored: PostMatchCard | null) {
  const card = readPostMatchCard(stored);
  return {
    matchCard: card?.version === 1 ? wirePostMatchCard(card) : null,
    cs2MatchCard: card?.version === 2 ? wirePostCs2MatchCard(card) : null,
    dota2MatchCard: card?.version === 3 ? wirePostDota2MatchCard(card) : null,
  };
}

type CreatedPost = Awaited<ReturnType<typeof createPost>>;
type ReadPost = Awaited<ReturnType<typeof getThread>>["post"];

function wirePostFields(item: ReadPost | CreatedPost) {
  return {
    id: item.id,
    content: item.content,
    removed: item.removed,
    deleted: item.deleted,
    removedReason: item.removedReason,
    unavailable: item.unavailable,
    accountDeleted: item.accountDeleted,
    private: item.private,
    createdAt: item.createdAt.toISOString(),
    editedAt: item.editedAt?.toISOString() ?? null,
    parentId: item.parentId,
    quotedPostId: item.quotedPostId,
    attachments: item.attachments.map(wireAttachment),
    ...wireStoredMatchCard(item.matchCard),
    steamGameCard: item.steamGameCard && wirePostSteamGameCard(item.steamGameCard),
    author: wireUserCard(item.author),
    likeCount: item.likeCount,
    replyCount: item.replyCount,
    repostCount: item.repostCount,
    viewerHasLiked: item.viewerHasLiked,
    viewerHasReposted: item.viewerHasReposted,
    viewerHasBookmarked: item.viewerHasBookmarked,
    repostedBy: item.repostedBy
      ? { ...wireUserCard(item.repostedBy), repostedAt: item.repostedBy.repostedAt.toISOString() }
      : null,
  };
}

export function wirePost(item: ReadPost) {
  return {
    ...wirePostFields(item),
    parent: item.parent
      ? {
          id: item.parent.id,
          excerpt: item.parent.excerpt,
          truncated: item.parent.truncated,
          removed: item.parent.removed,
          author: wireUserCard(item.parent.author),
        }
      : null,
    parentPrivate: item.parentPrivate,
    quoted: item.quoted
      ? {
          id: item.quoted.id,
          content: item.quoted.content,
          removed: item.quoted.removed,
          deleted: item.quoted.deleted,
          removedReason: item.quoted.removedReason,
          attachments: item.quoted.attachments.map(wireAttachment),
          ...wireStoredMatchCard(item.quoted.matchCard),
          steamGameCard:
            item.quoted.steamGameCard && wirePostSteamGameCard(item.quoted.steamGameCard),
          author: wireUserCard(item.quoted.author),
        }
      : null,
    quotedPrivate: item.quotedPrivate,
  };
}

export function wireCreatedPost(item: CreatedPost) {
  const common = {
    ...wirePostFields(item),
    content: item.content,
    editedAt: item.editedAt,
    repostedBy: item.repostedBy,
  };
  return "videoId" in item ? { ...common, videoId: item.videoId, status: item.status } : common;
}

export function wirePostPage(page: Awaited<ReturnType<typeof listPosts>>) {
  return {
    items: page.items.map(wirePost),
    nextCursor: page.nextCursor,
    gameMentions: page.gameMentions,
    ranking: null,
  };
}

export function wireRanking(ranking: RankingMetadata | null) {
  return (
    ranking && {
      snapshotId: ranking.snapshotId,
      expiresAt: ranking.expiresAt,
      hasInterests: ranking.hasInterests,
      suggestions: ranking.suggestions.map((author) => ({
        ...wireUserCard(author),
        viewerIsFollowing: author.viewerIsFollowing,
        hasRequested: author.hasRequested,
      })),
    }
  );
}

export function wireLinkCard(card: LinkCardView | null) {
  return {
    card: card && {
      url: card.url,
      domain: card.domain,
      title: card.title,
      description: card.description,
      imageUrl: card.imageUrl,
      fetchedAt: card.fetchedAt.toISOString(),
    },
  };
}
