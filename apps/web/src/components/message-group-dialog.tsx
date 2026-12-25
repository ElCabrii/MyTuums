import { useId, useState } from "react";
import { useAtomValue } from "jotai";
import { useNavigate } from "@tanstack/react-router";
import { Users, X } from "lucide-react";
import { GROUP_MEMBER_LIMIT, GROUP_NAME_MAX_LENGTH } from "@my-tuums/api/constants";
import { isReadableName } from "@my-tuums/auth/rules";
import { hideConversationAtom } from "@/atoms/messages";
import { groupCommandAtom, type GroupCommand } from "@/atoms/message-groups";
import { typeaheadQueryAtomFamily } from "@/atoms/search";
import { viewerIdAtom } from "@/atoms/session";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { UserAvatar } from "@/components/user-avatar";
import { LoadErrorAlert } from "@/components/load-error-alert";
import { ResponsiveDialogContent } from "@/components/responsive-dialog-content";
import { Dialog, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { localizeApiError } from "@/lib/api-error-message";
import { isComposing } from "@/lib/ime";
import { rowAction } from "@/lib/row-action";
import type { ConversationItem, SearchTypeahead } from "@/lib/api-types";
import { m } from "@/paraglide/messages.js";

type Person = SearchTypeahead["users"][number];
type Group = NonNullable<ConversationItem["group"]>;

export function CreateGroupButton() {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        <Users aria-hidden="true" />
        {m.groups_create()}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        {open && <GroupEditor onClose={() => setOpen(false)} />}
      </Dialog>
    </>
  );
}

export function GroupDetailsButton({
  conversationId,
  group,
}: {
  conversationId: string;
  group: Group;
}) {
  const [open, setOpen] = useState(false);
  return (
    <>
      <Button variant="outline" size="sm" onClick={() => setOpen(true)}>
        {m.groups_details({ count: group.members.length })}
      </Button>
      <Dialog open={open} onOpenChange={setOpen}>
        {open && (
          <GroupEditor
            conversationId={conversationId}
            group={group}
            onClose={() => setOpen(false)}
          />
        )}
      </Dialog>
    </>
  );
}

