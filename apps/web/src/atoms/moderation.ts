import { reportDialogAtom } from "@/atoms/dialog-targets";
import { atom } from "jotai";
import { atomFamily } from "jotai-family";
import { atomEffect } from "jotai-effect";
import {
  atomWithInfiniteQuery,
  atomWithMutation,
  atomWithQuery,
  queryClientAtom,
} from "jotai-tanstack-query";
import type { MutationOptions, QueryClient } from "@tanstack/react-query";
import {
  banUser,
  blockUser,
  checkAppeal,
  openAppeal,
  removePost,
  report,
  resolveModerationCase,
  restorePost,
  reviewAppeal,
  setUserRole,
  suspendUser,
  unbanUser,
  unblockUser,
} from "@/api/generated/api";
import type {
  CheckAppealBody,
  OpenAppealBody,
  ReportBody,
  ResolveModerationCaseBody,
  ReviewAppealBody,
  SetUserRoleBody,
  SuspendUserBody,
} from "@/api/generated/model";
import { dropFollowedGamePlayer, FOLLOW_CACHE_KEYS } from "@/lib/follow-cache";
import { POST_CACHE_KEYS } from "@/lib/post-cache";
import {
  appealPreviewQueryOptions,
  auditLogQueryOptions,
  blockedUsersKeyPrefix,
  blockedUsersQueryOptions,
  type CaseRef,
  followedGamePlayersKeyPrefix,
  followRequestsQueryKeyPrefix,
  isMessageQueryKey,
  moderationAuditLogKeyPrefix,
  moderationCaseKeyPrefix,
  moderationCaseQueryOptions,
  moderationCaseReportsQueryOptions,
  moderationQueueKeyPrefix,
  moderationQueueQueryOptions,
  moderationTeamKeyPrefix,
  moderationUserSearchKeyPrefix,
  notificationsQueryKeyPrefix,
  notificationUnreadCountQueryKeyPrefix,
  searchTypeaheadQueryKeyPrefix,
  teamQueryOptions,
  teamSearchQueryOptions,
} from "@/lib/query-definitions";
import { debounceMs } from "@/lib/debounce";
import { protectedProductReadyAtom } from "@/atoms/query-readiness";
import { store } from "@/lib/store";
import { isSignedInAtom } from "@/atoms/session";

/**
 * Types a REST mutation's error as `Error` — a bare options object would infer
 * `{}` and hide `.message` from the dialogs' error lines.
 */
function restMutation<TData, TVariables>(options: MutationOptions<TData, Error, TVariables>) {
  return options;
}

/**
 * A reference to a moderation case target — what the queue rows hold, what the
 * dialogs carry, and the path of
 * `GET /api/v1/moderation/cases/{targetType}/{targetId}`.
 */
export type { CaseRef } from "@/lib/query-definitions";

/** Encodes a case ref into a family key — the id LAST, so it may contain the delimiter (same layout as `encode` in `atoms/post-feed.ts`). */
export const encodeCaseKey = (ref: CaseRef): string => `${ref.targetType}|${ref.targetId}`;

/** Decodes a case family key back into a ref — the inverse of {@link encodeCaseKey}. */
export const decodeCaseKey = (key: string): CaseRef => {
  const [targetType = "post", ...rest] = key.split("|");
  return {
    // SAFETY: encodeCaseKey only ever writes the two literal target types.
    targetType: targetType as CaseRef["targetType"],
    targetId: rest.join("|"),
  };
};

