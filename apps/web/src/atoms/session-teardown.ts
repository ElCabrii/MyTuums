import type { QueryClient } from "@tanstack/react-query";
import {
  blockDialogAtom,
  deletePostDialogAtom,
  deleteMessageDialogAtom,
  editPostDialogAtom,
  reportDialogAtom,
} from "@/atoms/dialog-targets";
import { shareDialogAtom } from "@/atoms/share-dialog";
import { reportClientError } from "@/lib/monitoring";
import { store } from "@/lib/store";

/**
 * Everything on this browser that belonged to the viewer, discarded in one
 * call.
 *
 * This module owns the *inventory*: which caches and which atom families hold
 * viewer-owned state. `signOutAtom` used to hold that list itself, which meant
 * the caller knew the whole teardown implementation and had to be edited every
 * time a viewer-owned family was added anywhere in `src/atoms`. Now adding one
 * is a one-line change here, next to the reasoning for the others.
 *
 * The coordinator is small enough to import statically; the family modules are
 * not. Their `clear*` helpers live alongside the feed/query machinery they
 * clear, so the dynamic imports inside `clearViewerState` keep that machinery
 * out of the login page's initial chunks. The QueryClient is cleared before
 * those imports start, and each family sweep is independent and best-effort,
 * so a missing lazy chunk cannot delay the privacy boundary, prevent the
 * server sign-out request that precedes it, or block the other families.
 *
 * What is *not* here: the auth-local flags `signOutAtom` resets
 * (`authErrorAtom`, `twoFactorMethodsAtom`). Those are sign-in flow state
 * rather than viewer-owned cache, and they are defined in `atoms/auth.ts`
 * itself — reaching back for them would make this module and its only caller
 * import each other.
 */

/** Sweeps a family's `remove()` across every param it has ever created. */
function clearFamily<Param>(family: {
  getParams(): Iterable<Param>;
  remove(p: Param): void;
}): void {
  for (const param of family.getParams()) family.remove(param);
}

/**
 * Loads and clears one independent family without making sign-out wait on its
 * chunk. `name` is a constant: it is what a failure is reported as.
 */
function sweepFamily<Module>(
  name: string,
  load: () => Promise<Module>,
  clear: (loaded: Module) => void,
): void {
  void load()
    .then(clear)
    .catch((cause: unknown) => {
      reportClientError({
        area: "auth",
        action: "clear_state_failed",
        detailCode: name,
        error: cause,
      });
    });
}

/**
 * Discards every trace of the signed-out viewer: the whole query cache, and
 * every atom family keyed on data they could see.
 *
 * The query cache goes wholesale because cached rows carry viewer-relative
 * fields (`viewerHasLiked`, `viewerIsFollowing`) behind query keys that carry
 * no viewer identity — the next person on this browser would otherwise keep
 * seeing the previous session's follow and like state until each query
 * happened to refetch on its own.
 *
 * The families go because clearing the cache does not empty them: they would
 * keep one stale atom instance per handle, post id, feed key and case ref for
 * the next session. The five on/off buttons (`atoms/optimistic-toggle.ts`) also
 * hold the undos of clicks the server has not confirmed yet, which must never
 * run against the next viewer's rows.
 *
 * One thing stays: the saved post draft, which records its owner and is erased
 * only by a deliberate sign-out ({@link clearSavedDraft}).
 *
 * Callers must run this only when nothing is mounted against those families.
 * Two moments satisfy that: sign-out, and the sign-in gate right after it has
 * navigated a lapsed session (expiry, revocation, another tab) to /login. At
 * both the app renders nothing that reads them, so a full sweep cannot hand two live readers of the same param
 * two different atoms. That is exactly the split the families avoid by
 * refusing `setShouldRemove` (see `profileAtomFamily`), and it is why the
 * sweep is safe here and nowhere else.
 *
 * The `QueryClient` is a parameter rather than a module import so the caller's
 * client — the one hydrated into the Jotai store — is unambiguously the one
 * that gets cleared.
 */
