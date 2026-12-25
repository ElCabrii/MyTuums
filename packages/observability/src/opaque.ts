const UUID = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/i;
const MEDIA_FILE =
  /\.(?:avif|gif|heic|jpe?g|m3u8|m4a|m4v|mov|mp3|mp4|mpd|ogg|png|svg|ts|webm|webp)$/i;
/** A 2FA backup code. Two lowercase words, such as "clean-media", have the same shape and pass. */
const BACKUP_CODE =
  /(?:^|[^A-Za-z0-9])(?=[a-z-]{0,10}[A-Z0-9])[A-Za-z0-9]{5}-[A-Za-z0-9]{5}(?![A-Za-z0-9])/;
/** A 2FA setup secret: base32 has a single case, so it changes too rarely for `isRandomRun`. */
const BASE32_SECRET = /(?=[A-Z]*[0-9])[A-Z0-9]{16,}|[A-Z]{24,}/;

/** Random text switches between letters and digits every few characters; a name is made of words. */
function isRandomRun(run: string): boolean {
  const words = run.match(/[A-Z]?[a-z]+|[A-Z]+|[0-9]+/g) ?? [];
  return run.length / words.length < 4;
}

/**
 * True for an ID, a token or a media file name that still fits an identifier
 * pattern. shortcut: a judgment on the text alone, so a short handle such as
 * "bob" passes; close the field to a fixed list if one ever carries user text.
 */
export function looksOpaque(text: string): boolean {
  return (
    UUID.test(text) ||
    MEDIA_FILE.test(text) ||
    BACKUP_CODE.test(text) ||
    BASE32_SECRET.test(text) ||
    /\d{6,}/.test(text) ||
    (text.match(/[A-Za-z0-9]{16,}/g) ?? []).some(isRandomRun)
  );
}

/** Request IDs are UUIDs this app mints; anything else must read as a plain name. */
export function isSafeRequestId(text: string): boolean {
  return (
    /^[A-Za-z0-9_.-]{1,64}$/.test(text) && (!looksOpaque(text) || text.replace(UUID, "") === "")
  );
}

/**
 * A version, a Git commit, or a version carrying one ("0.10.7+f273c208"). A
 * commit is short or whole: the 17 digits of a Steam ID are neither.
 */
export function isSafeRelease(text: string): boolean {
  return (
    /^[A-Za-z0-9_.+-]{1,64}$/.test(text) &&
    !UUID.test(text) &&
    !MEDIA_FILE.test(text) &&
    !BACKUP_CODE.test(text) &&
    text
      .split(/[+.-]/)
      .every((part) => /^(?:[0-9a-f]{7,12}|[0-9a-f]{40})$/.test(part) || !looksOpaque(part))
  );
}
