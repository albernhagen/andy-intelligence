# andy-intelligence — Components: UI

Overview and reading map: [ARCHITECTURE.md](ARCHITECTURE.md). Section numbers match the overview's headings (ADR-0061).

## 7. Components

### 7.5 UI (React + Vite + shadcn/ui + Tailwind, TanStack Router/Query/Table, dnd-kit, shadcn charts)
v1.x screens:
- **Needs-you inbox** (questions, gate reviews, pending config changes, quota warnings) — home screen. Above it the **Now strip** (AI-545): agent tasks running, tickets stuck, shipped today. It is the one place for Needs-you items: Work has no Needs-you tab and the other screens leave inbox items out.
- **Decided work runs in the background** (ADR-0300): once Andy approves, accepts or decides, the page returns at once and shows the rest's progress (first: milestone interview accept, AI-893, since removed by AI-959; now epic breakdown approval, AI-894, and plan change approval, AI-896; epic AI-892). Chat turns, answers and redrafts stay live. A ticket change (a move to Up next, an answer, a cancel) answers once saved; the build-queue tick it wakes runs on the queue a second or two later (AI-1082); so do a settings, routing or quota-clear save, whose ticks and Autopilot pass are queued too, and a Needs-you email that is due goes to the email queue (AI-1083). A project create answers once the project is saved, a held question's accept once the accept is saved, and a move to Done or a cancel once the stage is saved; the baseline PRs, the repair refine and the closed ticket's follow-ups (a platform fix's waiters, other projects' Ready tickets it blocked) run on the queue after (AI-1088); a cancelled platform fix alone settles its waiters before the cancel answers, or the dispatcher would start them (AI-1464). Lint refuses a request path in `apps/api` that awaits `dispatchNext` itself.
- **Phone** (M7: Mobile, ADR-0052): the SPA installed from Safari, phone layout for the inbox, ticket detail, releases and quota banner; push deep-links to the item; answer, approve, promote, pause from the phone.
- **Quota & spend** (per provider gauges with reset times; paid spend vs caps; built: header gauge, banner on warn/pause/unknown).
- **Project settings** (AI-46, built): `/p/:projectId/settings`, header link; switches explained, saved by PATCH; setup checklist first (AI-95). `/projects` opens the current project's; `/projects/new` adds one.
- **Navigation** (AI-775): six sidebar links, Inbox, Product, Architecture, Plan (`/p/:id/milestones`, AI-1291: milestones and their epics, a Board view until then), Board (views Stages `/p/:id`, Ideas `/p/:id/board/ideas` (AI-1081: every idea to decide, Up next / Keep / Drop), List `/p/:id/board/list`, In flight `/p/:id/board/in-flight`, AI-902) and Insights (State `/p/:id/insights`, Metrics `…/insights/metrics`, Improve `…/insights/improve` (AI-1119: the weekly Improve runs, both scopes), Releases `…/insights/releases`); the phone's bottom bar has the same six. Old URLs (Roadmap, Board → Plan, Work, Dashboards, Reviews, What's new, Releases, Brief) redirect. What's new and the board's What's next card are gone; AI-784 adds What changed to State.
- **Product** and **Architecture** (AI-739, epic AI-737): two sidebar links, `/p/:id/product` and `/p/:id/architecture`, project-scoped only. Each renders the project's repo-backed sections (AI-738, ADR-0272), the ones agents read first, on the reading layout (`ReadingLayout`: outline, 760 px column, folding). AI-740: sections are edited in place, marked Pending, and sent as one docs PR. AI-774 (ADR-0311): **Plan this change** turns the edits into one plan change at `/p/:id/plan` (milestones, epics, first tickets, questions), approved once; see [`features/plan-change.md`](../features/plan-change.md). AI-741: a first-fill bar offers the agent task that drafts the empty sections, and says why it failed. Names live in `apps/web/src/lib/product-pages.ts`.
- **Tickets** — M1: board, ticket detail with history, runs, PRs, cost. M3 (ADR-0059): status on cards, ticket panel, command palette. M5: filter and group by project. M4: overrides editing; Plan (was Roadmap, AI-202; its own sidebar link since AI-1291) and a page per milestone (`/p/:id/m/:milestoneId`, AI-405); work views (ADR-0108): board chips; the board's List view (was Work: `/all/board/list`, `/p/:id/board/list`, MCP `list_work`, AI-198; no Needs-you chip since AI-545).
- **Run detail** — built (AI-101): `/p/:projectId/runs/:runId`, opened from Activity; another project's task: not found.
- **Config** (providers, harnesses, models, tiers, policies; audit log with revert (M4.12); pending approvals).
- **Releases** (dev status, promote to prod, rollback).
- **Dashboards** — built (AI-117, ADR-0045), Insights' Metrics view (`/p/:id/insights/metrics`, `/all/insights/metrics`): delivery (tickets by stage over time, lead time, rework, CI green on first try, review blockers), cost, quota and tokens per week by step and size (ADR-0046), summed from stored daily records (AI-624, ADR-0227); `chart.tsx` (AI-103). DORA metrics from M6.

