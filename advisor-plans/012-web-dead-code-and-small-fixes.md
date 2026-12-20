# Plan 012: The web app has no dead exports, a notification click reuses an open window, and a render error shows a translated message

> **Executor instructions**: Follow the steps in order and run every
> verification. If a STOP condition occurs, stop and report.
>
> **Drift check (run first)**: `git diff --stat 132fd0b..HEAD -- apps/web/src/components/mode-toggle.tsx apps/web/src/lib/query-definitions.ts apps/web/src/lib/session-sync.ts apps/web/pwa-plugin.ts apps/web/src/main.tsx`

## Status

- **Priority**: P3 · **Effort**: S · **Risk**: LOW · **Depends on**: none · **Category**: tech-debt
- **Planned at**: commit `132fd0b`, 2026-12-20

## Why this matters

Three small things in `apps/web`, each cheap and each a trap for the next
reader or a visible rough edge: code nobody calls, a notification click that
opens a second window although the app is already open, and an untranslated
default error screen.

## Current state (verify each with the given command before acting)

1. **Dead code.**
   - `apps/web/src/components/mode-toggle.tsx` exports `ModeToggle`; nothing
     imports it. `grep -rn "mode-toggle\|ModeToggle" apps/web/src | grep -v "components/mode-toggle.tsx"` → no output.
   - `apps/web/src/lib/query-definitions.ts:391-409` exports `meQueryKey` and
     `meQueryOptions`; nothing outside the file uses them.
     `grep -rnw "meQueryOptions\|meQueryKey" apps/web/src | grep -v "lib/query-definitions.ts"` → no output.
     After deleting them, check whether `hydrateMe` in `apps/web/src/api/rest-dates.ts`
     and the generated `getApiV1Me` import still have a non-test caller; delete
     `hydrateMe` and its test cases only if they do not. Do not otherwise touch
     `rest-dates.ts`.
   - `apps/web/src/lib/session-sync.ts:63` exports `waitForHandle`; only
     `session-sync.test.ts` uses it. Delete the export and its `describe` block.
   - `apps/web/src/components/message-thread.tsx`: do NOT touch (another plan
     owns that file).
   - After the deletions, delete any message key in `apps/web/messages/en.json`
     and `fr.json` that no source file references any more (check each key of
     the deleted component with `grep -rn "m\.<key>(" apps/web/src`); keep keys
     still used elsewhere.
2. **Notification click.** `apps/web/pwa-plugin.ts:135-142` (inside the
   generated service worker source):

   ```js
   self.addEventListener("notificationclick", (event) => {
     event.notification.close();
     event.waitUntil(
       (async () => {
         const windows = await self.clients.matchAll({ type: "window", includeUncontrolled: true });
         const inbox = windows.find(
           (client) =>
             new URL(client.url).origin === self.location.origin &&
             new URL(client.url).pathname === "/notifications",
         );
         if (inbox) return inbox.focus();
         return self.clients.openWindow("/notifications");
       })(),
     );
   });
   ```

   An app window open on any other page is ignored and a new window opens.
   Target behaviour: a window already on `/notifications` is focused (as
   today); otherwise the first same-origin window is navigated to
   `/notifications` (`client.navigate("/notifications")`) and focused; only
   with no same-origin window does `openWindow` run. `WindowClient.navigate`
   rejects for an uncontrolled client: on rejection fall back to `openWindow`.
   Tests for the worker source live in `apps/web/src/lib/push-worker.test.ts`
   and `apps/web/src/lib/pwa-plugin.test.ts`; extend the one that already
   exercises `notificationclick`.

3. **Render errors.** `apps/web/src/main.tsx:24`:
   `const router = createRouter({ routeTree, parseSearch, stringifySearch });`
   sets no `defaultErrorComponent`, so a render or loader error shows TanStack
   Router's built-in English panel. (A missing lazy route chunk after a deploy
   is already handled: the router reloads the page once by itself. Do not add a
   `vite:preloadError` handler.) Add a small error component modelled on
   `apps/web/src/components/not-found-page.tsx` (same `PageCard` layout): the
   existing message `m.common_something_went_wrong()` as the heading and a
   button labelled with the existing `m.common_try_again()` that reloads the
   page (`window.location.reload()`). Register it as `defaultErrorComponent`.
   No new message keys. Do not render the error's own message or stack.

Conventions: `apps/web/src/components/ui` is generator-owned (do not edit);
no hardcoded user-visible strings; never hand-format (`pnpm format`).

## Scope

**In scope**: the files named above, a new
`apps/web/src/components/route-error-page.tsx` with a small test beside it,
`apps/web/messages/en.json` / `fr.json` (deletions only).

**Out of scope**: `message-thread.tsx`, `composer-form.tsx`, the push
notification's language (it follows the browser language by design: the push
carries no payload and the worker cannot read app settings), `skipWaiting`
behaviour, any route file.

## Steps

1. Run the three greps above. **Verify**: each prints nothing. A hit is a STOP
   condition for that item only (skip the item and report it).
2. Delete the dead code and unreferenced message keys.
   **Verify**: `pnpm --filter @my-tuums/web typecheck` exit 0; `pnpm --filter @my-tuums/web test:unit` passes.
3. Notification click: add a failing test for "an app window on another page is
   navigated and focused instead of opening a new one", then change the worker
   source. **Verify**: the extended test file passes.
4. Error component: add it with one test (renders the two messages; the button
   calls reload), register it in `main.tsx`.
   **Verify**: `pnpm --filter @my-tuums/web test:unit` passes; `pnpm build` exit 0.
5. `pnpm format`, then the repo gate your operator specified.

## Done criteria

- [ ] `ls apps/web/src/components/mode-toggle.tsx` → no such file
- [ ] `grep -rnw "meQueryOptions\|meQueryKey\|waitForHandle" apps/web/src` → no output
- [ ] `grep -c "defaultErrorComponent" apps/web/src/main.tsx` → 1
- [ ] `grep -c "navigate(" apps/web/pwa-plugin.ts` ≥ 1
- [ ] en.json and fr.json have identical key sets (`pnpm --filter @my-tuums/web paraglide` exit 0)
- [ ] web lint, typecheck and unit tests pass

## STOP conditions

- A grep in step 1 finds a caller (skip that item, report).
- Removing a message key breaks the build.
- The error component seems to need new copy or a new dependency.

## Maintenance notes

- Reviewer: confirm no deleted message key is still referenced, and that the
  error page never shows raw error text.
