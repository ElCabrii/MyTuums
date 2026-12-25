import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createStore } from "jotai";
import { installTestRestFetch } from "@/api/rest-client";
import { authErrorAtom } from "@/atoms/auth";
import { imageUploadingAtom, uploadImageAtom } from "@/atoms/profile-edit";
import { forgetViewerAtom, viewerIdAtom } from "@/atoms/session";
import { installTestDisplayVariant } from "@/lib/media";
import { setTestSession, setTestSignedOut, signedInSession } from "@/test/auth-fixture";

const restFetch = vi.fn(() => Promise.resolve({}));
installTestRestFetch(restFetch);

const photo = new File(["pixels"], "photo.png", { type: "image/png" });
let finishEncoding: (display: File) => void;
let failEncoding: (cause: Error) => void;
installTestDisplayVariant(
  () =>
    new Promise<File>((resolve, reject) => {
      finishEncoding = resolve;
      failEncoding = reject;
    }),
);

let store: ReturnType<typeof createStore>;
let unmount: () => void = () => {};

beforeEach(() => {
  store = createStore();
  setTestSession(signedInSession({ id: "first" }));
  unmount = store.sub(viewerIdAtom, () => {});
});

afterEach(() => unmount());

/** What `signOutAtom` and the next sign-in do to the session, without a page load. */
function switchAccount() {
  setTestSignedOut();
  store.set(forgetViewerAtom);
  setTestSession(signedInSession({ id: "second" }));
  expect(store.get(viewerIdAtom)).toBe("second");
}

// Wave 9C: a request goes out as whoever is signed in when it is sent, so an
// encode that outlived its session put one person's photo on the next account.
describe("an image still encoding when its owner signs out", () => {
  it("is not uploaded to the next account", async () => {
    const upload = store.set(uploadImageAtom, { kind: "avatar", file: photo });
    switchAccount();
    finishEncoding(photo);

    await expect(upload).resolves.toBe(false);
    expect(restFetch).not.toHaveBeenCalled();
    expect(store.get(imageUploadingAtom)).toBeNull();
  });

  it("does not show its failure to the next account", async () => {
    const upload = store.set(uploadImageAtom, { kind: "avatar", file: photo });
    switchAccount();
    failEncoding(new Error("The encode failed"));

    await expect(upload).resolves.toBe(false);
    expect(store.get(authErrorAtom)).toBeNull();
  });
});
