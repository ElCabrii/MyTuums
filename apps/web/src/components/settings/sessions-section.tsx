import { useSetAtom, useAtomValue } from "jotai";
import { AlertCircle, MonitorSmartphone, X } from "lucide-react";
import { authPendingAtom } from "@/atoms/auth";
import {
  revokeSessionAtom,
  NEEDS_FRESH_LOGIN,
  sessionsAtom,
  type LoginSession,
} from "@/atoms/sessions";
import { nativePlatformLabel } from "@/components/native-authorize-page";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/settings/section";
import { useSignInAgain } from "@/hooks/use-sign-in-again";
import { formatDateTime } from "@/lib/format";
import { describeUserAgent } from "@/lib/user-agent";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

function loginName(login: LoginSession): string {
  if (login.clientPlatform !== null) {
    return login.deviceName ?? nativePlatformLabel(login.clientPlatform);
  }
  const { browser, system } = describeUserAgent(login.userAgent);
  if (browser === null) return m.sessions_browser();
  return system === null ? browser : m.sessions_browser_on({ browser, system });
}

/**
 * The settings card listing every login on the account, browsers and native
 * apps alike, with the one control that matters: end it. Ending a login
 * deletes its session row, which is what stops an app at its next request.
 */
export function SessionsSection() {
  const sessions = useAtomValue(sessionsAtom);
  const revoke = useSetAtom(revokeSessionAtom);
  const isBusy = useAtomValue(authPendingAtom);
  const signInAgain = useSignInAgain();

  return (
    <Section
      title={m.sessions_section_title()}
      description={m.sessions_section_description()}
      icon={<MonitorSmartphone className="h-5 w-5" />}
    >
      {sessions.isPending ? (
        <p className="text-muted-foreground text-xs">{m.sessions_loading()}</p>
      ) : sessions.isError ? (
        <div
          role="alert"
          className="border-destructive/20 bg-destructive/10 text-destructive flex items-start gap-3 rounded-xl border p-3 text-sm"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-2">
            <p className="text-xs">{m.sessions_error()}</p>
            <Button variant="outline" size="sm" onClick={() => void sessions.refetch()}>
              {m.common_try_again()}
            </Button>
          </div>
        </div>
      ) : sessions.data === NEEDS_FRESH_LOGIN ? (
        <div className="border-border/50 bg-background/40 flex flex-col gap-3 rounded-2xl border p-4 sm:flex-row sm:items-center sm:justify-between">
          <p className="text-sm" role="status">
            {m.sessions_reauth_description()}
          </p>
          <Button className="shrink-0 rounded-full" onClick={() => void signInAgain()}>
            {m.sessions_reauth()}
          </Button>
        </div>
      ) : (
        <ul className="space-y-2">
          {sessions.data.map((login) => {
            const name = loginName(login);
            return (
              <li
                key={login.id}
                className="border-border/50 bg-background/40 flex items-center gap-2 rounded-2xl border px-4 py-2.5"
              >
                <div className="min-w-0 flex-1">
                  <p className="truncate text-sm font-medium">
                    {name}
                    {login.current && (
                      <span className="bg-primary/10 text-primary ml-2 rounded-full px-2 py-0.5 text-xs">
                        {m.sessions_this_device()}
                      </span>
                    )}
                  </p>
                  <p className="text-muted-foreground truncate text-xs">
                    {login.clientPlatform !== null &&
                      `${nativePlatformLabel(login.clientPlatform)} · `}
                    {m.sessions_started({ date: formatDateTime(login.createdAt, getLocale()) })}
                  </p>
                </div>
                {!login.current && (
                  <Button
                    variant="ghost"
                    size="sm"
                    className="shrink-0 gap-1 rounded-full"
                    aria-label={m.sessions_end_label({ name })}
                    disabled={isBusy}
                    onClick={() => void revoke(login.token)}
                  >
                    <X className="h-4 w-4" />
                    {m.sessions_end()}
                  </Button>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </Section>
  );
}
