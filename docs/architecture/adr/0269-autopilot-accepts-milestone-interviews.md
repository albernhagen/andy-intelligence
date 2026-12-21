---
title: Autopilot accepts complete milestone interviews, keeping a copy for Undo
status: superseded by 0338 (milestone interview removed, AI-959); was proposed
date: 2026-12-10
amends: 0247 (Autopilot may also accept milestone interviews, through a new owner action `accept_interview`)
---

# 0269 — Autopilot accepts complete milestone interviews

AI-758, epic AI-716, split from AI-720 (ADR-0268). A milestone interview whose draft has epics and no required question waits in Needs-you for Andy to press Accept. Accepting creates the epics and stories, stores the spec on the milestone and removes the interview, so an Undo has nothing to put back unless a copy is kept first.

## Decision Outcome

| What         | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Which drafts | An interview draft with at least one epic that has waited 6 hours (`AUTOPILOT_DRAFT_GRACE_MS`, as breakdowns) with no open required question and no answers waiting for their redraft, on an approved milestone, passing the accept's own checks. Optional questions keep their recommendation, which the draft already uses.                                                                                                                                                                                 |
| What asks    | A required question open (`required_question`), answers given but not yet redrafted (new reason `answers_pending`), a draft that can't be accepted (new reason `cant_accept`: no epics, milestone not approved, a ticket fails its check), Autopilot off, an earlier Undo on the milestone, the daily cap.                                                                                                                                                                                                    |
| Permission   | New owner action `accept_interview`, which the accept now checks (with `start_run`) instead of `change_milestones`. Its own milestone writes (attaching its epics, storing spec and settled answers) pass `accept_interview` to `MilestoneService`; every other milestone change still needs `change_milestones`, which Autopilot doesn't hold.                                                                                                                                                               |
| The copy     | Autopilot's accept writes the interview, with its accept record (the created ticket ids and the milestone's spec and settled answers before), to `Project.autopilotInterview` in the same write that removes `milestoneInterview`. One per project: the next Autopilot accept replaces it, and any later accept of the same milestone (Andy's) drops it, since Undo would otherwise put back a spec that accept replaced. It costs no new store and is no larger than the interview the project already held. |
| When it runs | A named task on the watchdog queue at each new draft's grace end (`QueuedCheck` kind `autopilot_interview` → `POST /projects/{p}/milestones/{m}/autopilot-check`, the invoker's OIDC token); and at the end of every Autopilot pass, after breakdowns, within what is left of the pass cap.                                                                                                                                                                                                                   |
| Undo         | Cancels and archives the created epics and stories, puts the milestone's spec and settled answers back and the interview back waiting for Andy; Autopilot leaves that milestone's interviews to him from then on. Refused once a created story started building, while another milestone's interview is under way, or once the copy was replaced or dropped by a later accept. An accept that stopped part way is undone from the interview itself.                                                           |

### Consequences

- Good: a complete milestone plan turns into epics and stories without a click; auto-plan and auto-build carry on from there.
- Bad: one Undo per project at a time; an older accept's epics are cancelled by hand. Epics Andy didn't read may get breakdowns drafted (auto-plan) before he looks; their own breakdowns still wait the grace period.
- Risk: [R-AI-758](../../security/risks/R-AI-758.md).
