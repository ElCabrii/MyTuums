import { useAtomValue } from "jotai";
import { minuteAtom } from "@/atoms/clock";
import { formatRelativeTime } from "@/lib/format";
import { m } from "@/paraglide/messages.js";
import { getLocale } from "@/paraglide/runtime.js";

/** "3 minutes ago", kept current by the clock rather than by its parent. */
export function RelativeTime({
  date,
  sentence = (time) => time,
}: {
  date: Date;
  /** The words around the time: a translated message cannot hold a component. */
  sentence?: (time: string) => string;
}) {
  useAtomValue(minuteAtom);
  return sentence(formatRelativeTime(date, getLocale(), m.post_just_now()));
}
