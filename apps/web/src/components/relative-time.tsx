import { useAtomValue } from "jotai";
import { minuteAtom } from "@/atoms/clock";
import { formatRelativeTime } from "@/lib/format";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/** "3 minutes ago", kept current by the clock rather than by its parent. */
export function RelativeTime({ date }: { date: Date }) {
  useAtomValue(minuteAtom);
  return formatRelativeTime(date, getLocale(), m.post_just_now());
}
