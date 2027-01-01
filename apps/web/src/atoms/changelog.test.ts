import { afterEach, describe, expect, it, vi } from "vitest";
import { createStore } from "jotai";
import { installInMemoryStorage } from "@/test/memory-storage";

const STORAGE_KEY = "my-tuums.seen-changelog-version";

installInMemoryStorage();

async function freshSeenVersionAtom() {
  vi.resetModules();
  return (await import("@/atoms/changelog")).seenChangelogVersionAtom;
}

describe("seenChangelogVersionAtom", () => {
  afterEach(() => {
    vi.restoreAllMocks();
    vi.resetModules();
  });

  it("persists a valid release version and restores it after reload", async () => {
    const seenVersionAtom = await freshSeenVersionAtom();
    const store = createStore();

    store.set(seenVersionAtom, "0.5.0");

    expect(localStorage.getItem(STORAGE_KEY)).toBe('"0.5.0"');
    const reloadedAtom = await freshSeenVersionAtom();
    expect(createStore().get(reloadedAtom)).toBe("0.5.0");
  });

  it.each(["42", '""', '"v0.5.0"', "{not-json"])(
    "sanitises an invalid persisted value: %s",
    async (stored) => {
      localStorage.setItem(STORAGE_KEY, stored);

      const seenVersionAtom = await freshSeenVersionAtom();

      expect(createStore().get(seenVersionAtom)).toBeNull();
    },
  );

  it("keeps a newer version another tab stored since this one loaded", async () => {
    localStorage.setItem(STORAGE_KEY, '"0.19.0"');
    const seenVersionAtom = await freshSeenVersionAtom();
    const store = createStore();
    expect(store.get(seenVersionAtom)).toBe("0.19.0");

    localStorage.setItem(STORAGE_KEY, '"0.21.0"');
    store.set(seenVersionAtom, "0.20.0");

    expect(localStorage.getItem(STORAGE_KEY)).toBe('"0.21.0"');
    expect(store.get(seenVersionAtom)).toBe("0.21.0");
  });

  it("remembers the version for the page when storage refuses the write", async () => {
    localStorage.setItem(STORAGE_KEY, '"0.19.0"');
    const seenVersionAtom = await freshSeenVersionAtom();
    const store = createStore();
    vi.spyOn(localStorage, "setItem").mockImplementation(() => {
      throw new DOMException("full", "QuotaExceededError");
    });

    store.set(seenVersionAtom, "0.20.0");

    expect(store.get(seenVersionAtom)).toBe("0.20.0");
  });

  it("works in memory when the browser blocks storage", async () => {
    const working = Object.getOwnPropertyDescriptor(globalThis, "localStorage");
    Object.defineProperty(globalThis, "localStorage", {
      configurable: true,
      get: () => {
        throw new DOMException("blocked", "SecurityError");
      },
    });

    try {
      const seenVersionAtom = await freshSeenVersionAtom();
      const store = createStore();
      expect(store.get(seenVersionAtom)).toBeNull();

      store.set(seenVersionAtom, "0.20.0");
      expect(store.get(seenVersionAtom)).toBe("0.20.0");
    } finally {
      if (working) Object.defineProperty(globalThis, "localStorage", working);
    }
  });
});
