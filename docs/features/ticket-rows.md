# Ticket rows

Every screen that lists many tickets shows them the same way, one scannable row each, so a long list never reads as a wall of text (AI-636, AI-637). A row holds the number (drafted tickets) or `KEY: title` link (created tickets), type, size, stage or question badges, and the body's first sentence; a totals line above counts tickets by size and type ("6 tickets · 2 S, 4 M · 5 features, 1 chore"). Plans lead with **What**, **Why** and **How** before any row.

| Where                                              | Rows                                                    | Opens to                                                   |
| -------------------------------------------------- | ------------------------------------------------------- | ---------------------------------------------------------- |
| Epic breakdown (drafted tickets)                   | number, title, type, size, preview, blockers, questions | size reason, body, acceptance criteria, touches, questions |
| Milestone interview proposal (each epic's tickets) | the same, under the milestone's What/Why/How            | size reason, body, acceptance criteria, touches            |
| Epic panel **Tickets**                             | `KEY: title` link, type, size, stage, blockers (linked) | the ticket's own panel (the link)                          |
| Milestone page, an epic's **Tickets (N)**          | as the epic panel                                       | as the epic panel                                          |
| Roadmap decision pane, an epic's **Tickets**       | as the epic panel                                       | as the epic panel                                          |

Drafted rows open in place; **Open all** / **Close all** opens every row. Created-ticket rows don't open: the title links to the ticket. A row with a ticket that needs Andy (an open required question or a Needs-you flag) has an accent edge. The milestone's What/Why/How comes from the interview's `overview` (what is true when done, why now, how the epics split the work); proposals from before AI-637 lead with their summary.

**How to use:** nothing to set. Code: `apps/web/src/components/tickets/` (`TicketRows`, `draftedTicketRow`, `WhatWhyHow`); a new many-ticket screen uses `TicketRows`. MCP returns `proposal.overview` with the milestone interview (`milestone_interview`), as it does for epic breakdowns.
