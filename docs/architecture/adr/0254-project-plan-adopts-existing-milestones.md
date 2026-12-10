---
title: A project plan can adopt the project's existing milestones instead of creating new ones
status: proposed
date: 2026-12-10
---

# 0254 — A project plan adopts existing milestones

AI-748. Project AI has no project plan, but it already has milestones M0 to M12, most of them done. Approving a plan always created a new epic and an approved milestone for every item, named `M<N>: <title>` from the item's position. A plan for AI would have duplicated its milestones, and auto-plan (ADR-0209) would have drafted epics for work that is finished. Andy chose (2026-12-10) to let a plan adopt existing milestones. Builds on ADR-0149 (milestones hold the plan's case) and ADR-0060 (milestones in completion order).

## Decision Outcome

| Topic     | Decision                                                                                                                                                                                                                                                                                                |
| --------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Data      | `PlannedMilestone.milestoneId` (optional): the project's milestone this item adopts. `ProjectPlan.numberFrom` (optional): the number of the first new milestone, fixed when approval starts. Plans stored before this read as before (no adoption, numbering from 1).                                   |
| Submit    | Refused when an adopted id isn't one of the project's milestones or is adopted twice. Only an owner's submission (MCP `submit_project_plan`, API) sets ids: any id in a plan-project agent's result or a plan chat turn is dropped on the server, and approval checks the ids again.                    |
| Redraft   | A redraft (agent or chat) keeps the previous waiting plan's adoption on an item whose title is unchanged (case and spacing ignored).                                                                                                                                                                    |
| Approve   | Each adopted milestone is approved and given the item's case if it has none; no epic or milestone is created for it. Each write is a no-op when already done, so a resumed approval repeats them safely. A milestone deleted since submission stops the approval with a message to reject and resubmit. |
| Numbering | New items are named `M<N>: <title>` from one past the project's highest `M<N>` (`M0` to `M12` → `M13`); 1 when none is numbered, so new projects keep today's names.                                                                                                                                    |
| Web       | The approve step and the plan card show an adopted item under its existing milestone's name, and the button says "create N epics, adopt M existing milestones". Parking after approval finds an adopted milestone by id.                                                                                |

### Consequences

- Good: a project with history (AI, or an onboarded repo that already has milestones) gets a plan without duplicates, and auto-plan leaves finished milestones alone.
- Bad: adoption is set by an owner's submission only; the plan agent and chat can't choose which milestone to adopt. They keep one only when a redraft leaves its title unchanged.
- Not changed: a milestone that is built but has no epic (AI's M0) still reads as not done; adopting it doesn't change that.
