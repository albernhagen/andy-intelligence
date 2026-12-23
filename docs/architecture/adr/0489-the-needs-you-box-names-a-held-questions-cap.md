---
title: The Needs-you box, not the status line, names the cap that holds a question
status: proposed (accepted when Andy merges AI-1008's PR)
date: 2026-12-23
amends: 0087 (the status line names the cap)
---

# 0489 — The Needs-you box, not the status line, names the cap that holds a question

AI-1008. ADR-0087 has a held ticket's status line say it waits on a held question and name the cap that holds it ("Waiting for you: 1 held question (reached the project's daily question cap); asked when the cap allows, or promote or accept it"). The ticket panel also shows the amber Needs-you box for the same ticket, so the reason showed twice, and the long status line was cut off. The AI-781 UX review asked for the reason once, in the box.

## Decision Outcome

| What        | Decision                                                                                                                                                                                      |
| ----------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Status line | "Waiting for you: N held questions", pluralised ("1 held question", "2 held questions"), with no cap and no next step.                                                                        |
| The box     | The not_ready Needs-you box's next step names the cap and when the question is asked: "Held by the project's daily question cap: it is asked when the cap allows." (or the per-ticket limit). |
| Unchanged   | Everything else in ADR-0087: what holds a ticket, when held gaps are asked, the caps, the ids. Refine's notice still names the cap.                                                           |

### Consequences

- Good: the panel says why once, in the place with the button that settles it.
- Bad: a surface that shows only the status line (the board card, MCP `status`'s line) no longer says which cap; MCP `status` still returns the box's text as `needsYou`.
