import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "jotai";

const fakeClient = {
  video: { pending: vi.fn().mockResolvedValue([]), cancel: vi.fn() },
};

installTestOrpc(createTanstackQueryUtils(fakeClient));
installPostRest();

import {
  composerDraftAtom,
  composerPrivacyAtom,
  composerAttachmentsAtom,
  createPostAtom,
} from "@/atoms/composer";
// `createPostAtom`'s `onSuccess` can't be handed a `set` — `atomWithMutation`'s
// options factory only receives a `Getter` — so it reaches the app's ONE
// singleton store directly (see the comment in composer.ts). That makes the
// singleton store, not a fresh one, the only place the draft-clearing side
// effect is actually observable.
import { store as singletonStore } from "@/lib/store";
import { queryClient as singletonQueryClient } from "@/lib/query-client";
import { createTanstackQueryUtils } from "@orpc/tanstack-query";
import { installTestOrpc } from "@/lib/orpc";
import { installPostRest, postRest } from "@/test/post-rest";
import { installInMemoryStorage } from "@/test/memory-storage";

const STORAGE_KEY = "my-tuums.composer-draft";

// These tests assert persistence, so they install the storage they assert on —
// the node setup deliberately provides no global `localStorage`.
installInMemoryStorage();

beforeEach(() => {
  postRest.create.mockReset();
});

afterEach(() => {
  singletonQueryClient.clear();
  singletonStore.set(composerDraftAtom, "");
  singletonStore.set(composerPrivacyAtom, null);
  singletonStore.set(composerAttachmentsAtom, []);
});

describe("composerDraftAtom persistence", () => {
  it("persists to localStorage and a fresh store reads it back", async () => {
    const store = createStore();
    store.set(composerDraftAtom, "half a thought");

    expect(localStorage.getItem(STORAGE_KEY)).toBe('"half a thought"');

    vi.resetModules();
    const fresh = await import("@/atoms/composer");
    expect(createStore().get(fresh.composerDraftAtom)).toBe("half a thought");
  });

  it("collapses a non-string stored value to an empty draft", async () => {
    localStorage.setItem(STORAGE_KEY, "42");
    vi.resetModules();
    const fresh = await import("@/atoms/composer");
    expect(createStore().get(fresh.composerDraftAtom)).toBe("");
  });
});

describe("createPostAtom", () => {
  it("tracks pending state and clears the draft on success", async () => {
    singletonStore.set(composerDraftAtom, "hello world");
    singletonStore.set(composerPrivacyAtom, true);
    singletonStore.set(composerAttachmentsAtom, [
      { id: "image", file: new File(["image"], "draft.png") },
    ]);

    let resolveCreate!: (value: { id: string; content: string }) => void;
    postRest.create.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );

    const unsub = singletonStore.sub(createPostAtom, () => {});
    singletonStore.get(createPostAtom).mutate({ content: "hello world" });

    await vi.waitFor(() => expect(singletonStore.get(createPostAtom).isPending).toBe(true));

    resolveCreate({ id: "post-1", content: "hello world" });

    await vi.waitFor(() => expect(singletonStore.get(createPostAtom).isSuccess).toBe(true));
    expect(singletonStore.get(composerDraftAtom)).toBe("");
    expect(singletonStore.get(composerPrivacyAtom)).toBeNull();
    expect(singletonStore.get(composerAttachmentsAtom)).toEqual([]);

    unsub();
  });

  // The wire contract (plan 005 area 4): one multipart part per image, in
  // the order the person arranged them, beside the text parts.
  it("sends the images as repeated ordered attachments parts, with video and privacy as text", async () => {
    const first = new File(["one"], "first.png", { type: "image/png" });
    const second = new File(["two"], "second.png", { type: "image/png" });
    postRest.create.mockResolvedValue({ id: "post-2", content: "two images" });

    const unsub = singletonStore.sub(createPostAtom, () => {});
    singletonStore.get(createPostAtom).mutate({
      content: "two images",
      attachments: [first, second],
      isPrivate: false,
      parentId: "parent-1",
    });

    await vi.waitFor(() => expect(singletonStore.get(createPostAtom).isSuccess).toBe(true));
    const { body } = postRest.create.mock.calls[0]?.[0] ?? { body: {} };
    expect(body).toMatchObject({ content: "two images", isPrivate: "false", parentId: "parent-1" });
    const parts = body["attachments"];
    expect(Array.isArray(parts) && parts.map((part: File) => part.name)).toEqual([
      "first.png",
      "second.png",
    ]);

    unsub();
  });

  // An images-only post is valid: the generated client still sends the
  // required `content` part, as an empty string, beside the one file part.
  it("publishes an images-only post: content sent as an empty string and a single attachments part", async () => {
    const only = new File(["one"], "only.png", { type: "image/png" });
    singletonStore.set(composerAttachmentsAtom, [{ id: "image", file: only }]);
    postRest.create.mockResolvedValue({ id: "post-3", content: "" });

    const unsub = singletonStore.sub(createPostAtom, () => {});
    // Await this mutation itself: the store keeps the previous test's success.
    await singletonStore.get(createPostAtom).mutateAsync({ content: "", attachments: [only] });

    expect(postRest.create).toHaveBeenCalledTimes(1);
    const { body } = postRest.create.mock.calls[0]?.[0] ?? { body: {} };
    expect(Object.keys(body).sort()).toEqual(["attachments", "content"]);
    expect(body["content"]).toBe("");
    const parts = body["attachments"];
    expect(Array.isArray(parts) && parts.map((part: File) => part.name)).toEqual(["only.png"]);
    // Success clears the selected image like any other publication.
    expect(singletonStore.get(composerAttachmentsAtom)).toEqual([]);

    unsub();
  });

  it("surfaces an error and leaves the draft untouched", async () => {
    singletonStore.set(composerDraftAtom, "still typing");
    singletonStore.set(composerPrivacyAtom, true);
    const attachments = [{ id: "image", file: new File(["image"], "draft.png") }];
    singletonStore.set(composerAttachmentsAtom, attachments);

    postRest.create.mockRejectedValue(new Error("boom"));

    const unsub = singletonStore.sub(createPostAtom, () => {});
    singletonStore.get(createPostAtom).mutate({ content: "still typing" });

    await vi.waitFor(() => expect(singletonStore.get(createPostAtom).isError).toBe(true));
    // A failed post has nothing to reconcile — the draft is exactly what
    // the composer should still show so the person can retry or edit it.
    expect(singletonStore.get(composerDraftAtom)).toBe("still typing");
    expect(singletonStore.get(composerPrivacyAtom)).toBe(true);
    expect(singletonStore.get(composerAttachmentsAtom)).toEqual(attachments);

    unsub();
  });
});