**Design (ADR-0045; M3, ADR-0059):** `apps/web/design.md` + shadcn theme tokens are the design source of truth agents and design skills read. Managed projects get a starter `design.md` (ADR-0132); design skills Later; Hallmark trial; `sloplint --render` (non-blocking).

**Built in M1.3: UI: tickets + inbox:**
- Routes: `/p/:projectId` board; `/p/:projectId/t/:ticketRef` ticket panel (ref = key, e.g. `AI-2`; an id or wrong project redirects).
- Moves: a button per move in `TRANSITIONS` (`packages/domain`), plus "Force move…" (recorded). Cancel (optional reason), Archive/Unarchive. The API enforces rules; errors show inline.
- Client: `openapi-fetch` typed by `src/lib/api.gen.ts`, generated by `typecheck` (`gen:api`), not committed. Every write refetches all queries.
- Tests render the UI against the in-process API.
- Not yet: the kill switch item.

**Built in AI-26: Design source and app shell (M3, ADR-0059):**
- `apps/web/design.md` and the tokens in `index.css` (status roles `attention`, `running`, `success`; a `Badge` variant per marker).
- One shell (`AppShell.tsx`, the router's root): project picker (key + name, each project's waiting count, All projects, Add project), Board / Inbox / Project settings / Settings, "Needs you N" across projects.
- Scope in the URL: `/p/:projectId/…` or `/all/…` (`/all/board` asks for a project). Last scope in `localStorage`; `/` redirects to its inbox. Every screen has its own URL (`routes.test.tsx`).
- Inbox (AI-30): one card per ticket (type, key, linked title, stage) holding its open questions, or "Flagged for you" when it has none; under All projects, a counted heading per project.
  - Order (`inboxCards`, `lib/needs-you.ts`): Backlog tickets whose only Definition of Ready gap is their questions, then tickets past Backlog, then other Backlog; ties by rank, then urgency. Done, Cancelled and archived last, under "Finished, questions left".
  - Answers: suggested first, one click; free text stays. "Take recommended" answers a card's questions in order, stopping at the first error. An answer leaves the cached inbox at once, so counts update without a reload.
- Browser checks: Playwright over the API with seeded fakes (`apps/web/e2e/`), CI job `ui-screenshots` (§8.1): assertions gate; screenshots only inform, shown before and after in the PR (ADR-0176).
- No silent buttons (AI-449): a write in flight shows a bar, a failed write the screen doesn't show becomes a toast (`lib/query-client.ts`), and the same CI job clicks every button on every screen and fails on one that changes nothing (`e2e/silent-buttons.spec.ts`).

**Built in AI-28: Board v2 (M3, ADR-0059 row "Board"):**
- One read, `GET /api/projects/:id/board`: tickets with questions, run in flight, latest PR (≤ 50 history reads, ADR-0028).
- Cards: type icon, key, title, markers (size, worker (ADR-0082), questions, run step and minutes, PR, "Blocked by"). Ready is numbered; the first unblocked agent card says "Next". Open cards outside Ideas have a flag that sets or clears Urgent (AI-1150).
- Four columns, the stages Andy sees (AI-910, ADR-0361): Ideas, Up next, Working, Done, derived on read by `shownStage`; each Working card names its step (Refining, Ready, Building, In review, Post-deploy check).
- Drag (mouse, touch, keyboard; card under pointer, AI-396) within a column sets `rank` (in Working, among cards at the same step); Ideas to Up next and back is the only move a drag makes, any other drop rolls back (Force move is on the ticket page). Up next and Ready list Urgent cards first, ranks unchanged; a drop across that line is refused (AI-1150). Optimistic; refusals roll back with the reason. A drop never opens the ticket (AI-25).
- Quick add atop Ideas (ADR-0075). Done: a counted strip; Cancelled, archived behind a toggle.
- Epics get no card (AI-403): lanes, lane counts and chips leave them out. Group by epic (AI-86, remembered): per lane, a header per epic (key and title linking to its panel, done of total; a child epic names its parent), No epic last; rank stays per lane. Epic filter, with Open for the picked epic.
- Work view chips (AI-187): All plus seven views (Can pick and New added by AI-986), counted; one at a time, `?view=`, with the epic filter.
- Ideas (AI-400): by milestone, then epic (header links to the epic, with progress); parked collapsed; 10 per group. Filter box (`?q=`).

**Built in AI-29: Ticket panel (M3, ADR-0059):**
- The ticket route is the board's child (`<Outlet />`): a 640px panel, full page under 900px; Esc closes.
- Status line (`lib/status-line.ts`), e.g. "Waiting for you: 2 questions".
- One document (markdown with Write / Preview, checklist, scope lists), a rail of moves and facts, questions, one timeline. Epics: outcome, checklist "Done when" (AI-186).
- Fields save in place, queued per ticket with the latest `updatedAt`; a 409 offers Reload; leaving unsaved typing asks first.
- Descriptions, comments and questions are safe markdown (`components/Markdown.tsx`).

**Built in M1.19: GitHub App setup:** `/settings/github` (connect, install, repos); new projects suggest installed repos.

**Built in AI-9: Live updates (ADR-0091):** `lib/live.ts` sets every polled query's interval: 5 s in use or with a run in flight, else 60 s; none hidden. Failed polls back off ("Updates delayed").

