import type { LinkCardView } from "../../link-card.js";
import type { PostAttachment } from "../../post-media.js";
import type { createPost } from "../../post-service.js";
import type { getThread, listPosts, PreviewAuthor, RankingMetadata } from "../../posts.js";

export function wireAuthor<Name extends string | null>(author: PreviewAuthor & { name: Name }) {
  return {
    id: author.id,
    name: author.name,
    username: author.username,
    displayUsername: author.displayUsername,
    image: author.image,
  };
}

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
    private: item.private,
    createdAt: item.createdAt.toISOString(),
    editedAt: item.editedAt?.toISOString() ?? null,
    parentId: item.parentId,
    quotedPostId: item.quotedPostId,
    attachments: item.attachments.map(wireAttachment),
    author: wireAuthor(item.author),
    likeCount: item.likeCount,
    replyCount: item.replyCount,
    repostCount: item.repostCount,
    viewerHasLiked: item.viewerHasLiked,
    viewerHasReposted: item.viewerHasReposted,
    viewerHasBookmarked: item.viewerHasBookmarked,
    repostedBy: item.repostedBy
      ? { ...wireAuthor(item.repostedBy), repostedAt: item.repostedBy.repostedAt.toISOString() }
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
          author: wireAuthor(item.parent.author),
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
          author: wireAuthor(item.quoted.author),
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
        ...wireAuthor(author),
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
    },
  };
}
