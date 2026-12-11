# New: ticket, milestone, epic

One dialog to add work from any screen: a ticket (AI-632), a milestone or an epic (AI-682). Each goes straight into the planning step it already has, shown in place.

Open it with the **New ticket** button (top of the desktop sidebar; the + in the phone header, AI-775) or the command palette. Outside a field: `c` opens it on a ticket, `m` on a milestone, `e` on an epic. The **Ticket / Milestone / Epic** switch on step 1 changes kind.

## Ticket

| Step        | What happens                                                                                                                                                                                                                                                         |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Describe | Project (the picked one; under All projects, the last used), title (required), description and epic (optional). **Save to Ideas** creates it and closes; **Next: refine** creates it in Ideas and goes on.                                                           |
| 2. Refine   | The refine chat ([refine-chat.md](refine-chat.md)) on the new ticket, still in Ideas so auto-refine can't race it (ADR-0233). Apply writes the fields; with nothing left to ask the ticket is Ready. **Skip to start** leaves it as is.                              |
| 3. Start    | Where it goes, each option worded by the project's automation settings (auto-refine, auto-build, builds on, merge mode) and the default picked: Up next or Leave in Ideas; once Ready, Keep Ready or Start build now. **Finish** does it; a link opens the settings. |

Every close toasts `Created KEY: title` with **Open**. A failed write keeps the step, the error and what you typed. Each step is a call MCP also makes: `create_ticket`, `refine_chat`, `refine_chat_apply`, `promote`, `build`.

**How to use:** press `c`, type a title, **Next: refine**, **Refine with Claude**, **Apply to the ticket**, **Next: start**, **Finish**.

## Milestone

| Step         | What happens                                                                                                                                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Describe  | Project, name (prefilled with the next `M<n>: `), outcome (required) and **Approve it now** (on). Only an approved milestone is interviewed and built. Off: **Create** makes it Not reviewed and closes. On: **Next: interview** creates it, approves it (logged) and runs auto-plan. |
| 2. Interview | The milestone's interview with Claude ([milestone-page.md](milestone-page.md)), as on its page: Claude asks, then proposes its epics and tickets; **Accept** creates them, and auto-plan drafts breakdowns for any epic left empty. **Done** closes; the interview stays on the page. |

Calls, as MCP: `create_milestone`, `set_milestone_status`, `milestone_interview`, `milestone_interview_answer`, `milestone_interview_accept`.

## Epic

| Step         | What happens                                                                                                                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Describe  | Project, title (the epic title rule: 3 to 7 words, verb first, at most 60 characters), outcome (optional) and milestone (default: the first approved one not done; or No milestone). **Next: breakdown** creates and attaches it.      |
| 2. Breakdown | The epic's breakdown panel ([epic-breakdown.md](epic-breakdown.md)): **Draft tickets** with Claude, answer its questions, approve. Needs an approved milestone. With auto-plan on, it drafts on its own once the milestone is current. |

Calls, as MCP: `create_ticket` (type `epic`), `set_epic_milestone`, `start_epic_breakdown`, `approve_epic_breakdown`. If attaching fails, the epic exists with no milestone and the error says so; pick it on its panel.

Every close toasts what was created with **Open** (its page). A failed write keeps the step and the error.
