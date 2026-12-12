import type { VideoUploads } from "../../video-uploads.js";

type Begun = Awaited<ReturnType<VideoUploads["begin"]>>;
type Status = Awaited<ReturnType<VideoUploads["status"]>>;
type Pending = Awaited<ReturnType<VideoUploads["pending"]>>[number];

export function wireVideoUpload(upload: Begun) {
  return {
    id: upload.id,
    byteSize: upload.byteSize,
    expiresAt: upload.expiresAt.toISOString(),
  };
}

export function wireVideoStatus(status: Status) {
  return {
    id: status.id,
    state: status.state,
    byteSize: status.byteSize,
    expiresAt: status.expiresAt.toISOString(),
    postId: status.postId,
    uploadUrl: status.uploadUrl,
  };
}

export function wirePendingVideo(item: Pending) {
  return {
    id: item.id,
    videoId: item.videoId,
    content: item.content,
    parentId: item.parentId,
    quotedPostId: item.quotedPostId,
    isPrivate: item.isPrivate,
    createdAt: item.createdAt.toISOString(),
  };
}
