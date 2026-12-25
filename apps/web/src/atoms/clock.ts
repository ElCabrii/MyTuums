import { atom } from "jotai";

const MINUTE_MS = 60_000;
const currentMinute = () => Math.floor(Date.now() / MINUTE_MS);

/**
 * The current minute. Relative times read it, so "2 minutes ago" moves on by
 * itself instead of waiting for a refetch to re-render its row.
 */
export const minuteAtom = atom(currentMinute());
minuteAtom.onMount = (set) => {
  const tick = () => {
    if (document.visibilityState === "visible") set(currentMinute());
  };
  tick();
  const timer = setInterval(tick, MINUTE_MS);
  document.addEventListener("visibilitychange", tick);
  return () => {
    clearInterval(timer);
    document.removeEventListener("visibilitychange", tick);
  };
};
