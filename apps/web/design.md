# Design source — control-plane UI

Every UI change follows this file (ADR-0151: Design direction A "Instrument"). A dense, calm design of our own, biased toward deciding: answer, approve, watch (ADR-0070).

Reference tables (type scale, surfaces, colour roles, motion, do and don't): [`design-details.md`](design-details.md).

Stack: React, Tailwind v4, shadcn/ui components in `src/components/ui/`, icons from `lucide-react`. Tokens live in `src/index.css`; use them through Tailwind classes (`bg-muted`, `text-attention`), never raw colours.

## Principles

- Simple before complete. One obvious way to do each thing.
- Guided and tailored, never overloaded (Andy, Dec 13): ask for the least input, let the system decide what it can (New sorts a description into ticket, epic or milestone, AI-916), then show one step at a time with only what this task needs. Show the system's choice and why, with a one-click override.
- Status visible without opening anything: a card says where it is and what it waits for.
- Automatic by default, editable everywhere.
- Fast: keyboard first; moves apply at once. Motion only explains a change (Motion below).
- Every write confirms where it happened (Feedback below).

## Layout

- One shell on every screen (`src/components/AppShell.tsx`, AI-370). Desktop: a sunken left sidebar (picker, New, destinations, Settings group, quota, palette, gear menu). The picker names the project once, so there is no brand row. Settings sits below a rule with a gear icon; its links are nested (indent, left rule, shorter rows) under sentence-case headings "This project" and "All projects", and no two links share a name (AI-862). Every section heading uses `heading-section` and every group label `heading-group` (see [type](design-details.md#type)), never all caps; phone: header (mark, picker) and bottom bar. Pages never draw their own navigation.
- At most seven destinations. Five (AI-775): Inbox, Product, Architecture, Board (views Stages, Plan, List) and Insights (views State, Metrics, Improve, Releases), plus New and the sidebar's Settings group (AI-528); theme and Sign out in the gear menu. A view is a tab beside the page title with its own URL (`ViewTabs`). A new screen goes under a destination or replaces one (AI-335); `lib/shell-routes.ts` lists it (a test checks every route).
- The picker is the global scope: project screens under `/p/<project>/…`, cross-project under `/all/…`. A new screen gets both, or says why not (the board needs one project).
- Every page uses one of three [page templates](design-details.md#page-templates) beside the sidebar: list with detail, settings with section nav, reading page (AI-371 to AI-378). A content-heavy page is a reading page, built on `ReadingLayout` (AI-739). Padding `px-4 sm:px-6 py-4`.
- A page opens with `PageHeader` (`src/components/PageHeader.tsx`): title, view controls beside it, actions at the end, a border below. A page with views passes its `ViewTabs` as `tabs`, so they sit straight after the title in the same place on every view, and the view's filters as `toolbar`, a row below (AI-975). On a phone the board's title gives way (`hideTitleOnPhone`) so View and Options fit beside the tabs.
- A ticket opens as a panel over the board, led by its status line; prose uses `Markdown`.

## Phone

Below `sm` (640px; `useIsPhone`):

- Navigation is a bottom bar with the same five destinations; New ticket (+) and the menu (settings, theme, Sign out) sit in the header (AI-775).
- Touch targets at least 44px (`h-11 sm:h-8`); a checkbox's label is its target (`max-sm:min-h-11`). Inputs `text-base` so iOS doesn't zoom. Phone specs check it with `expectTouchTargets` (AI-334).
- Edge-touching elements pad by `env(safe-area-inset-*)`.
- No hover-only actions; panels open full-screen.
- Columns side by side become one at a time under `Segmented` tabs (the board's stages, AI-337).
- Nothing scrolls sideways at 390px: a strip that scrolls (the board's stage tabs) does so in its own `relative overflow-x-auto` box. Phone specs check it with `expectPageFits` (`e2e/phone.ts`, AI-325).

## Keyboard

`SHORTCUTS` in `src/lib/shortcuts.ts` (AI-338); `?` lists them. Never while typing (except Cmd+K); no single key writes. Screens opt in with `data-nav-*` and a visible focus outline. Cmd+K opens the command palette: tickets, shortcut `command`s, pages.

## Type

Inter (`font-sans`) and Geist Mono (`font-mono`, keys and aligned numbers), both served by the app; never load a font from another host (the build checks). Six sizes, 13 px body: [type scale](design-details.md#type).

Counts, durations and ticket keys use `tabular-nums`. No sizes above `text-lg` (19 px), no bold beyond `font-semibold`.

## Logo

The mark (AI-392): an "A" drawn as a summit whose crossbar is a wave. `LogoMark` and `Brand` in `src/components/Logo.tsx`; geometry once in `src/lib/logo.ts`. Use and clear space: [logo](design-details.md#logo).

## Surfaces and colour

Cool neutrals tinted toward indigo; three surface levels (sunken `muted`, base `background`, raised `raised`), a selected state (`bg-selected`, never the `primary` fill) and role colours: [table](design-details.md#surfaces-and-colour-roles). `primary` (indigo) is the one main button on a screen. Each workflow stage has its own colour (`STAGE_TONES` in `src/lib/tickets.ts`): board lanes take its tint, lane headers its text and dot, cards a 3 px left edge, so a ticket's stage reads without the header (AI-936).

- A role colour is text or a 20% tint behind text (`bg-attention/20 text-attention`; a `Badge` adds a hairline edge in the same colour), never a solid block. Colour never carries meaning alone: a marker always has a word or icon too.

## Calls to action

One filled primary per screen, setup step or panel, kept in view (a `StepCard` footer sticks above the fold and the phone bar, AI-534); secondary actions `outline`, a picked option the selected state. What waits on the viewer (open questions, a waiting plan or breakdown) leads a panel, above description, scope and done-when.

## Theme

System, light or dark from the gear menu (More on a phone), remembered in this browser (`lib/theme.ts`). Tokens switch; no `dark:` classes. Check both.

## Motion

Motion explains a change (something appeared, moved or confirmed), never decorates: 120 to 180 ms, opacity and transform only, off under `prefers-reduced-motion`, never delays input. Tokens: [motion](design-details.md#motion).

## Spacing and density

Data-heavy screens favour density over air:

- 4px grid: gaps `1`, `2`, `3`, `4`, `6`. Header height `h-12`. List rows `h-8`. Cards `p-2` with `gap-1`.
- Sections in a page: `space-y-4`. Header controls: `gap-2`, groups `gap-4`.
- Radii: `rounded-sm` keys, `rounded-md` controls, `rounded-lg` cards and menus. Borders 1px `border-border`. Shadows only on things that float (menus, a dragged card).
- Show the number (lane count, minutes), not a chart.

## Form components

shadcn/ui on Radix (`src/components/ui/`, AI-368); never a native `<select>` or checkbox. Fewer than six options: `OptionCards`, every option with its description (`OptionTable` when they differ on two facts); six or more: `Select`. `Switch` applies at once; `Checkbox` for independent choices; `Field` adds label, help, error and saved cue; `Tabs` for views. With `label`, a switch or checkbox row is the 44 px target.

## Status markers

The marker set: [`design-status-markers.md`](design-status-markers.md).

## Feedback

Every write confirms where it happened: the changed row, card or field shows the new value, and a failure shows the API's message there (`QueryError`). A button that starts a write is `ActionButton` (lint-enforced): a pending label while it runs, a done line, the API's error beside it.

## Feedback components

Toast with Undo (reversible writes), Dialog, Sheet, Tooltip, Skeleton, EmptyState and Kbd (AI-369): [when to use each](design-details.md#feedback-components).

## Copy

- Sentence case everywhere: "New ticket", "All projects", "Add project".
- "Needs you" in the UI for items waiting on the viewer; "Needs attention" is the ticket fact (docs, API). Every Needs-you count is tickets, one per inbox card however many questions it holds, plus one per epic breakdown or project plan waiting for approval (AI-478): header, sidebar, picker and inbox heading agree for the same scope; the work chip counts tickets only. The chip names its extra parts: "Needs you · 4 tickets · 1 stale · 2 to pick a worker" (AI-347).
- Never a bare ID in prose or links: "AI-26: Design source and app shell".
- Say "agent task", never "run".
- Buttons are verbs. Empty states say what's missing: "Nothing needs you."
- Errors show the API's message (`QueryError`); never swallow one. A read passes `what` and `onRetry`, so a failure with no message reads "Couldn't read the GitHub connection (404)." with Retry.
- Times, durations and counts as words (`lib/format.ts`): "2:48 PM", "Nov 4, 2:50 PM", never seconds; past 90 minutes, hours or days ("17 days"); "5,000,000". Settings use their page labels and on/off (`lib/settings-labels.ts`).

## Checks

Playwright runs every screen (`apps/web/e2e/`: 1280×800 and 390×844, four in dark). CI fails on what a spec asserts about behaviour, never on how a screen looks; it shows each screen a PR changes, before and after, in the PR description (ADR-0176). Nothing to run and no PNGs to commit.
