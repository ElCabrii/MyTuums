import {
  memo,
  useEffect,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  useSyncExternalStore,
} from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { queryClientAtom } from "jotai-tanstack-query";
import { toast } from "sonner";
import {
  ArrowLeft,
  EyeOff,
  Flag,
  Loader2,
  Mic,
  MoreHorizontal,
  Send,
  Square,
  Trash2,
  X,
} from "lucide-react";
import {
  composerFocusAtom,
  conversationWithFamily,
  hideConversationAtom,
  markThreadReadAtom,
  messageDraftAtomFamily,
  messageDraftKey,
  messageThreadFamily,
  seedFirstMessageThread,
  sendMessageAtom,
  type PendingMedia,
} from "@/atoms/messages";
import type { ThreadItem } from "@/atoms/messages";
import {
  clearVideoDraft,
  selectVideoAtomFamily,
  videoDraftAtomFamily,
  type VideoSelectionVerdict,
} from "@/atoms/video-upload";
import { RestApiError } from "@/api/rest-client";
import { viewerIdAtom } from "@/atoms/session";
import { deleteMessageDialogAtom, reportDialogAtom } from "@/atoms/dialog-targets";
import type { ComposerAttachment } from "@/atoms/composer";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "cn";
import { Skeleton } from "@/components/ui/skeleton";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ComposerMediaDialog } from "@/components/composer-media-dialog";
import { ComposerVideo } from "@/components/composer-video";
import {
  MessageAttachments,
  VoiceBubble,
  TERMINAL_VIDEO_STATES,
} from "@/components/message-attachments";
import { LoadErrorAlert } from "@/components/load-error-alert";
import { LinkedText } from "@/components/linked-text";
import { RelativeTime } from "@/components/relative-time";
import { UserAvatar } from "@/components/user-avatar";
import { isComposing } from "@/lib/ime";
import { lostToError } from "@/lib/load-error";
import { handleOf } from "@/lib/user";
import { stageImages } from "@/lib/media";
import {
  createVoiceRecorder,
  formatVoiceDuration,
  voiceRecordingSupported,
  type VoiceRecorderHandle,
  type RecordedVoice,
} from "@/lib/voice-recorder";
import { preflightVideo, videoRejectionMessage } from "@/lib/video-preflight";
import {
  MESSAGE_BODY_MAX_LENGTH,
  MESSAGE_IMAGE_MAX_COUNT,
  MESSAGE_IMAGE_MAX_TOTAL_BYTES,
  MESSAGE_VOICE_MAX_DURATION_MS,
} from "@my-tuums/api/constants";
import { MessageHoldActions } from "@/components/message-hold-actions";
import { GroupDetailsButton } from "@/components/message-group-dialog";
import type { ConversationItem } from "@/lib/api-types";
import { m } from "@/paraglide/messages.js";

const subscribeToTabVisibility = (onChange: () => void) => {
  document.addEventListener("visibilitychange", onChange);
  return () => document.removeEventListener("visibilitychange", onChange);
};
const isTabVisible = () => document.visibilityState === "visible";

/**
 * One open conversation (issue #408): bubbles oldest-to-newest, safe
 * linkification via `LinkedText` (the same component posts render through),
 * sender tombstones, per-message report and delete-own actions, the
 * Enter/Shift+Enter composer, and the read acknowledgment — which fires only
 * for a foregrounded thread, through the newest DISPLAYED message.
 */
