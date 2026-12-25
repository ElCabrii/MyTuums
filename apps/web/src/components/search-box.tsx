import { useEffect, useRef, type KeyboardEvent, type SyntheticEvent } from "react";
import { Link, useNavigate } from "@tanstack/react-router";
import { useAtom, useAtomValue, useSetAtom } from "jotai";
import { Loader2, Search, X } from "lucide-react";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Input } from "@/components/ui/input";
import { GameCover } from "@/components/game-cover";
import { UserAvatar } from "@/components/user-avatar";
import {
  resetSearchAtomsAtom,
  searchHighlightAtom,
  searchInputAtom,
  searchPopoverOpenAtom,
  setSearchQueryAtom,
  typeaheadAtom,
} from "@/atoms/search";
import {
  nextHighlight,
  suggestionRows,
  type SuggestionRow as SuggestionRowData,
} from "@/lib/search-suggestions";
import { isComposing } from "@/lib/ime";
import { handleOf } from "@/lib/user";
import { cn } from "cn";
import { m } from "@/paraglide/messages.js";

/**
 * The event base-ui's prop merge hands the rendered element: the library's
 * own trigger handlers are wrapped into the same synthetic event, which gains
 * a `preventBaseUIHandler` method (absent from React's types) that stops them
 * from running. See `mergeProps` in base-ui's docs.
 */
type BaseUiMergedEvent = SyntheticEvent & { preventBaseUIHandler?: () => void };

/**
 * Where an Enter press on a highlighted row goes — the same destinations the
 * row links render, so keyboard and pointer land in the same place. A user
 * row without a handle has no URL, so it falls back to the search page
 * rather than dropping the press.
 */
function destinationOf(
  row: SuggestionRowData,
  query: string,
):
  | { to: "/@{$username}"; params: { username: string } }
  | { to: "/games/$slug"; params: { slug: string } }
  | { to: "/search"; search: { q: string } } {
  switch (row.kind) {
    case "user": {
      const handle = handleOf(row.user);
      return handle
        ? { to: "/@{$username}", params: { username: handle } }
        : { to: "/search", search: { q: query } };
    }
    case "game":
      return { to: "/games/$slug", params: { slug: row.game.slug } };
    case "see-all":
      return { to: "/search", search: { q: query } };
  }
}

/**
 * The stable list key for a suggestion row — a user id or the static literal
 * for the single see-all entry. Keys live here rather than inside
 * `SuggestionRow` because React consumes them at the list site (the `.map` in
 * `SuggestionList`), not where the element's JSX is written.
 */
function suggestionRowKey(row: SuggestionRowData): string {
  switch (row.kind) {
    case "user":
      return row.user.id;
    case "game":
      return `game-${row.game.slug}`;
    case "see-all":
      return "search-see-all";
  }
}

/**
 * One option in the suggestions list: a profile row (with a link when the
 * user has a handle, a plain row otherwise), or the see-all entry.
 *
 * Rows share one interaction contract: hover selects (keyboard and pointer
 * share a single highlight) and a click dismisses before the row's own
 * navigation runs — the click sets the focus-return guard in `SearchBox`
 * (`dismiss`), which is why the handlers come in as props instead of being
 * built here: the ref write must stay at component scope (see `dismiss`),
 * and react-hooks/refs cannot see event-handler props through an object
 * spread, so they attach as explicit props per element.
 */
