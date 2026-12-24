---
title: A ticket stores the ticket it came from
status: proposed (accepted when Andy merges AI-1198's PR)
date: 2026-12-24
---

# 0559 — A ticket stores the ticket it came from

AI-1198. The dashboard's weekly outcomes (AI-1067) showed "Bugs against merged tickets" as unavailable because nothing linked a bug to the ticket it was filed against.

## Decision Outcome

| What         | Decision                                                                                                                                                                                                                                                                                                         |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Field        | `Ticket.sourceTicketId`: the source ticket's id, or null. Additive with a null default, so older documents read as having none; no upgrader.                                                                                                                                                                     |
| Writes       | Set on create (`NewTicket`) and edit (`TicketFields`, REST PATCH, MCP `edit_ticket`), by key or id. `TicketService` resolves it in the ticket's own project and refuses (`invalid_reference`, HTTP 422) a ticket that doesn't exist, is in another project, or is the ticket itself, before anything is written. |
| Access       | `sourceTicketId` is a ticket-key field (`TICKET_KEY_FIELDS`), so a key's project is access-checked like `parentId`; the same-project rule means it never links across projects.                                                                                                                                  |
| Dashboard    | Per week: bug tickets made that week with a source that was Done when the bug was made, the source's stage replayed from the stage moves the dashboard already reads. A capped move read shows the row as not read; a week with no linked bug shows 0. `no_source` is no longer produced but stays in the enum.  |
| Out of scope | Inferring a bug's source from its text, backfilling existing bugs, and any type, stage or Needs-you reason.                                                                                                                                                                                                      |

## Consequences

- One more optional field on the ticket document and on the create and edit inputs; no new reads: the dashboard uses the tickets and stage moves it already loads.
- The count depends on people and agents naming a source; bugs filed without one count as not against a merged ticket.
