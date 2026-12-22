import { atomWithMutation, queryClientAtom } from "jotai-tanstack-query";
import {
  createGroup,
  inviteToGroup,
  joinGroup,
  leaveGroup,
  removeGroupMember,
  renameGroup,
} from "@/api/generated/api";
import { isMessageQueryKey, messageThreadKeyPrefix } from "@/lib/query-definitions";
import { viewerIdAtom } from "@/atoms/session";
import { messageDraftKey, revokeMessageAccess, setMessageDraft } from "@/atoms/messages";
import { clearVideoDraft } from "@/atoms/video-upload";

/** One group command, with viewer-owned completion just like direct-message mutations. */
export type GroupCommand =
  | { action: "create"; name: string; recipientIds: string[] }
  | { action: "invite"; conversationId: string; userId: string }
  | { action: "join"; conversationId: string; confirmBlocked?: boolean }
  | { action: "rename"; conversationId: string; name: string }
  | { action: "leave"; conversationId: string }
  | { action: "remove"; conversationId: string; userId: string };

export const groupCommandAtom = atomWithMutation<
  { conversationId: string; requiresConfirmation?: boolean },
  GroupCommand,
  Error,
  { viewerId: string | undefined }
>((get) => {
  const queryClient = get(queryClientAtom);
  return {
    mutationFn: async (
      command: GroupCommand,
    ): Promise<{ conversationId: string; requiresConfirmation?: boolean }> => {
      switch (command.action) {
        case "create":
          return createGroup({ name: command.name, recipientIds: command.recipientIds });
        case "invite":
          return inviteToGroup(command.conversationId, command.userId);
        case "join":
          return joinGroup(command.conversationId, {
            confirmBlocked: command.confirmBlocked ?? false,
          });
        case "rename":
          return renameGroup(command.conversationId, { name: command.name });
        case "leave":
          return leaveGroup(command.conversationId);
        case "remove":
          return removeGroupMember(command.conversationId, command.userId);
      }
    },
    onMutate: () => ({ viewerId: get(viewerIdAtom) }),
    onSuccess: (result, command, context) => {
      if (
        !context?.viewerId ||
        get(viewerIdAtom) !== context.viewerId ||
        result.requiresConfirmation
      )
        return;
      if (
        command.action === "leave" ||
        (command.action === "remove" && command.userId === context.viewerId)
      ) {
        clearGroupDraft(result.conversationId);
        void queryClient.resetQueries({ queryKey: messageThreadKeyPrefix(result.conversationId) });
      }
      void queryClient.invalidateQueries({
        predicate: (query) => isMessageQueryKey(query.queryKey),
      });
    },
  };
});

export function clearGroupDraft(conversationId: string) {
  revokeMessageAccess();
  const key = messageDraftKey({ conversationId });
  setMessageDraft(key, "");
  clearVideoDraft(`message:${key}`);
}