function SuggestionRow({
  row,
  index,
  isActive,
  query,
  onSelect,
  onDismiss,
}: {
  row: SuggestionRowData;
  index: number;
  isActive: boolean;
  /** The current input value — the see-all row links to /search with it. */
  query: string;
  onSelect: (index: number) => void;
  onDismiss: () => void;
}) {
  // `id` is the other half of the aria-activedescendant pair: the input in
  // `SearchField` points at `search-suggestion-${highlight}`, so this format
  // must match exactly or the combobox loses its announced active option.
  const rowProps = {
    id: `search-suggestion-${index}`,
    role: "option" as const,
    "aria-selected": isActive,
    className: cn(
      "flex items-center gap-3 px-2.5 py-2 rounded-lg cursor-pointer",
      isActive && "bg-muted/60",
    ),
  };

  if (row.kind === "user") {
    const handle = handleOf(row.user);
    const displayName = row.user.name || handle || m.user_unknown();
    return handle ? (
      <Link
        to="/@{$username}"
        params={{ username: handle }}
        {...rowProps}
        onMouseEnter={() => onSelect(index)}
        onClick={onDismiss}
      >
        <UserAvatar
          user={row.user}
          alt={displayName}
          className="h-8 w-8 shrink-0"
          fallbackClassName="text-xs font-bold bg-primary text-primary-foreground"
        />
        <span className="min-w-0">
          <span dir="auto" className="text-foreground block truncate text-left text-sm font-medium">
            {displayName}
          </span>
          <span className="text-muted-foreground block truncate text-xs">@{handle}</span>
        </span>
      </Link>
    ) : (
      <div {...rowProps} onMouseEnter={() => onSelect(index)} onClick={onDismiss}>
        <UserAvatar
          user={row.user}
          alt={displayName}
          className="h-8 w-8 shrink-0"
          fallbackClassName="text-xs font-bold bg-primary text-primary-foreground"
        />
        <span dir="auto" className="text-foreground block truncate text-left text-sm font-medium">
          {displayName}
        </span>
      </div>
    );
  }

  if (row.kind === "game") {
    return (
      <Link
        to="/games/$slug"
        params={{ slug: row.game.slug }}
        {...rowProps}
        onMouseEnter={() => onSelect(index)}
        onClick={onDismiss}
      >
        <div className="bg-muted h-8 w-6 shrink-0 overflow-hidden rounded-sm">
          <GameCover cover={row.game.coverMediaPath} name={row.game.name} sizes="32px" />
        </div>
        <span className="min-w-0">
          <span className="text-foreground block truncate text-sm font-medium">
            {row.game.name}
          </span>
          {row.game.firstReleaseYear !== null && (
            <span className="text-muted-foreground block truncate text-xs">
              {row.game.firstReleaseYear}
            </span>
          )}
        </span>
      </Link>
    );
  }

  return (
    <Link
      to="/search"
      search={{ q: query }}
      {...rowProps}
      onMouseEnter={() => onSelect(index)}
      onClick={onDismiss}
      className={cn(rowProps.className, "border-border/60 mt-1.5 border-t pt-1.5")}
    >
      <Search className="text-muted-foreground h-4 w-4 shrink-0" />
      <span className="text-sm font-medium">{m.search_see_all()}</span>
    </Link>
  );
}

/**
 * The dropdown body: the four states of the typeahead query — spinner,
 * error, no-results, and the rows themselves. Split out of `SearchBox` so
 * the box stays a thin shell (input + popup + keyboard wiring) and the
 * list's own branching lives here.
 *
 * The spinner gate requires an empty list, not just `isPending`: with
 * `keepPreviousData` (atoms/search.ts) a pending query still carries the
 * previous response, and swapping live rows for a lone spinner between
 * keystrokes is exactly the flicker the placeholder exists to prevent. Only
 * a query with nothing to show — the first one — spends its wait on the
 * spinner.
 */
function SuggestionList({
  typeahead,
  rows,
  query,
  highlight,
  onSelect,
  onDismiss,
}: {
  typeahead: { data: unknown; isPending: boolean; isError: boolean };
  rows: SuggestionRowData[];
  query: string;
  highlight: number;
  onSelect: (index: number) => void;
  onDismiss: () => void;
}) {
  if (typeahead.isPending && rows.length === 0) {
    return (
      <div role="option" className="flex items-center justify-center py-3">
        <Loader2 className="h-4 w-4 animate-spin motion-reduce:animate-none" />
      </div>
    );
  }

  if (typeahead.isError) {
    return (
      <div role="option" className="text-muted-foreground px-2.5 py-2 text-sm">
        {m.search_load_error()}
      </div>
    );
  }

  if (rows.length === 0) {
    return (
      <div role="option" className="text-muted-foreground px-2.5 py-2 text-sm">
        {m.search_no_results({ query })}
      </div>
    );
  }

  return (
    <>
      {rows.map((row, i) => (
        <SuggestionRow
          key={suggestionRowKey(row)}
          row={row}
          index={i}
          isActive={i === highlight}
          query={query}
          onSelect={onSelect}
          onDismiss={onDismiss}
        />
      ))}
    </>
  );
}

/**
 * The combobox's trigger chrome: the magnifier, the input and the clear
 * button. Owns `inputRef` — the clear button hands the caret back to the
 * input — so the ref never crosses a prop boundary. The handlers come in as
 * props from `SearchBox`, which owns the atoms they write.
 */
