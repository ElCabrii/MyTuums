import { useSetAtom, useAtomValue } from "jotai";
import { MonitorSmartphone, X } from "lucide-react";
import { authPendingAtom } from "@/atoms/auth";
import { revokeSessionAtom, sessionsAtom, type LoginSession } from "@/atoms/sessions";
import { nativePlatformLabel } from "@/components/native-authorize-page";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/settings/section";
import { formatDateTime } from "@/lib/format";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

function loginName(login: LoginSession): string {
  if (login.clientPlatform === null) return m.sessions_browser();
  return login.deviceName ?? nativePlatformLabel(login.clientPlatform);
}

/**
 * The settings card listing every login on the account, browsers and native
 * apps alike, with the one control that matters: end it. Ending a login
 * deletes its session row, which is what stops an app at its next request.
 */
export function SessionsSection() {
  const { data: logins, isPending } = useAtomValue(sessionsAtom);
  const revoke = useSetAtom(revokeSessionAtom);
  const isBusy = useAtomValue(authPendingAtom);

  return (
    <Section
      title={m.sessions_section_title()}
      description={m.sessions_section_description()}
      icon={<MonitorSmartphone className="h-5 w-5" />}
    >
      {isPending ? (
        <p className="text-muted-foreground text-xs">{m.sessions_loading()}</p>
      ) : (
        <ul className="space-y-2">
          {logins?.map((login) => {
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
