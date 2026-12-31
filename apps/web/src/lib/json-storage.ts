import { createJSONStorage } from "jotai/utils";

/**
 * The storage boundary for the app's persisted atoms (`atomWithStorage`).
 *
 * Reads the platform `localStorage` global directly — a real Storage in every
 * browser, and in Node 22+ when the process was started with
 * `--localstorage-file` — instead of going through jotai's default, whose
 * getter reaches for `window.localStorage`. Importing a persisted atom under
 * plain Node (tooling, unit tests) therefore needs no `window`: when the
 * global is absent, `createJSONStorage` null-safes every operation into
 * in-memory behaviour and the atom simply doesn't persist.
 *
 * A browser that blocks storage throws on access instead, and `getOnInit` reads
 * while the module loads: the probe turns that into in-memory behaviour, until the atom remounts.
 */
export function jsonStorage() {
  return createJSONStorage(() => {
    try {
      globalThis.localStorage?.getItem("");
      return globalThis.localStorage ?? undefined;
    } catch {
      return { getItem: () => null, setItem: () => {}, removeItem: () => {} };
    }
  });
}