function GroupEditor({
  conversationId,
  group,
  onClose,
}: {
  conversationId?: string;
  group?: Group;
  onClose: () => void;
}) {
  const [name, setName] = useState(group?.name ?? "");
  const [selected, setSelected] = useState<Person[]>([]);
  const [error, setError] = useState<string | null>(null);
  const [removeId, setRemoveId] = useState<string | null>(null);
  /** Undefined until the first ask; false once the question was cancelled. */
  const [leaving, setLeaving] = useState<boolean>();
  const command = useAtomValue(groupCommandAtom);
  const hide = useAtomValue(hideConversationAtom);
  const viewerId = useAtomValue(viewerIdAtom);
  const navigate = useNavigate();
  const removing = group?.members.find((member) => member.id === removeId);
  const run = (next: GroupCommand, onSuccess: (result: { conversationId: string }) => void) => {
    setError(null);
    command.mutate(next, { onError: () => setError(m.groups_action_error()), onSuccess });
  };
  const goToInbox = () => {
    onClose();
    void navigate({ to: "/messages" });
  };
  return (
    <ResponsiveDialogContent>
      <DialogHeader>
        <DialogTitle>{group ? m.groups_manage() : m.groups_create()}</DialogTitle>
        <DialogDescription>{m.groups_description({ count: GROUP_MEMBER_LIMIT })}</DialogDescription>
      </DialogHeader>
      <form
        className="space-y-3"
        onSubmit={(event) => {
          event.preventDefault();
          // The API refuses it too, but does not say why.
          if (!isReadableName(name.trim())) setError(m.groups_name_characters());
          else if (conversationId) run({ action: "rename", conversationId, name }, onClose);
          else
            run(
              { action: "create", name, recipientIds: selected.map((person) => person.id) },
              (result) => {
                onClose();
                void navigate({
                  to: "/messages/$conversationId",
                  params: { conversationId: result.conversationId },
                });
              },
            );
        }}
      >
        <Label htmlFor="group-name">{m.groups_name()}</Label>
        <Input
          id="group-name"
          value={name}
          onChange={(event) => setName(event.target.value)}
          maxLength={GROUP_NAME_MAX_LENGTH}
          required
        />
        {!group && (
          <>
            <PeoplePicker
              exclude={[viewerId ?? "", ...selected.map((person) => person.id)]}
              disabled={selected.length >= GROUP_MEMBER_LIMIT - 1}
              onSelect={(person) => setSelected([...selected, person])}
            />
            <div className="flex flex-wrap gap-2">
              {selected.map((person) => (
                <Button
                  type="button"
                  variant="secondary"
                  size="sm"
                  className="max-w-full"
                  key={person.id}
                  onClick={() => setSelected(selected.filter((item) => item.id !== person.id))}
                  aria-label={m.groups_unselect({ name: person.name })}
                >
                  <span className="truncate">{person.name}</span>
                  <X aria-hidden="true" />
                </Button>
              ))}
            </div>
          </>
        )}
        <Button
          type="submit"
          disabled={command.isPending || !name.trim() || (!group && !selected.length)}
        >
          {group ? m.groups_save() : m.groups_create_submit()}
        </Button>
      </form>
      {group && conversationId && (
        <>
          <ul className="space-y-2">
            {group.members.map((member) => (
              <li key={member.id} className="flex items-center justify-between gap-2">
                <span id={`member-${member.id}`} className="min-w-0 truncate">
                  {member.name}
                  {member.username && (
                    <span className="text-muted-foreground"> @{member.username}</span>
                  )}
                </span>
                {member.id !== viewerId && (
                  <Button
                    {...rowAction(`member-${member.id}`, "remove")}
                    variant="ghost"
                    size="sm"
                    disabled={command.isPending}
                    onClick={() => setRemoveId(member.id)}
                  >
                    {m.groups_remove()}
                  </Button>
                )}
              </li>
            ))}
          </ul>
          {removing && (
            <ConfirmStep
              key={removing.id}
              question={m.groups_remove_person_confirm({ name: nameWithHandle(removing) })}
              action={m.groups_remove()}
              disabled={command.isPending}
              onConfirm={() =>
                run({ action: "remove", conversationId, userId: removing.id }, () =>
                  setRemoveId(null),
                )
              }
              onCancel={() => {
                document.getElementById(`member-${removing.id}-remove`)?.focus();
                setRemoveId(null);
              }}
            />
          )}
          <PeoplePicker
            exclude={group.members.map((member) => member.id)}
            disabled={group.members.length >= GROUP_MEMBER_LIMIT || command.isPending}
            onSelect={(person) =>
              run({ action: "invite", conversationId, userId: person.id }, onClose)
            }
          />
          <Button
            variant="outline"
            disabled={hide.isPending}
            onClick={() => {
              setError(null);
              hide.mutate(
                { conversationId },
                { onError: () => setError(m.groups_action_error()), onSuccess: goToInbox },
              );
            }}
          >
            {m.messages_hide()}
          </Button>
          {leaving ? (
            <ConfirmStep
              question={m.groups_leave_confirm()}
              action={m.groups_leave()}
              disabled={command.isPending}
              onConfirm={() => run({ action: "leave", conversationId }, goToInbox)}
              onCancel={() => setLeaving(false)}
            />
          ) : (
            <Button
              variant="destructive"
              // Cancelling the question draws this button again, and focus comes back to it.
              autoFocus={leaving === false}
              disabled={command.isPending}
              onClick={() => setLeaving(true)}
            >
              {m.groups_leave()}
            </Button>
          )}
        </>
      )}
      {error && (
        <p role="alert" className="text-destructive text-sm">
          {error}
        </p>
      )}
    </ResponsiveDialogContent>
  );
}

