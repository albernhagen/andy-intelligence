# New: describe it, Claude sorts it

One dialog to add work from any screen (AI-632, AI-682, AI-916). Describe what you want once; Claude decides whether it is a ticket, an epic or a milestone, then the dialog shows only that kind's steps, each going into the planning step it already has, in place.

Open it with the **New** button (top of the desktop sidebar; the + in the phone header) or the command palette. Outside a field: `c` opens it on the description; `m` and `e` skip it and open on a milestone or an epic.

| Step        | What happens                                                                                                                                                                                                                                                                                                                                                     |
| ----------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 1. Describe | Project and one box, **What do you want done?** **Continue** sorts it with one capped chat turn on the project's chat route (`sort_new_work`): the kind, a title, a description or outcome, and why. Nothing is created yet.                                                                                                                                     |
| 2. Confirm  | "Claude sorted this as an epic: why", the **Ticket / Epic / Milestone** switch to override in one click, and that kind's form, prefilled. Chat off, failed, or the call fails on the network or server: it starts as a ticket from your whole text and says why, so New never waits on Claude. A refusal (no access, no project) stays on step 1 with the error. |

Then each kind goes on as below.

## Ticket

| Step       | What happens                                                                                                                                                                                                                                                         |
| ---------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2. Confirm | Title (required), description and epic (optional). **Save to Ideas** creates it and closes; **Next: refine** creates it in Ideas and goes on.                                                                                                                        |
| 3. Refine  | The refine chat ([refine-chat.md](refine-chat.md)) on the new ticket, still in Ideas so auto-refine can't race it (ADR-0233). Apply writes the fields; with nothing left to ask the ticket is Ready. **Skip to start** leaves it as is.                              |
| 4. Start   | Where it goes, each option worded by the project's automation settings (auto-refine, auto-build, builds on, merge mode) and the default picked: Up next or Leave in Ideas; once Ready, Keep Ready or Start build now. **Finish** does it; a link opens the settings. |

Every close toasts `Created KEY: title` with **Open**. A failed write keeps the step, the error and what you typed. Each step is a call MCP also makes: `sort_new_work`, `create_ticket`, `refine_chat`, `refine_chat_apply`, `promote`, `build`.

**How to use:** press `c`, describe it, **Continue**, **Next: refine**, **Refine with Claude**, **Apply to the ticket**, **Next: start**, **Finish**.

## Milestone

| Step         | What happens                                                                                                                                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2. Confirm   | Name (the next `M<n>: ` and the drafted name), outcome (required) and **Approve it now** (on). Only an approved milestone is interviewed and built. Off: **Create** makes it Not reviewed and closes. On: **Next: interview** creates it, approves it (logged) and runs auto-plan.    |
| 3. Interview | The milestone's interview with Claude ([milestone-page.md](milestone-page.md)), as on its page: Claude asks, then proposes its epics and tickets; **Accept** creates them, and auto-plan drafts breakdowns for any epic left empty. **Done** closes; the interview stays on the page. |

Calls, as MCP: `create_milestone`, `set_milestone_status`, `milestone_interview`, `milestone_interview_answer`, `milestone_interview_accept`.

## Epic

| Step         | What happens                                                                                                                                                                                                                           |
| ------------ | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| 2. Confirm   | Title (the epic title rule: 3 to 7 words, verb first, at most 60 characters), outcome (optional) and milestone (default: the first approved one not done; or No milestone). **Next: breakdown** creates and attaches it.               |
| 3. Breakdown | The epic's breakdown panel ([epic-breakdown.md](epic-breakdown.md)): **Draft tickets** with Claude, answer its questions, approve. Needs an approved milestone. With auto-plan on, it drafts on its own once the milestone is current. |

Calls, as MCP: `create_ticket` (type `epic`), `set_epic_milestone`, `start_epic_breakdown`, `approve_epic_breakdown`. If attaching fails, the epic exists with no milestone and the error says so; pick it on its panel.

Every close toasts what was created with **Open** (its page). A failed write keeps the step and the error.
