---
title: Auto-plan skips covered epics; Autopilot leaves drafts that replace tickets to Andy
status: proposed
date: 2026-12-21
amends: 0209 (auto-plan skips an epic open epics already cover), 0268 (a new ask reason for breakdowns)
---

# 0402 — No duplicate epic drafts

AI-817. On Dec 10 auto-plan drafted 12 tickets for an epic whose scope two open epics in the same milestone already covered, with tickets filed. The draft's own optional question asked whether to close the earlier tickets as replaced; after the 6-hour grace period Autopilot approved it, taking the recommendation. Two ticket sets for one piece of work resulted; ten were cancelled by hand.

## Decision Outcome

| What            | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                              |
| --------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Drafting reads  | Every breakdown draft (agent task or direct turn) gets `milestoneEpics`: the milestone's other open epics (not Done, Cancelled or archived), each with its Done when and live tickets, at most 10 epics and 30 tickets each. The procedure drafts only uncovered Done-when lines and names the epic each ticket extends; fully covered, it asks a required question whether to cancel the epic.                                                                                                                                                                       |
| Auto-plan skips | An epic every Done-when line of which is said by an open epic in its milestone that has tickets (one of that epic's Done-when lines, or one of its tickets' acceptance criteria, holds each word of the line, and the line has at least 3 words and two thirds of that line's words). The sweep returns it under `covered` with those epics' keys; the epic's page says auto-plan skips it, names them and offers Draft tickets. Partly covered epics are drafted. Word containment is a plain, testable floor; the drafting step catches overlap worded differently. |
| Autopilot asks  | New ask reason `replaces_tickets`: a breakdown with any question (line or option labels) that names closing, replacing, duplicating, superseding or cancelling (not merging: in this project that mostly means a PR), together with a ticket key or existing tickets, epics or stories. Checked before the grace period, so "Why you" says it at once. Optional or not, open or answered.                                                                                                                                                                             |

### Consequences

- Good: the milestone's plan changes (closing or replacing tickets) stay Andy's; drafts see what the milestone already has.
- Bad: a covered epic sits with no tickets and, with auto-plan on, isn't listed under "Epics to break down"; only its own page says why. Andy cancels it or drafts it by hand. The word list can flag a harmless question (it then waits for Andy, the safe side) or miss one worded otherwise (the required question the procedure asks still holds it).
