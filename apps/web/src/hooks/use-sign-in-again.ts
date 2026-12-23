import { useLocation, useNavigate } from "@tanstack/react-router";
import { useSetAtom } from "jotai";
import { signOutAtom } from "@/atoms/auth";
import { reportClientError } from "@/lib/monitoring";

/**
 * Sends the viewer back through the normal login (every method) and returns
 * them to the page they are on with a brand-new session. For a step the server
 * refuses on an old login: the native consent page and the Logins card.
 */
export function useSignInAgain(): () => Promise<void> {
  const signOut = useSetAtom(signOutAtom);
  const navigate = useNavigate();
  const here = useLocation({ select: (location) => location.href });

  return async () => {
    try {
      await signOut();
      void navigate({ to: "/login", search: { redirect: here } });
    } catch (error) {
      reportClientError({ area: "auth", action: "sign_out_failed", error });
    }
  };
}