export function MessageThreadPane({ conversationId }: { conversationId: string }) {
  const thread = useAtomValue(messageThreadFamily(conversationId));
  const viewerId = useAtomValue(viewerIdAtom);
  const { mutate: markReadMutate } = useAtomValue(markThreadReadAtom);
  const tabVisible = useSyncExternalStore(subscribeToTabVisibility, isTabVisible);
  const hide = useAtomValue(hideConversationAtom);
  const navigate = useNavigate();
  // The newest message this view has acknowledged — the loop guard for the
  // effect below, which otherwise re-fires on every refetch.
  const acknowledged = useRef<string | null>(null);

  const messages: ThreadItem[] = useMemo(
    () => thread.data?.pages.flatMap((page) => page.items) ?? [],
    [thread.data],
  );
  const oldestFirst = useMemo(() => [...messages].reverse(), [messages]);
  const header = thread.data?.pages[0];
  const other = header?.user ?? null;
  const handle = handleOf(other);
  const displayName = header?.group?.name || other?.name || handle || m.user_unknown();
  const lastReadAt = header?.lastReadAt ?? null;

  // A video attachment the workflow is still processing keeps the thread
  // polling until its state turns terminal: Postgres is the source of truth, the
  // SSE push tells this client about OTHER events, and the refetch is what
  // flips the processing bubble into the player (a missed poll loses
  // nothing — the next one, or a focus refetch, lands the same state).
  const processingVideo = messages.some(
    (item) =>
      item.deletedAt === null &&
      (item.attachments ?? []).some(
        (attachment) =>
          attachment.video !== null && !TERMINAL_VIDEO_STATES.has(attachment.video.state),
      ),
  );
  const refetchThread = thread.refetch;
  useEffect(() => {
    if (!processingVideo) return;
    const timer = setInterval(() => void refetchThread(), 4000);
    return () => clearInterval(timer);
  }, [processingVideo, refetchThread]);

  // "Open and displayed means read" — but only while the document is
  // foregrounded and only through the newest message actually on screen (the
  // newest loaded one; the pane scrolls to it). A background tab must not
  // burn the reader's unread state.
  //
  // The sender does NOT gate this: the cursor advances through the newest
  // displayed message even when it is the viewer's own — sending a message
  // never moves `lastReadAt`, so a reply sitting above an unacknowledged
  // incoming message must still clear it. The server accepts advancing
  // through an owned message.
  useEffect(() => {
    const newest = messages[0];
    if (
      !newest ||
      newest.pending ||
      !tabVisible ||
      acknowledged.current === newest.id ||
      (lastReadAt !== null && newest.createdAt <= lastReadAt)
    ) {
      return;
    }
    const id = newest.id;
    acknowledged.current = id;
    // A failed request is sent again on the next evaluation (a data change or
    // the tab returning) — never by a timer. `mutate` is stable, so the failed
    // mutation's own state change does not re-run this effect into a loop.
    markReadMutate(
      { conversationId, lastSeenMessageId: id },
      {
        onError: () => {
          if (acknowledged.current === id) acknowledged.current = null;
        },
      },
    );
  }, [messages, lastReadAt, markReadMutate, conversationId, tabVisible]);

  // Leaving a group (or being removed from it) resets this thread, and the
  // refetch is then a NOT_FOUND. That is "gone", not a load failure: return to
  // the inbox from here, because the leave dialog that would navigate is
  // unmounted by the reset before its own callback can run.
  const gone = thread.error instanceof RestApiError && thread.error.code === "NOT_FOUND";
  useEffect(() => {
    if (gone) void navigate({ to: "/messages", replace: true });
  }, [gone, navigate]);

  if (thread.isPending || gone) {
    return <ThreadSkeleton />;
  }
  // Anything else that fails keeps the conversation: unmounting it would also
  // drop the composer's selected images and recorded voice note.
  if (thread.isError && lostToError(thread)) {
    return (
      <div className="text-muted-foreground flex h-full min-h-64 flex-col items-center justify-center gap-3 p-8">
        <p role="alert" className="text-destructive text-sm">
          {m.messages_load_error()}
        </p>
        <Button variant="secondary" onClick={() => void thread.refetch()}>
          {m.common_try_again()}
        </Button>
      </div>
    );
  }

  return (
    // Fills the bounded grid cell the /messages layout provides: the header
    // and composer are plain flex children and MessageScroll owns the only
    // scrolling inside the pane.
    <div className="flex h-full flex-col">
      {header?.group ? (
        <header className="flex shrink-0 items-center justify-between gap-3 border-b px-4 py-3">
          <Button variant="ghost" size="sm" onClick={() => void navigate({ to: "/messages" })}>
            {m.messages_title()}
          </Button>
          <PhoneHeading name={displayName} />
          <h2 className="min-w-0 truncate font-semibold">{displayName}</h2>
          <GroupDetailsButton conversationId={conversationId} group={header.group} />
        </header>
      ) : (
        <ThreadHeader
          displayName={displayName}
          handle={handle}
          image={other?.image ?? null}
          userId={other?.id ?? null}
          onHide={() =>
            hide.mutate(
              { conversationId },
              {
                onSuccess: () => {
                  toast(m.messages_hidden());
                  void navigate({ to: "/messages", replace: true });
                },
                onError: () => toast.error(m.messages_action_error()),
              },
            )
          }
          hidePending={hide.isPending}
        />
      )}
      {header?.hidden && (
        <p className="bg-muted/50 text-muted-foreground border-border flex items-center gap-2 border-b px-4 py-2 text-xs">
          <EyeOff className="size-3.5 shrink-0" aria-hidden="true" />
          {m.messages_hidden_notice()}
        </p>
      )}
      {thread.isError && (
        <LoadErrorAlert
          className="m-3 mb-0 shrink-0"
          message={m.messages_load_error()}
          query={thread}
        />
      )}
      <MessageScroll
        items={oldestFirst}
        hasNextPage={thread.hasNextPage}
        isFetching={thread.isFetchingNextPage}
        onLoadMore={() => void thread.fetchNextPage()}
        viewerId={viewerId ?? ""}
        showSenders={Boolean(header?.group)}
      />
      <IncomingMessageStatus newestFirst={messages} viewerId={viewerId ?? ""} />
      <Composer key={conversationId} conversationId={conversationId} recipientId={other?.id} />
    </div>
  );
}

