const DIVISIONS: { amount: number; unit: Intl.RelativeTimeFormatUnit }[] = [
  { amount: 60, unit: "second" },
  { amount: 60, unit: "minute" },
  { amount: 24, unit: "hour" },
  { amount: 7, unit: "day" },
  { amount: 4.34524, unit: "week" },
  { amount: 12, unit: "month" },
  { amount: Number.POSITIVE_INFINITY, unit: "year" },
];

// One formatter per locale, created once and shared: a feed of 50 posts
// would otherwise build 50 `Intl.RelativeTimeFormat` instances per render,
// and every re-render starts over. Formatters are stateless and reusable.
const relativeFormatters = new Map<string, Intl.RelativeTimeFormat>();

function relativeFormatterFor(locale?: string): Intl.RelativeTimeFormat {
  const key = locale ?? "";
  let formatter = relativeFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.RelativeTimeFormat(locale, { numeric: "auto" });
    relativeFormatters.set(key, formatter);
  }
  return formatter;
}

/** "just now", "3 minutes ago", "2 days ago" — for post timestamps. */
export function formatRelativeTime(date: Date, locale?: string, justNow = "just now"): string {
  const relativeFormatter = relativeFormatterFor(locale);
  let duration = (date.getTime() - Date.now()) / 1000;

  if (Math.abs(duration) < 30) return justNow;

  for (const { amount, unit } of DIVISIONS) {
    if (Math.abs(duration) < amount) {
      return relativeFormatter.format(Math.round(duration), unit);
    }
    duration /= amount;
  }

  return date.toLocaleDateString(locale);
}

/** "Joined August 2026" — month precision is all a profile needs. */
export function formatJoinDate(date: Date, locale?: string): string {
  return new Intl.DateTimeFormat(locale, {
    month: "long",
    year: "numeric",
  }).format(date);
}

/**
 * "42", "1.2K", "3.4M" — for follower counts, which are read at a glance
 * rather than audited. Compact notation already leaves 0-999 alone, so there
 * is no threshold to special-case.
 */
export function formatCount(value: number, locale?: string): string {
  return new Intl.NumberFormat(locale, {
    notation: "compact",
    maximumFractionDigits: 1,
  }).format(value);
}

/**
 * "6 Aug 2026, 14:30" — for moderation deadlines, where relative time ("in 3
 * days") is too vague for a suspension the user needs to plan around.
 */
export function formatDateTime(date: Date, locale?: string): string {
  return new Intl.DateTimeFormat(locale, {
    dateStyle: "medium",
    timeStyle: "short",
  }).format(date);
}

/** "6 Aug 2026" */
export function formatDate(date: Date, locale?: string): string {
  return new Intl.DateTimeFormat(locale, { dateStyle: "medium" }).format(date);
}

/** "32 min": how long a match lasted, in minutes even past an hour. */
export function formatMinutes(seconds: number, locale?: string): string {
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: "minute",
    maximumFractionDigits: 0,
  }).format(seconds / 60);
}

/** "42 min", "1,204.5 hr" — play time, which Steam counts in minutes. */
export function formatPlaytime(minutes: number, locale?: string): string {
  const inHours = minutes >= 60;
  return new Intl.NumberFormat(locale, {
    style: "unit",
    unit: inHours ? "hour" : "minute",
    maximumFractionDigits: 1,
  }).format(inHours ? minutes / 60 : minutes);
}
