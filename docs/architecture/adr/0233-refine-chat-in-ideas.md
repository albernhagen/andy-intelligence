---
title: The refine chat works on Ideas tickets too, so the New ticket wizard refines before Up next
status: accepted (Andy, 2026-12-08)
date: 2026-12-08
amends: 0187 (Which: a backlog ticket, in Ideas or Up next)
---

# 0233 — Refine chat in Ideas

AI-632: New ticket wizard. Andy, 2026-12-08: add tickets quickly, refine them with Claude from the same screen, and start them with the project's defaults. He chose "chat in the wizard" over "auto-refine only".

## Context and Problem Statement

ADR-0187 lets the refine chat run only on an Up-next ticket. A new ticket put in Up next starts an auto-refine agent task at once when the project's auto-refine is on (ADR-0075), and the chat refuses a ticket with a task in flight. So the wizard could not refine a new ticket in place.

## Decision Outcome

| Topic  | Decision                                                                                                                                                                                          |
| ------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which  | Any backlog ticket, in Ideas or Up next; not archived, not an epic, no open question, no agent task in flight. Same check everywhere (`refineChatProblem`): web panel, wizard, MCP `refine_chat`. |
| Apply  | Unchanged (ADR-0187): through the refine gate; with nothing open and the Definition of Ready met the ticket moves to Ready, from Ideas too. Refused once the ticket left the backlog.             |
| Auto   | Unchanged: auto-refine and the refine agent task still take only Up-next tickets. On an Ideas ticket the panel says the task runs once it is in Up next.                                          |
| Wizard | Describe creates the ticket in Ideas; Refine is its chat; Start offers Up next / Ideas, or Keep Ready / Start build now, worded and defaulted from the project's automation settings.             |

### Consequences

- Good: a new ticket goes from a title to Ready in one screen, and auto-refine can't race the chat.
- Bad: an Ideas ticket can now spend chat turns. Andy starts each turn by hand, under the same per-conversation and spend caps (ADR-0028: user-initiated spends need no extra cap).
- Risk: unchanged from R-AI-436 (same turn, same context, same caps).