/** Says that a message has arrived, to someone who cannot see it appear. */
function IncomingMessageStatus({
  newestFirst,
  viewerId,
}: {
  newestFirst: ThreadItem[];
  viewerId: string;
}) {
  // What the thread opened with is not news, nor is what "Load older" brings.
  const [openedAt] = useState(
    () => newestFirst.find((item) => !item.pending)?.createdAt ?? new Date(0),
  );
  const incoming = newestFirst.find((item) => item.senderId !== viewerId);

  return (
    <p role="status" className="sr-only">
      {incoming && incoming.createdAt > openedAt && (
        // A new element per message: the same words again are then announced again.
        <span key={incoming.id}>{m.messages_new_from({ name: senderNameOf(incoming) })}</span>
      )}
    </p>
  );
}

function senderNameOf(item: ThreadItem): string {
  return item.senderDeleted ? m.messages_sender_deleted() : item.senderName || m.user_unknown();
}

/** On phones the list, and its page heading, is hidden while a thread is open. */
function PhoneHeading({ name }: { name: string }) {
  return <h1 className="sr-only md:hidden">{name}</h1>;
}

function ThreadHeader({
  displayName,
  handle,
  image,
  userId,
  onHide,
  hidePending,
  canHide = true,
}: {
  displayName: string;
  handle: string | null;
  image: string | null;
  /** The other party — the target a "report user" files against. */
  userId: string | null;
  onHide: () => void;
  hidePending: boolean;
  canHide?: boolean;
}) {
  const setReport = useSetAtom(reportDialogAtom);

  return (
    // A plain flex child at the pane's top, never sticky: the /messages
    // layout bounds the pane to the visible area below the global header, so
    // this bar cannot scroll — and a sticky top offset here would shift it
    // DOWN into the pane (the overflow-hidden layout is a scrollport that
    // never scrolls, so the sticky constraint pushes instead of pins),
    // covering the first messages exactly as far as it moved.
    <header className="border-border bg-background flex shrink-0 items-center gap-3 border-b px-4 py-3">
      <Link
        to="/messages"
        aria-label={m.messages_back()}
        className={cn(buttonVariants({ variant: "ghost", size: "icon" }), "md:hidden")}
      >
        <ArrowLeft className="h-5 w-5" aria-hidden="true" />
      </Link>
      <UserAvatar
        user={{ name: displayName, image }}
        alt=""
        className="h-9 w-9 shrink-0"
        fallbackClassName="bg-primary text-primary-foreground text-xs font-bold"
      />
      <PhoneHeading name={displayName} />
      <div className="min-w-0 flex-1">
        {handle ? (
          <Link
            to="/@{$username}"
            params={{ username: handle }}
            className="hover:text-primary dark:hover:text-link block truncate text-sm font-semibold no-underline"
          >
            {displayName}
          </Link>
        ) : (
          <span className="block truncate text-sm font-semibold">{displayName}</span>
        )}
      </div>
      {/* The thread's overflow actions live behind one kebab, the same
          pattern as the profile's: reporting the other party (the shared
          user-report dialog) and, for an open conversation, hiding it. */}
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={m.moderation_kebab()}
          title={m.moderation_kebab()}
          className="text-muted-foreground hover:bg-muted hover:text-foreground focus-visible:ring-ring flex h-9 w-9 cursor-pointer items-center justify-center rounded-full transition-colors outline-none focus-visible:ring-2"
        >
          <MoreHorizontal className="h-4 w-4" />
        </DropdownMenuTrigger>
        <DropdownMenuContent align="end" className="min-w-44">
          {userId && (
            <DropdownMenuItem
              className="cursor-pointer"
              onClick={() => setReport({ targetType: "user", targetId: userId })}
            >
              {m.messages_report_user()}
            </DropdownMenuItem>
          )}
          {canHide && (
            <>
              <DropdownMenuSeparator />
              <DropdownMenuItem
                className="cursor-pointer"
                variant="destructive"
                disabled={hidePending}
                onClick={onHide}
              >
                {m.messages_hide()}
              </DropdownMenuItem>
            </>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
    </header>
  );
}

/** What an optimistic row shows while its media group is in flight. */
function PendingMediaChip({ pendingMedia }: { pendingMedia: PendingMedia }) {
  return (
    <span className="text-muted-foreground/80 flex items-center gap-1.5 text-xs italic">
      <Loader2 className="size-3.5 animate-spin" aria-hidden="true" />
      {pendingMedia.kind === "images"
        ? `${m.messages_preview_photo()} ×${pendingMedia.count}`
        : pendingMedia.kind === "voice"
          ? m.messages_preview_voice()
          : m.messages_preview_video()}
    </span>
  );
}

function MessageScroll({
  items,
  hasNextPage,
  isFetching,
  onLoadMore,
  viewerId,
  showSenders = false,
}: {
  showSenders?: boolean;
  items: ThreadItem[];
  hasNextPage: boolean;
  isFetching: boolean;
  onLoadMore: () => void;
  viewerId: string;
}) {
  const scroller = useRef<HTMLDivElement>(null);
  const pinned = useRef(true);
  const scrollTop = useRef(0);
  const oldest = useRef<{ row: HTMLElement; top: number } | null>(null);
  // The last message shown as it was sent. A photo stays pending for a while,
  // and its sender may well be reading older messages by then.
  const lastSent = useRef<string | null>(null);

  // Before paint, so the reader never sees the list at the wrong place.
  useLayoutEffect(() => {
    const element = scroller.current;
    if (!element) return;
    const newest = items.at(-1);
    const justSent = newest?.pending && newest.id !== lastSent.current;
    if (justSent) lastSent.current = newest.id;
    if (pinned.current || justSent) {
      // At (or near) the newest message, or just sent one: stay with it.
      element.scrollTop = element.scrollHeight;
    } else if (oldest.current?.row.isConnected) {
      // Older messages went in above: keep the one being read where it was.
      const added = oldest.current.row.offsetTop - oldest.current.top;
      if (added > 0) element.scrollTop = scrollTop.current + added;
    }
    const row = element.querySelector<HTMLElement>("[data-slot='message-row']");
    oldest.current = row && { row, top: row.offsetTop };
  }, [items]);

  // A video that loads or a composer that grows moves the newest message away too.
  useEffect(() => {
    const element = scroller.current;
    if (!element?.firstElementChild || !("ResizeObserver" in globalThis)) return;
    const observer = new ResizeObserver(() => {
      if (pinned.current) element.scrollTop = element.scrollHeight;
    });
    observer.observe(element);
    observer.observe(element.firstElementChild);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      ref={scroller}
      onScroll={(event) => {
        const element = event.currentTarget;
        scrollTop.current = element.scrollTop;
        pinned.current = element.scrollHeight - element.scrollTop - element.clientHeight < 80;
      }}
      // `relative` holds each bubble's visually hidden button: without it they
      // are placed against the page and make it scroll far past the thread.
      className="relative min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-4 py-4"
    >
      <div className="space-y-1">
        {hasNextPage && (
          <div className="flex justify-center pb-2">
            <Button variant="ghost" size="sm" disabled={isFetching} onClick={onLoadMore}>
              {isFetching ? m.messages_loading() : m.messages_load_older()}
            </Button>
          </div>
        )}
        {items.map((item) => (
          <MessageRow key={item.id} item={item} viewerId={viewerId} showSenders={showSenders} />
        ))}
      </div>
    </div>
  );
}

/** Memoised: without it one new message re-renders every bubble in the thread. */
const MessageRow = memo(function MessageRow({
  item,
  viewerId,
  showSenders,
}: {
  item: ThreadItem;
  viewerId: string;
  showSenders: boolean;
}) {
  const mine = item.senderId === viewerId;
  return (
    <div
      data-slot="message-row"
      // Where `DeleteMessageDialog` leaves focus. A deleted row holds nothing that takes it.
      id={`message-${item.id}`}
      tabIndex={item.deletedAt === null ? undefined : -1}
      className={`group flex outline-offset-2 ${mine ? "justify-end" : "justify-start"}`}
    >
      {item.deletedAt !== null ? (
        <p className="text-muted-foreground my-1 self-center text-xs italic">
          {m.messages_tombstone()}
        </p>
      ) : (
        <MessageHoldActions
          enabled={!item.pending}
          actions={(close) =>
            mine ? (
              <DeleteOwnAction messageId={item.id} expanded onAction={close} />
            ) : (
              <ReportMessageAction
                messageId={item.id}
                body={item.body}
                attachments={item.attachments}
                expanded
                onAction={close}
              />
            )
          }
          // Links are underlined; the link colour cannot be read on either bubble.
          className={`max-w-[80%] rounded-2xl px-3.5 py-2 text-sm leading-relaxed break-words whitespace-pre-line [&_a]:text-current ${
            mine
              ? "bg-primary text-primary-foreground rounded-br-sm"
              : "bg-muted text-foreground rounded-bl-sm"
          }`}
        >
          {showSenders && !mine && (
            <p dir="auto" className="mb-1 text-xs font-semibold">
              {senderNameOf(item)}
            </p>
          )}
          {item.pending && item.pendingMedia ? (
            <PendingMediaChip pendingMedia={item.pendingMedia} />
          ) : (
            <MessageAttachments attachments={item.attachments ?? []} mine={mine} />
          )}
          {(item.body ?? "").length > 0 && (
            <>
              {item.attachments && item.attachments.length > 0 && !item.pending && (
                <div className="pt-1" />
              )}
              {/* On the text alone: on the bubble, `dir` would move the time as well. */}
              <div dir="auto">
                <LinkedText text={item.body ?? ""} />
              </div>
            </>
          )}
          <span
            className={`mt-0.5 block text-right text-[10px] ${
              mine ? "text-primary-foreground/90" : "text-muted-foreground"
            }`}
          >
            <RelativeTime date={item.createdAt} />
          </span>
        </MessageHoldActions>
      )}
      {/* A permanently reserved action column: the icon fades in beside
          the bubble on hover or keyboard focus, and the message never
          moves — an element appearing in the flex flow would shove the
          bubble sideways the moment it renders. A touch screen of any width
          cannot hover: it has the held menu of `MessageHoldActions` instead. */}
      <div className="text-muted-foreground pointer-events-none ml-1 hidden w-7 shrink-0 items-center justify-center self-center opacity-0 transition-opacity group-focus-within:pointer-events-auto group-focus-within:opacity-100 group-hover:pointer-events-auto group-hover:opacity-100 motion-reduce:transition-none md:pointer-fine:flex">
        {/* A message still being sent has no server id to delete by. */}
        {mine && !item.pending && item.deletedAt === null && (
          <DeleteOwnAction messageId={item.id} />
        )}
        {!mine && item.deletedAt === null && (
          <ReportMessageAction
            messageId={item.id}
            body={item.body}
            attachments={item.attachments}
          />
        )}
      </div>
    </div>
  );
});

function DeleteOwnAction({
  messageId,
  expanded = false,
  onAction,
}: {
  messageId: string;
  expanded?: boolean;
  onAction?: () => void;
}) {
  const setDeleting = useSetAtom(deleteMessageDialogAtom);
  return (
    <button
      type="button"
      aria-label={m.messages_delete()}
      title={m.messages_delete()}
      onClick={() => {
        onAction?.();
        setDeleting(messageId);
      }}
      className={
        expanded
          ? "text-destructive flex min-h-11 items-center justify-center gap-2 rounded-lg border p-3"
          : "hover:text-destructive rounded p-1 transition-colors"
      }
    >
      <Trash2 className="h-3.5 w-3.5" aria-hidden="true" />
      {expanded && m.messages_delete()}
    </button>
  );
}

function ReportMessageAction({
  messageId,
  body,
  attachments,
  expanded = false,
  onAction,
}: {
  expanded?: boolean;
  onAction?: () => void;
  messageId: string;
  body: string | null;
  attachments: ThreadItem["attachments"];
}) {
  const setReport = useSetAtom(reportDialogAtom);
  return (
    <button
      type="button"
      aria-label={m.moderation_report_title_message()}
      title={m.moderation_report_title_message()}
      onClick={() => {
        onAction?.();
        setReport({ targetType: "message", targetId: messageId, body, attachments });
      }}
      className={
        expanded
          ? "flex min-h-11 items-center justify-center gap-2 rounded-lg border p-3"
          : "hover:text-destructive rounded p-1 transition-colors"
      }
    >
      <Flag className="h-3.5 w-3.5" aria-hidden="true" />
      {expanded && m.moderation_report_title_message()}
    </button>
  );
}

/**
 * The message composer: Enter sends, and the one media GROUP a message may
 * carry is chosen here — up to four images through the shared picker and
 * re-encode pipeline, one video through the shared Stream upload state, or
 * one recorded voice note. Media state is transient (the text draft is the
 * only persisted one), keyed by recipient via the component's recipientId.
 */
function Composer({
  recipientId,
  conversationId,
  seedUser,
}: {
  recipientId?: string;
  /** The open thread the composer sits in, when there is one. */
  conversationId?: string;
  /** The recipient's summary — lets a first contact seed the new thread. */
  seedUser?: ConversationItem["user"] | null;
}) {
  const draftKey = messageDraftKey({ recipientId, conversationId });
  const [draft, setDraft] = useAtom(messageDraftAtomFamily(draftKey));
  const textRef = useRef<HTMLTextAreaElement>(null);
  const [focusIn, setFocusIn] = useAtom(composerFocusAtom);
  // Before the browser handles the next key: with the old text box gone and
  // this one not focused, that key would be lost and a phone's keyboard close.
  useLayoutEffect(() => {
    const text = textRef.current;
    if (!text || focusIn !== conversationId) return;
    text.focus();
    text.setSelectionRange(text.value.length, text.value.length);
    setFocusIn(null);
  }, [conversationId, focusIn, setFocusIn]);
  const send = useAtomValue(sendMessageAtom);
  const navigate = useNavigate();
  const queryClient = useAtomValue(queryClientAtom);

  // Images: the same ComposerAttachment objects and re-encode pipeline the
  // post composer runs, so EXIF stripping and byte caps behave identically.
  const [images, setImages] = useState<ComposerAttachment[]>([]);
  const [mediaError, setMediaError] = useState<string | null>(null);
  const stagingRef = useRef<AbortController>(null);
  const [staging, setStaging] = useState<{ position: number; total: number } | null>(null);
  const [videoIsValidating, setVideoIsValidating] = useState(false);
  const validating = videoIsValidating || staging !== null;

  // Video: the post composer's upload atoms, scoped to THIS recipient so two
  // drafts never share state. The draft survives remounts of the pane.
  const videoScope = `message:${draftKey}`;
  const videoDraft = useAtomValue(videoDraftAtomFamily(videoScope));
  const selectVideo = useSetAtom(selectVideoAtomFamily(videoScope));
  const videoReady = videoDraft?.status === "uploaded" && Boolean(videoDraft.videoId);

  // Voice: transient recording state; the finished note waits in a draft
  // chip until send or removal.
  const [recording, setRecording] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [voiceDraft, setVoiceDraft] = useState<RecordedVoice | null>(null);
  const recorderRef = useRef<VoiceRecorderHandle | null>(null);
  useEffect(
    () => () => {
      stagingRef.current?.abort();
      recorderRef.current?.cancel();
    },
    [],
  );

  const startRecording = async () => {
    if (recorderRef.current || recording) return;
    const handle = createVoiceRecorder({
      maxDurationMs: MESSAGE_VOICE_MAX_DURATION_MS,
      onEvent: (event) => {
        switch (event.kind) {
          case "recording":
            setRecording(true);
            setElapsedMs(0);
            break;
          case "tick":
            setElapsedMs(event.elapsedMs);
            break;
          case "stopped":
            setRecording(false);
            recorderRef.current = null;
            setVoiceDraft(event.voice);
            break;
          case "cancelled":
            setRecording(false);
            recorderRef.current = null;
            break;
          case "failed":
            setRecording(false);
            recorderRef.current = null;
            toast.error(
              event.reason === "unsupported"
                ? m.messages_voice_unsupported()
                : m.messages_voice_failed(),
            );
            break;
        }
      },
    });
    recorderRef.current = handle;
    setRecording(true);
    await handle.start();
  };

  const stopRecording = () => {
    // `stopped` clears the ref; cancel keeps the same shape.
    recorderRef.current?.stop();
  };

  const cancelRecording = () => {
    recorderRef.current?.cancel();
    recorderRef.current = null;
    setRecording(false);
  };

  const removeVoiceDraft = () => {
    setVoiceDraft(null);
  };

  const handleMediaSelection = async (files: File[]) => {
    if (validating || recording || voiceDraft) return;
    const video = files.find((file) => file.type.startsWith("video/"));
    if (video) {
      if (files.length !== 1 || images.length > 0 || videoDraft) {
        setMediaError(m.post_media_hint());
        return;
      }
      setMediaError(null);
      setVideoIsValidating(true);
      let verdict: VideoSelectionVerdict;
      try {
        verdict = await selectVideo(video, preflightVideo);
      } finally {
        setVideoIsValidating(false);
      }
      setMediaError(verdict.accepted ? null : videoRejectionMessage(verdict.reason));
      return;
    }
    if (videoDraft) {
      setMediaError(m.post_media_hint());
      return;
    }
    const controller = new AbortController();
    stagingRef.current = controller;
    setMediaError(null);
    const { next, error } = await stageImages(
      files,
      images,
      { maxCount: MESSAGE_IMAGE_MAX_COUNT, maxTotalBytes: MESSAGE_IMAGE_MAX_TOTAL_BYTES },
      {
        signal: controller.signal,
        onProgress: (position) => setStaging({ position, total: files.length }),
      },
    );
    // Cancelled, and another selection may be under way.
    if (controller.signal.aborted) return;
    if (error) setMediaError(error === "limit" ? m.post_image_limit() : m.post_image_invalid());
    setImages(next);
    setStaging(null);
  };

  const cancelStaging = () => {
    stagingRef.current?.abort();
    setStaging(null);
  };

  const hasMedia = images.length > 0 || voiceDraft !== null || videoReady;
  // Only a failed message returning above newer text can get past the limit
  // (typing stops at it): keep it all, and say how much has to go.
  const excess = draft.trim().length - MESSAGE_BODY_MAX_LENGTH;
  const canSubmit =
    excess <= 0 &&
    (draft.trim().length > 0 || hasMedia) &&
    !send.isPending &&
    !validating &&
    !recording &&
    (!videoDraft || videoReady);

  const clearMedia = () => {
    setImages([]);
    removeVoiceDraft();
    clearVideoDraft(videoScope);
    setMediaError(null);
  };

  const submit = () => {
    const body = draft.trim();
    if (!canSubmit || (!body && !hasMedia)) return;
    setDraft("");
    send.mutate(
      {
        recipientId,
        body,
        conversationId,
        images: images.length > 0 ? images.map((attachment) => attachment.file) : undefined,
        voice: voiceDraft?.file,
        voiceDurationMs: voiceDraft?.durationMs,
        videoId: videoReady && videoDraft?.videoId ? videoDraft.videoId : undefined,
      },
      {
        onSuccess: (message) => {
          clearMedia();
          if (!conversationId) {
            if (seedUser) {
              seedFirstMessageThread(queryClient, message.conversationId, seedUser, message);
            }
            if (document.activeElement === textRef.current) setFocusIn(message.conversationId);
            void navigate({
              to: "/messages/$conversationId",
              params: { conversationId: message.conversationId },
              replace: true,
            });
          }
        },
      },
    );
  };

  return (
    // A plain flex child at the pane's bottom: the /messages layout bounds
    // the pane to the visible area, so the composer sits above the mobile
    // tab bar by construction — nothing scrolls under it.
    <footer className="border-border bg-background shrink-0 border-t p-3">
      {images.length > 0 && (
        <div className="mb-2 flex flex-wrap gap-2">
          {images.map((attachment) => (
            <MessageImageDraft
              key={attachment.id}
              attachment={attachment}
              disabled={send.isPending || validating}
              onRemove={() =>
                setImages((current) => current.filter((item) => item.id !== attachment.id))
              }
            />
          ))}
        </div>
      )}
      {voiceDraft && (
        <div className="bg-muted/30 mb-2 flex items-center gap-2 rounded-lg p-2">
          <VoiceBubble file={voiceDraft.file} durationMs={voiceDraft.durationMs} mine={false} />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={m.messages_voice_remove()}
            disabled={send.isPending}
            onClick={removeVoiceDraft}
          >
            <Trash2 className="size-4" />
          </Button>
        </div>
      )}
      {videoDraft && <ComposerVideo scope={videoScope} disabled={send.isPending} />}
      {recording && (
        <div
          className="bg-destructive/10 border-destructive/20 text-destructive mb-2 flex items-center gap-2 rounded-lg border p-2 text-sm"
          role="status"
        >
          <span
            className="bg-destructive size-2 shrink-0 animate-pulse rounded-full"
            aria-hidden="true"
          />
          <span className="flex-1 tabular-nums">{formatVoiceDuration(elapsedMs)}</span>
          <Button
            type="button"
            variant="ghost"
            size="sm"
            onClick={cancelRecording}
            aria-label={m.messages_voice_cancel()}
          >
            {m.messages_voice_cancel()}
          </Button>
          <Button
            type="button"
            size="sm"
            onClick={stopRecording}
            aria-label={m.messages_voice_stop()}
          >
            <Square className="size-3.5" aria-hidden="true" />
            {m.messages_voice_stop()}
          </Button>
        </div>
      )}
      {/* Always there: a screen reader can miss a status that arrives with its text. */}
      <div className={staging ? "mb-2 flex items-center gap-2" : "sr-only"}>
        <p
          role="status"
          className="text-muted-foreground flex min-w-0 flex-1 items-center gap-2 text-xs"
        >
          {staging && (
            <>
              <Loader2
                className="size-3.5 shrink-0 animate-spin motion-reduce:animate-none"
                aria-hidden="true"
              />
              {staging.total === 1
                ? m.post_image_preparing()
                : m.post_images_preparing({
                    position: String(staging.position),
                    total: String(staging.total),
                  })}
            </>
          )}
        </p>
        {staging && (
          <Button type="button" variant="ghost" size="sm" onClick={cancelStaging}>
            {m.common_cancel()}
          </Button>
        )}
      </div>
      {mediaError && (
        <div
          role="alert"
          className="bg-destructive/10 border-destructive/20 text-destructive mb-2 flex items-start gap-2 rounded-lg border p-2.5 text-xs"
        >
          <span>{mediaError}</span>
        </div>
      )}
      <div className="border-input focus-within:border-primary/50 dark:bg-input/30 flex items-end gap-2 rounded-2xl border p-2">
        <div className="flex items-center gap-1">
          <ComposerMediaDialog
            disabled={
              send.isPending ||
              recording ||
              validating ||
              Boolean(videoDraft) ||
              voiceDraft !== null ||
              images.length >= MESSAGE_IMAGE_MAX_COUNT
            }
            description={m.messages_media_hint()}
            hints={[
              m.messages_media_hint(),
              m.messages_voice_too_long({ minutes: String(MESSAGE_VOICE_MAX_DURATION_MS / 60000) }),
            ]}
            onSelect={(files) => void handleMediaSelection(files)}
          />
          {voiceRecordingSupported() && !voiceDraft && !videoDraft && images.length === 0 && (
            <Button
              type="button"
              variant="ghost"
              size="icon"
              className="text-muted-foreground rounded-full"
              aria-label={m.messages_voice_record()}
              title={m.messages_voice_record()}
              disabled={send.isPending || validating || recording}
              onClick={() => void startRecording()}
            >
              <Mic className="size-4" aria-hidden="true" />
            </Button>
          )}
        </div>
        <textarea
          ref={textRef}
          dir="auto"
          value={draft}
          rows={1}
          maxLength={MESSAGE_BODY_MAX_LENGTH}
          aria-invalid={excess > 0}
          onChange={(event) => setDraft(event.target.value)}
          onKeyDown={(event) => {
            if (event.key !== "Enter" || event.shiftKey) return;
            // A composition session owns Enter (confirming the candidate);
            // sending under it would fire half-typed text.
            if (isComposing(event)) return;
            event.preventDefault();
            submit();
          }}
          placeholder={m.messages_composer_placeholder()}
          aria-label={m.messages_composer_placeholder()}
          className="placeholder:text-muted-foreground field-sizing-content max-h-32 min-h-9 min-w-0 flex-1 resize-none overflow-y-auto overscroll-y-contain bg-transparent px-2 py-2 text-base leading-5 outline-none md:text-sm"
        />
        {excess > 0 && (
          <span
            aria-live="polite"
            className="text-destructive self-center text-xs font-semibold tabular-nums"
          >
            {-excess}
          </span>
        )}
        <Button
          size="icon"
          className="rounded-full"
          aria-label={m.messages_send()}
          disabled={!canSubmit}
          // Keeps the focus, and so the phone keyboard, in the text field.
          onMouseDown={(event) => event.preventDefault()}
          onClick={submit}
        >
          {send.isPending ? (
            <Loader2 className="h-4 w-4 animate-spin" aria-hidden="true" />
          ) : (
            <Send className="h-4 w-4" aria-hidden="true" />
          )}
        </Button>
      </div>
    </footer>
  );
}

/** Owns the preview URL for exactly one mounted image selection. */
function MessageImageDraft({
  attachment,
  disabled,
  onRemove,
}: {
  attachment: ComposerAttachment;
  disabled: boolean;
  onRemove: () => void;
}) {
  const imageRef = useRef<HTMLImageElement>(null);
  useEffect(() => {
    const url = URL.createObjectURL(attachment.file);
    if (imageRef.current) imageRef.current.src = url;
    return () => URL.revokeObjectURL(url);
  }, [attachment.file]);
  return (
    <div className="relative">
      <img ref={imageRef} alt={attachment.file.name} className="size-16 rounded-lg object-cover" />
      <Button
        type="button"
        size="icon-xs"
        variant="secondary"
        aria-label={m.messages_attachment_remove()}
        disabled={disabled}
        onClick={onRemove}
        className="absolute -top-1.5 -right-1.5 rounded-full"
      >
        <X className="size-3" />
      </Button>
    </div>
  );
}

function ThreadSkeleton() {
  return (
    <div className="flex h-full flex-col" aria-hidden>
      <div className="border-border flex items-center gap-3 border-b px-4 py-3">
        <Skeleton className="h-9 w-9 rounded-full motion-reduce:animate-none" />
        <Skeleton className="h-4 w-32 motion-reduce:animate-none" />
      </div>
      <div className="flex-1 space-y-3 p-4">
        <Skeleton className="h-10 w-1/2 rounded-2xl motion-reduce:animate-none" />
        <Skeleton className="ml-auto h-10 w-2/5 rounded-2xl motion-reduce:animate-none" />
        <Skeleton className="h-10 w-3/5 rounded-2xl motion-reduce:animate-none" />
      </div>
    </div>
  );
}

/**
 * The `/messages/new/$userId` pane: resolves an existing visible conversation
 * and moves to it, else offers the composer alone — the conversation is
 * created idempotently by the first send, never by a "start" step.
 */
export function NewMessagePane({ userId }: { userId: string }) {
  const lookup = useAtomValue(conversationWithFamily(userId));
  const navigate = useNavigate();

  useEffect(() => {
    if (lookup.data?.conversationId) {
      void navigate({
        to: "/messages/$conversationId",
        params: { conversationId: lookup.data.conversationId },
        replace: true,
      });
    }
  }, [lookup.data, navigate]);

  if (lookup.isPending) return <ThreadSkeleton />;
  if (lookup.isError || !lookup.data.user) {
    return (
      <div className="text-muted-foreground flex h-full min-h-64 flex-col items-center justify-center p-8">
        <p role="alert" className="text-destructive text-sm">
          {m.messages_new_not_found()}
        </p>
      </div>
    );
  }

  const user = lookup.data.user;
  const displayName = user.name || handleOf(user) || m.user_unknown();

  return (
    // Fills the bounded grid cell the /messages layout provides: the header
    // and composer pin as flex children while MessageScroll owns the only
    // scrolling inside the pane.
    <div className="flex h-full flex-col">
      <ThreadHeader
        displayName={displayName}
        handle={handleOf(user)}
        image={user.image}
        userId={user.id}
        onHide={() => {}}
        hidePending={false}
        canHide={false}
      />
      <div className="text-muted-foreground flex flex-1 items-center justify-center p-8 text-sm">
        {m.messages_new_intro({ name: displayName })}
      </div>
      <Composer recipientId={userId} seedUser={user} />
    </div>
  );
}
