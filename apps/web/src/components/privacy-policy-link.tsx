import { Link } from "@tanstack/react-router";
import { m } from "@/paraglide/messages.js";

/** Beside a consent text. A new tab, so that the choice being made is not lost. */
export function PrivacyPolicyLink() {
  return (
    <Link
      to="/privacy"
      target="_blank"
      rel="noopener noreferrer"
      className="text-link font-medium hover:underline"
    >
      {m.legal_privacy_policy()}
    </Link>
  );
}