function SearchField({
  value,
  open,
  highlight,
  onValueChange,
  onFocus,
  onKeyDown,
  onTriggerClick,
  onClear,
}: {
  value: string;
  open: boolean;
  highlight: number;
  onValueChange: (value: string) => void;
  onFocus: () => void;
  onKeyDown: (event: KeyboardEvent<HTMLInputElement>) => void;
  onTriggerClick: (event: SyntheticEvent) => void;
  onClear: (value: string) => void;
}) {
  // Reached from the clear button: clearing must hand the caret straight
  // back to the input so the next keystroke lands in the query, not on the
  // button.
  const inputRef = useRef<HTMLInputElement>(null);

  return (
    <div className="relative">
      <Search className="text-muted-foreground absolute top-2.5 left-2.5 h-4 w-4" />
      <PopoverTrigger
        nativeButton={false}
        render={
          <Input
            ref={inputRef}
            type="search"
            role="combobox"
            aria-expanded={open}
            // base-ui injects `aria-haspopup="dialog"` on its triggers; the
            // popup is a listbox, so the hint is overridden to match.
            aria-haspopup="listbox"
            aria-controls="search-suggestions"
            aria-label={m.search_input_aria()}
            placeholder={m.nav_search_placeholder()}
            // The other half of the aria-activedescendant pair: the rows in
            // `SuggestionRow` render `search-suggestion-${index}` — this
            // format must match exactly or the combobox loses its announced
            // active option.
            aria-activedescendant={
              open && highlight >= 0 ? `search-suggestion-${highlight}` : undefined
            }
            // `pr-9` clears room for the custom ✕, which an empty field does
            // not show and a narrow phone needs for the placeholder. The
            // browser's own search cancel is hidden: it is unstylable (the
            // native glyph shows up in accent color and answers the cursor
            // with a default arrow), so the app draws the button it can style
            // instead.
            className={cn(
              "w-full pl-9 [&::-webkit-search-cancel-button]:hidden",
              value !== "" && "pr-9",
            )}
            value={value}
            onChange={(event) => onValueChange(event.target.value)}
            onFocus={onFocus}
            onKeyDown={onKeyDown}
            onClick={onTriggerClick}
          />
        }
      />
      {/* Clearing is not dismissing: `onValueChange("")` closes the list on
          its own — but only after an empty query, which never reopens the
          list. The caret goes back to the input so typing continues; the ref
          lives here precisely so the focus stays inside the component that
          owns it. */}
      {value !== "" && (
        <button
          type="button"
          aria-label={m.search_clear()}
          onClick={() => {
            onClear("");
            inputRef.current?.focus();
          }}
          className="text-muted-foreground hover:bg-muted/60 hover:text-foreground absolute top-1/2 right-2 flex h-5 w-5 -translate-y-1/2 cursor-pointer items-center justify-center rounded-full transition-colors"
        >
          <X className="pointer-events-none h-3.5 w-3.5" />
        </button>
      )}
    </div>
  );
}

/**
 * The popup half of the combobox: the listbox element (its id, aria-label,
 * focus policy and sizing — the chrome the `SuggestionList` body renders
 * inside) and the four-state body itself. Split out of `SearchBox` so the
 * box's render is just the trigger and the popup, and the popup's own
 * chrome and branching live here.
 */
function SuggestionPopover(props: {
  typeahead: { data: unknown; isPending: boolean; isError: boolean };
  rows: SuggestionRowData[];
  query: string;
  highlight: number;
  onSelect: (index: number) => void;
  onDismiss: () => void;
}) {
  return (
    <PopoverContent
      id="search-suggestions"
      role="listbox"
      aria-label={m.search_suggestions_aria()}
      // Base UI's default moves focus into the popup on open
      // (createDefaultInitialFocus → "first focusable"), which would yank
      // the caret out of the combobox the moment a keystroke opened the
      // list. This is an aria-activedescendant combobox — the input owns
      // the keyboard, the listbox only mirrors the highlight — so focus
      // must stay put. `finalFocus` still returns it after a dismiss.
      initialFocus={false}
      // Base UI's Positioner sizes to the popup's content, never the trigger;
      // `w-96` gives suggestions a stable width and `max-w` keeps them inside
      // narrow viewports. Surface, ring, radius and shadow stay owned by the
      // generated shadcn Popover primitive.
      className="w-96 max-w-[calc(100vw-2rem)] gap-0.5 p-1.5"
    >
      <SuggestionList {...props} />
    </PopoverContent>
  );
}

/**
 * The header's live search box: a combobox input with matching profiles and a
 * see-all entry into the full people-and-posts results page. Keyboard (arrows,
 * Enter, Escape) and pointer (hover, click) share a single highlight state, so
 * either mode picks up where the other left off.
 */
