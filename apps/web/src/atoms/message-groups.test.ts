import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { installTestRestFetch } from "@/api/rest-client";
import { groupCommandAtom } from "@/atoms/message-groups";
import type { GroupCommand } from "@/atoms/message-groups";
import { setTestSession, signedInSession } from "@/test/auth-fixture";
import { queryClient } from "@/lib/query-client";
import { sessionAtom } from "@/atoms/session";
import { store } from "@/lib/store";
import { messageThreadQueryOptions } from "@/lib/query-definitions";

/**
 * Each group command is one REST call (plan 005 area 6); the table is the
 * method/path/body contract the server's routes answer.
 */

const VIEWER = "viewer-1";
const GROUP = "00000000-0000-4000-8000-000000000001";

type GroupBody = { name?: string; recipientIds?: string[]; confirmBlocked?: boolean };
const send = vi.fn<(method: string, url: string, body?: GroupBody) => Promise<object>>();
installTestRestFetch((url: string, options: RequestInit = {}) => {
  // SAFETY: the generated group operations send their JSON body as text.
  const body = options.body ? (JSON.parse(options.body as string) as GroupBody) : undefined;
  return send(options.method ?? "GET", url, body);
});

let unsubscribeSession: () => void = () => {};

beforeEach(() => {
  setTestSession(signedInSession({ id: VIEWER }));
  unsubscribeSession = store.sub(sessionAtom, () => {});
  send.mockReset();
  send.mockResolvedValue({ conversationId: GROUP, requiresConfirmation: false });
});

afterEach(() => {
  unsubscribeSession();
  queryClient.clear();
});

const commands: Array<[GroupCommand, string, string, GroupBody | undefined]> = [
  [
    { action: "create", name: "Crew", recipientIds: ["u-2", "u-3"] },
    "POST",
    "/api/v1/groups",
    { name: "Crew", recipientIds: ["u-2", "u-3"] },
  ],
  [
    { action: "rename", conversationId: GROUP, name: "Team" },
    "PATCH",
    `/api/v1/groups/${GROUP}`,
    { name: "Team" },
  ],
  [
    { action: "invite", conversationId: GROUP, userId: "u-2" },
    "PUT",
    `/api/v1/groups/${GROUP}/invitations/u-2`,
    undefined,
  ],
  [
    { action: "join", conversationId: GROUP },
    "PUT",
    `/api/v1/groups/${GROUP}/members/me`,
    { confirmBlocked: false },
  ],
  [
    { action: "join", conversationId: GROUP, confirmBlocked: true },
    "PUT",
    `/api/v1/groups/${GROUP}/members/me`,
    { confirmBlocked: true },
  ],
  [
    { action: "leave", conversationId: GROUP },
    "DELETE",
    `/api/v1/groups/${GROUP}/members/me`,
    undefined,
  ],
  [
    { action: "remove", conversationId: GROUP, userId: "u-2" },
    "DELETE",
    `/api/v1/groups/${GROUP}/members/u-2`,
    undefined,
  ],
];

it.each(commands)("%j is one %s %s", async (command, method, url, body) => {
  await store.get(groupCommandAtom).mutateAsync(command);
  expect(send).toHaveBeenCalledExactlyOnceWith(method, url, body);
});

it("leaving erases the group's cached thread instead of refetching it", async () => {
  const key = messageThreadQueryOptions(GROUP).queryKey;
  queryClient.setQueryData(key, {
    pages: [
      {
        conversationId: GROUP,
        lastReadAt: null,
        hidden: false,
        group: null,
        user: null,
        items: [],
        nextCursor: null,
      },
    ],
    pageParams: [undefined],
  });

  await store.get(groupCommandAtom).mutateAsync({ action: "leave", conversationId: GROUP });

  expect(queryClient.getQueryData(key)).toBeUndefined();
});
