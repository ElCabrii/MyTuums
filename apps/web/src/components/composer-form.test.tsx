import type { ComponentProps } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import {
  POST_ATTACHMENT_MAX_BYTES,
  POST_ATTACHMENT_MAX_TOTAL_BYTES,
  POST_MAX_LENGTH,
  VIDEO_MAX_BYTES,
  VIDEO_MAX_DURATION_SECONDS,
} from "@my-tuums/api/constants";
import type { SearchTypeahead } from "@/lib/api-types";
import { typeaheadQueryOptions } from "@/atoms/search";
import type { VideoPreflightVerdict } from "@/lib/video-preflight";
import { makeUserSummary } from "@/test/factories";
import { renderWithProviders } from "@/test/render";
import { ComposerForm } from "@/components/composer-form";
import { installTestPostAttachment } from "@/lib/media";
import { clearVideoDraft, videoDraftAtomFamily } from "@/atoms/video-upload";
import { m } from "@/paraglide/messages.js";

/**
 * jsdom decodes no video, so the real preflight would only ever time out.
 * The verdicts themselves are pinned in `video-preflight.test.ts`; here a
 * verifier pinned to one verdict rides the component's injection point, the
 * same interface production passes the real preflight through.
 */
function verifyingWith(verdict: VideoPreflightVerdict) {
  return () => Promise.resolve(verdict);
}

/**
 * Every selection runs through the post-attachment pipeline (`lib/media.ts`)
 * before it joins the draft. jsdom implements neither `createImageBitmap` nor
 * a canvas, so these tests substitute an identity processor and exercise the
 * flow around it; what processing itself guarantees is pinned in
 * `lib/media.dom.test.ts` and proven end to end in compose.spec.ts.
 */
const identityProcessor = (file: File) => Promise.resolve(file);

