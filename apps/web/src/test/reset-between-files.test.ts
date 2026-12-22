import { describe, expect, it } from "vitest";
import { restore, snapshot } from "./reset-between-files";

// With `isolate: false`, this is what keeps one test file's patches out of the next.
describe("restoring the globals between test files", () => {
  it("removes additions and puts replaced and deleted properties back", () => {
    let assigned = "window value";
    // How Vitest exposes a jsdom global: assigning changes the value, not the descriptor.
    Object.defineProperty(globalThis, "resetAccessor", {
      configurable: true,
      get: () => assigned,
      set: (next: string) => {
        assigned = next;
      },
    });
    const originalFetch = globalThis.fetch;
    const originalDescriptor = Object.getOwnPropertyDescriptor(globalThis, "structuredClone");
    const pristine = snapshot(globalThis);

    globalThis.fetch = () => Promise.reject(new Error("stub"));
    Reflect.set(globalThis, "resetAccessor", "stubbed");
    Reflect.set(globalThis, "resetAdded", true);
    Reflect.deleteProperty(globalThis, "structuredClone");
    restore(pristine);

    expect(globalThis.fetch).toBe(originalFetch);
    expect(assigned).toBe("window value");
    expect("resetAdded" in globalThis).toBe(false);
    expect(Object.getOwnPropertyDescriptor(globalThis, "structuredClone")).toStrictEqual(
      originalDescriptor,
    );
    Reflect.deleteProperty(globalThis, "resetAccessor");
  });
});
