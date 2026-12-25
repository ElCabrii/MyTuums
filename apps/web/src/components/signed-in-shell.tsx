import { useAtomValue } from "jotai";
import { deletionCancelledNoticeEffect } from "@/atoms/account-deletion";
import { resolvedThemeAtom } from "@/atoms/theme";
import { Header } from "@/components/header";
import { MobileNavigation } from "@/components/mobile-navigation";
import { Toaster } from "@/components/ui/sonner";
import { useMessageEvents } from "@/hooks/use-message-events";

/** Above the route: the header and the signed-in session's app-wide subscriptions. */
export function SignedInHeader() {
  useMessageEvents();
  useAtomValue(deletionCancelledNoticeEffect);
  return <Header />;
}

/** Below the route: the phone navigation and the toast surface. */
export function SignedInFooter() {
  const theme = useAtomValue(resolvedThemeAtom);
  return (
    <>
      <MobileNavigation />
      <Toaster
        theme={theme}
        // The generated classes, plus the app's font over the one sonner sets.
        className="toaster group font-sans!"
        position="bottom-center"
        mobileOffset={{ bottom: "calc(var(--mobile-nav-height, 0px) + 1rem)" }}
      />
    </>
  );
}