beforeEach(() => {
  installTestPostAttachment(identityProcessor);
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

const VALID_PNG_BYTES = Uint8Array.from(
  atob(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
  ),
  (character) => character.charCodeAt(0),
);

/**
 * ComposerForm is fully controlled — it owns no state of its own (see its
 * source comment), so every scenario here is a distinct `value`/`isPending`
 * prop rather than simulated typing. That matches how the real callers
 * (the atoms backing the draft) drive it.
 */
async function renderComposer(
  overrides: Partial<ComponentProps<typeof ComposerForm>> = {},
  signedInAs: boolean = false,
) {
  const onSubmit = overrides.onSubmit ?? vi.fn();
  const onValueChange = overrides.onValueChange ?? vi.fn();

  const result = await renderWithProviders(
    <ComposerForm
      author={{ name: "Alex Mercer", image: null }}
      value=""
      onValueChange={onValueChange}
      onSubmit={onSubmit}
      isPending={false}
      errorMessage={null}
      placeholder="What's happening?"
      submitLabel="Post"
      {...overrides}
    />,
    { signedInAs },
  );

  return { onSubmit, onValueChange, ...result };
}

async function openMediaPicker() {
  await userEvent.setup().click(screen.getByRole("button", { name: m.post_add_media() }));
  return screen.getByLabelText<HTMLInputElement>(m.post_media_choose());
}

describe("ComposerForm", () => {
  it("refuses a body with nothing in it once trimmed", async () => {
    for (const value of ["", "   ", "\n\t "]) {
      const rendered = await renderComposer({ value });
      expect(screen.getByRole("button", { name: "Post" }), value).toBeDisabled();
      rendered.unmount();
    }
  });

  it("calls onSubmit with the trimmed body, not the raw value", async () => {
    const onSubmit = vi.fn();
    await renderComposer({ value: "  hello  ", onSubmit });

    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "Post" }));

    expect(onSubmit).toHaveBeenCalledWith("hello");
  });

  // The same cross-field rule `POST /api/v1/posts` enforces (issue #202): text,
  // images, or both — never neither. A blank body is submittable only while
  // at least one validated attachment rides along, and the body arrives as "".
  it("enables submit for a whitespace-only body once a validated attachment rides along", async () => {
    const onSubmit = vi.fn();
    const file = new File([VALID_PNG_BYTES], "first.png", { type: "image/png" });
    await renderComposer({
      value: "   ",
      onSubmit,
      onAttachmentsChange: vi.fn(),
      attachments: [{ id: "first", file }],
    });

    const submit = screen.getByRole("button", { name: "Post" });
    expect(submit).not.toBeDisabled();

    const user = userEvent.setup();
    await user.click(submit);

    expect(onSubmit).toHaveBeenCalledWith("", [{ id: "first", file }]);
  });

  // One test, both sides of the only boundary there is: the counter counts
  // down from POST_MAX_LENGTH, the last accepted length is exactly it, and
  // the first refused length is one past.
  it("counts down to POST_MAX_LENGTH and refuses the first character past it", async () => {
    const empty = await renderComposer({ value: "" });
    expect(screen.getByText(String(POST_MAX_LENGTH))).toBeInTheDocument();
    empty.unmount();

    const atLimit = await renderComposer({ value: "a".repeat(POST_MAX_LENGTH) });
    expect(screen.getByRole("button", { name: "Post" })).not.toBeDisabled();
    atLimit.unmount();

    const over = await renderComposer({ value: "a".repeat(POST_MAX_LENGTH + 1) });
    expect(screen.getByText("-1")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post" })).toBeDisabled();
    over.unmount();
  });

  it("disables the textarea and swaps the send icon for a spinner while pending", async () => {
    const { container } = await renderComposer({ value: "hello", isPending: true });

    expect(screen.getByRole("textbox")).toBeDisabled();
    expect(screen.getByRole("button", { name: "Post" })).toBeDisabled();
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
    // The spinner and the send icon are both unlabelled lucide svgs; the
    // `animate-spin` class the source applies only to Loader2 is the
    // reliable signal that it — not Send — is what's rendered.
    expect(container.querySelector("button[type='submit'] svg.animate-spin")).toBeInTheDocument();
  });

  it("renders errorMessage in an alert, and renders no alert when null", async () => {
    const withError = await renderComposer({ errorMessage: "Could not post. Try again." });
    expect(screen.getByRole("alert")).toHaveTextContent("Could not post. Try again.");
    withError.unmount();

    await renderComposer({ errorMessage: null });
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("renders the header slot above the textarea", async () => {
    await renderComposer({ header: <p>Replying to @alexmercer</p> });

    const header = screen.getByText("Replying to @alexmercer");
    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");

    expect(
      header.compareDocumentPosition(textarea) & Node.DOCUMENT_POSITION_FOLLOWING,
    ).toBeTruthy();
  });

  it("does not call onSubmit on a form submit event when canSubmit is false (guard is in the handler, not just the disabled attribute)", async () => {
    const onSubmit = vi.fn();
    const { container } = await renderComposer({ value: "   ", onSubmit });

    const form = container.querySelector("form");
    expect(form).not.toBeNull();
    fireEvent.submit(form!);

    expect(onSubmit).not.toHaveBeenCalled();
  });

  it("offers a matching handle and accepts it with the keyboard", async () => {
    const payload: SearchTypeahead = {
      users: [
        makeUserSummary({
          id: "alice-1",
          name: "Alice Example",
          username: "alice",
          displayUsername: "Alice",
        }),
      ],
      games: [],
      posts: [],
    };
    const onValueChange = vi.fn();
    const queryClient = (
      await renderComposer({
        value: "@al",
        onValueChange,
        mentionScope: "mention-keyboard",
      })
    ).queryClient;
    queryClient.setQueryData(typeaheadQueryOptions("al").queryKey, payload);

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(textarea, {
      target: { value: "@al", selectionStart: 3, selectionEnd: 3 },
    });
    textarea.setSelectionRange(3, 3);
    fireEvent.select(textarea);

    const suggestion = await screen.findByRole("option", { name: /Alice Example.*@alice/i });
    expect(suggestion).toBeInTheDocument();

    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    // Chromium dispatches `select` after the arrow event even though the
    // composer prevented its default caret movement. That unchanged token
    // must not clear the highlight before the acceptance key arrives.
    fireEvent.select(textarea);
    expect(suggestion).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onValueChange).toHaveBeenCalledWith("@alice");
  });

  it("moves the highlight with both arrows and accepts a middle-token completion with Tab", async () => {
    const payload: SearchTypeahead = {
      users: [
        makeUserSummary({
          id: "alice-2",
          name: "Alice Example",
          username: "alice",
          displayUsername: "Alice",
        }),
        makeUserSummary({
          id: "albert-2",
          name: "Albert Example",
          username: "albert",
          displayUsername: "Albert",
        }),
      ],
      games: [],
      posts: [],
    };
    const onValueChange = vi.fn();
    const rendered = await renderComposer({
      value: "before @alworld after",
      onValueChange,
      mentionScope: "mention-arrows-tab",
    });
    rendered.queryClient.setQueryData(typeaheadQueryOptions("al").queryKey, payload);

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(textarea, {
      target: { value: "before @alworld after", selectionStart: 10, selectionEnd: 10 },
    });
    textarea.setSelectionRange(10, 10);
    fireEvent.select(textarea);

    const options = await screen.findAllByRole("option");
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    expect(options[1]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(textarea, { key: "ArrowUp" });
    expect(options[0]).toHaveAttribute("aria-selected", "true");
    fireEvent.keyDown(textarea, { key: "Tab" });

    expect(onValueChange).toHaveBeenCalledWith("before @alice after");
  });

  it("anchors the mention panel to the caret via an inline top, not the field bottom (issue #336)", async () => {
    const payload: SearchTypeahead = {
      users: [
        makeUserSummary({
          id: "alice-anchor",
          name: "Alice Example",
          username: "alice",
          displayUsername: "Alice",
        }),
      ],
      games: [],
      posts: [],
    };
    const rendered = await renderComposer({ value: "@al", mentionScope: "mention-anchor" });
    rendered.queryClient.setQueryData(typeaheadQueryOptions("al").queryKey, payload);

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(textarea, { target: { value: "@al", selectionStart: 3, selectionEnd: 3 } });
    textarea.setSelectionRange(3, 3);
    fireEvent.select(textarea);
    await screen.findByRole("option", { name: /Alice Example.*@alice/i });

    // jsdom has no layout, so every measured offset is zero — what this pins
    // is the wiring, not the pixels: the panel carries the anchor's inline
    // `top` instead of the old bottom-anchored class.
    const listbox = screen.getByRole("listbox");
    expect(listbox.style.top).toMatch(/^-?\d+px$/);
    expect(listbox.className).not.toContain("top-[calc(100%");
  });

  it("dismisses an open mention popup with Escape", async () => {
    const payload: SearchTypeahead = {
      users: [
        makeUserSummary({
          id: "alice-escape",
          name: "Alice Example",
          username: "alice",
          displayUsername: "Alice",
        }),
      ],
      games: [],
      posts: [],
    };
    const rendered = await renderComposer({ value: "@al", mentionScope: "mention-escape" });
    rendered.queryClient.setQueryData(typeaheadQueryOptions("al").queryKey, payload);

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(textarea, { target: { value: "@al", selectionStart: 3, selectionEnd: 3 } });
    textarea.setSelectionRange(3, 3);
    fireEvent.select(textarea);
    await screen.findByRole("option", { name: /Alice Example.*@alice/i });

    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("does not render an empty mention popup when no account matches", async () => {
    const queryClient = (
      await renderComposer({
        value: "@zz",
        mentionScope: "mention-empty",
      })
    ).queryClient;
    queryClient.setQueryData(typeaheadQueryOptions("zz").queryKey, {
      users: [],
      games: [],
      posts: [],
    });

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(textarea, {
      target: { value: "@zz", selectionStart: 3, selectionEnd: 3 },
    });

    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(screen.queryByRole("listbox")).not.toBeInTheDocument();
  });

  it("opens one media picker and refuses mixed image/video selections", async () => {
    const onAttachmentsChange = vi.fn();
    const { store } = await renderComposer({ onAttachmentsChange });
    expect(screen.queryByLabelText(m.post_media_choose())).not.toBeInTheDocument();
    const picker = await openMediaPicker();
    expect(screen.getByRole("dialog", { name: m.post_add_media() })).toBeInTheDocument();
    expect(picker.accept).toContain("image/png");
    expect(picker.accept).toContain("video/mp4");
    fireEvent.change(picker, {
      target: {
        files: [
          new File([VALID_PNG_BYTES], "image.png", { type: "image/png" }),
          new File([new Uint8Array([1])], "video.mp4", { type: "video/mp4" }),
        ],
      },
    });
    expect(screen.getByRole("alert")).toHaveTextContent(m.post_media_hint());
    expect(onAttachmentsChange).not.toHaveBeenCalled();
    expect(store.get(videoDraftAtomFamily("composer"))).toBeNull();
  });

  // Issue #404: a refused video must say specifically why — in the localized
  // copy, with the shared decimal cap — and must never create the draft or
  // reach the upload transport.
  it("surfaces the specific localized refusal when the video preflight rejects the file", async () => {
    const onAttachmentsChange = vi.fn();
    const { store } = await renderComposer({
      onAttachmentsChange,
      verifyVideo: verifyingWith({ ok: false, reason: "duration" }),
    });
    const picker = await openMediaPicker();
    fireEvent.change(picker, {
      target: { files: [new File([new Uint8Array([1])], "long.mp4", { type: "video/mp4" })] },
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      m.video_reject_duration({ maxMinutes: String(VIDEO_MAX_DURATION_SECONDS / 60) }),
    );
    expect(onAttachmentsChange).not.toHaveBeenCalled();
    expect(store.get(videoDraftAtomFamily("composer"))).toBeNull();
  });

  it("quotes the shared decimal cap in the composer's size refusal", async () => {
    const onAttachmentsChange = vi.fn();
    const { store } = await renderComposer({
      onAttachmentsChange,
      verifyVideo: verifyingWith({ ok: false, reason: "size" }),
    });
    const picker = await openMediaPicker();
    fireEvent.change(picker, {
      target: { files: [new File([new Uint8Array([1])], "huge.mp4", { type: "video/mp4" })] },
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(
      m.video_reject_size({ maxMb: String(VIDEO_MAX_BYTES / 1_000_000) }),
    );
    expect(store.get(videoDraftAtomFamily("composer"))).toBeNull();
  });

  it("submits a ready video without a separate subtitle upload control", async () => {
    vi.stubGlobal(
      "IntersectionObserver",
      class {
        observe() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLMediaElement.prototype, "pause").mockImplementation(() => {});
    vi.spyOn(HTMLMediaElement.prototype, "load").mockImplementation(() => {});
    vi.spyOn(URL, "createObjectURL").mockReturnValue("blob:video-preview");
    vi.spyOn(URL, "revokeObjectURL").mockImplementation(() => {});
    const scope = "video-without-subtitles";
    const { store, onSubmit } = await renderComposer({
      onAttachmentsChange: vi.fn(),
      mentionScope: scope,
    });
    const file = new File([new Uint8Array([1])], "video.mp4", { type: "video/mp4" });
    act(() =>
      store.set(videoDraftAtomFamily(scope), {
        selectionId: "selected-video",
        file,
        videoId: "ready-video",
        status: "uploaded",
        bytes: file.size,
        controller: new AbortController(),
      }),
    );
    expect(screen.queryByText(/Optional captions/)).not.toBeInTheDocument();
    fireEvent.error(screen.getByLabelText(m.video_preview_label()));
    expect(screen.getByText(m.video_preview_unavailable())).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Post" })).toBeEnabled();
    expect(screen.getByRole("button", { name: m.post_add_media() })).toBeDisabled();
    await userEvent.setup().click(screen.getByRole("button", { name: "Post" }));
    expect(onSubmit).toHaveBeenCalledWith("", [], { videoId: "ready-video" });
  });

  it("accepts image selections through the accessible file control", async () => {
    const onAttachmentsChange = vi.fn();
    await renderComposer({ value: "hello", onAttachmentsChange, attachments: [] });

    const input = await openMediaPicker();
    const first = new File([VALID_PNG_BYTES], "first.png", { type: "image/png" });
    const second = new File([VALID_PNG_BYTES], "second.png", { type: "image/png" });
    fireEvent.change(input, { target: { files: [first, second] } });

    await waitFor(() =>
      expect(onAttachmentsChange).toHaveBeenCalledWith(
        expect.arrayContaining([
          expect.objectContaining({ file: first }),
          expect.objectContaining({ file: second }),
        ]),
      ),
    );
  });

  it("keeps submit disabled until the selected image has finished validation", async () => {
    const file = new File([VALID_PNG_BYTES], "pending.png", { type: "image/png" });

    await renderComposer({
      value: "hello",
      onAttachmentsChange: vi.fn(),
      attachments: [],
    });

    fireEvent.change(await openMediaPicker(), {
      target: { files: [file] },
    });
    expect(screen.getByRole("button", { name: "Post" })).toBeDisabled();

    await waitFor(() => expect(screen.getByRole("button", { name: "Post" })).not.toBeDisabled());
  });

  it("locks attachment edits while a selection is being validated", async () => {
    const first = new File([VALID_PNG_BYTES], "first.png", { type: "image/png" });
    const second = new File([VALID_PNG_BYTES], "second.png", { type: "image/png" });
    const selected = new File([VALID_PNG_BYTES], "selected.png", { type: "image/png" });

    await renderComposer({
      value: "hello",
      onAttachmentsChange: vi.fn(),
      attachments: [
        { id: "first", file: first },
        { id: "second", file: second },
      ],
    });

    fireEvent.change(await openMediaPicker(), {
      target: { files: [selected] },
    });

    const moveFirstRight = screen.getByRole("button", {
      name: m.post_image_move_right({ name: first.name }),
    });
    const removeFirst = screen.getByRole("button", {
      name: m.post_image_remove({ name: first.name }),
    });
    expect(moveFirstRight).toBeDisabled();
    expect(removeFirst).toBeDisabled();

    await waitFor(() => {
      expect(moveFirstRight).not.toBeDisabled();
      expect(removeFirst).not.toBeDisabled();
    });
  });

  /** Picks images whose processing the test ends: `finish` the current one, or watch its `signal`. */
  async function pickSlowImages(...names: string[]) {
    let current: { signal: AbortSignal; finish: () => void } | undefined;
    installTestPostAttachment(
      (file: File, signal: AbortSignal) =>
        new Promise<File>((resolve, reject) => {
          current = { signal, finish: () => resolve(file) };
          signal.addEventListener("abort", () => reject(new Error("aborted")));
        }),
    );
    const onAttachmentsChange = vi.fn();
    const composer = await renderComposer({
      value: "hello",
      onAttachmentsChange,
      attachments: [],
    });
    const files = names.map((name) => new File([VALID_PNG_BYTES], name, { type: "image/png" }));
    fireEvent.change(await openMediaPicker(), { target: { files } });
    const next = () =>
      waitFor(() => {
        const taken = current;
        if (!taken) throw new Error("not processing yet");
        current = undefined;
        return taken;
      });
    return { ...composer, files, onAttachmentsChange, next };
  }

  it("says which image it is preparing, and falls silent once they are attached", async () => {
    const { files, onAttachmentsChange, next } = await pickSlowImages("a.png", "b.png");
    const status = screen.getByRole("status");
    expect(status).toHaveTextContent(m.post_images_preparing({ position: "1", total: "2" }));

    (await next()).finish();
    const second = await next();
    expect(status).toHaveTextContent(m.post_images_preparing({ position: "2", total: "2" }));
    second.finish();

    await waitFor(() => expect(status).toBeEmptyDOMElement());
    expect(onAttachmentsChange).toHaveBeenCalledWith([
      expect.objectContaining({ file: files[0] }),
      expect.objectContaining({ file: files[1] }),
    ]);
  });

  it("stops preparing on cancel, and takes another image right away", async () => {
    const { onAttachmentsChange, next } = await pickSlowImages("slow.png");
    expect(screen.getByRole("status")).toHaveTextContent(m.post_image_preparing());
    const { signal } = await next();

    await userEvent.setup().click(screen.getByRole("button", { name: m.common_cancel() }));

    expect(signal.aborted).toBe(true);
    expect(screen.getByRole("status")).toBeEmptyDOMElement();
    const other = new File([VALID_PNG_BYTES], "other.png", { type: "image/png" });
    fireEvent.change(await openMediaPicker(), { target: { files: [other] } });
    (await next()).finish();
    await waitFor(() =>
      expect(onAttachmentsChange.mock.calls).toEqual([
        [[expect.objectContaining({ file: other })]],
      ]),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("stops preparing images when it closes with their draft, as a quote does", async () => {
    const { next, unmount } = await pickSlowImages("late.png");
    const { signal } = await next();

    clearVideoDraft("composer");
    unmount();

    expect(signal.aborted).toBe(true);
  });

  it("drops images still being prepared when their draft is discarded", async () => {
    const { onAttachmentsChange, next } = await pickSlowImages("late.png");
    const { finish } = await next();

    clearVideoDraft("composer");
    finish();
    await waitFor(() => expect(screen.getByRole("button", { name: "Post" })).toBeEnabled());
    expect(onAttachmentsChange).not.toHaveBeenCalled();
  });

  it("still attaches images to a draft kept by leaving the page", async () => {
    const { files, onAttachmentsChange, next, unmount } = await pickSlowImages("kept.png");
    const { signal, finish } = await next();

    unmount();
    expect(signal.aborted).toBe(false);
    finish();

    await waitFor(() =>
      expect(onAttachmentsChange).toHaveBeenCalledWith([
        expect.objectContaining({ file: files[0] }),
      ]),
    );
  });

  it("rejects malformed and declared-type-mismatched image bytes", async () => {
    const onAttachmentsChange = vi.fn();
    await renderComposer({ value: "hello", onAttachmentsChange, attachments: [] });

    const input = await openMediaPicker();
    const malformed = new File([new Uint8Array([1, 2, 3])], "malformed.png", {
      type: "image/png",
    });
    fireEvent.change(input, { target: { files: [malformed] } });
    await screen.findByRole("alert");
    expect(onAttachmentsChange).not.toHaveBeenCalled();

    const mismatch = new File([VALID_PNG_BYTES], "mismatch.jpg", { type: "image/jpeg" });
    fireEvent.change(await openMediaPicker(), { target: { files: [mismatch] } });
    expect(await screen.findByRole("alert")).toHaveTextContent(m.post_image_invalid());
    expect(onAttachmentsChange).not.toHaveBeenCalled();
  });

  it("clears a stale image error after a later valid selection", async () => {
    const onAttachmentsChange = vi.fn();
    await renderComposer({ value: "hello", onAttachmentsChange, attachments: [] });

    const input = await openMediaPicker();
    fireEvent.change(input, {
      target: {
        files: [new File([new Uint8Array([1, 2, 3])], "bad.png", { type: "image/png" })],
      },
    });
    await screen.findByRole("alert");

    const valid = new File([VALID_PNG_BYTES], "valid.png", { type: "image/png" });
    fireEvent.change(await openMediaPicker(), { target: { files: [valid] } });
    await waitFor(() =>
      expect(onAttachmentsChange).toHaveBeenCalledWith([expect.objectContaining({ file: valid })]),
    );
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });

  it("attaches what the processing pipeline returns, not the picked file", async () => {
    // The draft must carry the re-encoded object (issue #207): the picked
    // bytes are exactly what must never reach storage.
    const picked = new File([VALID_PNG_BYTES], "picked.png", { type: "image/png" });
    const processed = new File([VALID_PNG_BYTES], "processed.webp", { type: "image/webp" });
    installTestPostAttachment(() => Promise.resolve(processed));

    const onAttachmentsChange = vi.fn();
    await renderComposer({ value: "hello", onAttachmentsChange, attachments: [] });

    fireEvent.change(await openMediaPicker(), {
      target: { files: [picked] },
    });

    await waitFor(() =>
      expect(onAttachmentsChange).toHaveBeenCalledWith([
        expect.objectContaining({ file: processed }),
      ]),
    );
  });

  it("refuses a file the processing pipeline cannot encode", async () => {
    installTestPostAttachment(() => Promise.reject(new Error("unencodable")));
    const onAttachmentsChange = vi.fn();
    await renderComposer({ value: "hello", onAttachmentsChange, attachments: [] });

    fireEvent.change(await openMediaPicker(), {
      target: { files: [new File([VALID_PNG_BYTES], "doomed.png", { type: "image/png" })] },
    });

    expect(await screen.findByRole("alert")).toHaveTextContent(m.post_image_invalid());
    expect(onAttachmentsChange).not.toHaveBeenCalled();
  });

  it("caps the batch at the total-bytes budget against processed sizes, not picked sizes", async () => {
    // A re-encode can outweigh its source — a PNG fallback on a browser
    // without WebP encode — so the total budget must be measured against what
    // is actually uploaded (the processed objects), never the picked bytes.
    // Otherwise a staged batch could pass the client guard and exceed the
    // server's POST_ATTACHMENT_MAX_TOTAL_BYTES (issue #207 follow-up).

    // Pin the cap relationship this scenario depends on, so a future change
    // to either constant turns this into a failure rather than a silent no-op.
    expect(2 * POST_ATTACHMENT_MAX_BYTES).toBeLessThanOrEqual(POST_ATTACHMENT_MAX_TOTAL_BYTES);
    expect(3 * POST_ATTACHMENT_MAX_BYTES).toBeGreaterThan(POST_ATTACHMENT_MAX_TOTAL_BYTES);

    // Each picked file is a tiny valid PNG (under both caps); the processor
    // stands in for the inflation, returning a max-size object every time.
    const inflated = new Uint8Array(POST_ATTACHMENT_MAX_BYTES);
    installTestPostAttachment((file: File) =>
      Promise.resolve(new File([inflated], file.name, { type: "image/webp" })),
    );

    const onAttachmentsChange = vi.fn();
    await renderComposer({ value: "hello", onAttachmentsChange, attachments: [] });

    fireEvent.change(await openMediaPicker(), {
      target: {
        files: [
          new File([VALID_PNG_BYTES], "a.png", { type: "image/png" }),
          new File([VALID_PNG_BYTES], "b.png", { type: "image/png" }),
          new File([VALID_PNG_BYTES], "c.png", { type: "image/png" }),
        ],
      },
    });

    // Two max-size objects fit within the total cap; the third would exceed
    // it, so it is refused and the loop stops with the limit message.
    await waitFor(() => expect(onAttachmentsChange.mock.calls.at(-1)?.[0]).toHaveLength(2));
    expect(await screen.findByRole("alert")).toHaveTextContent(m.post_image_limit());
  });
});

describe("ComposerForm game tags (issue #314, Q4)", () => {
  // `renderComposer` lives in the module scope above and mounts the same
  // form the mention tests drive; these tests only swap the payload's games
  // half in.

  it("suggests games while typing a #tag and writes the catalog's full key on accept", async () => {
    const payload: SearchTypeahead = {
      users: [],
      games: [
        {
          slug: "world-of-warcraft",
          hashtagKey: "worldofwarcraft",
          name: "World of Warcraft",
          coverMediaPath: null,
          firstReleaseYear: 2004,
        },
      ],
      posts: [],
    };
    const onValueChange = vi.fn();
    // The typeahead route is session-gated, so its query stays idle
    // until the session is ready (issue #353) — render signed in.
    const rendered = await renderComposer(
      {
        value: "raiding #wow tonight",
        onValueChange,
        mentionScope: "game-tag-accept",
      },
      true,
    );
    rendered.queryClient.setQueryData(typeaheadQueryOptions("w").queryKey, payload);

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    // The caret at index 10 sits after `#w`; the hashtag token is the text
    // so far after the marker, exactly as `#hades` at 3 is `ha`.
    fireEvent.change(textarea, {
      target: { value: "raiding #wow tonight", selectionStart: 10, selectionEnd: 10 },
    });
    textarea.setSelectionRange(10, 10);
    fireEvent.select(textarea);

    const option = await screen.findByRole("option", { name: /World of Warcraft/ });
    expect(option).toHaveTextContent("#worldofwarcraft");
    fireEvent.keyDown(textarea, { key: "ArrowDown" });
    fireEvent.keyDown(textarea, { key: "Enter" });

    expect(onValueChange).toHaveBeenCalledWith("raiding #worldofwarcraft tonight");
  });

  it("keeps @handle completion unaffected while a tag popup is a different surface", async () => {
    // Same query string through the @ path still offers users: the two token
    // kinds share one typeahead but never one popup.
    const payload: SearchTypeahead = {
      users: [makeUserSummary({ id: "u-wow", name: "Wow Player", username: "wowplayer" })],
      games: [],
      posts: [],
    };
    const rendered = await renderComposer({ value: "@wow", mentionScope: "game-tag-mention" });
    rendered.queryClient.setQueryData(typeaheadQueryOptions("wow").queryKey, payload);

    const textarea = screen.getByRole<HTMLTextAreaElement>("textbox");
    fireEvent.change(textarea, { target: { value: "@wow", selectionStart: 4, selectionEnd: 4 } });
    textarea.setSelectionRange(4, 4);
    fireEvent.select(textarea);

    await screen.findByRole("option", { name: /Wow Player.*@wowplayer/i });
  });
});