/** One moderation queue; its cached pages are cleared with the QueryClient at sign-out. */
export const moderationQueueAtom = atomWithInfiniteQuery((get) => ({
  ...moderationQueueQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

/**
 * What the queue's header reads: how many cases are loaded, how many of them
 * carry an open appeal, and whether the server has more behind the cursor.
 *
 * Derived rather than computed in the view because the page header and the
 * queue list both want it, and a derived atom keeps the two off a second
 * `.pages.flatMap` that could drift. `loaded`/`hasMore` are deliberately
 * named for what they are — the queue is keyset-paginated, so this counts the
 * pages fetched so far, never a server-side total.
 */
export interface QueueSummary {
  /** Cases in the pages fetched so far. */
  loaded: number;
  /**
   * Open appeals across those cases — appeals, not cases carrying one: a
   * single target can have two open at once (one per control family), and
   * both are someone waiting on a reply.
   */
  appeals: number;
  /** Whether the server has at least one more page. */
  hasMore: boolean;
}

/** The queue's headline numbers — see {@link QueueSummary}. */
export const moderationQueueSummaryAtom = atom<QueueSummary>((get) => {
  const queue = get(moderationQueueAtom);
  const cases = queue.data?.pages.flatMap((page) => page.items) ?? [];
  return {
    loaded: cases.length,
    appeals: cases.reduce((total, item) => total + item.appeals.length, 0),
    hasMore: queue.hasNextPage,
  };
});

/** One audit log; its cached pages are cleared with the QueryClient at sign-out. */
export const auditLogAtom = atomWithInfiniteQuery((get) => ({
  ...auditLogQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

/**
 * One query atom per case. Keyed on the case ref (encoded) so the queue rows
 * that open the case dialog and the dialog's own refetch share a single
 * observer — an action invalidating `moderationCaseKeyPrefix` refreshes exactly
 * the open case.
 */
const caseFamily = atomFamily((key: string) =>
  atomWithQuery((get) => ({
    ...moderationCaseQueryOptions(decodeCaseKey(key)),
    enabled: get(protectedProductReadyAtom),
  })),
);

/** The query atom for one moderation case — components read this, not the family. */
export const caseAtom = (ref: CaseRef) => caseFamily(encodeCaseKey(ref));

/**
 * The reports past the ones the case opens with. Disabled, so nothing loads
 * (or reloads) them but the "Load more reports" button's `fetchNextPage`.
 */
const caseReportsFamily = atomFamily((key: string) =>
  atomWithInfiniteQuery((get) => ({
    ...moderationCaseReportsQueryOptions(decodeCaseKey(key), get(caseFamily(key)).data),
    enabled: false,
  })),
);

/** The query atom for one case's further reports. */
export const caseReportsAtom = (ref: CaseRef) => caseReportsFamily(encodeCaseKey(ref));

/** The moderation team roster, for the staff-only Team tab. */
export const teamAtom = atomWithQuery((get) => ({
  ...teamQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

/** The value shown in the Team tab's account-lookup field — written on every keystroke. */
export const teamSearchInputAtom = atom("");

/** The value the lookup runs against — lags {@link teamSearchInputAtom} by `debounceMs`. */
export const debouncedTeamSearchAtom = atom("");

// Module-scoped rather than store-scoped, for the same reason as the
// SearchBox's timer in `atoms/search.ts` and safe on the same terms: the Team
// tab is one mount inside the moderation page, so at most one debounce is
// ever pending.
let teamSearchTimer: ReturnType<typeof setTimeout> | undefined;

/**
 * The one entry point for typing into the Team tab's lookup. Writes the field
 * immediately; the query behind the results follows once typing has been
 * still for `debounceMs` — the same delay as the header search box, read from
 * it so the two fields cannot drift apart.
 */
export const setTeamSearchAtom = atom(null, (_get, set, q: string) => {
  set(teamSearchInputAtom, q);
  // Canonicalised here for the same reasons as `setSearchQueryAtom`: the
  // route trims its own input, so equivalent queries should share one
  // cache key and whitespace alone should stay disabled rather than becoming
  // a request the server must reject.
  const normalized = q.trim();
  clearTimeout(teamSearchTimer);
  teamSearchTimer = setTimeout(() => set(debouncedTeamSearchAtom, normalized), debounceMs);
});

/** Clears the pending debounce and both lookup values — the Team tab's unmount. */
export const resetTeamSearchAtom = atom(null, (_get, set) => {
  clearTimeout(teamSearchTimer);
  set(teamSearchInputAtom, "");
  set(debouncedTeamSearchAtom, "");
});

/**
 * The accounts matching the Team tab's lookup, whatever role they hold —
 * where a promotion starts, since the roster only lists accounts that already
 * have one (issue #145).
 *
 * A single atom rather than a family, like `typeaheadAtom`: the lookup is one
 * string, so there is nothing to key on, and `atomWithQuery` rebuilds the key
 * whenever the debounced value changes.
 */
export const teamSearchAtom = atomWithQuery((get) => {
  const base = teamSearchQueryOptions(get(debouncedTeamSearchAtom));
  return { ...base, enabled: get(protectedProductReadyAtom) && (base.enabled ?? true) };
});

/**
 * The viewer's blocked users, newest block first — what the settings page's
 * "Blocked users" section renders. Not a family: one list per viewer, wiped
 * with the QueryClient on sign-out like every other non-family query.
 */
export const blockedUsersAtom = atomWithQuery((get) => ({
  ...blockedUsersQueryOptions(),
  enabled: get(protectedProductReadyAtom),
}));

/**
 * Which moderation case dialog is open, app-wide — at most one. Same
 * identity-holding reasoning as `followListDialogAtom` in `atoms/user-list.ts`:
 * the queue view renders the dialog conditionally off this value, so there is
 * no per-instance boolean to reconcile.
 */
export const caseDialogAtom = atom<CaseRef | null>(null);

/** Which set-role dialog is open: the team member whose role is changing, or null. */
export const setRoleDialogAtom = atom<{
  userId: string;
  handle: string;
  currentRole: string;
} | null>(null);

/** The suspension length the case dialog offers first: 24 hours. */
export const DEFAULT_SUSPENSION_SECONDS = 24 * 60 * 60;

/** The selected report reason in the report dialog — reset whenever it opens. */
export const reportReasonAtom = atom("");

/** The reason attached to a post removal, shown to the author in the stub. */
export const caseRemoveReasonAtom = atom("");

/** The moderator's optional note on a dismissal. */
export const caseDismissNoteAtom = atom("");

/** The reason attached to a suspension, shown to the user in their email. */
export const caseSuspendReasonAtom = atom("");

/** The suspension length in seconds, one of the preset durations. */
export const caseSuspendDurationAtom = atom(DEFAULT_SUSPENSION_SECONDS);

/** The reason attached to a ban, shown to the user in their email. */
export const caseBanReasonAtom = atom("");

/**
 * The moderator's optional note on an appeal review, one draft per appeal.
 * Keyed by appeal id because a case can carry two open appeals at once (one
 * per control family), and each is reviewed with its own note — a single
 * shared draft would submit whichever text happened to be typed last with
 * whichever decision was clicked first. The draft itself derives nothing from
 * the id, so the initializer takes none: the family exists purely to give
 * each appeal its own instance.
 */
export const caseReviewNoteFamily = atomFamily(() => atom(""));

/** The role picked in the set-role dialog — "" until one is chosen. */
export const roleSelectAtom = atom("");

/** The appeal page's draft text — reset on successful submission and at sign-out. */
export const appealReasonAtom = atom("");

/**
 * Resets the case-dialog form fields whenever the open case changes. The
 * dialog is conditionally mounted per case (see `caseDialogAtom`), so this
 * runs once per open — the same mount-time-effect pattern as the reactions
 * mounted with `useAtomValue` elsewhere.
 */
export const resetCaseFormEffect = atomEffect((get, set) => {
  get(caseDialogAtom);
  set(caseRemoveReasonAtom, "");
  set(caseDismissNoteAtom, "");
  set(caseSuspendReasonAtom, "");
  set(caseSuspendDurationAtom, DEFAULT_SUSPENSION_SECONDS);
  set(caseBanReasonAtom, "");
  // The review-note drafts are keyed per appeal; a case change orphans all of
  // them, so every existing entry is cleared rather than one named slot.
  for (const appealId of caseReviewNoteFamily.getParams()) {
    set(caseReviewNoteFamily(appealId), "");
  }
});

/** Resets the report dialog's reason when a new target is picked. */
export const resetReportFormEffect = atomEffect((get, set) => {
  get(reportDialogAtom);
  set(reportReasonAtom, "");
});

/** Resets the set-role dialog's pick when a new member is chosen. */
export const resetRoleFormEffect = atomEffect((get, set) => {
  get(setRoleDialogAtom);
  set(roleSelectAtom, "");
});

/**
 * Refetches every moderation query the queue, case and audit views read —
 * every audit-writing action must show up in the audit log (`logAction` is
 * the one writer of `moderation_action` rows), and every action here changes
 * the queue or the open case. The prefix keys cover the family entries.
 */
function invalidateModerationQueries(queryClient: QueryClient): void {
  void queryClient.invalidateQueries({ queryKey: moderationQueueKeyPrefix });
  void queryClient.invalidateQueries({ queryKey: moderationCaseKeyPrefix });
  void queryClient.invalidateQueries({ queryKey: moderationAuditLogKeyPrefix });
}

/**
 * Every cache whose content `visibility.ts`'s predicate filters — the
 * surfaces where a banned account (`effectivelyBanned`) or a blocked pair
 * (either direction) disappears: feeds, threads, search, typeahead, follow
 * lists, and the profile being viewed. Block/unblock change the block half of
 * the predicate; ban/suspend/unban change the ban half — two relationship
 * kinds, one set of surfaces, so one sweep is what stops them drifting again
 * (issue #50). `listBlocked` rides along: it is the viewer's
 * block-relationship list, changed only by block/unblock, and the refetch a
 * ban triggers returns identical data — but keeping it inside the sweep is
 * the only thing that stops the block side from forking off the helper.
 *
 * The list is composed rather than re-listed: every one of these surfaces is
 * owned by `post-cache.ts` or `follow-cache.ts` (they hold the same cached
 * shapes this predicate filters), so pointing at their inventories keeps the
 * two copies from drifting apart (issue #127) — when one of those modules
 * gains a cache, this sweep gains it too. Only the surfaces no cache module
 * lists — typeahead suggestions, the block list itself, the followed people on
 * a game's page, follow requests, and notifications with their badge — are
 * listed here. Private messages are swept beside the list: their keys embed ids,
 * so only a predicate matches them all.
 */
const VISIBILITY_CACHE_KEYS = [
  ...POST_CACHE_KEYS,
  ...FOLLOW_CACHE_KEYS,
  searchTypeaheadQueryKeyPrefix,
  blockedUsersKeyPrefix,
  followedGamePlayersKeyPrefix,
  followRequestsQueryKeyPrefix,
  notificationsQueryKeyPrefix,
  notificationUnreadCountQueryKeyPrefix,
];

function invalidateVisibilityCaches(queryClient: QueryClient): void {
  for (const queryKey of VISIBILITY_CACHE_KEYS) {
    void queryClient.invalidateQueries({ queryKey });
  }
  void queryClient.invalidateQueries({
    predicate: ({ queryKey }) => isMessageQueryKey(queryKey),
  });
}

/**
 * Every cache a post removal/restore rewrites. Shared by the removal, restore,
 * and appeal-overturn paths so they cannot drift apart — an appeal overturn
 * that restores a post must sweep the same surfaces as the removal's inverse.
 */
function invalidatePostCaches(queryClient: QueryClient): void {
  for (const queryKey of POST_CACHE_KEYS) {
    void queryClient.invalidateQueries({ queryKey });
  }
}

/** Reports a post or user for one of the stable reason codes (issue #38). */
export const reportAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: (body: ReportBody) => report(body),
    onSuccess: () => {
      // A report writes `report` rows, not `moderation_action` rows — it
      // moves the queue (a new case, or a resolved one reopens) and any
      // open case dialog's report list, so the reporter's own views must
      // refetch (issue #50). The audit-log refetch the shared sweep also
      // triggers is a no-op: no audit row was written.
      invalidateModerationQueries(queryClient);
    },
  });
});

/** Blocks a user: their posts leave the viewer's feeds and both follows are severed. */
export const blockAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: ({ userId }: { userId: string }) => blockUser(userId),
    onSuccess: (_result, { userId }) => {
      dropFollowedGamePlayer(queryClient, userId);
      invalidateVisibilityCaches(queryClient);
    },
  });
});

/** Unblocks a user — the mirror of {@link blockAtom}, same cache sweep. */
export const unblockAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: ({ userId }: { userId: string }) => unblockUser(userId),
    onSuccess: () => invalidateVisibilityCaches(queryClient),
  });
});

