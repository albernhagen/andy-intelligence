---
title: Take recommended actions runs every Do all group in one inbox section from one preview
status: proposed (accepted when Andy merges AI-1222's PR)
date: 2026-12-24
amends: 0317 (Do all widens from one group to an inbox section), 0433 (a section over MCP still merges nothing), 0488 (questions run inside a section too)
---

# 0572 — Take recommended actions runs every Do all group in one inbox section from one preview

AI-1222. Each Do all group (ADR-0317), Apply recommended on questions (ADR-0488) and Merge all (ADR-0433) has its own button. A section of the inbox list (Answer and approve, Check and move, Failed work, To merge) often holds several groups, so Andy clicks through several dialogs to clear one section.

## Decision Outcome

| What     | Decision                                                                                                                                                                                                                                                                                                    |
| -------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Scope    | `DoAllRequest` takes `section` instead of `cluster`. A section covers the groups the inbox lists under its heading: To merge (`merge`), Answer and approve (`questions`, `config_proposals`, `not_ready`), Check and move (`to_done`), Failed work (`could_not_start`). Other sections have none.           |
| Preview  | One list, at most `DO_ALL_MAX` (20) rows: every group's acting rows first, each tagged with its group, then rows left for Andy with why: a group's rule leaves it, or a flagged ticket in the section belongs to no group (open questions without a recommended answer, a step by hand, no recommendation). |
| Run      | Andy unticks rows he doesn't want. The run hands each id to its own group's existing run with its pin, so every group's rules, per-row access check, pins and Autopilot log with Undo hold unchanged. An id sent without a group of that section is skipped. One group's error fails its rows only.         |
| MCP      | `act_on_group` takes `section`. Its merge rows are listed and skipped: nothing merges over MCP (ADR-0433).                                                                                                                                                                                                  |
| Replaces | The To merge section's Merge all button on a desktop. The decisions panel keeps its per-decision Apply recommended; on a phone, Merge all stays above the queue, since a phone shows no sections.                                                                                                           |

### Consequences

- Good: one click per section, with no new store, port, permission or route: the Do all routes and each group's run carry it.
- Good: rows left for Andy are listed with why, so the button never hides what it skips.
- Bad: the preview reads each group and then the section's flagged tickets again, up to 25 projects each (ADR-0191 caps hold per read).
- Bad: Andy can accept up to 20 actions of different kinds at once; each row shows its action, can be unticked, and has Undo where its group has one (merges have none).
