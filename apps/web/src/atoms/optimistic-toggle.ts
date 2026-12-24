import { atom, type Getter } from "jotai";
import { atomFamily } from "jotai-family";
import { atomWithMutation, queryClientAtom } from "jotai-tanstack-query";

/** What one kind of toggle (like, follow, …) does for one entity. */
interface OptimisticToggle<Result> {
  /**
   * The state on screen, read from the cache rather than a prop: a prop is a
   * render-time snapshot, so a burst of clicks would all see the same starting
   * value and resolve to the same direction.
   */
  isOn: () => boolean;
  request: (on: boolean) => Promise<Result>;
  /** Shows the click before the server answers it, and returns how to undo that. */
  patch: (on: boolean) => () => void;
  /** Shows the server's answer. */
  reconcile: (result: Result) => void;
}

/**
 * The write-only actions behind an on/off button that flips before the server
 * answers, one per entity. `useSetAtom` gives a component the action without
 * subscribing it to the request's status: the flip *is* the feedback.
 *
 * Clicks on one entity share a scope, so TanStack sends them one at a time: the
 * server applies them in the order they were made, and its answers arrive in
 * that order too. Two entities, or a like and a bookmark on the same post, have
 * no such order and run at the same time.
 *
 * Nothing is reconciled or undone while a newer click still waits, so the
 * button never flickers through a state the user has already left. Once the
 * newest click is answered, the refused ones are undone, newest first, back to
 * the last state the server confirmed. Undoing each click as its own refusal
 * lands would instead restore what was on screen when it was made, which can be
 * an earlier click the server refused as well.
 *
 * All of it lives in mutation-level callbacks. Nothing ever mounts the mutation
 * atom, and query-core runs the callbacks passed to a single `mutate()` only
 * while its observer has listeners, so a rollback there would silently never run.
 */
export function optimisticToggleFamily<Result>(
  kind: string,
  setup: (get: Getter, id: string) => OptimisticToggle<Result>,
) {
  return atomFamily((id: string) => {
    const toggleAtom = atom((get) => setup(get, id));

    const mutationAtom = atomWithMutation<Result, boolean>((get) => {
      const queryClient = get(queryClientAtom);
      const { request, patch, reconcile } = get(toggleAtom);
      const mutationKey = [kind, id];
      // Undoes each click made since the last confirmed one, newest first.
      const undos: (() => void)[] = [];
      // The last confirmed answer, until it is on screen.
      let confirmed: Result | undefined;

      return {
        mutationKey,
        scope: { id: `${kind}:${id}` },
        mutationFn: request,

        // Runs synchronously inside `mutate()`, ahead of the scope's queue, so
        // a click shows at once even while an older one waits.
        onMutate: (on) => {
          undos.unshift(patch(on));
        },

        onSettled: (result) => {
          // The click being settled still counts as pending. -1 means sign-out
          // emptied the cache: it now belongs to the next viewer.
          const newerClicks = queryClient.isMutating({ mutationKey }) - 1;
          if (result !== undefined) {
            confirmed = result;
            undos.splice(newerClicks);
          }
          if (newerClicks !== 0) return;

          for (const undo of undos.splice(0)) undo();
          if (confirmed !== undefined) reconcile(confirmed);
          confirmed = undefined;
        },
      };
    });

    return atom(null, (get) => {
      get(mutationAtom).mutate(!get(toggleAtom).isOn());
    });
  });
}
