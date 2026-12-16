---
title: Do all on routine Needs-you groups runs Autopilot's rules on Andy's click
status: proposed
date: 2026-12-16
amends: 0247 (actions Andy asked for are logged with `askedBy` and use none of the daily cap), 0312 (its shared action list labels the buttons)
---

# 0317 — Do all on routine Needs-you groups runs Autopilot's rules on Andy's click

AI-925, epic AI-922. On Dec 14 Andy's inbox held 47 rows, most of them routine clusters (AI-923's summary: 12 tickets not ready to build, 7 tasks that couldn't start, ...). Settling them meant one click per row, the same click each time. Andy asked for batch actions on groups in the web UI, with MCP parity, fitting Autopilot.

## Decision Outcome

| What            | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| --------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which groups    | The summary's routine clusters one action settles: not ready to build ("Refine again"), couldn't start ("Start again"), to move to Done ("Move to Done"), config proposals ("Take recommendations"). `DoAllCluster` (contracts), `DO_ALL_LABELS` (domain, from AI-924's `ROUTINE_ACTIONS`). PRs no ticket owns, conflicts, merges that failed, leftovers, epics to break down and stale tickets have none yet: no Autopilot rule settles them. Merges, blockers that stop all work and failed tasks are never routine (`routineClusterOf`), so never in a group. |
| What runs       | Each row goes through the rule Autopilot uses for its cause (`routineAskedChoice`, `moveAskedChoice`, `configChangeChoice`), as the `autopilot` actor. Andy's click stands in for the switch, the daily cap is Autopilot's own, and his earlier Undo of Autopilot on that item doesn't hold him back; every other check holds (the hour after a refused start, once a day, held questions, once per ticket, accept only for a file he merges). So Do all never does what Autopilot couldn't.                                                                     |
| Preview first   | `POST /api/needs-you/do-all/preview` lists the group's rows (oldest first, at most `DO_ALL_MAX` 20), each with what will happen or why the rule leaves it. `POST /api/needs-you/do-all/run` takes only the ids the preview showed, re-reads each and returns one result per row: done (with its log id), skipped (left the group, or the rule leaves it) or failed (the error; the rest still run). MCP `act_on_group`: without ids the preview, with ids the run.                                                                                               |
| Undo            | Every action is in the project's Autopilot log with `askedBy` (who asked) and the Undo it already had (Settings → Automation, `undo_autopilot_action`, and each result row in the dialog). `actionsInLastDay` counts only Autopilot's own, so Do all leaves Autopilot's daily work as it was.                                                                                                                                                                                                                                                                    |
| Caps and access | Owner only, per project and per row; 20 rows per click, 25 projects read (ADR-0191).                                                                                                                                                                                                                                                                                                                                                                                                                                                                             |

### Consequences

- Good: a routine cluster clears in two clicks, with the same safety as Autopilot; Autopilot off projects get it too.
- Bad: rows Autopilot's rule leaves (e.g. a start before the hour passed) stay; the dialog says why, and their own buttons still work.
- Risk: [R-AI-925](../../security/risks/R-AI-925.md).