/** Removes a post and stamps its open reports `actioned`. */
export const removePostAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: ({ postId, reason }: { postId: string; reason: string }) =>
      removePost(postId, { reason }),
    onSuccess: () => {
      // The tombstone rewrites the post for every viewer (content nulls, the
      // stub appears), so every cached copy in feeds, threads and post search
      // must refetch.
      invalidatePostCaches(queryClient);
      invalidateModerationQueries(queryClient);
    },
  });
});

/** Restores a removed post — the removal's own inverse, and the appeal-overturn path. */
export const restorePostAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: ({ postId }: { postId: string }) => restorePost(postId, {}),
    onSuccess: () => {
      invalidatePostCaches(queryClient);
      invalidateModerationQueries(queryClient);
    },
  });
});

/** Resolves a case without acting on the target: stamps reports, emails reporters. */
export const resolveAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: ({ targetType, targetId, ...body }: ResolveModerationCaseBody & CaseRef) =>
      resolveModerationCase(targetType, targetId, body),
    onSuccess: () => invalidateModerationQueries(queryClient),
  });
});

/** Suspends a user for a set duration, ending their sessions. */
export const suspendUserAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: ({ userId, ...body }: SuspendUserBody & { userId: string }) =>
      suspendUser(userId, body),
    onSuccess: () => {
      invalidateModerationQueries(queryClient);
      // The suspension hides the target from every viewer (`effectivelyBanned`
      // in visibility.ts), not just the acting moderator — so their own
      // feeds and follow caches need the same sweep a block runs (issue #50).
      invalidateVisibilityCaches(queryClient);
    },
  });
});

