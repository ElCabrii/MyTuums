import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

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
import { installPostRest, postRest } from "@/test/post-rest";
import type { CreatePostBody } from "@/api/generated/model";
import { quoteDialogAtom } from "@/atoms/dialog-targets";
import { createQuoteAtom, quoteAttachmentsAtom, quoteDraftAtom } from "@/atoms/quote-composer";
import {
  createReplyAtomFamily,
  replyAttachmentsAtomFamily,
  replyDraftAtomFamily,
} from "@/atoms/reply-composer";
import { makePost } from "@/test/factories";
import { forgetViewerAtom, sessionAtom } from "@/atoms/session";
import { setTestSession, signedInSession, signedOutSession } from "@/test/auth-fixture";

let unsubscribeSession: () => void = () => {};

beforeEach(() => {
  postRest.create.mockReset();
  // A draft belongs to the signed-in viewer, which the store learns while subscribed.
  setTestSession(signedInSession());
  unsubscribeSession = singletonStore.sub(sessionAtom, () => {});
});

afterEach(() => {
  unsubscribeSession();
  singletonQueryClient.clear();
  singletonStore.set(composerDraftAtom, "");
  singletonStore.set(composerPrivacyAtom, null);
  singletonStore.set(composerAttachmentsAtom, []);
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

  /** Publishes from a composer, and hands back the way to let it succeed. */
  async function publishFrom(atom: typeof createPostAtom, body: CreatePostBody) {
    let resolveCreate!: (value: { id: string }) => void;
    postRest.create.mockImplementation(
      () =>
        new Promise((resolve) => {
          resolveCreate = resolve;
        }),
    );
    const unsub = singletonStore.sub(atom, () => {});
    const published = singletonStore.get(atom).mutateAsync(body);
    await vi.waitFor(() => expect(postRest.create).toHaveBeenCalled());
    return async () => {
      resolveCreate({ id: "post-1" });
      await published;
      unsub();
    };
  }

  function signOut() {
    setTestSession(signedOutSession());
    singletonStore.set(forgetViewerAtom);
  }

  const quoted = makePost({ id: "quoted" });
  it.each([
    ["post", createPostAtom, {}, composerDraftAtom, composerAttachmentsAtom],
    [
      "reply",
      createReplyAtomFamily("parent"),
      { parentId: "parent" },
      replyDraftAtomFamily("parent"),
      replyAttachmentsAtomFamily("parent"),
    ],
    ["quote", createQuoteAtom, { quotedPostId: quoted.id }, quoteDraftAtom, quoteAttachmentsAtom],
  ])(
    "a %s that succeeds after its author left clears nothing of the next account's",
    async (_kind, createAtom, target, draftAtom, attachmentsAtom) => {
      // SAFETY: the three drafts all accept text, which is all this writes.
      const setDraft = (text: string) =>
        singletonStore.set(draftAtom as typeof composerDraftAtom, text);
      const succeed = await publishFrom(createAtom, { content: "from the author", ...target });
      signOut();
      setTestSession(signedInSession({ id: "next" }));
      const attachments = [{ id: "image", file: new File(["image"], "next.png") }];
      singletonStore.set(quoteDialogAtom, quoted);
      setDraft("from the next account");
      singletonStore.set(attachmentsAtom, attachments);
      await succeed();

      expect(singletonStore.get(draftAtom)).toBe("from the next account");
      expect(singletonStore.get(attachmentsAtom)).toEqual(attachments);
      expect(singletonStore.get(quoteDialogAtom)).toBe(quoted);

      setDraft("");
      singletonStore.set(attachmentsAtom, []);
      singletonStore.set(quoteDialogAtom, null);
      signOut();
    },
  );

  it("still lets go of its images when the session is unknown as it succeeds", async () => {
    const succeed = await publishFrom(createPostAtom, { content: "with an image" });
    singletonStore.set(composerAttachmentsAtom, [
      { id: "image", file: new File(["image"], "mine.png") },
    ]);
    signOut();
    await succeed();

    expect(singletonStore.get(composerAttachmentsAtom)).toEqual([]);
  });

  it("closes the quote dialog when the session is unknown as the quote succeeds", async () => {
    singletonStore.set(quoteDialogAtom, quoted);
    const succeed = await publishFrom(createQuoteAtom, { content: "q", quotedPostId: quoted.id });
    setTestSession(signedOutSession());
    await succeed();

    expect(singletonStore.get(quoteDialogAtom)).toBeNull();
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
