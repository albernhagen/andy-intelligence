---
title: A task eval run can take its step procedures from a same-repo branch
status: proposed (accepted when Andy merges AI-883's PR)
date: 2026-12-21
amends: 0245 (where an eval task's procedure comes from), 0327 (what counts as a main run)
---

# 0389 — A task eval run can take its step procedures from a same-repo branch

AI-883. To compare two prompt versions, Andy needs to run the eval set on a procedure change before it merges. Until now every eval task read main's procedures: the control plane names its own build commit as `procedureSha` (AI-729), and the executor reads the step's procedure and result schema there.

## Decision Outcome

| What               | Decision                                                                                                                                                                                                                                                                                                  |
| ------------------ | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Input              | `start_task_evals` and `POST /api/task-evals` (the web's Start button) take an optional `branch`. Owner only, as before. The name must be a plain branch name: no `owner:branch`, no `refs/` prefix, no `..`, `//`, trailing `/` or `.lock`.                                                              |
| Same repo only     | The control plane resolves the name with the code host's `branchSha` on the platform repo itself. A missing branch refuses the run with the reason; a fork's or another repo's branch is never a ref there, so it is refused the same way. The default branch's own name is a main run.                   |
| What the run keeps | `TaskEvalRun.branch` and `harnessSha` (the branch tip when the run started). Each eval task carries that commit as `RunEvalCase.procedureSha`.                                                                                                                                                            |
| What comes from it | The task's run context sends that commit as `procedureSha`. The executor's existing AI-729 step reads only the step's procedure (`platform/procedures/<step>.md`) and result schema there, as data. If the download fails, the executor warns and uses its own commit's.                                  |
| What stays on main | The case files (`platform/evals/tasks/`, read from the default branch, Andy's answer on the ticket), the executor workflow, its permission profile, scripts, sandbox, graders and judge (the workflow's own commit), and every callback check in the control plane. The executor workflow is not changed. |
| Publishing         | None, as for every eval task: `publish` never runs and the control plane refuses an eval task a push token.                                                                                                                                                                                               |
| Baseline           | A branch run compares with main's newest run (ADR-0327) but never becomes main's baseline: it ran a branch's procedures. It has no PR, so the merge webhook never marks it.                                                                                                                               |

### Consequences

- Good: a procedure change can be scored against main before it merges, with no new tool and no workflow change.
- Bad: only the step's own procedure and schema come from the branch. Other procedure files the step points to are read from the case's checkout, as before. A change to the eval graders or `platform/evals/**` still needs a merge to test.
- Bad: a failed download falls back to main's procedure with only a workflow warning; the run still records the branch. Moving the read into the executor's checkout, failing closed, is a workflow change for a later ticket.
- Risk: the step procedure is the task's leading instruction, and it now can be text nobody reviewed (any branch the owner names, including one an agent pushed). The sandbox, read-only refine tools, credential scrubbing, no push token and main's callback checks bound what it can do; see [R-AI-700](../../security/risks/R-AI-700.md).
