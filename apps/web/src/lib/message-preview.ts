import type { ConversationItem } from "@/lib/orpc";
import { m } from "@/paraglide/messages.js";

/** The catalog keys a conversation preview can fall back to. */
export type MessagePreviewKey =
  | "messages_empty_preview"
  | "messages_tombstone"
  | "messages_preview_photo"
  | "messages_preview_voice"
  | "messages_preview_video";

/**
 * What the inbox and request list show for a conversation's last message:
 * its own text, or a catalog key for empty, deleted and media-only messages.
 * Pure so the native apps' test vectors are generated from it.
 */
export function messagePreviewContent(
  last: Pick<NonNullable<ConversationItem["lastMessage"]>, "body" | "mediaKind"> | null,
): { text: string } | { key: MessagePreviewKey } {
  if (last === null) return { key: "messages_empty_preview" };
  if (last.body === null) return { key: "messages_tombstone" };
  if (last.body) return { text: last.body };
  switch (last.mediaKind) {
    case "image":
      return { key: "messages_preview_photo" };
    case "voice":
      return { key: "messages_preview_voice" };
    case "video":
      return { key: "messages_preview_video" };
    default:
      return { key: "messages_empty_preview" };
  }
}

/** The inbox and request list use the same media-only and tombstone labels. */
export function messagePreview(last: ConversationItem["lastMessage"]) {
  const content = messagePreviewContent(last);
  return "text" in content ? content.text : m[content.key]();
}