/** Display names repeat, handles do not. */
const nameWithHandle = ({ name, username }: Group["members"][number]) =>
  username ? `${name} (@${username})` : name;

/** Stable, so it runs once per question and not on every render. */
const takeFocus = (element: HTMLElement | null) => element?.focus();

/**
 * The question before someone goes. It takes focus when it appears: that reads it
 * out, scrolls to it in a long dialog, and leaves a second Enter with nothing to press.
 */
function ConfirmStep({
  question,
  action,
  disabled,
  onConfirm,
  onCancel,
}: {
  question: string;
  action: string;
  disabled: boolean;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const id = useId();
  return (
    <div
      ref={takeFocus}
      tabIndex={-1}
      role="group"
      aria-labelledby={id}
      className="space-y-2 rounded-lg border p-3"
    >
      <p id={id}>{question}</p>
      <Button
        variant="destructive"
        // Keeps focus while it waits, so a refusal can be retried from the keyboard.
        focusableWhenDisabled
        className="aria-disabled:pointer-events-none aria-disabled:opacity-50"
        disabled={disabled}
        onClick={onConfirm}
      >
        {action}
      </Button>
      <Button variant="ghost" onClick={onCancel}>
        {m.common_cancel()}
      </Button>
    </div>
  );
}

function PeoplePicker({
  exclude,
  disabled,
  onSelect,
}: {
  exclude: string[];
  disabled: boolean;
  onSelect: (person: Person) => void;
}) {
  const [query, setQuery] = useState("");
  const [submitted, setSubmitted] = useState("");
  const results = useAtomValue(typeaheadQueryAtomFamily(submitted));
  const people = results.data?.users.filter((person) => !exclude.includes(person.id)) ?? [];
  const search = () => {
    const next = query.trim();
    // Setting the same words again would ask nothing.
    if (next && next === submitted) void results.refetch();
    else setSubmitted(next);
  };
  // Offline the search waits (`paused`), which still counts as loading.
  const status =
    results.fetchStatus !== "idle"
      ? m.messages_loading()
      : results.isSuccess && people.length === 0
        ? results.data.users.length > 0
          ? m.groups_search_all_added({ query: submitted })
          : m.search_no_users({ query: submitted })
        : null;
  return (
    <div className="space-y-2">
      <Label htmlFor="group-people">{m.groups_invite()}</Label>
      <div className="flex gap-2">
        <Input
          id="group-people"
          value={query}
          disabled={disabled}
          onChange={(event) => setQuery(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter" && !isComposing(event)) {
              event.preventDefault();
              search();
            }
          }}
        />
        <Button
          type="button"
          variant="secondary"
          disabled={disabled || !query.trim()}
          onClick={search}
        >
          {m.groups_search()}
        </Button>
      </div>
      {results.isError && (
        <LoadErrorAlert
          message={localizeApiError(results.error, m.search_load_error())}
          query={results}
        />
      )}
      {/* Always there, or screen readers would miss its text; empty, it takes no room. */}
      <p role="status" className="text-muted-foreground text-sm empty:sr-only">
        {status}
      </p>
      <ul className="space-y-1">
        {people.map((person) => (
          <li key={person.id}>
            <Button
              className="h-auto w-full justify-start py-2"
              type="button"
              variant="ghost"
              disabled={disabled}
              onClick={() => {
                onSelect(person);
                setQuery("");
                setSubmitted("");
              }}
            >
              <span aria-hidden="true" className="shrink-0">
                <UserAvatar user={person} alt="" className="size-8" />
              </span>
              <span className="min-w-0 truncate">
                {person.name} <span className="text-muted-foreground">@{person.username}</span>
              </span>
            </Button>
          </li>
        ))}
      </ul>
    </div>
  );
}
