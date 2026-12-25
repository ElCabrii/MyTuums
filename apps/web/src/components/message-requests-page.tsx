import { JoinGroupButton } from "@/components/message-group-invitation";
import { messagePreview } from "@/lib/message-preview";
import { Link } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { ArrowLeft, MailQuestion } from "lucide-react";
import { acceptRequestAtom, declineRequestAtom, messageRequestsAtom } from "@/atoms/messages";
import { Button, buttonVariants } from "@/components/ui/button";
import { cn } from "cn";
import { Skeleton } from "@/components/ui/skeleton";
import { PaginatedState } from "@/components/paginated-state";
import { RelativeTime } from "@/components/relative-time";
import { UserAvatar } from "@/components/user-avatar";
import type { MessageRequestItem } from "@/lib/api-types";
import { rowAction } from "@/lib/row-action";
import { handleOf } from "@/lib/user";
import { m } from "@/paraglide/messages.js";

/**
 * The message-requests page (issue #408): pending first contact from people
 * the viewer does not follow. Accept moves the conversation to the inbox;
 * decline hides it silently — the sender is never told.
 */
export function MessageRequestsPage() {
  const feed = useAtomValue(messageRequestsAtom);
  const items = feed.data?.pages.flatMap((page) => page.items) ?? [];

  return (
    // Scrolls inside the bounded /messages pane — the route never scrolls
    // the document (see MessagesPage).
    <div className="h-full overflow-y-auto overscroll-y-contain">
      <div className="mx-auto w-full max-w-2xl px-4 py-8">
        <div className="flex items-center gap-1">
          <Link
            to="/messages"
            aria-label={m.messages_back()}
            className={cn(buttonVariants({ variant: "ghost", size: "icon" }), "md:hidden")}
          >
            <ArrowLeft className="h-5 w-5" aria-hidden="true" />
          </Link>
          {/* Beside the list, which holds the page's h1; alone on phones. */}
          <h1 className="text-lg font-bold tracking-tight md:hidden">{m.messages_requests()}</h1>
          <h2 className="hidden text-lg font-bold tracking-tight md:block">
            {m.messages_requests()}
          </h2>
        </div>
        <p className="text-muted-foreground mt-1 mb-4 text-sm">{m.messages_requests_intro()}</p>
        <PaginatedState
          query={feed}
          errorMessage={m.messages_load_error()}
          emptyIcon={MailQuestion}
          emptyMessage={m.messages_requests_empty()}
          isEmpty={items.length === 0}
          listClassName="space-y-3"
          loadingFallback={<RequestsSkeleton />}
        >
          {items.map((item) => (
            <RequestRow key={item.conversationId} item={item} />
          ))}
        </PaginatedState>
      </div>
    </div>
  );
}

function RequestsSkeleton() {
  return (
    <div className="space-y-3" aria-hidden>
      {[0, 1, 2].map((row) => (
        <div
          key={row}
          className="border-border bg-card flex items-start gap-3 rounded-xl border p-4"
        >
          <Skeleton className="h-10 w-10 shrink-0 rounded-full motion-reduce:animate-none" />
          <div className="min-w-0 flex-1 space-y-2">
            <Skeleton className="h-3.5 w-1/3 motion-reduce:animate-none" />
            <Skeleton className="h-3 w-3/4 motion-reduce:animate-none" />
          </div>
        </div>
      ))}
    </div>
  );
}

function RequestRow({ item }: { item: MessageRequestItem }) {
  const accept = useAtomValue(acceptRequestAtom);
  const decline = useAtomValue(declineRequestAtom);
  const handle = handleOf(item.user);
  const displayName = item.group?.name || item.user?.name || handle || m.user_unknown();
  const nameId = `request-${item.conversationId}`;
  const busy = accept.isPending || decline.isPending;

  return (
    <div className="border-border bg-card flex items-start gap-3 rounded-xl border p-4">
      <UserAvatar
        user={{ name: displayName, image: item.user?.image }}
        alt=""
        className="h-10 w-10 shrink-0"
        fallbackClassName="bg-primary text-primary-foreground text-xs font-bold"
      />
      <div className="min-w-0 flex-1">
        <div className="flex items-baseline justify-between gap-2">
          {handle ? (
            <Link
              id={nameId}
              dir="auto"
              to="/@{$username}"
              params={{ username: handle }}
              className="hover:text-primary dark:hover:text-link truncate text-sm font-semibold no-underline"
            >
              {displayName}
            </Link>
          ) : (
            <span id={nameId} dir="auto" className="truncate text-sm font-semibold">
              {displayName}
            </span>
          )}
          <span className="text-muted-foreground shrink-0 text-xs">
            <RelativeTime date={item.lastMessageAt} />
          </span>
        </div>
        <p dir="auto" className="text-muted-foreground mt-1 line-clamp-2 w-fit text-sm">
          {item.group
            ? m.groups_invitation({
                names: item.group.members.map((member) => member.name).join(", "),
              })
            : messagePreview(item.lastMessage)}
        </p>
        <div className="mt-3 flex gap-2">
          {item.group ? (
            <JoinGroupButton conversationId={item.conversationId} nameId={nameId} />
          ) : (
            <>
              <Link
                {...rowAction(nameId, "view")}
                to="/messages/$conversationId"
                params={{ conversationId: item.conversationId }}
                // A link has no `disabled`: while a decision is in flight it is
                // inert and out of the tab order instead of navigating away.
                aria-disabled={busy || undefined}
                tabIndex={busy ? -1 : undefined}
                onClick={(event) => {
                  if (busy) event.preventDefault();
                }}
                className={cn(
                  buttonVariants({ size: "sm" }),
                  "no-underline",
                  busy && "pointer-events-none opacity-50",
                )}
              >
                {m.messages_requests_view()}
              </Link>
              <Button
                {...rowAction(nameId, "accept")}
                size="sm"
                variant="secondary"
                disabled={busy}
                onClick={() => accept.mutate({ conversationId: item.conversationId })}
              >
                {m.messages_requests_accept()}
              </Button>
            </>
          )}
          <Button
            {...rowAction(nameId, "decline")}
            size="sm"
            variant="ghost"
            disabled={busy}
            onClick={() => decline.mutate({ conversationId: item.conversationId })}
          >
            {m.messages_requests_decline()}
          </Button>
        </div>
      </div>
    </div>
  );
}
