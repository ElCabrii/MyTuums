import { useLayoutEffect, useState, type ReactNode } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useAtomValue, useSetAtom } from "jotai";
import { CheckCircle2, Loader2, Mail, TriangleAlert } from "lucide-react";
import { RestApiError } from "@/api/rest-client";
import {
  approvalLinkCheckAtom,
  approvalLinkTokenAtom,
  approveEmailChangeAtom,
  confirmEmailChangeAtom,
} from "@/atoms/email-change";
import { viewerHandleAtom } from "@/atoms/session";
import { LoadErrorAlert } from "@/components/load-error-alert";
import { LoadingStatus } from "@/components/loading-status";
import { PageCard } from "@/components/page-card";
import { Button, buttonVariants } from "@/components/ui/button";
import { localizeApiError } from "@/lib/api-error-message";
import { m } from "@/paraglide/messages.js";
import { cn } from "cn";

function readLink() {
  const params = new URLSearchParams(window.location.search);
  return { token: params.get("token"), approving: params.get("step") === "approve" };
}

/**
 * Where both links of an email address change land. Opening one changes
 * nothing: a mail scanner opens links too, and the person first has to see
 * which account they are about to change, and to which address.
 */
export function EmailConfirmPage() {
  const [{ token, approving }] = useState(readLink);
  const handle = useAtomValue(viewerHandleAtom);
  const openApprovalLink = useSetAtom(approvalLinkTokenAtom);
  const check = useAtomValue(approvalLinkCheckAtom);
  const approval = useAtomValue(approveEmailChangeAtom);
  const confirmation = useAtomValue(confirmEmailChangeAtom);
  const navigate = useNavigate();

  // The token is now in memory only: out of the address bar, history and any later `Referer`.
  // Not before someone is signed in: the sign-in gate still has to read the whole address.
  const signedIn = Boolean(handle);
  useLayoutEffect(() => {
    if (!signedIn) return;
    window.history.replaceState(null, "", window.location.pathname);
    if (approving) openApprovalLink(token);
  }, [signedIn, approving, token, openApprovalLink]);

  // No handle yet: the session is still loading, and nobody can be named.
  if (!handle) return <LoadingStatus className="my-16" />;

  const { error, isPending, isSuccess } = approving ? approval : confirmation;
  // A spent link fails its check too, so the outcome of approving comes first.
  const refusal = error ?? (approving && !approval.isSuccess ? check.error : null);
  const status = refusal instanceof RestApiError ? refusal.status : null;

  // Only these two answers are about the link itself; any other failure can be tried again.
  if (!token || status === 400 || status === 409) {
    return (
      <Outcome
        icon={<TriangleAlert className="text-destructive mx-auto h-10 w-10" aria-hidden="true" />}
        title={status === 409 ? m.email_confirm_taken_title() : m.auth_verify_invalid_title()}
        text={status === 409 ? m.email_confirm_taken() : m.email_confirm_failed({ handle })}
      />
    );
  }

  if (approval.isSuccess) {
    return (
      <Outcome
        icon={<CheckCircle2 className="text-primary mx-auto h-10 w-10" aria-hidden="true" />}
        title={m.email_approve_done_title()}
        text={m.email_approve_done()}
      />
    );
  }

  if (approving && !check.data) {
    if (!check.isError) return <LoadingStatus className="my-16" />;
    return (
      <div className="mx-auto w-full max-w-md px-4 py-10">
        <LoadErrorAlert
          message={localizeApiError(check.error, m.common_something_went_wrong())}
          query={check}
        />
      </div>
    );
  }

  const leave = () => void navigate({ to: "/settings/account", replace: true });

  const submit = () => {
    if (approving) approval.mutate(token);
    else confirmation.mutate(token, { onSuccess: leave });
  };

  return (
    <div className="mx-auto w-full max-w-md px-4 py-10">
      <PageCard className="space-y-6">
        <div className="space-y-3 text-center">
          <Mail className="text-primary mx-auto h-10 w-10" aria-hidden="true" />
          <h1 className="text-xl font-bold tracking-tight [overflow-wrap:anywhere]">
            {approving
              ? m.email_approve_title({ handle, email: check.data?.email ?? "" })
              : m.email_confirm_title({ handle })}
          </h1>
          <p className="text-muted-foreground text-sm">
            {approving ? m.email_approve_body() : m.email_confirm_body()}
          </p>
        </div>
        {error && (
          <p role="alert" className="text-destructive text-center text-sm">
            {localizeApiError(error, m.common_something_went_wrong())}
          </p>
        )}
        <div className="flex gap-3">
          <Button
            variant="outline"
            className="flex-1 rounded-full"
            disabled={isPending || isSuccess}
            onClick={leave}
          >
            {m.common_cancel()}
          </Button>
          <Button
            className="flex-1 gap-2 rounded-full"
            disabled={isPending || isSuccess}
            onClick={submit}
          >
            {isPending && <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />}
            {approving ? m.email_approve_submit() : m.email_confirm_submit()}
          </Button>
        </div>
      </PageCard>
    </div>
  );
}

/** The outcome replaces the button that had the focus, so its heading takes it. */
const takeFocus = (element: HTMLElement | null) => element?.focus();

function Outcome({ icon, title, text }: { icon: ReactNode; title: string; text: string }) {
  return (
    <div className="mx-auto w-full max-w-md px-4 py-10">
      <PageCard className="space-y-4 text-center">
        {icon}
        <h1
          ref={takeFocus}
          tabIndex={-1}
          className="focus-visible:ring-ring rounded-md text-xl font-bold tracking-tight outline-none focus-visible:ring-2"
        >
          {title}
        </h1>
        <p role="alert" className="text-muted-foreground text-sm [overflow-wrap:anywhere]">
          {text}
        </p>
        <Link
          to="/settings/account"
          replace
          className={cn(buttonVariants(), "w-full justify-center rounded-full")}
        >
          {m.gaming_callback_back()}
        </Link>
      </PageCard>
    </div>
  );
}
