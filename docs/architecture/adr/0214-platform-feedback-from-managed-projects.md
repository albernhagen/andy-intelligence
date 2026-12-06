---
title: Managed projects' config proposals can be routed to the platform as feedback tickets
status: proposed (accepted when merged)
date: 2026-12-06
amends: 0097 (a proposal has a scope; platform-scoped ones become tickets, not file changes)
---

# 0214 — Platform feedback from managed projects

AI-567: a config proposal made on a managed project may be platform-wide; it shows its project and can be sent to the platform as feedback.

## Context and Problem Statement

Config proposals (ADR-0097, AI-459) add a rule to a project's `AGENTS.md`. On a managed project (e.g. MEDI) a repeated review finding or task cause is often about how the platform's agents work, not that repo: fixing it in one repo's `AGENTS.md` helps one project, and a fix in a baseline-managed file is overwritten by the next baseline update (ADR-0192). Andy (2026-12-05): such suggestions must show their project (AI-561) and be routable to Andy Intelligence as feedback. That means a managed project's evidence files a ticket into project `AI`: a new path from a managed repo into the platform's own backlog.

## Considered Options

1. **Scope per proposal, set by a fixed rule, switchable by Andy; platform ones file a ticket in project `AI` on their own, capped.**
2. **Andy picks a scope by hand on every card; nothing automatic.** Breaks automation by default (Andy, 2026-12-04).
3. **A model judges scope.** A model call per proposal, reading untrusted finding text.

## Decision Outcome

Option 1.

| Topic       | Decision                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| ----------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Scope       | `ConfigChange.scope`: `project` (Accept opens the `AGENTS.md` PR, ADR-0208) or `platform` (Accept files a ticket), with `scopeReason` (system text) and `scopeLocked`. Stored changes without them read as `project`.                                                                                                                                                                                                                                  |
| Rule        | First match: the platform project's own proposal → `project`, locked; a target in the baseline's managed files (`BASELINE_FILES`) → `platform`, locked; the same lesson (source and kind) pending in another project → `platform`; else `project`. No model call; only kind slugs, file paths and project keys are compared.                                                                                                                           |
| Route       | A new `platform` proposal files "Platform feedback from `<KEY>`: `<lesson>`" (a chore, in Ideas) in project `AI` and becomes `routed` with `platformTicket`. The change is claimed (pending → routed, one transaction) before its ticket is filed, so concurrent callers file one ticket; a failed filing returns it to pending. Accept all files each on its own and reports failures in `failed`. Nothing changes in the managed repo.               |
| Ticket text | System text only: the rule without reviewer examples (`ruleText`), the reason, PR links and agent-task links, and where to decide. Finding titles never reach project `AI`.                                                                                                                                                                                                                                                                            |
| Cap         | 3 automatic tickets per managed project per UTC day (ADR-0191), counted in one transaction (`config/platformFeedback-{projectId}`). At the cap the proposal stays pending as `platform`; Accept files it. A slot is spent when taken, even if filing then fails (logged; the proposal stays pending for Accept): conservative, so failures can't retry past the cap. Andy's own switch and Accept aren't capped (user-initiated, ADR-0028 as amended). |
| Switch      | Web first: each card shows "Project rule" or "Platform feedback", why, and "Send to platform" / "Keep in `<KEY>`"; routed ones list under "Sent to the platform" for 7 days with their ticket and "Keep in `<KEY>`" (reopens as pending `project`, comments on the ticket). MCP `set_config_change_scope`, `list_config_changes status=routed`.                                                                                                        |
| Who         | Owner only (`change_project_settings` on the change's project). Automatic routes file as `system`.                                                                                                                                                                                                                                                                                                                                                     |
| Not now     | ADR ideas and deviations as their own sources; merging two projects' tickets for one lesson (each project files its own).                                                                                                                                                                                                                                                                                                                              |

### Consequences

- Good: platform-wide lessons from managed projects land in the platform's backlog with their evidence, without Andy copying them over, and stop being proposed into a single repo.
- Good: a baseline-managed file is never "fixed" in a managed repo only to be overwritten.
- Bad: a managed project's PRs can cause tickets in project `AI` (forged findings, R5). Bounded: 3 a project a day, system text only, tickets land in Ideas, and building one still goes through refine, the gate and Andy's merge rules ([R-AI-567](../../security/risks/R-AI-567.md)).
- Bad: the cross-project rule only sees pending proposals: a lesson Andy already accepted in one project doesn't count elsewhere.
