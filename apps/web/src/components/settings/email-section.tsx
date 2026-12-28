import { useEffect, useRef, useState } from "react";
import { useAtomValue } from "jotai";
import { Loader2, Mail, TriangleAlert } from "lucide-react";
import { isPlaceholderEmail, normalizeEmail } from "@my-tuums/auth/rules";
import { RestApiError } from "@/api/rest-client";
import { emailChangeNeedsFreshLoginAtom, requestEmailChangeAtom } from "@/atoms/email-change";
import { viewerAtom } from "@/atoms/session";
import { Section } from "@/components/settings/section";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { useSignInAgain } from "@/hooks/use-sign-in-again";
import { localizeApiError } from "@/lib/api-error-message";
import { m } from "@/paraglide/messages.js";

/** The next step replaces the control that had the focus, so it takes the focus and is read out. */
const takeFocus = (element: HTMLElement | null) => element?.focus();

/**
 * The account's email address, and asking to change it. Nothing changes here:
 * the emailed links do that (`email-confirm-page.tsx`), so the address shown
 * stays the old one until then.
 */
export function EmailSection() {
  const viewer = useAtomValue(viewerAtom);
  const request = useAtomValue(requestEmailChangeAtom);
  const needsFreshLogin = useAtomValue(emailChangeNeedsFreshLoginAtom);
  const signInAgain = useSignInAgain();
  const [editing, setEditing] = useState(false);
  const [draft, setDraft] = useState("");
  const cancelled = useRef(false);

  // Coming back to Settings starts over, or the last outcome would take the focus again.
  const { reset } = request;
  useEffect(() => reset, [reset]);

  if (!viewer) return null;

  // An account whose sign-up provider shared no address holds a made-up one, never shown.
  const missing = isPlaceholderEmail(viewer.email);
  const confirmed = viewer.emailVerified && !missing;
  // Confirmed in another tab: the session already carries the address that was asked for.
  const arrived = confirmed && request.variables === viewer.email;
  const sent = arrived ? undefined : request.data;

  const restart = (open: boolean) => {
    reset();
    setEditing(open);
  };
  const cancel = () => {
    cancelled.current = true;
    restart(false);
  };
  /** Cancel unmounts itself, so the button it brings back takes the focus. */
  const takeFocusOnCancel = (element: HTMLElement | null) => {
    if (!element || !cancelled.current) return;
    cancelled.current = false;
    element.focus();
  };

  const failure = request.isError && (
    <p role="alert" className="text-destructive text-sm">
      {localizeApiError(
        request.error,
        request.error instanceof RestApiError && request.error.status === 400
          ? m.validation_email_invalid()
          : m.common_something_went_wrong(),
      )}
    </p>
  );
  const spinner = request.isPending && (
    <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
  );

  return (
    <Section
      title={m.auth_field_email()}
      description={m.settings_email_description()}
      icon={<Mail className="h-5 w-5" />}
    >
      <div className="flex flex-wrap items-center gap-2">
        <p className="min-w-0 text-sm font-medium break-all">
          {missing ? m.settings_email_none() : viewer.email}
        </p>
        {!missing && !confirmed && (
          <Badge variant="outline">{m.settings_email_unconfirmed()}</Badge>
        )}
      </div>
      {missing && (
        <p className="bg-muted/40 flex items-start gap-2 rounded-lg border p-3 text-sm">
          <TriangleAlert className="mt-0.5 h-4 w-4 shrink-0" aria-hidden="true" />
          {m.settings_email_none_hint()}
        </p>
      )}

      {sent ? (
        <div className="space-y-3">
          <p ref={takeFocus} tabIndex={-1} className="text-sm break-words outline-none">
            {sent.step === "approve_current"
              ? m.settings_email_sent_approve({ email: viewer.email })
              : m.settings_email_sent({ email: request.variables ?? "" })}
          </p>
          <Button
            variant="outline"
            size="sm"
            className="rounded-full"
            onClick={() => restart(true)}
          >
            {m.settings_email_restart()}
          </Button>
        </div>
      ) : needsFreshLogin && (editing || request.isError) ? (
        <div className="space-y-3">
          <p ref={takeFocus} tabIndex={-1} className="text-sm outline-none">
            {m.settings_email_reauth()}
          </p>
          <div className="flex flex-wrap gap-2">
            <Button size="sm" className="rounded-full" onClick={() => void signInAgain()}>
              {m.sessions_reauth()}
            </Button>
            <Button variant="outline" size="sm" className="rounded-full" onClick={cancel}>
              {m.common_cancel()}
            </Button>
          </div>
        </div>
      ) : editing && !arrived ? (
        <form
          className="space-y-3"
          onSubmit={(event) => {
            event.preventDefault();
            request.mutate(normalizeEmail(draft));
          }}
        >
          <div className="space-y-2">
            <Label htmlFor="account-new-email">{m.settings_email_new()}</Label>
            <Input
              id="account-new-email"
              type="email"
              autoComplete="email"
              autoFocus
              value={draft}
              onChange={(event) => setDraft(event.target.value)}
              className="bg-background/50 h-10"
            />
          </div>
          {confirmed && (
            <p className="text-muted-foreground text-xs">{m.settings_email_two_steps()}</p>
          )}
          {!missing && (
            <p className="text-muted-foreground text-xs">{m.settings_email_linked_hint()}</p>
          )}
          {failure}
          <div className="flex flex-wrap gap-2">
            <Button
              type="submit"
              size="sm"
              className="gap-2 rounded-full"
              disabled={request.isPending || draft.trim() === ""}
            >
              {spinner}
              {m.settings_email_submit()}
            </Button>
            <Button
              variant="outline"
              size="sm"
              className="rounded-full"
              disabled={request.isPending}
              onClick={cancel}
            >
              {m.common_cancel()}
            </Button>
          </div>
        </form>
      ) : (
        <div className="space-y-3">
          {failure}
          <div className="flex flex-wrap gap-2">
            {!missing && !confirmed && (
              <Button
                size="sm"
                className="gap-2 rounded-full"
                disabled={request.isPending}
                onClick={() => {
                  if (needsFreshLogin) setEditing(true);
                  else request.mutate(viewer.email);
                }}
              >
                {spinner}
                {m.settings_email_confirm_current()}
              </Button>
            )}
            <Button
              ref={takeFocusOnCancel}
              variant={missing ? "default" : "outline"}
              size="sm"
              className="rounded-full"
              disabled={request.isPending}
              onClick={() => restart(true)}
            >
              {missing ? m.settings_email_add() : m.settings_email_change()}
            </Button>
          </div>
        </div>
      )}
    </Section>
  );
}
