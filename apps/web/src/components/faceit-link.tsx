import { ExternalLink } from "lucide-react";

/** A link to FACEIT's own site. Text only: its logo and level icons are not ours to use. */
export function FaceitLink({
  href,
  label,
  children,
}: {
  href: string;
  /** What a screen reader says, when the text alone does not tell two links apart. It starts with the text. */
  label?: string;
  children: string;
}) {
  return (
    <a
      href={href}
      aria-label={label}
      target="_blank"
      rel="noopener noreferrer nofollow"
      // A post opens its own page when it is pressed.
      onClick={(event) => event.stopPropagation()}
      className="text-link focus-visible:ring-ring inline-flex items-center gap-1 rounded-sm outline-none hover:underline focus-visible:ring-2"
    >
      {children}
      <ExternalLink className="size-3 shrink-0" aria-hidden="true" />
    </a>
  );
}
