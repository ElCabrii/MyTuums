import { atom } from "jotai";
import { atomWithStorage } from "jotai/utils";
import * as z from "zod/mini";
import { appVersionSchema, isNewerAppVersion } from "@/lib/changelog";
import { jsonStorage } from "@/lib/json-storage";

const STORAGE_KEY = "my-tuums.seen-changelog-version";
const storage = jsonStorage();

/** User-editable per-device state; the public atom below is the sanitised seam. */
const storedSeenChangelogVersionAtom = atomWithStorage<unknown>(STORAGE_KEY, null, storage, {
  getOnInit: true,
});

const seenVersionSchema = z.catch(z.nullable(appVersionSchema), null);

/** The newest release this device has seen. Writing an older one keeps the newer. */
export const seenChangelogVersionAtom = atom(
  (get) => seenVersionSchema.parse(get(storedSeenChangelogVersionAtom)),
  (_get, set, version: string) => {
    // Read again: a tab on a newer release may have written since this one loaded.
    const live = seenVersionSchema.parse(storage.getItem(STORAGE_KEY, null));
    const newest = isNewerAppVersion(version, live) ? version : live;
    if (newest === null) return;
    try {
      set(storedSeenChangelogVersionAtom, newest);
    } catch {
      // Full or blocked storage: the atom already holds the value for this page.
    }
  },
);

/** Whether the footer's version was clicked: the running release's notes are open. */
export const changelogOpenAtom = atom(false);
