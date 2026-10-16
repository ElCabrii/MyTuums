import { useAtomValue } from "jotai";
import { AlertCircle, Laptop, Loader2, MonitorSmartphone, Smartphone } from "lucide-react";
import { deviceSessionsAtom, revokeDeviceSessionAtom } from "@/atoms/device-sessions";
import { Button } from "@/components/ui/button";
import { Section } from "@/components/settings/section";
import { formatDateTime } from "@/lib/format";
import { getLocale } from "@/paraglide/runtime.js";
import { m } from "@/paraglide/messages.js";

function platformLabel(platform: "web" | "android" | "ios" | "desktop"): string {
  if (platform === "android") return m.settings_devices_platform_android();
  if (platform === "ios") return m.settings_devices_platform_ios();
  if (platform === "desktop") return m.settings_devices_platform_desktop();
  return m.settings_devices_platform_web();
}

/**
 * Every place the account is signed in — browsers and the Android, iOS and
 * desktop apps alike, each its own session — with Sign out on the others.
 * Signing a device out is immediate: there is no session cache, the device's
 * push registration goes with it and its live message stream is closed. This
 * device signs out through the Account tab's Sign out instead.
 */
export function DevicesSection() {
  const sessions = useAtomValue(deviceSessionsAtom);
  const revoke = useAtomValue(revokeDeviceSessionAtom);

  return (
    <Section
      title={m.settings_devices_title()}
      description={m.settings_devices_description()}
      icon={<MonitorSmartphone className="h-5 w-5" />}
    >
      {sessions.isPending ? (
        <p className="text-muted-foreground flex items-center gap-2 text-xs">
          <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
          {m.settings_devices_loading()}
        </p>
      ) : sessions.isError ? (
        <div
          role="alert"
          className="border-destructive/20 bg-destructive/10 text-destructive flex items-start gap-3 rounded-xl border p-3 text-sm"
        >
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <div className="space-y-2">
            <p className="text-xs">{m.settings_devices_error()}</p>
            <Button variant="outline" size="sm" onClick={() => void sessions.refetch()}>
              {m.common_try_again()}
            </Button>
          </div>
        </div>
      ) : (
        <ul className="space-y-2">
          {sessions.data.items.map((device) => {
            const Icon = device.platform === "web" ? Laptop : Smartphone;
            const pending = revoke.isPending && revoke.variables.sessionId === device.id;
            return (
              <li
                key={device.id}
                className="border-border/50 bg-background/40 flex items-center gap-3 rounded-2xl border px-4 py-2.5"
              >
                <Icon className="text-muted-foreground h-5 w-5 shrink-0" aria-hidden="true" />
                <div className="min-w-0 flex-1">
                  <span className="text-foreground block truncate text-sm font-medium">
                    {platformLabel(device.platform)}
                    {device.current && (
                      <span className="text-primary ml-2 text-xs font-normal">
                        {m.settings_devices_current()}
                      </span>
                    )}
                  </span>
                  {device.label && (
                    <span className="text-muted-foreground block truncate text-xs">
                      {device.label}
                    </span>
                  )}
                  <span className="text-muted-foreground block text-xs">
                    {m.settings_devices_last_active({
                      date: formatDateTime(device.lastActiveAt, getLocale()),
                    })}
                  </span>
                </div>
                {!device.current && (
                  <Button
                    variant="outline"
                    size="sm"
                    className="shrink-0 rounded-full"
                    disabled={pending}
                    onClick={() => revoke.mutate({ sessionId: device.id })}
                  >
                    {pending && (
                      <Loader2 className="h-3.5 w-3.5 animate-spin motion-reduce:animate-none" />
                    )}
                    {m.settings_devices_sign_out()}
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