/** Bans a user indefinitely (staff). */
export const banUserAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: ({ userId, reason }: { userId: string; reason: string }) =>
      banUser(userId, { reason }),
    onSuccess: () => {
      invalidateModerationQueries(queryClient);
      // A ban is `effectivelyBanned` app-wide — the same predicate family a
      // block flips, so the same sweep (issue #50).
      invalidateVisibilityCaches(queryClient);
    },
  });
});

/** Lifts a suspension or ban (staff). */
export const unbanUserAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: ({ userId }: { userId: string }) => unbanUser(userId, {}),
    onSuccess: () => {
      invalidateModerationQueries(queryClient);
      // Lifting the sentence brings the content back app-wide — the inverse
      // of the ban sweep (issue #50).
      invalidateVisibilityCaches(queryClient);
    },
  });
});

/** Changes a team member's role (rank-checked by the server). */
export const setRoleAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: ({ userId, role }: SetUserRoleBody & { userId: string }) =>
      setUserRole(userId, { role }),
    onSuccess: () => {
      // The roster changes with the role; so does any lookup result showing
      // the role that just changed, which is where a promotion is picked from
      // in the first place. The swing is itself an audit row, so the shared
      // moderation sweep covers the log (issue #50).
      void queryClient.invalidateQueries({ queryKey: moderationTeamKeyPrefix });
      void queryClient.invalidateQueries({ queryKey: moderationUserSearchKeyPrefix });
      invalidateModerationQueries(queryClient);
    },
  });
});