export function clearViewerState(queryClient: QueryClient): void {
  queryClient.clear();

  // The root layout outlives the session, so an open dialog would stand over
  // /login. The quote dialog's target goes with its draft, below.
  store.set(reportDialogAtom, null);
  store.set(blockDialogAtom, null);
  store.set(deletePostDialogAtom, null);
  store.set(deleteMessageDialogAtom, null);
  store.set(editPostDialogAtom, null);
  store.set(shareDialogAtom, null);

  sweepFamily(
    "video_upload",
    () => import("@/atoms/video-upload"),
    ({ clearVideoUploadFamilies }) => {
      clearVideoUploadFamilies();
    },
  );

  sweepFamily(
    "match_draft",
    () => import("@/atoms/post-card-draft"),
    ({ clearPostCardDrafts }) => {
      clearPostCardDrafts();
    },
  );
  sweepFamily(
    "profile",
    () => import("@/atoms/profile"),
    ({ profileAtomFamily }) => {
      clearFamily(profileAtomFamily);
    },
  );
  // Only the game PAGE atoms — they carry `viewerHasFavoritedGame`. The
  // directory's list family is viewer-free and deliberately not swept.
  sweepFamily(
    "game_page",
    () => import("@/atoms/games"),
    ({ clearGameFamilies }) => {
      clearGameFamilies();
    },
  );
  sweepFamily(
    "gaming",
    () => import("@/atoms/gaming"),
    ({ clearGamingFamilies }) => {
      clearGamingFamilies();
    },
  );
  sweepFamily(
    "post_feed",
    () => import("@/atoms/post-feed"),
    ({ clearPostFeedFamily }) => {
      clearPostFeedFamily();
    },
  );
  sweepFamily(
    "user_list",
    () => import("@/atoms/user-list"),
    ({ clearUserListFamily }) => {
      clearUserListFamily();
    },
  );
  sweepFamily(
    "thread",
    () => import("@/atoms/thread"),
    ({ clearThreadFamily }) => {
      clearThreadFamily();
    },
  );
  // Private-message threads: the conversation's contents are viewer-private
  // by definition, and the family would keep one stale atom per conversation
  // id for the next viewer. The drafts are keyed by recipient and swept with
  // them — a half-typed message belongs to the viewer, not the browser.
  sweepFamily(
    "message_thread",
    () => import("@/atoms/messages"),
    ({ clearMessageThreadFamily, clearMessageDrafts }) => {
      clearMessageThreadFamily();
      clearMessageDrafts();
    },
  );
  sweepFamily(
    "reply_continuation",
    () => import("@/atoms/reply-continuation"),
    ({ clearReplyContinuationFamily }) => {
      clearReplyContinuationFamily();
    },
  );
  // Reply drafts are per-post and in-memory; they belong to the person who
  // typed them, not to the browser.
  sweepFamily(
    "reply",
    () => import("@/atoms/reply-composer"),
    ({ clearReplyFamilies }) => {
      clearReplyFamilies();
    },
  );
  sweepFamily(
    "post_composer",
    () => import("@/atoms/composer"),
    ({ clearComposerAttachments, clearComposerPrivacy }) => {
      clearComposerAttachments();
      clearComposerPrivacy();
    },
  );
  sweepFamily(
    "like",
    () => import("@/atoms/like"),
    ({ clearLikeFamilies }) => {
      clearLikeFamilies();
    },
  );
  // Same reasoning as likes: these hold unconfirmed clicks too.
  sweepFamily(
    "repost",
    () => import("@/atoms/repost"),
    ({ clearRepostFamilies }) => {
      clearRepostFamilies();
    },
  );
  // The quote dialog's draft belongs to whoever opened it, and its target is
  // a cached post row from the signed-out session.
  sweepFamily(
    "quote_composer",
    () => import("@/atoms/quote-composer"),
    ({ clearQuoteComposerState }) => {
      clearQuoteComposerState();
    },
  );
  sweepFamily(
    "bookmark",
    () => import("@/atoms/bookmark"),
    ({ clearBookmarkFamilies }) => {
      clearBookmarkFamilies();
    },
  );
  sweepFamily(
    "follow",
    () => import("@/atoms/follow"),
    ({ clearFollowFamilies }) => {
      clearFollowFamilies();
    },
  );
  sweepFamily(
    "moderation",
    () => import("@/atoms/moderation"),
    ({ clearModerationFamilies }) => {
      clearModerationFamilies();
    },
  );
  // Results keyed on the previous session's queries shouldn't outlive it. The
  // debounced query and the popover state die with the SearchBox at unmount,
  // which the session gate triggers right after sign-out.
  sweepFamily(
    "search",
    () => import("@/atoms/search"),
    ({ clearSearchFamilies }) => {
      clearSearchFamilies();
    },
  );
  sweepFamily(
    "composer_mention",
    () => import("@/atoms/composer-mentions"),
    ({ clearComposerMentionFamilies }) => {
      clearComposerMentionFamilies();
    },
  );
}

/**
 * Erases `ownerId`'s post draft from `localStorage`. For someone who chose to
 * leave (`useSignOut`): an expired session, a password reset or "Sign in
 * again" all lead straight back, and their text must still be there.
 */
export function clearSavedDraft(ownerId: string | undefined): void {
  sweepFamily(
    "post_draft",
    () => import("@/atoms/composer"),
    ({ clearComposerDraft }) => {
      clearComposerDraft(ownerId);
    },
  );
}
