---
title: "Milestones in order: a project switch that builds one milestone at a time"
status: accepted (Andy, 2026-12-03: picked AI-482, "refine each milestone, then auto-build everything per milestone"); amended by 0200 (an open milestone review holds later milestones), undone by 0271 (no milestone review holds anything)
date: 2026-12-03
amends: 0131 (dispatch rule), 0155 (where approved breakdown tickets land)
---

# 0194 — Milestones in order

AI-482. ADR-0131's dispatch rule starts a ticket whenever its milestone is approved. MEDI has 8 approved milestones, so every milestone's tickets would refine and build at once. Andy wants to refine a milestone, then let it build, then the next. Also an approved epic breakdown lands its tickets in Ideas, and auto-refine only takes Up next, so each needed a manual move.

## Decision Outcome

| Topic                | Decision                                                                                                                                                                                                                                                                                                              |
| -------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Setting              | `Project.milestonesInOrder`, default off (additive; older documents read off). Web: Project settings → Automation → **Milestones in order**. MCP: `set_milestones_in_order`, `get_project_settings`. Every change goes to the config change log.                                                                      |
| Rule when on         | Refine, build and night-launch dispatch start a ticket in an approved milestone only when no earlier approved milestone (roadmap order: `order`, then name) is not done. Tickets with no milestone run as before. Parked and not-reviewed milestones never hold later ones (their own tickets stay held by ADR-0131). |
| Done                 | ADR-0131's computed done: approved, at least one top-level epic (archived and Cancelled left out), every one Done. An approved milestone with no epics yet holds the ones after it, so its interview or breakdown comes first.                                                                                        |
| Moving on            | No new trigger: the last ticket's move to Done syncs its epic (ADR-0164) and fires the usual dispatch event, which then starts the next milestone's Up next and Ready tickets.                                                                                                                                        |
| Status line          | A held ticket reads "Waiting: Milestone <name> goes first (milestones in order)", naming the milestone ahead, in the web and MCP `status`. The dispatch decision stays `milestone_held`.                                                                                                                              |
| Fail closed          | A milestone list or epic read that fails holds the ticket ("Milestone order can't be read", "Milestone <name> can't be read").                                                                                                                                                                                        |
| Reads                | Per dispatch pass: one milestone list, then one ticket query per earlier approved milestone (`listTickets` filter `milestoneId`, equality only, no composite index), each once.                                                                                                                                       |
| Breakdown to Up next | Approving a breakdown may send its tickets to Up next instead of Ideas (web: **Send to Up next** box; MCP `approve_epic_breakdown` `upNext: true`), in draft order, so auto-refine starts on them. Stored on the breakdown (`toUpNext`) so a resumed approval does the same.                                          |

### Consequences

- Good: Andy approves all milestones up front, refines the current one, and the rest wait their turn without parking them.
- Good: off by default, so nothing changes for a project until Andy turns it on.
- Bad: a milestone stuck short of done (an epic waiting for Andy's check, a ticket in Needs-you) stalls every later milestone; the status line names it, and Andy can park it or turn the switch off.
- Bad: each done milestone costs one query per dispatch pass; bounded by the milestone cap (50).
