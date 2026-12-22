import { afterEach, expect, it, vi } from "vitest";

const session = {
  session: { id: "s", token: "t", userId: "u", expiresAt: "2030-01-01T00:00:00.000Z" },
  user: { id: "u", name: "Viewer", createdAt: "2026-01-01T00:00:00.000Z" },
};
const HOUR = 3_600_000;

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

it("asks for the session every hour in a tab that stays open, without disturbing it", async () => {
  const get = vi.fn(() => Promise.resolve(Response.json(session)));
  vi.stubGlobal("fetch", get);
  // Loading the client starts its first request, with the `fetch` it finds then.
  vi.useFakeTimers();
  vi.resetModules();
  const { createStore } = await import("jotai");
  const { viewerAtom } = await import("@/atoms/session");
  const store = createStore();
  const changed = vi.fn();
  const stop = store.sub(viewerAtom, changed);
  await vi.advanceTimersByTimeAsync(100);
  expect(get).toHaveBeenCalledTimes(1);
  expect(store.get(viewerAtom)).toMatchObject({ id: "u" });
  expect(changed).toHaveBeenCalledTimes(1);

  // Only this request renews the cookie, and a tab in view gets no focus event.
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(get).toHaveBeenCalledTimes(2);

  // Neither a refused nor a failed request signs anyone out.
  get.mockImplementation(() => Promise.resolve(new Response("{}", { status: 503 })));
  await vi.advanceTimersByTimeAsync(HOUR);
  get.mockImplementation(() => Promise.reject(new TypeError("offline")));
  await vi.advanceTimersByTimeAsync(HOUR);
  expect(get).toHaveBeenCalledTimes(4);
  expect(store.get(viewerAtom)).toMatchObject({ id: "u" });
  // Four answers, one change: nothing derived from the viewer renders again.
  expect(changed).toHaveBeenCalledTimes(1);
  stop();
});
