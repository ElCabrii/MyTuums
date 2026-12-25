---
name: modern-web-guidance
description: Google Chrome's guides to current browser features - HTML, CSS, layout, animation, forms, dialogs and popovers, accessibility, performance, passkeys and browser security. Read the matching guide before building or reviewing UI, CSS or client-side browser code in apps/web or apps/branding. Not for the backend, tests or tooling.
---

# Modern Web Guidance

The guides in `guides/<category>/<id>.md` are unchanged copies. This file is MyTuums' own. It
replaces the original, which tells agents to run `npx -y modern-web-guidance@latest` before any UI
work: that downloads and runs the newest release, unread by anyone here, and sends usage telemetry.

**Never run that command**, through `npx`, `pnpx` or `pnpm dlx`, although many guides show it. Where a
guide says `retrieve "<id>"`, read `guides/*/<id>.md`.

1. Find a guide by its name (`ls guides/*`) or by a word in it (`grep -ril popover guides`).
2. Read it whole. For broader work, also read the general guide of its category, such as
   `guides/css/css.md` or `guides/forms/forms.md`.
3. Adapt it to this repository: [what differs here](../SOURCES.md#where-this-repository-differs).
4. Use a feature without a fallback only when the guide calls it Baseline Widely available. For any
   other, follow the guide's fallback.
