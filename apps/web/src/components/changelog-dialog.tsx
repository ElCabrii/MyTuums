import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { useEffect } from "react";
import { useLocation } from "@tanstack/react-router";
import { useAtom, useAtomValue } from "jotai";
import { changelogOpenAtom, seenChangelogVersionAtom } from "@/atoms/changelog";
import { legalConsentRequiredAtom } from "@/atoms/legal-consent";
import { isSignedInAtom } from "@/atoms/session";
import type { BuiltChangelog } from "@/build/changelog";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogClose,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { APP_CHANGELOG } from "@/lib/app-version";
import { shouldShowChangelog } from "@/lib/changelog";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/**
 * The release notes bundled with this app version: the latest announced release
 * pops up once for a signed-in device that is behind it, and the footer's
 * version opens the running release's notes on demand.
 */
export function ChangelogDialog({
  changelog: { current, latestAnnounced } = APP_CHANGELOG,
}: {
  changelog?: BuiltChangelog;
}) {
  const [requested, setRequested] = useAtom(changelogOpenAtom);
  const [seenVersion, markSeen] = useAtom(seenChangelogVersionAtom);
  const signedIn = useAtomValue(isSignedInAtom);
  const legalConsentRequired = useAtomValue(legalConsentRequiredAtom);
  const { pathname } = useLocation();

  useEffect(() => {
    if (signedIn && seenVersion === null) markSeen(current.version);
  }, [current.version, markSeen, seenVersion, signedIn]);

  // Leaving the page closes the requested notes, so they never cover the next
  // one or the legal gate.
  useEffect(() => () => setRequested(false), [pathname, setRequested]);

  // Two dialogs, so neither changes its text while it fades out.
  return (
    <>
      {latestAnnounced && (
        <ReleaseNotesDialog
          {...latestAnnounced}
          open={
            signedIn &&
            !legalConsentRequired &&
            !requested &&
            shouldShowChangelog({ announcedVersion: latestAnnounced.version, seenVersion })
          }
          onClose={() => markSeen(latestAnnounced.version)}
        />
      )}
      {current.notes && (
        <ReleaseNotesDialog
          version={current.version}
          notes={current.notes}
          open={requested}
          onClose={() => {
            setRequested(false);
            // Read here, they need no popup later. Signed-out visits store nothing.
            if (signedIn) markSeen(current.version);
          }}
        />
      )}
    </>
  );
}

function ReleaseNotesDialog({
  version,
  notes,
  open,
  onClose,
}: NonNullable<BuiltChangelog["latestAnnounced"]> & { open: boolean; onClose: () => void }) {
  return (
    <Dialog
      open={open}
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <ResponsiveDialogContent showCloseButton={false} className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>{m.changelog_dialog_title({ version })}</DialogTitle>
          <DialogDescription>{m.changelog_dialog_description()}</DialogDescription>
        </DialogHeader>
        {/* The HTML is generated at build time from repository-owned Markdown;
            raw HTML in those files makes the build fail. It is never user or
            server input, and no Markdown parser ships to the browser. */}
        <div
          className="[&_p]:text-muted-foreground [&_a]:text-link [&_strong]:text-foreground -mx-6 max-h-[55dvh] overflow-y-auto px-6 [&_a]:underline [&_a]:underline-offset-2 [&_h1]:mb-3 [&_h1]:text-xl [&_h1]:font-semibold [&_h2]:mt-5 [&_h2]:mb-2 [&_h2]:text-base [&_h2]:font-semibold [&_h2:first-child]:mt-0 [&_h3]:mt-4 [&_h3]:mb-2 [&_h3]:font-semibold [&_li]:leading-relaxed [&_p]:mb-3 [&_p]:leading-relaxed [&_ul]:mb-3 [&_ul]:list-disc [&_ul]:space-y-1.5 [&_ul]:pl-5"
          role="region"
          aria-label={m.changelog_dialog_content_label()}
          tabIndex={0}
          dangerouslySetInnerHTML={{ __html: notes[getLocale()] }}
        />
        <DialogFooter>
          <DialogClose render={<Button type="button" className="w-full sm:w-auto" />}>
            {m.changelog_dialog_dismiss()}
          </DialogClose>
        </DialogFooter>
      </ResponsiveDialogContent>
    </Dialog>
  );
}
