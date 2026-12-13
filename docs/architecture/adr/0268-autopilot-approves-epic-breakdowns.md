---
title: Autopilot approves complete epic breakdowns after a grace period
status: proposed
date: 2026-12-10
amends: 0247 (Autopilot may also decide epic breakdowns, through a new owner action `decide_breakdown`)
---

# 0268 — Autopilot approves complete epic breakdowns

AI-720, epic AI-716. An epic breakdown waits in Needs-you until Andy approves it, even when it has no required question: its optional questions already use their recommendation, so his only job is pressing Approve.

## Decision Outcome

| What                 | Decision                                                                                                                                                                                                                                                                                                         |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which drafts         | A `proposed` epic breakdown that has waited 6 hours (`AUTOPILOT_DRAFT_GRACE_MS`, Andy's window to look first) with no open required question and no split epics. Approval takes each open optional question's recommendation (the draft already uses it) and withdraws those questions, as Andy's approval does. |
| What asks            | A required question open (new ask reason `required_question`), split epics (`adds_epics`: they change the milestone's plan), Autopilot off, an earlier Undo on the epic, the daily cap.                                                                                                                          |
| Permission           | New owner action `decide_breakdown` for approving or sending back a breakdown (was `decide_plan`). Autopilot holds `decide_breakdown` only: never `decide_plan`, `submit_brief` or `change_milestones`, so project plans, briefs and milestones can't be decided by it.                                          |
| When it runs         | A named task on the watchdog queue at each new draft's grace end (`QueuedCheck` kind `autopilot_draft` → `POST /projects/{p}/epics/{e}/autopilot-check`, the invoker's OIDC token); and at the end of every Autopilot pass (deploy, commit on main, task end), for drafts that waited longer. No new infra.      |
| Undo                 | Cancels and archives the tickets the approval created, puts the draft back to `proposed` with its withdrawn questions asked again; Autopilot leaves that epic to Andy from then on. Refused once any created ticket is In progress or later.                                                                     |
| Milestone interviews | Split to AI-758: accepting removes the interview, so its Undo needs a stored copy first.                                                                                                                                                                                                                         |

### Consequences

- Good: complete breakdowns flow to Ready and build without waiting for a click.
- Bad: a draft Andy didn't read gets built after 6 hours; the comment, the log and Undo (before building starts) are the safety net.
- Risk: [R-AI-720](../../security/risks/R-AI-720.md).
