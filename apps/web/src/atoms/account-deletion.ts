import { atomWithMutation } from "jotai-tanstack-query";
import { orpc } from "@/lib/orpc";

/**
 * Starts self-serve deletion: emails a confirmation link, or says the account
 * may confirm now (no deliverable email, fresh web sign-in) or must sign in again.
 */
export const requestAccountDeletionAtom = atomWithMutation(() =>
  orpc.account.requestDeletion.mutationOptions(),
);

/** Deletes the account, with the emailed token or from a fresh sign-in. */
export const confirmAccountDeletionAtom = atomWithMutation(() =>
  orpc.account.confirmDeletion.mutationOptions(),
);