/**
 * Encodes an appeal identifier into a family key — the kind FIRST and the
 * value last, so a value containing the delimiter still round-trips (the same
 * layout, for the same reason, as {@link encodeCaseKey}).
 */
export const encodeAppealKey = (identifier: { token?: string; postId?: string }): string =>
  identifier.token ? `token|${identifier.token}` : `postId|${identifier.postId ?? ""}`;

function decodeAppealKey(key: string): CheckAppealBody {
  const separator = key.indexOf("|");
  const value = key.slice(separator + 1);
  return key.slice(0, separator) === "token" ? { token: value } : { postId: value };
}

/**
 * Whether this appeal would be accepted, asked before the form appears so that
 * nobody writes one for a dead link. It needs no session, like the submit.
 *
 * Asked once per visit. A retry would keep the form hidden, and a second answer
 * would take it away from someone typing in it. `networkMode: "always"` makes
 * an offline check fail at once instead of waiting, and also turns off the
 * refetch on reconnect.
 */
export const appealCheckFamily = atomFamily((key: string) =>
  atomWithQuery(() => {
    const identifier = decodeAppealKey(key);
    return {
      queryKey: ["appealCheck", key],
      queryFn: ({ signal }) => checkAppeal(identifier, { signal }),
      enabled: Boolean(identifier.token || identifier.postId),
      retry: false,
      networkMode: "always",
      refetchOnWindowFocus: false,
    };
  }),
);

/**
 * The removed post behind one appeal identifier — what the appeal page renders
 * above its form.
 *
 * A family rather than a single atom because each appeal has its own query:
 * module-scope atoms take no parameters, and the page can be navigated from
 * one identifier to another. Signed-in state is read inside the atom so the
 * query starts itself the moment a session resolves, rather than staying
 * disabled from whatever was true at mount.
 */
