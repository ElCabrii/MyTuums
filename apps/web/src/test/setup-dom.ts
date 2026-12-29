import { createElement } from "react";
import { afterEach } from "vitest";
import { createInMemoryStorage } from "./memory-storage";
import { resetBetweenFiles } from "./reset-between-files";

const isFirstFileInWorker = !globalThis.__pristine;

/**
 * Setup for the `dom` Vitest project ("*.test.tsx" plus the "*.dom.test.ts"
 * `*.dom.test.ts` exceptions): everything that renders React or asserts on
 * the real document. Each shim below names the tests that fail without it —
 * when the tests it serves go away, so does the shim.
 */
resetBetweenFiles([
  globalThis,
  document,
  navigator,
  URL,
  Element.prototype,
  HTMLElement.prototype,
  HTMLMediaElement.prototype,
  HTMLCanvasElement.prototype,
]);

// The jsdom window outlives the file too: empty what a previous one left in it.
document.head.replaceChildren();
document.body.replaceChildren();
for (const element of [document.documentElement, document.body]) {
  for (const name of element.getAttributeNames()) element.removeAttribute(name);
}
for (const cookie of document.cookie.split("; ").filter(Boolean)) {
  document.cookie = `${cookie.split("=")[0]}=; Max-Age=0; path=/`;
}
window.sessionStorage.clear();
window.history.replaceState(null, "", "/");

/**
 * jsdom drives its frames with one long-lived timer. A test's fake timers can
 * swallow it, and then no later file in the worker gets a frame: menus, selects
 * and focus moves fail. One timer per frame has nothing to lose.
 */
globalThis.requestAnimationFrame = (callback) =>
  Number(setTimeout(() => callback(performance.now()), 16));
globalThis.cancelAnimationFrame = (id) => clearTimeout(id);

// Imported after the reset, so each file gets its own copy.
const { installTestAuthFixture } = await import("./auth-fixture");
installTestAuthFixture();

/**
 * Node >= 22 ships its own `localStorage` global, which is `undefined` unless
 * the process was started with `--localstorage-file`. Under jsdom `window`
 * *is* `globalThis`, so that undefined global shadows the working
 * implementation jsdom provides, and anything reading `localStorage` —
 * `feedScopeAtom`, `composerDraftAtom`, `themeAtom` — silently gets nothing.
 *
 * Jotai swallows it (its storage getter is null-safe), so the failure mode is
 * not a crash but a preference that never persists: exactly the behaviour
 * several tests here exist to assert on. An in-memory implementation from
 * `./memory-storage` restores it.
 */
if (!globalThis.localStorage) {
  globalThis.localStorage = createInMemoryStorage();
}
globalThis.localStorage.clear();

/**
 * jsdom does not implement `matchMedia` at all — reading it throws
 * "matchMedia is not a function", and `atoms/theme.ts` subscribes to OS theme
 * changes through it in `onMount`.
 *
 * The stub implements BOTH the modern `addEventListener`/`removeEventListener`
 * pair and the legacy `addListener`/`removeListener` pair, because those are
 * the two a theme atom has to handle across browsers — a double that supported
 * only one would let "subscribed with the wrong method" pass silently.
 *
 * `matches: false` means "prefers light": arbitrary, but deterministic.
 * Individual tests override `globalThis.matchMedia` when they need dark.
 */
if (!globalThis.matchMedia) {
  globalThis.matchMedia = (query: string): MediaQueryList => {
    const listeners = new Set<(event: MediaQueryListEvent) => void>();

    return {
      matches: false,
      media: query,
      onchange: null,
      addEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (listener instanceof Function) listeners.add(listener);
      },
      removeEventListener: (_type: string, listener: EventListenerOrEventListenerObject) => {
        if (listener instanceof Function) listeners.delete(listener);
      },
      addListener: (listener: ((event: MediaQueryListEvent) => void) | null) => {
        if (listener) listeners.add(listener);
      },
      removeListener: (listener: ((event: MediaQueryListEvent) => void) | null) => {
        if (listener) listeners.delete(listener);
      },
      dispatchEvent: (event: Event) => {
        // SAFETY: every listener was added through the addEventListener above,
        // so each accepts the MediaQueryListEvent shape dispatched here.
        listeners.forEach((listener) => listener(event as MediaQueryListEvent));
        return true;
      },
    };
  };
}

/**
 * Rendered components need jest-dom's matchers and RTL's `cleanup` between
 * tests; nothing in this project runs without them.
 */
await import("@testing-library/jest-dom/vitest");
const { cleanup, render, screen } = await import("@testing-library/react");
afterEach(() => cleanup());

/**
 * A worker's first render, role query and click load and compile React, jsdom's
 * stylesheet and user-event: up to ten times the cost of the next ones. Paid
 * here, it does not count against the 5 s limit of whichever test comes first.
 */
if (isFirstFileInWorker) {
  const { default: userEvent } = await import("@testing-library/user-event");
  render(createElement("button", { type: "button" }, "warm-up"));
  await userEvent.setup().click(screen.getByRole("button", { name: "warm-up" }));
  cleanup();
}

/**
 * The `localStorage` shim above has no per-test lifetime of its own, so a
 * value written by one test is still there for the next one that reads the
 * same key. Persisted atoms (`feedScopeAtom`, `composerDraftAtom`, the theme)
 * are the ones this bites.
 */
afterEach(() => {
  globalThis.localStorage?.clear();
});
