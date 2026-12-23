---
title: A ticket carries Andy's urgent mark, shown first on the board and never written into rank
status: proposed (accepted when Andy merges AI-1150's PR)
date: 2026-12-23
---

# 0519 — A ticket carries Andy's urgent mark, shown first on the board and never written into rank

AI-1150. Order on the board is the priority (ADR-0058), but Andy has no way to say "this one now" that stands out at a glance and survives later drags. The ask is a mark that shows on the card and lists the ticket first in Up next and Ready, without changing what the dispatcher starts next.

## Decision

| Topic    | Decision                                                                                                                                                                                                                                                                  |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field    | One stored boolean on the Ticket, `urgent`, default `false`. Additive: a document stored before it reads as not urgent; no schema version bump, no upgrader.                                                                                                              |
| Writes   | Set at creation (`NewTicket.urgent`, the New ticket dialog) or edited through the ticket edit path every caller shares (`TicketService.update`): REST `PATCH`, MCP `edit_ticket`. No new MCP tool. Each change is a `fields_changed` event with its actor, like any edit. |
| Access   | The edit paths' existing project-access check applies (AI-252): a caller who can't read the project gets "not found" and nothing changes.                                                                                                                                 |
| Board    | The web board shows an "Urgent" marker and lists urgent tickets first in Up next and in Ready (within Working), each part in rank order. A view only: no `rank` or `upNextRank` is written, and a drag across the urgent line is refused.                                 |
| Dispatch | No change. The dispatcher, the Ready queue number on a card, the "Next" marker, Needs-you order and status counts ignore the mark.                                                                                                                                        |

## Considered options

| Option                                         | Why not                                                                                                       |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------- |
| Move the ticket to the top by rewriting `rank` | Loses the mark on the next drag, and rewrites a stored order Andy didn't ask to change                        |
| A label list on tickets                        | More model and UI than one flag needs; nothing else asks for labels yet                                       |
| New `set_urgent` and `clear_urgent` MCP tools  | Two more tools for one field; `edit_ticket` already edits fields with the same access check and history event |

## Consequences

- Good: an urgent ticket stands out and stays first however the rest of the column is dragged.
- Good: no dispatch risk; the build order is exactly what it was.
- Bad: on the board, Ready's queue numbers can read out of order when an urgent ticket is not first in the queue; the numbers stay the dispatcher's order on purpose.
- Later: a ticket may make dispatch honour the mark; that would be a new decision.