export const appealPreviewFamily = atomFamily((key: string) =>
  atomWithQuery((get) => {
    const base = appealPreviewQueryOptions(decodeAppealKey(key), get(isSignedInAtom));
    return { ...base, enabled: get(protectedProductReadyAtom) && (base.enabled ?? true) };
  }),
);

/**
 * Opens an appeal — the app's one public surface, via capability token or a
 * signed-in removed post's stub.
 */
export const appealOpenAtom = atomWithMutation((get) => {
  const queryClient = get(queryClientAtom);
  return restMutation({
    mutationFn: (body: OpenAppealBody) => openAppeal(body),
    onSuccess: () => {
      // The queue merges open appeals, so a successful submission must refetch
      // it (a no-op for a signed-out submitter with nothing mounted).
      void queryClient.invalidateQueries({ queryKey: moderationQueueKeyPrefix });
    },
  });
});

/**
 * Clears the appeal draft once a submission succeeds — the same
 * mount-time-effect pattern as the dialog resets above, consumed with
 * `useAtomValue`. The reset lives here rather than in `appealOpenAtom.onSuccess`
 * because that callback is handed only a Getter and cannot `set`; an
 * `atomEffect` runs inside the active Provider store, so the write lands where
 * the mutation ran (a module-scope `store.set` would miss a non-app Provider).
 * `isSuccess` is reset by the card's own remount on identifier change, so the
 * effect does not re-fire into a fresh form.
 */
export const resetAppealReasonEffect = atomEffect((get, set) => {
  if (get(appealOpenAtom).isSuccess) {
    set(appealReasonAtom, "");
  }
});

/**
 * Reviews one appeal: upholds the action or overturns it, each with its own
 * inverse + email. One mutation instance per appeal id — a case can carry two
 * open appeals at once, and a single shared slot would light every section's
 * pending/success/error state the moment any one of them was reviewed. The id
 * is also the mutation key, so each appeal's review is an identifiable entry
 * to the QueryClient rather than one anonymous slot.
 */
export const appealReviewFamily = atomFamily((appealId: string) =>
  atomWithMutation((get) => {
    const queryClient = get(queryClientAtom);
    return restMutation({
      mutationKey: ["moderation", "appealReview", appealId],
      mutationFn: ({ appealId: id, ...body }: ReviewAppealBody & { appealId: string }) =>
        reviewAppeal(id, body),
      onSuccess: () => {
        // An overturn reverses one of three actions, and the result only says
        // "overturned" — not which — so sweep the union of the three inverses'
        // surfaces: a post removal (content comes back → post surfaces), a
        // suspension/ban (the user's content comes back app-wide → the full
        // visibility sweep), or a role change (the roster changes → team).
        invalidateVisibilityCaches(queryClient);
        void queryClient.invalidateQueries({ queryKey: moderationTeamKeyPrefix });
        invalidateModerationQueries(queryClient);
      },
    });
  }),
);

/**
 * Removes every entry the moderation families have created, and closes the
 * dialogs and empties the drafts that belong to whoever signed out — part of
 * the sign-out sweep (see `atoms/session-teardown.ts`), run while nothing is
 * mounted against them.
 */
export function clearModerationFamilies(): void {
  store.set(caseDialogAtom, null);
  store.set(setRoleDialogAtom, null);
  store.set(roleSelectAtom, "");
  store.set(caseRemoveReasonAtom, "");
  store.set(caseDismissNoteAtom, "");
  store.set(caseSuspendReasonAtom, "");
  store.set(caseSuspendDurationAtom, DEFAULT_SUSPENSION_SECONDS);
  store.set(caseBanReasonAtom, "");
  store.set(reportReasonAtom, "");
  store.set(appealReasonAtom, "");
  store.set(resetTeamSearchAtom);
  for (const key of caseFamily.getParams()) caseFamily.remove(key);
  for (const key of caseReportsFamily.getParams()) caseReportsFamily.remove(key);
  for (const key of caseReviewNoteFamily.getParams()) caseReviewNoteFamily.remove(key);
  for (const key of appealReviewFamily.getParams()) appealReviewFamily.remove(key);
  // These two are keyed on the appeal, not on who asked: a kept entry would show
  // the last viewer's removed post to the next one.
  for (const key of appealPreviewFamily.getParams()) appealPreviewFamily.remove(key);
  for (const key of appealCheckFamily.getParams()) appealCheckFamily.remove(key);
}
