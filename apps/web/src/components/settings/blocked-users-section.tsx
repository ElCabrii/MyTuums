import { Link } from "@tanstack/react-router";
import { useAtomValue } from "jotai";
import { Loader2, UserX } from "lucide-react";
import { blockedUsersAtom, unblockAtom } from "@/atoms/moderation";
import { LoadErrorAlert } from "@/components/load-error-alert";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/settings/section";
import { UserAvatar } from "@/components/user-avatar";
import { localizeApiError } from "@/lib/api-error-message";
import { handleOf } from "@/lib/user";
import { lostToError } from "@/lib/load-error";
import { rowAction } from "@/lib/row-action";
import { m } from "@/paraglide/messages.js";

/**
 * The settings card listing everyone the viewer has blocked, newest block
 * first, with one Unblock action per row. Blocking happens from the kebab and
 * profile menus (block-dialog.tsx); this is the reverse surface — the one
 * place the app unblocks, so the list of who you've blocked is visible while
 * you decide.
 */
export function BlockedUsersSection() {
  const blocked = useAtomValue(blockedUsersAtom);
  const unblock = useAtomValue(unblockAtom);

  return (
    <Section
      title={m.settings_blocked_title()}
      description={m.settings_blocked_description()}
      icon={<UserX className="h-5 w-5" />}
    >
      {blocked.isError && blocked.data && !lostToError(blocked) && (
        <LoadErrorAlert className="mb-3" message={m.settings_blocked_error()} query={blocked} />
      )}
      {blocked.isPending ? (
        <p className="text-muted-foreground flex items-center gap-2 text-xs">
          <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
          {m.settings_blocked_loading()}
        </p>
      ) : !blocked.data || (blocked.isError && lostToError(blocked)) ? (
        <LoadErrorAlert message={m.settings_blocked_error()} query={blocked} />
      ) : blocked.data.items.length === 0 ? (
        <p className="text-muted-foreground text-sm">{m.settings_blocked_empty()}</p>
      ) : (
        <ul className="space-y-2">
          {blocked.data.items.map((user) => {
            const handle = handleOf(user);
            const displayName = user.name || handle || m.user_unknown();
            const nameId = `blocked-${user.id}`;
            return (
              <li
                key={user.id}
                className="border-border/50 bg-background/40 flex flex-wrap items-center gap-3 rounded-2xl border px-4 py-2.5"
              >
                <UserAvatar
                  user={user}
                  alt={displayName}
                  className="bg-background h-9 w-9 shrink-0"
                  fallbackClassName="bg-primary text-primary-foreground font-bold text-xs"
                />
                <div className="min-w-0 flex-1">
                  {handle ? (
                    <Link
                      to="/@{$username}"
                      params={{ username: handle }}
                      className="block min-w-0 hover:underline"
                    >
                      <span
                        id={nameId}
                        dir="auto"
                        className="text-foreground block truncate text-left text-sm font-medium"
                      >
                        {displayName}
                      </span>
                      <span className="text-muted-foreground block truncate text-xs">
                        @{handle}
                      </span>
                    </Link>
                  ) : (
                    <span
                      id={nameId}
                      dir="auto"
                      className="text-foreground block truncate text-left text-sm font-medium"
                    >
                      {displayName}
                    </span>
                  )}
                </div>
                {/* One shared mutation: its isPending disables every row, like
                    the linked-accounts list's single busy flag. */}
                <Button
                  {...rowAction(nameId, "unblock")}
                  size="sm"
                  variant="ghost"
                  className="text-destructive text-xs"
                  disabled={unblock.isPending}
                  onClick={() => void unblock.mutate({ userId: user.id })}
                >
                  {m.settings_blocked_unblock()}
                </Button>
                {unblock.isError && unblock.variables.userId === user.id && (
                  <p role="alert" className="text-destructive basis-full text-xs">
                    {localizeApiError(unblock.error, m.settings_blocked_unblock_error())}
                  </p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
