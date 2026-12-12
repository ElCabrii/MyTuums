import type { MessageAttachment } from "../../message-media.js";
import type {
  deleteMessage,
  getMessageThread,
  listConversations,
  listMessageRequests,
  markMessageRead,
  SentMessage,
} from "../../messages.js";

type Card = {
  id: string;
  name: string;
  username: string | null;
  displayUsername: string | null;
  image: string | null;
};

function wireCard(card: Card) {
  return {
    id: card.id,
    name: card.name,
    username: card.username,
    displayUsername: card.displayUsername,
    image: card.image,
  };
}

function wireAttachment(attachment: MessageAttachment) {
  const video = attachment.video;
  return {
    id: attachment.id,
    kind: attachment.kind,
    url: attachment.url,
    contentType: attachment.contentType,
    byteSize: attachment.byteSize,
    position: attachment.position,
    width: attachment.width,
    height: attachment.height,
    durationMs: attachment.durationMs,
    video: video
      ? {
          state: video.state,
          duration: video.duration,
          posterUrl: video.posterUrl,
          previewUrl: video.previewUrl,
          captionUrl: video.captionUrl,
          captionLanguage: video.captionLanguage,
        }
      : null,
  };
}

type Conversation = Awaited<ReturnType<typeof listConversations>>["items"][number];
type Request = Awaited<ReturnType<typeof listMessageRequests>>["items"][number];
type Thread = Awaited<ReturnType<typeof getMessageThread>>;
type Group = Conversation["group"];
type LastMessage = Conversation["lastMessage"];

function wireGroup(group: Group) {
  return group ? { name: group.name, members: group.members.map(wireCard) } : null;
}

function wireLastMessage(last: LastMessage) {
  return last
    ? {
        conversationId: last.conversationId,
        senderId: last.senderId,
        body: last.body,
        mediaKind: last.mediaKind,
        createdAt: last.createdAt.toISOString(),
      }
    : null;
}

export function wireSentMessage(sent: SentMessage) {
  return {
    id: sent.id,
    conversationId: sent.conversationId,
    senderId: sent.senderId,
    createdAt: sent.createdAt.toISOString(),
    body: sent.body,
    attachments: sent.attachments.map(wireAttachment),
  };
}

export function wireConversation(item: Conversation) {
  return {
    conversationId: item.conversationId,
    lastMessageAt: item.lastMessageAt.toISOString(),
    lastReadAt: item.lastReadAt?.toISOString() ?? null,
    unreadCount: item.unreadCount,
    user: item.user ? wireCard(item.user) : null,
    group: wireGroup(item.group),
    lastMessage: wireLastMessage(item.lastMessage),
  };
}

export function wireMessageRequest(item: Request) {
  return {
    conversationId: item.conversationId,
    lastMessageAt: item.lastMessageAt.toISOString(),
    user: item.user ? wireCard(item.user) : null,
    group: wireGroup(item.group),
    lastMessage: wireLastMessage(item.lastMessage),
  };
}

export function wireThread(thread: Thread) {
  return {
    conversationId: thread.conversationId,
    lastReadAt: thread.lastReadAt?.toISOString() ?? null,
    user: thread.user ? wireCard(thread.user) : null,
    group: wireGroup(thread.group),
    hidden: thread.hidden,
    items: thread.items.map((message) => ({
      id: message.id,
      senderId: message.senderId,
      senderName: message.senderName,
      body: message.body,
      createdAt: message.createdAt.toISOString(),
      deletedAt: message.deletedAt?.toISOString() ?? null,
      attachments: message.attachments.map(wireAttachment),
    })),
    nextCursor: thread.nextCursor,
  };
}

export function wireReadCursor(read: Awaited<ReturnType<typeof markMessageRead>>) {
  return { lastReadAt: read.lastReadAt?.toISOString() ?? null, advanced: read.advanced };
}

export function wireDeletedMessage(row: Awaited<ReturnType<typeof deleteMessage>>) {
  return {
    id: row.id,
    conversationId: row.conversationId,
    deletedAt: row.deletedAt?.toISOString() ?? null,
  };
}
