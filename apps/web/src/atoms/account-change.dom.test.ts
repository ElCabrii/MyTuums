import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { signOutAtom } from "@/atoms/auth";
import { clearViewerState } from "@/atoms/session-teardown";
import { clearComposerDraft, composerDraftAtom } from "@/atoms/composer";
import { forgetViewerAtom, viewerIdAtom } from "@/atoms/session";
import { queryClient } from "@/lib/query-client";
import { store } from "@/lib/store";
import { setTestSession, setTestSignedOut, signedInSession } from "@/test/auth-fixture";

const STORAGE_KEY = "my-tuums.composer-draft";
const reload = vi.fn();

const signInAs = (id: string) => setTestSession(signedInSession({ id }));
let unmount: () => void = () => {};

/** The fake client answers a sign-out; the session store empties like the real refetch. */
async function signOut(): Promise<void> {
  const done = store.set(signOutAtom);
  setTestSignedOut();
  await done;
}

/** What the composer shows `viewerId` in a fresh document over this stored value. */
async function draftAfterReload(stored: string | null, viewerId: string): Promise<string> {
  localStorage.setItem(STORAGE_KEY, stored ?? "null");
  vi.resetModules();
  const fixture = await import("@/test/auth-fixture");
  fixture.installTestAuthFixture();
  fixture.setTestSession(fixture.signedInSession({ id: viewerId }));
  const composer = await import("@/atoms/composer");
  const app = await import("@/lib/store");
  const unsubscribe = app.store.sub(composer.composerDraftAtom, () => {});
  const draft = app.store.get(composer.composerDraftAtom);
  unsubscribe();
  return draft;
}

beforeEach(() => {
  reload.mockReset();
  vi.stubGlobal("location", { ...window.location, reload });
  setTestSignedOut();
  unmount = store.sub(viewerIdAtom, () => {});
  store.set(forgetViewerAtom);
  clearComposerDraft("a");
  clearComposerDraft("b");
});

afterEach(() => {
  unmount();
  vi.unstubAllGlobals();
});

describe("a different account in the same document", () => {
  it("reloads before the new account reaches the app, even after a signed-out gap", () => {
    signInAs("a");
    setTestSignedOut();
    signInAs("b");

    expect(reload).toHaveBeenCalledOnce();
    // The document still renders the signed-out page, never B over A's caches.
    expect(store.get(viewerIdAtom)).toBeUndefined();
  });

  it("reloads when another tab switches the account directly", () => {
    signInAs("a");
    signInAs("b");

    expect(reload).toHaveBeenCalledOnce();
    expect(store.get(viewerIdAtom)).toBe("a");
  });

  it("does not reload on the first session, a refetch, or a session that comes back", () => {
    signInAs("a");
    signInAs("a");
    setTestSignedOut();
    signInAs("a");

    expect(reload).not.toHaveBeenCalled();
    expect(store.get(viewerIdAtom)).toBe("a");
  });

  it("does not reload after an explicit sign-out, which already discarded everything", async () => {
    signInAs("a");
    await signOut();
    signInAs("b");

    expect(reload).not.toHaveBeenCalled();
    expect(store.get(viewerIdAtom)).toBe("b");
  });
});

describe("the saved post draft", () => {
  it("is never shown to another account, and returns to its owner after an expired session", () => {
    signInAs("a");
    store.set(composerDraftAtom, "A's half a thought");

    setTestSignedOut();
    clearViewerState(queryClient);
    expect(store.get(composerDraftAtom)).toBe("");

    signInAs("a");
    expect(store.get(composerDraftAtom)).toBe("A's half a thought");
  });

  it("survives the sign-out itself: only choosing to leave erases it (see useSignOut)", async () => {
    signInAs("a");
    store.set(composerDraftAtom, "A's half a thought");
    await signOut();
    signInAs("a");

    expect(store.get(composerDraftAtom)).toBe("A's half a thought");
  });

  it("is never erased on another account's behalf", () => {
    signInAs("a");
    store.set(composerDraftAtom, "A's half a thought");

    clearComposerDraft("b");
    clearComposerDraft(undefined);
    expect(store.get(composerDraftAtom)).toBe("A's half a thought");

    clearComposerDraft("a");
    expect(localStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("survives a reload for its owner and is hidden from anyone else", async () => {
    signInAs("a");
    store.set(composerDraftAtom, "A's half a thought");
    const saved = localStorage.getItem(STORAGE_KEY);

    expect(await draftAfterReload(saved, "a")).toBe("A's half a thought");
    expect(await draftAfterReload(saved, "b")).toBe("");
  });

  it("drops a draft saved before drafts had an owner", async () => {
    expect(await draftAfterReload(JSON.stringify("whose is this?"), "a")).toBe("");
  });
});
