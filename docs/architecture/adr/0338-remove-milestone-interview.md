---
title: Remove the milestone interview and New milestone
status: accepted
date: 2026-12-20
supersedes: 0181 (milestone interview), 0182 (accept a milestone interview), 0196 (interview questions), 0269 (Autopilot accepts milestone interviews)
amends: 0209 (auto-plan drafts no milestone's epics), 0247 (Autopilot loses `accept_interview`), 0171 (one chat step fewer)
---

# 0338 — Remove the milestone interview and New milestone

AI-959, epic AI-764 (Simplify the product around steering). The milestone interview was a chat on a milestone's page that drafted its spec, epics and stories, with its own questions, accept, Autopilot rule and auto-plan start. Plan this change (AI-774, ADR-0311) now proposes milestones, epics and first tickets from an edit to Product or Architecture in one approval, so a second way to plan a milestone's epics was one too many. New milestone in the New dialog led only into that interview, so it goes too.

## Decision Outcome

- **The interview goes from the web, API and MCP.** Its section on the milestone page, the roadmap's next-step lines, the New dialog's milestone kind (and the `m` key), the inbox's waiting interviews, the routes under `…/milestones/:id/interview` and `GET /api/milestone-interviews/waiting`, and MCP `milestone_interview`, `milestone_interview_answer`, `milestone_interview_accept`, `milestone_interview_reset`. `sort_new_work` sorts into a ticket or an epic only.
- **Autopilot loses `accept_interview`.** Its rule, pass, grace-end check and Undo go; the owner action goes. Past `accept_interview` log entries still read; their Undo is refused with a reason.
- **Auto-plan drafts no milestone's epics.** It still drafts breakdowns for a current milestone's epics with no tickets. A milestone with no epics shows **Plan this change** as its next move.
- **Queued callbacks go.** The `autopilot_interview` and `interview_accept` checks and their watchdog routes are removed.
- **Stored data still reads.** `milestone-chat` stays in `RunStep` for old runs and routing configs. A project storing `milestoneInterview` or `autopilotInterview` loads with the fields dropped. A milestone's `spec` and `settled` answers stay and still feed its epics' breakdowns (AI-576). Stored auto-plan starts named `interview:<id>` still parse.

## Consequences

- One chat step, four MCP tools, two watchdog routes, an Autopilot rule and their tests fewer (about 6,000 lines).
- Milestones are created by Plan this change, the project plan or MCP `create_milestone`; there is no web form for a bare milestone.
- A queued interview check or accept still in Cloud Tasks at deploy gets a 404 and is dropped after its retries; none was in flight.
