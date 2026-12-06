---
title: Auto-plan drafts the current milestones' epics and breakdowns on their own, per-project switch, capped at 8 drafts a day
status: accepted
date: 2026-12-05
---

# 0209 — Planning chains itself (auto-plan)

AI-546 (epic AI-532). Andy, 2026-12-04: automation must be the default; after approving the plan he still opened each milestone and pressed Draft tickets on each epic. Builds on epic breakdowns (ADR-0155), the milestone interview (ADR-0181), milestones in order (ADR-0194) and ADR-0191 (automatic spend needs a cap).

## Decision Outcome

| Topic        | Decision                                                                                                                                                                                                                                                                                                                                                                                          |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| What starts  | In each current milestone: no epics → a milestone interview turn drafts its epics and stories (one interview per project at a time); an epic with no tickets and no breakdown → its breakdown (today a plan-epic task; a direct draft once ADR-0205 lands). Drafts only.                                                                                                                          |
| Current      | Milestones in order on: the first approved milestone that isn't done (roadmap order). Off: every approved milestone that isn't done.                                                                                                                                                                                                                                                              |
| Approval     | Nothing is created before Andy approves: breakdowns wait in Needs-you as before; a milestone draft now waits there too, with questions or "ready to accept".                                                                                                                                                                                                                                      |
| Switch       | `Project.autoPlan`: on for new projects; projects stored before it read as off (no surprise spend). Settings page (Automation) and MCP `set_auto_plan`; logged like every setting.                                                                                                                                                                                                                |
| Cap          | 8 automatic drafts per project per rolling 24 h, 3 per sweep, each draft at most once a day. A start refused before any model call (a dial, chat off, paused) gives its claim back; any other failure keeps it, so a draft that may have spent is tried once a day and counts. When the cap holds drafts back the inbox says so, with when it resumes, and lists the epics as manual steps again. |
| Record       | `Project.autoPlanState` (starts in the window, the hold), written with a guarded update, so two sweeps or instances can't both start one draft or pass the cap. No new store.                                                                                                                                                                                                                     |
| When it runs | A sweep (`POST /api/projects/:id/auto-plan`, MCP `run_auto_plan`): the web calls it after approving a plan, a milestone or a breakdown and accepting an interview, and when the inbox or roadmap opens (once a minute). The request waits for the starts (Cloud Run CPU). No scheduler job.                                                                                                       |
| Actor        | Starts run as `system` (`auto`), like milestone reviews; refused while the project is paused. The sweep route is owner-only.                                                                                                                                                                                                                                                                      |

### Consequences

- Good: approve the plan, then only answer questions and approve drafts.
- Bad: with the app closed nothing starts; a scheduler job (Terraform) can follow if that proves slow.
- Bad: drafts past the agent-task dial wait for the next sweep (the next approval or inbox open).
