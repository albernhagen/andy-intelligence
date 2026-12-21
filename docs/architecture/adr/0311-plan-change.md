---
title: A plan change turns pending section edits into milestones, epics and tickets
status: "accepted, amended by 0344 (the only way to plan milestones, AI-961)"
date: 2026-12-14
amends: 0155 (the epic breakdown gains a level above it), 0286 (approval sends the pending edits as the docs PR)
---

# 0311: Plan change

AI-774, design in `docs/spikes/AI-765.md` ("Plan this change"). Andy steers a project by editing its Product and Architecture sections (AI-740). Something has to turn those edits into work, with one approval.

## Decision

| Topic     | Decision                                                                                                                                                                                                                                                                                                            |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Record    | One `PlanChange` per project, stored on the project document (`Project.planChange`), not in a collection of its own: there is one at a time and the project is already read on every page. Capped: 5 milestone changes, 8 new epics each, 15 tickets, 5 questions.                                                  |
| Shape     | A level above the epic breakdown: the same drafted ticket, question and overview shapes, plus milestone changes (add, change, drop) with their new epics. Tickets only for the first new epic, or an existing epic for a small edit. Later epics get theirs from auto-plan when each comes up.                      |
| Drafting  | One direct model turn through the chat gateway (step `epic-chat`, the planning group) reads the pending edits, the milestones, open epics and tickets, and the last draft with Andy's send-back note. No agent-task fallback. A failed or cut-off turn is stored as `failed` with its reason; the edits stay.       |
| Approval  | Owner only (`edit_sections`). Refused while a required question is open, or when a section changed after the draft (out of date: redraft first). Sends the edits as the one docs PR, adds (approved), changes or parks milestones, creates the epics on them and the tickets, then sends each ticket on (`sendOn`). |
| Resuming  | Each step records what it created on the plan change, with a two-minute lease, so approving again after a failure carries on. An epic or ticket created just before a crash, but not recorded, may be created twice; Andy cancels the extra one.                                                                    |
| Autopilot | Never approves a plan change at any Autonomy level: it is the choice that changes the goal. Autopilot's actor lacks `edit_sections`.                                                                                                                                                                                |
| Needs-you | One row per project while a plan change is proposed, approving or failed (`GET /api/plan-changes/waiting`, owner only).                                                                                                                                                                                             |

## Consequences

- The ticket's last criterion asked Autopilot to act on plan changes without a milestone change; the approved design says never. The design wins (it says so); the ticket's text is superseded here.
- The milestone interview and the "start an epic breakdown" buttons stay until AI-779 removes the old planning screens.
