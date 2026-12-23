import { useLocation, useNavigate } from "@tanstack/react-router";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { Loader2, Trash2 } from "lucide-react";
import { signOutAtom } from "@/atoms/auth";
import {
  confirmationMatches,
  deleteAccountAtom,
  deleteAccountBlockedByRoleAtom,
  deleteAccountConfirmationAtom,
  deleteAccountDialogAtom,
  deleteAccountNeedsFreshLoginAtom,
} from "@/atoms/account-deletion";
import { viewerAtom, viewerHandleAtom } from "@/atoms/session";
import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { Section } from "@/components/settings/section";
import { Button } from "@/components/ui/button";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { reportClientError } from "@/lib/monitoring";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/**
 * The danger-zone card closing `/settings/account`, and its confirmation
 * dialog. The server is the authority (a sign-in from the last ten minutes and
 * an explicit confirmation); the typed handle only guards a mis-click.
 */
export function DeleteAccountSection() {
  const setOpen = useSetAtom(deleteAccountDialogAtom);

  return (
    <Section
      tone="danger"
      title={m.settings_delete_title()}
      description={m.settings_delete_description()}
      icon={<Trash2 className="h-5 w-5" />}
    >
      <Button
        variant="destructive"
        size="sm"
        className="shrink-0 gap-2 rounded-full"
        onClick={() => setOpen(true)}
      >
        <Trash2 className="h-4 w-4" />
        <span>{m.settings_delete_open()}</span>
      </Button>
      <DeleteAccountDialog />
    </Section>
  );
}

function DeleteAccountDialog() {
  const [open, setOpen] = useAtom(deleteAccountDialogAtom);
  const [typed, setTyped] = useAtom(deleteAccountConfirmationAtom);
  const deletion = useAtomValue(deleteAccountAtom);
  const needsFreshLogin = useAtomValue(deleteAccountNeedsFreshLoginAtom);
  const blockedByRole = useAtomValue(deleteAccountBlockedByRoleAtom);
  const viewer = useAtomValue(viewerAtom);
  const handle = useAtomValue(viewerHandleAtom);
  const signOut = useSetAtom(signOutAtom);
  const navigate = useNavigate();
  const here = useLocation({ select: (location) => location.href });

  const target = handle ?? viewer?.email ?? "";
  const done = deletion.isSuccess;

  // Back through the normal login (every method), which returns to this page
  // with a brand-new session.
  const signInAgain = async () => {
    try {
      await signOut();
      void navigate({ to: "/login", search: { redirect: here } });
    } catch (error) {
      reportClientError({ area: "auth", action: "sign_out_failed", error });
    }
  };

  const close = (next: boolean) => {
    // Dismissing mid-request would reset the mutation and hide the outcome.
    if (deletion.isPending) return;
    // Once deleted there is no session to come back to: leave with a full load.
    if (done) {
      window.location.assign("/login");
      return;
    }
    setOpen(next);
    if (!next) {
      setTyped("");
      deletion.reset();
    }
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <ResponsiveDialogContent className="max-w-md">
        {done ? (
          <>
            <DialogHeader>
              <DialogTitle>{m.settings_delete_done_title()}</DialogTitle>
              <DialogDescription>
                {m.settings_delete_done_body({
                  date: new Intl.DateTimeFormat(getLocale(), { dateStyle: "long" }).format(
                    new Date(deletion.data.scheduledFor),
                  ),
                })}
              </DialogDescription>
            </DialogHeader>
            <div>
              <Button className="w-full rounded-full" onClick={() => close(false)}>
                {m.settings_delete_done_continue()}
              </Button>
            </div>
          </>
        ) : (
          <>
            <DialogHeader>
              <DialogTitle>{m.settings_delete_dialog_title()}</DialogTitle>
              <DialogDescription>{m.settings_delete_dialog_body()}</DialogDescription>
            </DialogHeader>
            <div className="space-y-4">
              <p className="text-muted-foreground text-xs">
                {m.settings_delete_kept()}{" "}
                <a className="text-primary underline" href="/privacy">
                  {m.settings_delete_privacy_link()}
                </a>
              </p>
              {blockedByRole ? (
                <>
                  <p className="text-sm" role="status">
                    {m.settings_delete_staff()}
                  </p>
                  <Button
                    variant="outline"
                    className="w-full rounded-full"
                    onClick={() => close(false)}
                  >
                    {m.settings_delete_keep()}
                  </Button>
                </>
              ) : needsFreshLogin ? (
                <>
                  <p className="text-sm" role="status">
                    {m.settings_delete_reauth()}
                  </p>
                  <Button className="w-full rounded-full" onClick={() => void signInAgain()}>
                    {m.settings_delete_reauth_button()}
                  </Button>
                </>
              ) : (
                <>
                  <div className="space-y-2">
                    <Label htmlFor="delete-account-confirmation">
                      {handle
                        ? m.settings_delete_confirm_handle({ target: `@${handle}` })
                        : m.settings_delete_confirm_email({ target })}
                    </Label>
                    <Input
                      id="delete-account-confirmation"
                      aria-label={m.settings_delete_confirm_label()}
                      autoComplete="off"
                      autoCapitalize="none"
                      spellCheck={false}
                      value={typed}
                      onChange={(event) => setTyped(event.target.value)}
                    />
                  </div>
                  {deletion.isError && (
                    <p role="alert" className="text-destructive text-xs">
                      {m.common_something_went_wrong()}
                    </p>
                  )}
                  <div className="flex gap-3">
                    <Button
                      variant="outline"
                      className="flex-1 rounded-full"
                      disabled={deletion.isPending}
                      onClick={() => close(false)}
                    >
                      {m.settings_delete_keep()}
                    </Button>
                    <Button
                      variant="destructive"
                      className="flex-1 gap-2 rounded-full"
                      disabled={
                        deletion.isPending || target === "" || !confirmationMatches(typed, target)
                      }
                      onClick={() => deletion.mutate()}
                    >
                      {deletion.isPending && (
                        <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
                      )}
                      {m.settings_delete_submit()}
                    </Button>
                  </div>
                </>
              )}
            </div>
          </>
        )}
      </ResponsiveDialogContent>
    </Dialog>
  );
}
