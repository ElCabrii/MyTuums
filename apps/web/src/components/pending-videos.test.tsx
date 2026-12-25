import { expect, it, vi } from "vitest";
import { screen } from "@testing-library/react";
import { useAtomValue } from "jotai";
import { getListPendingVideosQueryKey } from "@/api/generated/api";
import { installTestRestFetch, RestApiError } from "@/api/rest-client";
import { pendingVideosAtom } from "@/atoms/pending-videos";
import { PendingVideos } from "@/components/pending-videos";
import { createTestQueryClient } from "@/test/factories";
import { queryFixtures } from "@/test/query-fixtures";
import { renderWithProviders } from "@/test/render";
import { m } from "@/paraglide/messages.js";

const pendingVideo = {
  id: "post-1",
  videoId: "video-1",
  content: "My best run yet",
  parentId: null,
  quotedPostId: null,
  isPrivate: false,
  createdAt: "2026-01-01T00:00:00.000Z",
};
installTestRestFetch(vi.fn(() => Promise.resolve({ items: [pendingVideo], nextCursor: null })));

/** Tells a row that was kept from one the failure has not reached yet. */
function PollState() {
  return <output>{useAtomValue(pendingVideosAtom).isError ? "poll failed" : "poll fine"}</output>;
}

it.each([
  [500, true],
  [403, false],
])("after a poll answered %i, a processing video stays: %s", async (status, kept) => {
  const queryClient = createTestQueryClient();
  await renderWithProviders(
    <>
      <PendingVideos />
      <PollState />
    </>,
    { queryClient, signedInAs: true },
  );
  await screen.findByText(pendingVideo.content);

  await queryFixtures(queryClient).query.error(
    getListPendingVideosQueryKey(),
    new RestApiError(status, {
      code: status === 403 ? "FORBIDDEN" : "INTERNAL_SERVER_ERROR",
      message: "Poll failed.",
    }),
  );
  await screen.findByText("poll failed");

  if (kept) {
    expect(screen.getByText(pendingVideo.content)).toBeInTheDocument();
    expect(screen.queryByText(m.video_pending_unavailable())).not.toBeInTheDocument();
  } else {
    expect(screen.getByText(m.video_pending_unavailable())).toBeInTheDocument();
    expect(screen.queryByText(pendingVideo.content)).not.toBeInTheDocument();
  }
});