export function SearchBox() {
  const navigate = useNavigate();
  const inputValue = useAtomValue(searchInputAtom);
  const setSearchQuery = useSetAtom(setSearchQueryAtom);
  const [popoverOpen, setOpen] = useAtom(searchPopoverOpenAtom);
  // Clearing returns focus before React commits the new input value. That
  // focus handler can request reopening with its previous, non-empty value.
  const open = popoverOpen && inputValue.trim() !== "";
  const [highlight, setHighlight] = useAtom(searchHighlightAtom);
  const typeahead = useAtomValue(typeaheadAtom);
  const resetSearch = useSetAtom(resetSearchAtomsAtom);
  // Guards the open-on-focus behavior against the focus return that follows a
  // dismissal. Closing the popup (row click, Escape) moves focus back to the
  // input via base-ui's returnFocus; without the guard that focus event would
  // re-run the onFocus open and instantly resurrect the dropdown on the page
  // it just navigated to. The guard is consumed by exactly that one event, so
  // a later real focus (clicking back into the input) still reopens.
  const dismissedRef = useRef(false);

  // The rows' click contract, hoisted to component scope: dismissing sets the
  // focus-return guard (see dismissedRef above) before closing the popup. It
  // cannot live inside the render-created row handlers — react-hooks/refs
  // flags any ref write in an inline arrow it cannot prove runs after commit,
  // and this is the one ref the rows write. The list children receive it as
  // a prop and attach it to each row.
  const dismiss = () => {
    dismissedRef.current = true;
    setOpen(false);
  };

  // The query atoms are module-scoped and the header outlives the pages
  // beneath it, so without a reset they would keep the previous session's
  // query and popover state (the same unmount-reset pattern as login.tsx).
  useEffect(() => resetSearch, [resetSearch]);

  const rows = suggestionRows(typeahead.data);

  const handleKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    // The trigger renders as an `<Input>` through base-ui's `PopoverTrigger`
    // (`nativeButton={false}`), so base-ui's button emulation treats Space as
    // an activation key and preventDefaults the keydown — the character never
    // reaches the input and multi-word queries cannot be typed. The escape
    // hatch stops the library's handler the same way `handleTriggerClick`
    // does for clicks; no preventDefault of our own, so insertion proceeds.
    // While an input method is composing, every key is its own: the library
    // would take its Enter for a press too.
    if (event.key === " " || isComposing(event)) {
      // SAFETY: base-ui merges its trigger keydown handler onto the synthetic
      // event; this optional field is the documented escape hatch (see comment above).
      (event as BaseUiMergedEvent).preventBaseUIHandler?.();
      return;
    }
    switch (event.key) {
      case "ArrowDown":
        event.preventDefault();
        setHighlight(nextHighlight(highlight, +1, rows.length));
        break;
      case "ArrowUp":
        event.preventDefault();
        setHighlight(nextHighlight(highlight, -1, rows.length));
        break;
      case "Enter": {
        event.preventDefault();
        const highlightedRow = highlight >= 0 ? rows[highlight] : undefined;
        // Enter originates on the input and leaves focus there, so closing does
        // not need the return-focus guard used by pointer selection and Escape.
        // Arming that guard here would swallow the user's first later keyboard
        // focus after they tab away and return.
        setOpen(false);
        setHighlight(-1);
        if (highlightedRow) {
          void navigate(destinationOf(highlightedRow, inputValue));
        } else {
          void navigate({ to: "/search", search: { q: inputValue } });
        }
        break;
      }
      case "Escape":
        // Dismissing is not clearing — the query stays for the next focus.
        // Blur moves the caret's focus off the input so a following Enter
        // on the page cannot re-trigger the dropdown. The flag swallows the
        // focus return base-ui schedules when the close completes, which
        // would otherwise reopen the list (see dismissedRef above).
        dismissedRef.current = true;
        setOpen(false);
        setHighlight(-1);
        event.currentTarget.blur();
        break;
    }
  };

  const handleChange = (value: string) => {
    setSearchQuery(value);
    setOpen(value.trim() !== "");
    setHighlight(-1);
  };

  const handleFocus = () => {
    if (dismissedRef.current) {
      // The focus return of a just-finished dismissal, not a user gesture —
      // let it pass without reopening.
      dismissedRef.current = false;
      return;
    }
    if (inputValue.trim() !== "") {
      setOpen(true);
      setHighlight(-1);
    }
  };

  const handleTriggerClick = (event: SyntheticEvent) => {
    // base-ui merges the trigger's own click handler — a toggle that would
    // dismiss the list on a repeated click — onto the rendered element. A
    // combobox must not toggle: the open state is owned by focus, typing and
    // outside press instead. `preventBaseUIHandler` is the escape hatch that
    // stops the library's handler, which runs after this one.
    // SAFETY: base-ui merges its trigger click handler onto the synthetic event;
    // this optional field is the documented escape hatch (see comment above).
    const baseUiEvent = event as BaseUiMergedEvent;
    baseUiEvent.preventBaseUIHandler?.();
    if (inputValue.trim() !== "") setOpen(true);
  };

  return (
    <Popover open={open} onOpenChange={setOpen}>
      <SearchField
        value={inputValue}
        open={open}
        highlight={highlight}
        onValueChange={handleChange}
        onFocus={handleFocus}
        onKeyDown={handleKeyDown}
        onTriggerClick={handleTriggerClick}
        onClear={handleChange}
      />
      <SuggestionPopover
        typeahead={typeahead}
        rows={rows}
        query={inputValue}
        highlight={highlight}
        onSelect={setHighlight}
        onDismiss={dismiss}
      />
    </Popover>
  );
}
