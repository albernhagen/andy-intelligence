---
title: Andy accepts a milestone interview once; its epics and stories are created resumably, and the spec is stored on the milestone
status: superseded by 0338 (milestone interview removed, AI-959); was accepted
date: 2026-12-01
amends: 0181 (the draft can now create tickets, by Andy's accept only)
---

# 0182 — Accept a milestone interview

AI-452: Accept a milestone interview to create its epics and stories (epic AI-420: Interactive Claude in the web app). ADR-0181: Milestone interview left a draft on the project (a spec, epics, each epic's stories) that creates nothing. This ADR is the step that turns the draft into tickets.

## Context and Problem Statement

One accept creates up to 42 tickets from model text. It must happen once (a double click, two tabs, two instances), survive a failure part way without duplicates, and never run without Andy. The project record's write (`updateProject`) had no way to check what it overwrites, so a late turn or a second accept could cross the first.

## Decision Outcome

| Topic      | Decision                                                                                                                                                                                                                                                                                    |
| ---------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Step       | `POST /api/projects/:id/milestones/:milestoneId/interview/accept`; MCP `milestone_interview_accept`; the panel's Accept button. Owner only (`start_run` and `change_milestones`). No model call, no spend.                                                                                  |
| Creates    | Per proposed epic: an epic ticket (title, outcome, body, Done-when) attached to the milestone, then its stories as children in Ideas (type, size, criteria, touches), then sibling blockers. Nothing builds.                                                                                |
| Spec       | The proposal's spec is stored on the milestone (`spec`, new optional field, at most 8,000 characters) through the milestone service, so it is in the change log and revertible. The milestone page and the roadmap read show it as plain text. No API or MCP write sets it directly.        |
| Checked    | Before anything is created: a draft with at least one epic, the milestone still approved, at most 6 epics of 6 stories (42 tickets), every ticket passes the ticket schema. A failure answers 409 with the reason; nothing is created and the draft is kept.                                |
| Once       | The accept is claimed by a project write that checks the stored interview in the same atomic step (`updateProject`'s new `ifCurrent` check; a transaction in the store). One caller wins in any instance. A 2-minute lease, renewed per ticket, keeps others out while it runs.             |
| Resumable  | The interview records each created ticket's id (`accept.ticketIds`). After a failure the lease is freed; accepting again creates only the rest. A ticket created but not recorded is adopted: same title, body and place, created by the accepter since the accept began; never older ones. |
| While held | New messages are refused; a late turn's write is dropped (the same `ifCurrent` check now guards every interview write). Start over is refused while the lease is live; after a stop it drops the draft and keeps the tickets already created.                                               |
| Afterwards | The interview is deleted last, once epics, stories, blockers and the spec exist. A second accept finds no interview and creates nothing.                                                                                                                                                    |

### Consequences

- Good: Andy goes from interview to a milestone full of sized stories in one click; the same step over MCP.
- Good: interview writes are now atomic against each other (R-AI-434's check-then-write gap is closed).
- Bad: tickets appear one by one; a reader mid-accept sees part of the set (the panel says how far it got).
- Bad: stories' sizes and `touches` are still Claude's guesses without the repo (ADR-0181).
- Risk: R-AI-452.
