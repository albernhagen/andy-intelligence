---
title: Ready for review waits on a PR; a ticket with no PR goes to Done or to Needs-you
status: proposed
date: 2026-12-20
amends: 0163 (a session may move a no-PR ticket from In progress to Done, and may not move a ticket into Ready for review without an open PR), 0189 (new cause `review_no_pr`), 0265 (Autopilot also moves `review_no_pr` flags, from Ready for review)
---

# 0351 — Ready for review waits on a PR

AI-1012. AI-781, a UX review spike done in a thread, sat in Ready for review on Dec 20 with no PR, no Needs-you row and a ticket strip that said "Moves to Done when its PR merges". Its review had filed every finding (AI-1006..1011); nothing was left for Andy, yet nothing would ever move it. Two causes: sessions move one stage forward at a time (ADR-0163), so finishing a no-PR ticket meant stopping in Ready for review; and only Verifying had a watch, so a no-PR ticket there had no flag, no button and no Autopilot rule.

## Decision Outcome

| What          | Decision                                                                                                                                                                                                                       |
| ------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Session moves | MCP `move_ticket` refuses a move into Ready for review unless the ticket has an open PR. From In progress, a ticket with no open PR and no agent task moves to Done in one call (through Ready for review, unforced).          |
| Hand moves    | Any `move` into Ready for review queues a check an hour later on the watchdog queue, reusing the Verifying check's kind and route. Still there, unflagged and with no open PR: flagged `review_no_pr` with a note and comment. |
| Button        | `review_no_pr`'s action is a move to Done (`CAUSE_RULES` kind `move`, routine cluster "to move to Done"); the ticket strip shows Move to Done in place.                                                                        |
| Autopilot     | Moves a `review_no_pr` flag's ticket to Done while it is in Ready for review, as ADR-0265's other move flags (caps, once per flag, Undo back to Ready for review with its flag).                                               |
| Agent rules   | `AGENTS.md`, `BUILD-PROMPT.md` and the managed `template/AGENTS.md.template` say: comment findings and follow-ups, then move a no-PR ticket to Done, not Ready for review; catch-up `agent-rules-no-pr-to-done`.               |
| Epics         | Unchanged: an epic waiting for Andy's check (`needsCheck`, ADR-0164) is his on purpose.                                                                                                                                        |

### Consequences

- Good: no ticket waits in Ready for review on nothing; a no-PR ticket is either Done or in Needs-you with a button that settles it, and Autopilot settles it on its own.
- Bad: a hand move to Ready for review meant as "look at this" is moved to Done by Autopilot after an hour; Undo puts it back and leaves it to Andy.
- Risk: [R-AI-1012](../../security/risks/R-AI-1012.md).
